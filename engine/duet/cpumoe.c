// Duet Core CPU expert tier.
// Experts that are not in VRAM live in system RAM (or on NVMe through the page cache). Instead of the GPU pulling
// them over PCIe (~12 GB/s), every CPU core computes them straight from RAM (~30-40 GB/s) while the GPU computes the
// experts it holds. Called from a CUDA host node captured in the decode graph (cm_hostfn), or directly (cm_run).
// Weights: Q4_K, Q5_K, Q6_K, Q8_0. Activations: int8 per 256 + one float scale (+ sums per 16).
// Build: gcc -O3 -shared cpumoe.c -o cpumoe.dll   (AVX2/FMA/F16C code paths are enabled per function below)
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
#include <stdatomic.h>

#ifdef _WIN32
#include <windows.h>
#define API __declspec(dllexport)
#else
#include <pthread.h>
#include <semaphore.h>
#include <time.h>
#include <unistd.h>
#include <sys/mman.h>
#define API __attribute__((visibility("default")))
#endif

API int cm_has_avx2(void) {
  __builtin_cpu_init();
  return __builtin_cpu_supports("avx2") && __builtin_cpu_supports("fma");
}

#pragma GCC target("avx2,fma,f16c")
#include <immintrin.h>

#define QK 256
#define MAXR 8
#define MAXK 16
#define MAXP (MAXR * MAXK)

typedef struct { float d; int16_t bs[QK / 16]; int8_t q[QK]; } q8k;

static inline float h2f(const uint8_t* p) { uint16_t h; memcpy(&h, p, 2); return _cvtsh_ss(h); }
static inline float hsum(__m256 v) {
  __m128 a = _mm_add_ps(_mm256_castps256_ps128(v), _mm256_extractf128_ps(v, 1));
  a = _mm_add_ps(a, _mm_movehl_ps(a, a));
  a = _mm_add_ss(a, _mm_movehdup_ps(a));
  return _mm_cvtss_f32(a);
}

static void quant_row(const float* x, int n, q8k* y) {
  for (int b = 0; b < n / QK; b++, x += QK) {
    __m256 mx = _mm256_setzero_ps();
    const __m256 sgn = _mm256_set1_ps(-0.f);
    for (int i = 0; i < QK; i += 8) mx = _mm256_max_ps(mx, _mm256_andnot_ps(sgn, _mm256_loadu_ps(x + i)));
    float amax = hsum(_mm256_setzero_ps());
    { float t[8]; _mm256_storeu_ps(t, mx); amax = 0.f; for (int i = 0; i < 8; i++) amax = t[i] > amax ? t[i] : amax; }
    q8k* o = y + b;
    if (amax == 0.f) { memset(o, 0, sizeof *o); continue; }
    float id = 127.f / amax;
    o->d = amax / 127.f;
    const __m256 vid = _mm256_set1_ps(id);
    for (int i = 0; i < QK; i += 32) {
      __m256i a = _mm256_cvtps_epi32(_mm256_mul_ps(_mm256_loadu_ps(x + i), vid));
      __m256i b2 = _mm256_cvtps_epi32(_mm256_mul_ps(_mm256_loadu_ps(x + i + 8), vid));
      __m256i c = _mm256_cvtps_epi32(_mm256_mul_ps(_mm256_loadu_ps(x + i + 16), vid));
      __m256i d = _mm256_cvtps_epi32(_mm256_mul_ps(_mm256_loadu_ps(x + i + 24), vid));
      __m256i ab = _mm256_packs_epi32(a, b2), cd = _mm256_packs_epi32(c, d);
      __m256i q = _mm256_packs_epi16(ab, cd);
      q = _mm256_permutevar8x32_epi32(q, _mm256_setr_epi32(0, 4, 1, 5, 2, 6, 3, 7));
      _mm256_storeu_si256((__m256i*)(o->q + i), q);
    }
    for (int j = 0; j < QK / 16; j++) { int s = 0; for (int i = 0; i < 16; i++) s += o->q[16 * j + i]; o->bs[j] = (int16_t)s; }
  }
}

static inline void scale_min_k4(int j, const uint8_t* q, uint8_t* d, uint8_t* m) {
  if (j < 4) { *d = q[j] & 63; *m = q[j + 4] & 63; }
  else { *d = (q[j + 4] & 0xF) | ((q[j - 4] >> 6) << 4); *m = (q[j + 4] >> 4) | ((q[j] >> 6) << 4); }
}

// One weight row of nb blocks against nx activation rows (all n = nb*256 long): out[j] = row . x_j
static void row_q4k(const uint8_t* w, int nb, const q8k* const* xs, int nx, float* out) {
  __m256 acc[MAXR]; float cm[MAXR];
  for (int j = 0; j < nx; j++) { acc[j] = _mm256_setzero_ps(); cm[j] = 0.f; }
  const __m256i m4 = _mm256_set1_epi8(0xF);
  for (int b = 0; b < nb; b++, w += 144) {
    float d = h2f(w), dmin = h2f(w + 2);
    const uint8_t* sc = w + 4; const uint8_t* qs = w + 16;
    uint8_t s[8], m[8];
    for (int i = 0; i < 8; i++) scale_min_k4(i, sc, s + i, m + i);
    __m256i wv[8], sv[8];
    for (int c = 0; c < 4; c++) {
      __m256i q = _mm256_loadu_si256((const __m256i*)(qs + 32 * c));
      wv[2 * c] = _mm256_and_si256(q, m4); wv[2 * c + 1] = _mm256_and_si256(_mm256_srli_epi16(q, 4), m4);
      sv[2 * c] = _mm256_set1_epi16(s[2 * c]); sv[2 * c + 1] = _mm256_set1_epi16(s[2 * c + 1]);
    }
    for (int j = 0; j < nx; j++) {
      const q8k* x = xs[j] + b;
      __m256i is = _mm256_setzero_si256();
      for (int c = 0; c < 8; c++)
        is = _mm256_add_epi32(is, _mm256_madd_epi16(_mm256_maddubs_epi16(wv[c], _mm256_loadu_si256((const __m256i*)(x->q + 32 * c))), sv[c]));
      acc[j] = _mm256_fmadd_ps(_mm256_cvtepi32_ps(is), _mm256_set1_ps(x->d * d), acc[j]);
      int mins = 0;
      for (int c = 0; c < 8; c++) mins += m[c] * (x->bs[2 * c] + x->bs[2 * c + 1]);
      cm[j] += x->d * dmin * (float)mins;
    }
  }
  for (int j = 0; j < nx; j++) out[j] = hsum(acc[j]) - cm[j];
}

static void row_q5k(const uint8_t* w, int nb, const q8k* const* xs, int nx, float* out) {
  __m256 acc[MAXR]; float cm[MAXR];
  for (int j = 0; j < nx; j++) { acc[j] = _mm256_setzero_ps(); cm[j] = 0.f; }
  const __m256i m4 = _mm256_set1_epi8(0xF), one = _mm256_set1_epi8(1);
  for (int b = 0; b < nb; b++, w += 176) {
    float d = h2f(w), dmin = h2f(w + 2);
    const uint8_t* sc = w + 4; const uint8_t* qh = w + 16; const uint8_t* qs = w + 48;
    uint8_t s[8], m[8];
    for (int i = 0; i < 8; i++) scale_min_k4(i, sc, s + i, m + i);
    __m256i wv[8], sv[8];
    __m256i h = _mm256_loadu_si256((const __m256i*)qh);
    for (int c = 0; c < 4; c++) {
      __m256i q = _mm256_loadu_si256((const __m256i*)(qs + 32 * c));
      __m256i h0 = _mm256_and_si256(_mm256_srl_epi16(h, _mm_cvtsi32_si128(2 * c)), one);
      __m256i h1 = _mm256_and_si256(_mm256_srl_epi16(h, _mm_cvtsi32_si128(2 * c + 1)), one);
      wv[2 * c] = _mm256_or_si256(_mm256_and_si256(q, m4), _mm256_slli_epi16(h0, 4));
      wv[2 * c + 1] = _mm256_or_si256(_mm256_and_si256(_mm256_srli_epi16(q, 4), m4), _mm256_slli_epi16(h1, 4));
      sv[2 * c] = _mm256_set1_epi16(s[2 * c]); sv[2 * c + 1] = _mm256_set1_epi16(s[2 * c + 1]);
    }
    for (int j = 0; j < nx; j++) {
      const q8k* x = xs[j] + b;
      __m256i is = _mm256_setzero_si256();
      for (int c = 0; c < 8; c++)
        is = _mm256_add_epi32(is, _mm256_madd_epi16(_mm256_maddubs_epi16(wv[c], _mm256_loadu_si256((const __m256i*)(x->q + 32 * c))), sv[c]));
      acc[j] = _mm256_fmadd_ps(_mm256_cvtepi32_ps(is), _mm256_set1_ps(x->d * d), acc[j]);
      int mins = 0;
      for (int c = 0; c < 8; c++) mins += m[c] * (x->bs[2 * c] + x->bs[2 * c + 1]);
      cm[j] += x->d * dmin * (float)mins;
    }
  }
  for (int j = 0; j < nx; j++) out[j] = hsum(acc[j]) - cm[j];
}

static void row_q6k(const uint8_t* w, int nb, const q8k* const* xs, int nx, float* out) {
  __m256 acc[MAXR];
  for (int j = 0; j < nx; j++) acc[j] = _mm256_setzero_ps();
  const __m256i m4 = _mm256_set1_epi8(0xF), m2 = _mm256_set1_epi8(3);
  for (int b = 0; b < nb; b++, w += 210) {
    const uint8_t* ql = w; const uint8_t* qh = w + 128; const int8_t* sc = (const int8_t*)(w + 192);
    float d = h2f(w + 208);
    __m256i wv[8], sv[8];
    for (int n = 0; n < 2; n++) {
      __m256i A = _mm256_loadu_si256((const __m256i*)(ql + 64 * n)), Bq = _mm256_loadu_si256((const __m256i*)(ql + 64 * n + 32));
      __m256i H = _mm256_loadu_si256((const __m256i*)(qh + 32 * n));
      wv[4 * n + 0] = _mm256_or_si256(_mm256_and_si256(A, m4), _mm256_slli_epi16(_mm256_and_si256(H, m2), 4));
      wv[4 * n + 1] = _mm256_or_si256(_mm256_and_si256(Bq, m4), _mm256_slli_epi16(_mm256_and_si256(_mm256_srli_epi16(H, 2), m2), 4));
      wv[4 * n + 2] = _mm256_or_si256(_mm256_and_si256(_mm256_srli_epi16(A, 4), m4), _mm256_slli_epi16(_mm256_and_si256(_mm256_srli_epi16(H, 4), m2), 4));
      wv[4 * n + 3] = _mm256_or_si256(_mm256_and_si256(_mm256_srli_epi16(Bq, 4), m4), _mm256_slli_epi16(_mm256_and_si256(_mm256_srli_epi16(H, 6), m2), 4));
      for (int c = 0; c < 4; c++)
        sv[4 * n + c] = _mm256_set_m128i(_mm_set1_epi16(sc[8 * n + 2 * c + 1]), _mm_set1_epi16(sc[8 * n + 2 * c]));
    }
    for (int j = 0; j < nx; j++) {
      const q8k* x = xs[j] + b;
      __m256i is = _mm256_setzero_si256();
      for (int c = 0; c < 8; c++)
        is = _mm256_add_epi32(is, _mm256_madd_epi16(_mm256_maddubs_epi16(wv[c], _mm256_loadu_si256((const __m256i*)(x->q + 32 * c))), sv[c]));
      int off = 0;
      for (int g = 0; g < 16; g++) off += sc[g] * x->bs[g];
      is = _mm256_sub_epi32(is, _mm256_setr_epi32(32 * off, 0, 0, 0, 0, 0, 0, 0));
      acc[j] = _mm256_fmadd_ps(_mm256_cvtepi32_ps(is), _mm256_set1_ps(x->d * d), acc[j]);
    }
  }
  for (int j = 0; j < nx; j++) out[j] = hsum(acc[j]);
}

static void row_q80(const uint8_t* w, int nb, const q8k* const* xs, int nx, float* out) {
  __m256 acc[MAXR];
  for (int j = 0; j < nx; j++) acc[j] = _mm256_setzero_ps();
  const __m256i ones = _mm256_set1_epi16(1);
  for (int c = 0; c < nb * 8; c++, w += 34) {
    float dw = h2f(w);
    __m256i q = _mm256_loadu_si256((const __m256i*)(w + 2));
    __m256i aq = _mm256_abs_epi8(q);
    for (int j = 0; j < nx; j++) {
      const q8k* x = xs[j] + (c >> 3);
      __m256i xv = _mm256_loadu_si256((const __m256i*)(x->q + 32 * (c & 7)));
      __m256i p = _mm256_madd_epi16(_mm256_maddubs_epi16(aq, _mm256_sign_epi8(xv, q)), ones);
      acc[j] = _mm256_fmadd_ps(_mm256_cvtepi32_ps(p), _mm256_set1_ps(dw * x->d), acc[j]);
    }
  }
  for (int j = 0; j < nx; j++) out[j] = hsum(acc[j]);
}

// IQ4_XS: 256 values = 8 sub-blocks of 32, 4-bit indices into a non-linear int8 table, 6-bit scale per sub-block
static void row_iq4xs(const uint8_t* w, int nb, const q8k* const* xs, int nx, float* out) {
  __m256 acc[MAXR];
  for (int j = 0; j < nx; j++) acc[j] = _mm256_setzero_ps();
  const __m256i lut = _mm256_setr_epi8(-127, -104, -83, -65, -49, -35, -22, -10, 1, 13, 25, 38, 53, 69, 89, 113,
                                       -127, -104, -83, -65, -49, -35, -22, -10, 1, 13, 25, 38, 53, 69, 89, 113);
  const __m128i m4 = _mm_set1_epi8(0xF);
  for (int b = 0; b < nb; b++, w += 136) {
    float d = h2f(w);
    unsigned sh = (unsigned)w[2] | ((unsigned)w[3] << 8);
    const uint8_t* sl = w + 4; const uint8_t* qs = w + 8;
    __m256i wv[8], sv[8];
    for (int ib = 0; ib < 8; ib++) {
      __m128i q = _mm_loadu_si128((const __m128i*)(qs + 16 * ib));
      __m256i idx = _mm256_set_m128i(_mm_and_si128(_mm_srli_epi16(q, 4), m4), _mm_and_si128(q, m4));
      wv[ib] = _mm256_shuffle_epi8(lut, idx);
      int ls = ((sl[ib / 2] >> (4 * (ib & 1))) & 0xF) | (((sh >> (2 * ib)) & 3) << 4);
      sv[ib] = _mm256_set1_epi16((short)(ls - 32));
    }
    for (int j = 0; j < nx; j++) {
      const q8k* x = xs[j] + b;
      __m256i is = _mm256_setzero_si256();
      for (int c = 0; c < 8; c++) {
        __m256i xv = _mm256_loadu_si256((const __m256i*)(x->q + 32 * c));
        __m256i p = _mm256_maddubs_epi16(_mm256_abs_epi8(wv[c]), _mm256_sign_epi8(xv, wv[c]));
        is = _mm256_add_epi32(is, _mm256_madd_epi16(p, sv[c]));
      }
      acc[j] = _mm256_fmadd_ps(_mm256_cvtepi32_ps(is), _mm256_set1_ps(x->d * d), acc[j]);
    }
  }
  for (int j = 0; j < nx; j++) out[j] = hsum(acc[j]);
}

typedef void (*row_fn)(const uint8_t*, int, const q8k* const*, int, float*);
static row_fn rowfn(int t) {
  switch (t) { case 12: return row_q4k; case 13: return row_q5k; case 14: return row_q6k; case 8: return row_q80; case 23: return row_iq4xs; default: return 0; }
}
API int cm_type_ok(int t) { return rowfn(t) != 0; }

// ------------------------------------------------------------------------------------------- thread pool
// Items are claimed dynamically from one ticket = (run << 32 | next item): whichever threads are awake share the
// run, so a worker the OS parked on a busy core (the CUDA and Python threads spin too) never holds a layer up.
// A claim is a compare-and-swap on the whole ticket, so a late worker can never take an item of a newer run by
// mistake. Workers spin between layers (work arrives every few hundred microseconds) and sleep after long idle.
typedef void (*task_fn)(void* ctx, int i);
#define MAXT 128
static struct {
  int nt;                                   // threads including the caller
  _Atomic unsigned long long ticket;
  _Atomic int done;
  struct { task_fn fn; void* ctx; int n; } job[2];   // by run parity: run g+1 is written while g's stragglers look
  _Atomic int sleeping;
#ifdef _WIN32
  HANDLE sem;
#else
  sem_t sem;
#endif
} P;

static int lowpri = 0;   // daily-use mode: workers below normal priority, short spin before sleeping
API void cm_set_lowpri(int on) { lowpri = on; }

static int work(void) {
  int ran = 0;
  for (;;) {
    unsigned long long t = atomic_load_explicit(&P.ticket, memory_order_acquire);
    unsigned g = (unsigned)(t >> 32), i = (unsigned)t;
    task_fn fn = P.job[g & 1].fn; void* ctx = P.job[g & 1].ctx; int n = P.job[g & 1].n;
    if ((int)i >= n) return ran;
    if (!atomic_compare_exchange_weak_explicit(&P.ticket, &t, t + 1, memory_order_acq_rel, memory_order_acquire)) continue;
    fn(ctx, (int)i);   // the claim succeeded on this run's ticket, so fn/ctx/n were this run's (written before publish)
    atomic_fetch_add_explicit(&P.done, 1, memory_order_release);
    ran++;
  }
}

#ifdef _WIN32
static DWORD WINAPI worker(LPVOID arg)
#else
static void* worker(void* arg)
#endif
{
  (void)arg;
  long idle = 0;
  if (lowpri) {
#ifdef _WIN32
    SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
#else
    (void)nice(5);
#endif
  }
  for (;;) {
    if (work()) { idle = 0; continue; }
    _mm_pause();
    if (++idle > (lowpri ? (1L << 15) : (1L << 21))) {
      atomic_fetch_add(&P.sleeping, 1);
      unsigned long long t = atomic_load(&P.ticket);
      if ((int)(unsigned)t >= P.job[(t >> 32) & 1].n) {
#ifdef _WIN32
        WaitForSingleObject(P.sem, 50);
#else
        struct timespec ts; clock_gettime(CLOCK_REALTIME, &ts); ts.tv_nsec += 50000000; if (ts.tv_nsec >= 1000000000) { ts.tv_sec++; ts.tv_nsec -= 1000000000; }
        sem_timedwait(&P.sem, &ts);
#endif
      }
      atomic_fetch_sub(&P.sleeping, 1);
      idle = 0;
    }
  }
  return 0;
}

static void pool_run(task_fn fn, void* ctx, int n) {
  if (P.nt <= 1 || n <= 1) { for (int i = 0; i < n; i++) fn(ctx, i); return; }
  unsigned g = (unsigned)(atomic_load(&P.ticket) >> 32) + 1;
  P.job[g & 1].fn = fn; P.job[g & 1].ctx = ctx; P.job[g & 1].n = n;
  atomic_store_explicit(&P.done, 0, memory_order_relaxed);
  atomic_store_explicit(&P.ticket, (unsigned long long)g << 32, memory_order_release);
  for (int s = atomic_load(&P.sleeping); s > 0; s--) {
#ifdef _WIN32
    ReleaseSemaphore(P.sem, 1, 0);
#else
    sem_post(&P.sem);
#endif
  }
  work();
  while (atomic_load_explicit(&P.done, memory_order_acquire) < n) _mm_pause();
}

API int cm_init(int threads) {
  if (P.nt) return P.nt;
  if (threads < 1) threads = 1;
  if (threads > MAXT) threads = MAXT;
  P.nt = threads;
#ifdef _WIN32
  P.sem = CreateSemaphoreA(0, 0, MAXT * 64, 0);
  for (int t = 1; t < threads; t++) CloseHandle(CreateThread(0, 0, worker, (LPVOID)(intptr_t)t, 0, 0));
#else
  sem_init(&P.sem, 0, 0);
  for (int t = 1; t < threads; t++) { pthread_t th; pthread_create(&th, 0, worker, (void*)(intptr_t)t); pthread_detach(th); }
#endif
  return P.nt;
}

// ------------------------------------------------------------------------------------------- expert jobs
// One job per (layer, rows) captured in the graph. Buffers are written by the GPU just before the host node:
// x = the normed hidden rows (R x ne), cid/cw = for row r, slot t: expert id (-1 = on the GPU) and its weight.
typedef struct {
  const uint8_t *g, *u, *dn;    // host address of expert 0 of each tensor
  uint64_t gsz, usz, dsz;       // bytes per expert
  uint64_t rbg, rbu, rbd;       // bytes per row
  int tg, tu, td, ne, ff, k, R, pad;
  const float* x; const int* cid; const float* cw; float* out;
} cm_job;

static struct {                 // scratch (one job runs at a time: host nodes on one stream run in order)
  q8k* xq; q8k* aq; float* a; size_t cap_x, cap_a;
  int nu, ue[MAXP], un[MAXP], urow[MAXP][MAXR], upair[MAXP][MAXR];
  float pw[MAXP];
  const cm_job* J;
  _Atomic long long calls, pairs, ns;
} S;

#define CH 8   // rows per item

static void t_quant_x(void* c, int r) { const cm_job* J = S.J; quant_row(J->x + (size_t)r * J->ne, J->ne, S.xq + (size_t)r * (J->ne / QK)); }

static void t_gu(void* c, int i) {
  const cm_job* J = S.J;
  int nch = (J->ff + CH - 1) / CH, u = i / nch, r0 = (i % nch) * CH, r1 = r0 + CH < J->ff ? r0 + CH : J->ff;
  int e = S.ue[u], n = S.un[u], nbx = J->ne / QK;
  const q8k* xs[MAXR];
  for (int j = 0; j < n; j++) xs[j] = S.xq + (size_t)S.urow[u][j] * nbx;
  row_fn fg = rowfn(J->tg), fu = rowfn(J->tu);
  const uint8_t* G = J->g + (size_t)e * J->gsz; const uint8_t* U = J->u + (size_t)e * J->usz;
  float gv[MAXR], uv[MAXR];
  for (int r = r0; r < r1; r++) {
    fg(G + (size_t)r * J->rbg, nbx, xs, n, gv);
    fu(U + (size_t)r * J->rbu, nbx, xs, n, uv);
    for (int j = 0; j < n; j++) { float g = gv[j]; S.a[(size_t)S.upair[u][j] * J->ff + r] = g / (1.f + expf(-g)) * uv[j]; }
  }
}

static void t_quant_a(void* c, int p) { const cm_job* J = S.J; quant_row(S.a + (size_t)p * J->ff, J->ff, S.aq + (size_t)p * (J->ff / QK)); }

static void t_down(void* c, int i) {
  const cm_job* J = S.J;
  int r0 = i * CH, r1 = r0 + CH < J->ne ? r0 + CH : J->ne, nba = J->ff / QK;
  row_fn fd = rowfn(J->td);
  for (int r = r0; r < r1; r++) for (int b = 0; b < J->R; b++) J->out[(size_t)b * J->ne + r] = 0.f;
  for (int u = 0; u < S.nu; u++) {
    int e = S.ue[u], n = S.un[u];
    const q8k* xs[MAXR];
    for (int j = 0; j < n; j++) xs[j] = S.aq + (size_t)S.upair[u][j] * nba;
    const uint8_t* D = J->dn + (size_t)e * J->dsz;
    float v[MAXR];
    for (int r = r0; r < r1; r++) {
      fd(D + (size_t)r * J->rbd, nba, xs, n, v);
      for (int j = 0; j < n; j++) J->out[(size_t)S.urow[u][j] * J->ne + r] += S.pw[S.upair[u][j]] * v[j];
    }
  }
}

static long long now_ns(void) {
#ifdef _WIN32
  static LARGE_INTEGER f; LARGE_INTEGER c; if (!f.QuadPart) QueryPerformanceFrequency(&f); QueryPerformanceCounter(&c);
  return (long long)((double)c.QuadPart * 1e9 / (double)f.QuadPart);
#else
  struct timespec ts; clock_gettime(CLOCK_MONOTONIC, &ts); return ts.tv_sec * 1000000000LL + ts.tv_nsec;
#endif
}

static int ensure(size_t nx, size_t na) {
  if (nx > S.cap_x) { free(S.xq); S.xq = (q8k*)malloc(nx * sizeof(q8k)); S.cap_x = S.xq ? nx : 0; }
  if (na > S.cap_a) {
    free(S.aq); free(S.a);
    S.aq = (q8k*)malloc((na / QK + 1) * sizeof(q8k)); S.a = (float*)malloc(na * sizeof(float));
    S.cap_a = (S.aq && S.a) ? na : 0;
  }
  return S.cap_x >= nx && S.cap_a >= na;
}

// NVMe tier: expert pages may not be in RAM yet; one prefetch call turns hundreds of 4 KB page faults into big reads
static void prefetch(const cm_job* J) {
#ifdef _WIN32
  typedef struct { PVOID VirtualAddress; SIZE_T NumberOfBytes; } RANGE;   // WIN32_MEMORY_RANGE_ENTRY (Windows 8+)
  typedef BOOL (WINAPI *PF)(HANDLE, ULONG_PTR, RANGE*, ULONG);
  static PF pf = 0; static int looked = 0;
  if (!looked) { looked = 1; pf = (PF)(void*)GetProcAddress(GetModuleHandleA("kernel32.dll"), "PrefetchVirtualMemory"); }
  if (!pf) return;
  static RANGE r[3 * MAXP];
  int n = 0;
  for (int u = 0; u < S.nu; u++) {
    size_t e = (size_t)S.ue[u];
    r[n].VirtualAddress = (PVOID)(J->g + e * J->gsz); r[n++].NumberOfBytes = J->gsz;
    r[n].VirtualAddress = (PVOID)(J->u + e * J->usz); r[n++].NumberOfBytes = J->usz;
    r[n].VirtualAddress = (PVOID)(J->dn + e * J->dsz); r[n++].NumberOfBytes = J->dsz;
  }
  pf(GetCurrentProcess(), (ULONG_PTR)n, r, 0);
#else
  uintptr_t pg = (uintptr_t)sysconf(_SC_PAGESIZE);
  for (int u = 0; u < S.nu; u++) {
    size_t e = (size_t)S.ue[u];
    const uint8_t* p[3] = { J->g + e * J->gsz, J->u + e * J->usz, J->dn + e * J->dsz };
    size_t len[3] = { J->gsz, J->usz, J->dsz };
    for (int i = 0; i < 3; i++) { uintptr_t a = (uintptr_t)p[i] & ~(pg - 1); madvise((void*)a, len[i] + ((uintptr_t)p[i] - a), MADV_WILLNEED); }
  }
#endif
}

API int cm_run(const cm_job* J) {
  long long t0 = now_ns();
  int R = J->R, k = J->k, np = 0;
  if (!rowfn(J->tg) || !rowfn(J->tu) || !rowfn(J->td) || R < 1 || R > MAXR || k > MAXK) return -3;
  S.J = J; S.nu = 0;
  // unique experts across rows (a verify window often routes rows to the same experts: read them once)
  for (int r = 0; r < R; r++)
    for (int t = 0; t < k; t++) {
      int e = J->cid[r * MAXK + t];
      if (e < 0 || e >= (J->pad >> 8)) continue;   // pad = flags | n_exp << 8: never read outside the tensor
      int u = 0;
      while (u < S.nu && S.ue[u] != e) u++;
      if (u == S.nu) { S.ue[u] = e; S.un[u] = 0; S.nu++; }
      S.urow[u][S.un[u]] = r; S.upair[u][S.un[u]] = np; S.un[u]++;
      S.pw[np++] = J->cw[r * MAXK + t];
    }
  if (!np) { memset(J->out, 0, sizeof(float) * (size_t)R * J->ne); return 0; }
  if (J->pad & 1) prefetch(J);   // NVMe tier: ask the OS for each expert in one large read
  if (!ensure((size_t)R * (J->ne / QK), (size_t)np * J->ff)) return -1;
  pool_run(t_quant_x, 0, R);
  pool_run(t_gu, 0, S.nu * ((J->ff + CH - 1) / CH));
  pool_run(t_quant_a, 0, np);
  pool_run(t_down, 0, (J->ne + CH - 1) / CH);
  atomic_fetch_add(&S.calls, 1); atomic_fetch_add(&S.pairs, np); atomic_fetch_add(&S.ns, now_ns() - t0);
  return np;
}

#ifdef _WIN32
API void __stdcall cm_hostfn(void* job) { cm_run((const cm_job*)job); }
#else
API void cm_hostfn(void* job) { cm_run((const cm_job*)job); }
#endif

// ------------------------------------------------------------------------------------------- dense matmuls
// y[j*ys + r] = W[r] . x_j for R rows of activations (the CPU engine's attention, shared expert and output head:
// engine/duet/cpu_engine.py). Weight rows of any kernel type, read once for all R rows, split over the pool.
static struct { const uint8_t* W; uint64_t rb; int rows, n, R, t, ys; const float* x; float* y; q8k* xq; size_t cap; } M;
#define MCH 16
static void t_mv_quant(void* c, int r) { quant_row(M.x + (size_t)r * M.n, M.n, M.xq + (size_t)r * (M.n / QK)); }
static void t_mv(void* c, int i) {
  int r0 = i * MCH, r1 = r0 + MCH < M.rows ? r0 + MCH : M.rows, nb = M.n / QK;
  const q8k* xs[MAXR];
  for (int j = 0; j < M.R; j++) xs[j] = M.xq + (size_t)j * nb;
  row_fn f = rowfn(M.t);
  float o[MAXR];
  for (int r = r0; r < r1; r++) {
    f(M.W + (size_t)r * M.rb, nb, xs, M.R, o);
    for (int j = 0; j < M.R; j++) M.y[(size_t)j * M.ys + r] = o[j];
  }
}
API int cm_matvec(int t, const uint8_t* W, uint64_t rb, int rows, int n, const float* x, int R, float* y, int ys) {
  if (!rowfn(t) || n % QK || R < 1 || R > MAXR || rows < 1) return -3;
  size_t need = (size_t)R * (n / QK);
  if (need > M.cap) { free(M.xq); M.xq = (q8k*)malloc(need * sizeof(q8k)); if (!M.xq) { M.cap = 0; return -1; } M.cap = need; }
  M.W = W; M.rb = rb; M.rows = rows; M.n = n; M.R = R; M.t = t; M.x = x; M.y = y; M.ys = ys;
  pool_run(t_mv_quant, 0, R);
  pool_run(t_mv, 0, (rows + MCH - 1) / MCH);
  return 0;
}

API void cm_stats(long long* out) { out[0] = S.calls; out[1] = S.pairs; out[2] = S.ns; out[3] = P.nt; }
API void cm_stats_reset(void) { S.calls = 0; S.pairs = 0; S.ns = 0; }

// test hook: one weight row of any type against one float vector (dequantized-reference checks)
API float cm_rowdot(int t, const uint8_t* w, const float* x, int n) {
  q8k* xq = (q8k*)malloc((n / QK) * sizeof(q8k));
  quant_row(x, n, xq);
  const q8k* xs[1] = { xq };
  float o = 0.f;
  rowfn(t)(w, n / QK, xs, 1, &o);
  free(xq);
  return o;
}
