// Duet Core 2 kernels (device code only). Built at run time by NVRTC (engine/duet/cu.py): no nvcc, no Visual Studio.
// Host: engine/duet/dcore.py. Quant formats are GGUF blocks read in place.
// Own fp16/bf16 conversions (PTX cvt): no CUDA headers needed, so any NVRTC version builds this file.
struct dh16 { unsigned short x; };
struct dbf16 { unsigned short x; };
__device__ __forceinline__ float dh2f(dh16 h) { float f; asm("cvt.f32.f16 %0, %1;" : "=f"(f) : "h"(h.x)); return f; }
__device__ __forceinline__ dh16 df2h(float f) { dh16 h; asm("cvt.rn.f16.f32 %0, %1;" : "=h"(h.x) : "f"(f)); return h; }
__device__ __forceinline__ float dbf2f(dbf16 b) { return __int_as_float(((int)b.x) << 16); }
typedef unsigned char u8;
typedef signed char int8_t;
typedef unsigned short uint16_t;
typedef unsigned int uint32_t;
typedef long long i64;
// size_t comes from NVRTC itself (unsigned long long on Windows, unsigned long on Linux)
#define INFINITY __int_as_float(0x7f800000)
enum { T_F32 = 0, T_F16 = 1, T_Q8_0 = 8, T_Q4_K = 12, T_Q5_K = 13, T_Q6_K = 14, T_BF16 = 30 };
// ------------------------------------------------------------------------------------------------ device
__device__ __forceinline__ float h2f(const u8* p) { return dh2f(*reinterpret_cast<const dh16*>(p)); }
__device__ __forceinline__ float warp_sum(float v) { for (int o = 16; o; o >>= 1) v += __shfl_xor_sync(0xffffffff, v, o); return v; }
__device__ __forceinline__ float warp_max(float v) { for (int o = 16; o; o >>= 1) v = fmaxf(v, __shfl_xor_sync(0xffffffff, v, o)); return v; }
__device__ float block_sum(float v) {
  __shared__ float sh[32];
  __syncthreads();
  v = warp_sum(v);
  int lane = threadIdx.x & 31, w = threadIdx.x >> 5, nw = (blockDim.x + 31) >> 5;
  if (!lane) sh[w] = v;
  __syncthreads();
  v = threadIdx.x < nw ? sh[threadIdx.x] : 0.f;
  if (!w) v = warp_sum(v);
  if (!threadIdx.x) sh[0] = v;
  __syncthreads();
  return sh[0];
}
__device__ float block_max(float v) {
  __shared__ float sh[32];
  __syncthreads();
  v = warp_max(v);
  int lane = threadIdx.x & 31, w = threadIdx.x >> 5, nw = (blockDim.x + 31) >> 5;
  if (!lane) sh[w] = v;
  __syncthreads();
  v = threadIdx.x < nw ? sh[threadIdx.x] : -INFINITY;
  if (!w) v = warp_max(v);
  if (!threadIdx.x) sh[0] = v;
  __syncthreads();
  return sh[0];
}
__device__ __forceinline__ void get_sm(int j, const u8* q, float& d, float& m) {
  if (j < 4) { d = q[j] & 63; m = q[j + 4] & 63; }
  else { d = (q[j + 4] & 0xF) | ((q[j - 4] >> 6) << 4); m = (q[j + 4] >> 4) | ((q[j] >> 6) << 4); }
}
// A lane's 8 values of one 256-element K-quant block, and where they go.
template <int T> __device__ __forceinline__ int kidx(int lane, int i) {
  if (T == T_Q6_K) return 128 * (i >> 2) + 32 * (i & 3) + lane;
  return 64 * (i >> 1) + 32 * (i & 1) + lane;
}
template <int T> __device__ __forceinline__ void kvals(const u8* B, int lane, float* v) {
  if (T == T_Q4_K || T == T_Q5_K) {
    float d = h2f(B), dm = h2f(B + 2);
    const u8* sc = B + 4;
    const u8* qs = B + (T == T_Q4_K ? 16 : 48);
    u8 hb = T == T_Q5_K ? B[16 + lane] : 0;
#pragma unroll
    for (int j = 0; j < 4; j++) {
      float s1, m1, s2, m2;
      get_sm(2 * j, sc, s1, m1); get_sm(2 * j + 1, sc, s2, m2);
      u8 q = qs[32 * j + lane];
      float lo = q & 0xF, hi = q >> 4;
      if (T == T_Q5_K) { lo += ((hb >> (2 * j)) & 1) * 16.f; hi += ((hb >> (2 * j + 1)) & 1) * 16.f; }
      v[2 * j] = d * s1 * lo - dm * m1;
      v[2 * j + 1] = d * s2 * hi - dm * m2;
    }
  } else {  // Q6_K
    const int8_t* sc = reinterpret_cast<const int8_t*>(B + 192);
    float d = h2f(B + 208);
    int is = lane / 16;
#pragma unroll
    for (int h = 0; h < 2; h++) {
      const u8* L = B + 64 * h;
      u8 hh = B[128 + 32 * h + lane];
      const int8_t* S = sc + 8 * h;
      v[4 * h + 0] = d * S[is] * (float)((int)((L[lane] & 0xF) | ((hh & 3) << 4)) - 32);
      v[4 * h + 1] = d * S[is + 2] * (float)((int)((L[lane + 32] & 0xF) | (((hh >> 2) & 3) << 4)) - 32);
      v[4 * h + 2] = d * S[is + 4] * (float)((int)((L[lane] >> 4) | (((hh >> 4) & 3) << 4)) - 32);
      v[4 * h + 3] = d * S[is + 6] * (float)((int)((L[lane + 32] >> 4) | (((hh >> 6) & 3) << 4)) - 32);
    }
  }
}
template <int T> struct BS { static const int v = T == T_Q4_K ? 144 : T == T_Q5_K ? 176 : 210; };

template <int T> __device__ float dot_row(const u8* row, const float* x, int n, int lane) {
  float acc = 0.f;
  if constexpr (T == T_F32) { const float* w = (const float*)row; for (int i = lane; i < n; i += 32) acc += w[i] * x[i]; }
  else if constexpr (T == T_F16) { const dh16* w = (const dh16*)row; for (int i = lane; i < n; i += 32) acc += dh2f(w[i]) * x[i]; }
  else if constexpr (T == T_BF16) { const dbf16* w = (const dbf16*)row; for (int i = lane; i < n; i += 32) acc += dbf2f(w[i]) * x[i]; }
  else if constexpr (T == T_Q8_0) {
    int nb = n / 32;
    for (int b = 0; b < nb; b++) {  // a warp per block: lane = element
      const u8* B = row + (size_t)b * 34;
      acc += h2f(B) * (float)reinterpret_cast<const int8_t*>(B + 2)[lane] * x[b * 32 + lane];
    }
  } else {
    int nb = n / 256;
    for (int b = 0; b < nb; b++) {
      float v[8];
      kvals<T>(row + (size_t)b * BS<T>::v, lane, v);
      const float* xb = x + b * 256;
#pragma unroll
      for (int i = 0; i < 8; i++) acc += v[i] * xb[kidx<T>(lane, i)];
    }
  }
  return acc;
}

// y[r] = W[r] . x  (a warp per row, x staged in shared memory)
template <int T> __global__ void k_mv(const u8* W, size_t rb, const float* x, float* y, int n, int rows) {
  extern __shared__ float xs[];
  for (int i = threadIdx.x; i < n; i += blockDim.x) xs[i] = x[i];
  __syncthreads();
  int r = blockIdx.x * (blockDim.x >> 5) + (threadIdx.x >> 5), lane = threadIdx.x & 31;
  if (r >= rows) return;
  float a = warp_sum(dot_row<T>(W + (size_t)r * rb, xs, n, lane));
  if (!lane) y[r] = a;
}
// Y[b][r] = W[r] . X[b] for b < B (B <= 16): every weight row is read once for the whole batch.
template <int T> __global__ void k_mvb(const u8* W, size_t rb, const float* X, int xs, float* Y, int ys, int n, int rows, int B) {
  int r = blockIdx.x * (blockDim.x >> 5) + (threadIdx.x >> 5), lane = threadIdx.x & 31;
  if (r >= rows) return;
  const u8* row = W + (size_t)r * rb;
  float acc[16];
#pragma unroll
  for (int b = 0; b < 16; b++) acc[b] = 0.f;
  if constexpr (T == T_F32 || T == T_F16 || T == T_BF16) {
    for (int i = lane; i < n; i += 32) {
      float w = T == T_F32 ? ((const float*)row)[i] : T == T_F16 ? dh2f(((const dh16*)row)[i]) : dbf2f(((const dbf16*)row)[i]);
#pragma unroll
      for (int b = 0; b < 16; b++) if (b < B) acc[b] += w * X[(size_t)b * xs + i];
    }
  } else if constexpr (T == T_Q8_0) {
    for (int k = 0; k < n / 32; k++) {
      const u8* Bk = row + (size_t)k * 34;
      float w = h2f(Bk) * (float)reinterpret_cast<const int8_t*>(Bk + 2)[lane];
      int i = k * 32 + lane;
#pragma unroll
      for (int b = 0; b < 16; b++) if (b < B) acc[b] += w * X[(size_t)b * xs + i];
    }
  } else {
    for (int k = 0; k < n / 256; k++) {
      float v[8];
      kvals<T>(row + (size_t)k * BS<T>::v, lane, v);
#pragma unroll
      for (int i = 0; i < 8; i++) {
        int idx = k * 256 + kidx<T>(lane, i);
#pragma unroll
        for (int b = 0; b < 16; b++) if (b < B) acc[b] += v[i] * X[(size_t)b * xs + idx];
      }
    }
  }
#pragma unroll
  for (int b = 0; b < 16; b++) if (b < B) { float a = warp_sum(acc[b]); if (!lane) Y[(size_t)b * ys + r] = a; }
}
struct Pair { const u8* p; int tok; float w; };
// GPU-side expert routing: each chosen expert points at its VRAM slot or, on a miss, straight at the pinned
// host copy (read over PCIe). No host round trip per layer; misses are logged for promotion after the token.
__global__ void k_route(const int* eid, int l, const int* slot_of, const u8* pool, size_t sb, size_t gsz, size_t usz,
                        const u8* const* hptr, int n_exp, int k, const u8** G, const u8** U, const u8** D, int* mlog, int* mcount, int mcap) {
  int t = threadIdx.x;
  if (t >= k) return;
  int key = l * n_exp + eid[t];
  int s = slot_of[key];
  if (s >= 0) { const u8* p = pool + (size_t)s * sb; G[t] = p; U[t] = p + gsz; D[t] = p + gsz + usz; }
  else {
    G[t] = hptr[3 * (size_t)key]; U[t] = hptr[3 * (size_t)key + 1]; D[t] = hptr[3 * (size_t)key + 2];
    int i = atomicAdd(mcount, 1);
    if (i < mcap) mlog[i] = key;
  }
}
// Batched form: every (row, expert) pair of B rows; Pair.p is the gate base (VRAM slot or mapped host gate),
// UP/DN get the matching up/down bases. Misses are logged as in k_route.
__global__ void k_route_pairs(const int* eid, const float* ew, int B, int k, int l, const int* slot_of, const u8* pool, size_t sb, size_t gsz, size_t usz,
                              const u8* const* hptr, int n_exp, Pair* P, const u8** UP, const u8** DN, int* mlog, int* mcount, int mcap) {
  int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i >= B * k) return;
  int b = i / k, t = i % k;
  int key = l * n_exp + eid[b * 16 + t];
  int s = slot_of[key];
  P[i].tok = b; P[i].w = ew[b * 16 + t];
  if (s >= 0) { const u8* p = pool + (size_t)s * sb; P[i].p = p; UP[i] = p + gsz; DN[i] = p + gsz + usz; }
  else {
    P[i].p = hptr[3 * (size_t)key]; UP[i] = hptr[3 * (size_t)key + 1]; DN[i] = hptr[3 * (size_t)key + 2];
    int j = atomicAdd(mcount, 1);
    if (j < mcap) mlog[j] = key;
  }
}
// x rows by pair token (use_tok) or pair index; weights from a device pointer array
template <int T> __global__ void k_mvpp(const Pair* P, const u8* const* Wp, size_t rb, const float* X, int xs, int use_tok, float* Y, int ys, int n, int rows) {
  extern __shared__ float xsm[];
  int k = blockIdx.y;
  const float* xk = X + (size_t)(use_tok ? P[k].tok : k) * xs;
  for (int i = threadIdx.x; i < n; i += blockDim.x) xsm[i] = xk[i];
  __syncthreads();
  int r = blockIdx.x * (blockDim.x >> 5) + (threadIdx.x >> 5), lane = threadIdx.x & 31;
  if (r >= rows) return;
  const u8* W = Wp ? Wp[k] : P[k].p;
  float a = warp_sum(dot_row<T>(W + (size_t)r * rb, xsm, n, lane));
  if (!lane) Y[(size_t)k * ys + r] = a;
}
template <int T> __global__ void k_mvx_p(const u8* const* Wp, size_t rb, const float* x, int xstride, float* y, int ystride, int n, int rows) {
  extern __shared__ float xs[];
  int k = blockIdx.y;
  const float* xk = x + (size_t)k * xstride;
  for (int i = threadIdx.x; i < n; i += blockDim.x) xs[i] = xk[i];
  __syncthreads();
  int r = blockIdx.x * (blockDim.x >> 5) + (threadIdx.x >> 5), lane = threadIdx.x & 31;
  if (r >= rows) return;
  float a = warp_sum(dot_row<T>(Wp[k] + (size_t)r * rb, xs, n, lane));
  if (!lane) y[(size_t)k * ystride + r] = a;
}
// One launch for every (token, expert) pair of a batch: blockIdx.y = pair. x is the pair's token row (use_tok)
// or the pair's own row; W is the pair's expert at byte offset `off`.
template <int T> __global__ void k_mvp(const Pair* P, size_t off, size_t rb, const float* X, int xs, int use_tok, float* Y, int ys, int n, int rows) {
  extern __shared__ float xsm[];
  int k = blockIdx.y;
  const float* xk = X + (size_t)(use_tok ? P[k].tok : k) * xs;
  for (int i = threadIdx.x; i < n; i += blockDim.x) xsm[i] = xk[i];
  __syncthreads();
  int r = blockIdx.x * (blockDim.x >> 5) + (threadIdx.x >> 5), lane = threadIdx.x & 31;
  if (r >= rows) return;
  float a = warp_sum(dot_row<T>(P[k].p + off + (size_t)r * rb, xsm, n, lane));
  if (!lane) Y[(size_t)k * ys + r] = a;
}
__global__ void k_pair_add(float* ACC, const float* O, const Pair* P, int np, int n) {
  int j = blockIdx.x * blockDim.x + threadIdx.x;
  if (j >= n) return;
  for (int k = 0; k < np; k++) ACC[(size_t)P[k].tok * n + j] += P[k].w * O[(size_t)k * n + j];
}
__global__ void k_cat2(const float* A, const float* Bm, float* Y, int n, int R) {
  int j = blockIdx.x * blockDim.x + threadIdx.x;
  if (j >= n) return;
  for (int r = 0; r < R; r++) { Y[(size_t)r * 2 * n + j] = A[(size_t)r * n + j]; Y[(size_t)r * 2 * n + n + j] = Bm[(size_t)r * n + j]; }
}
struct IdxSet { int t[16]; float w[16]; };
__global__ void k_gather(const float* X, float* G, IdxSet s, int cnt, int n) {
  int j = blockIdx.x * blockDim.x + threadIdx.x;
  if (j >= n) return;
  for (int i = 0; i < cnt; i++) G[(size_t)i * n + j] = X[(size_t)s.t[i] * n + j];
}
__global__ void k_scatter(float* ACC, const float* O, IdxSet s, int cnt, int n) {
  int j = blockIdx.x * blockDim.x + threadIdx.x;
  if (j >= n) return;
  for (int i = 0; i < cnt; i++) ACC[(size_t)s.t[i] * n + j] += s.w[i] * O[(size_t)i * n + j];
}
__global__ void k_moe_finish(float* X, const float* ACC, const float* SH, int shs, const float* SG, int n, int B) {
  int j = blockIdx.x * blockDim.x + threadIdx.x;
  if (j >= n) return;
  for (int b = 0; b < B; b++) {
    float a = ACC[(size_t)b * n + j];
    if (SH) a += SH[(size_t)b * shs + j] * (SG ? 1.f / (1.f + __expf(-SG[b])) : 1.f);
    X[(size_t)b * n + j] += a;
  }
}
struct PtrSet { const u8* p[16]; };
// The same for k experts at once (blockIdx.y = expert), each with its own weights, input and output.
template <int T> __global__ void k_mvx(PtrSet W, size_t rb, const float* x, int xstride, float* y, int ystride, int n, int rows) {
  extern __shared__ float xs[];
  int k = blockIdx.y;
  const float* xk = x + (size_t)k * xstride;
  for (int i = threadIdx.x; i < n; i += blockDim.x) xs[i] = xk[i];
  __syncthreads();
  int r = blockIdx.x * (blockDim.x >> 5) + (threadIdx.x >> 5), lane = threadIdx.x & 31;
  if (r >= rows) return;
  float a = warp_sum(dot_row<T>(W.p[k] + (size_t)r * rb, xs, n, lane));
  if (!lane) y[(size_t)k * ystride + r] = a;
}
// Token embedding with the token id read from device memory (graph replay).
template <int T> __global__ void k_row_dev(const u8* base, size_t rb, const int* dt, float* y, int n);
// One row, dequantized (token embedding).
template <int T> __global__ void k_row(const u8* row, float* y, int n);
// IQ4_NL (20: 32 values, 18 bytes) / IQ4_XS (23: 256 values, 136 bytes) row -> fp32, one warp
template <int T> __device__ __forceinline__ void iq4_row(const u8* row, float* y, int n, int lane) {
  const signed char kv[16] = {-127, -104, -83, -65, -49, -35, -22, -10, 1, 13, 25, 38, 53, 69, 89, 113};
  if constexpr (T == 20) {
    for (int i = lane; i < n; i += 32) { const u8* B = row + (size_t)(i / 32) * 18; int j = i % 32; u8 q = B[2 + (j & 15)]; y[i] = h2f(B) * (float)kv[j < 16 ? (q & 15) : (q >> 4)]; }
  } else {
    for (int i = lane; i < n; i += 32) {
      const u8* B = row + (size_t)(i / 256) * 136; int j = i % 256, ib = j / 32, k = j % 32;
      unsigned sh = (unsigned)B[2] | ((unsigned)B[3] << 8);
      int ls = ((B[4 + ib / 2] >> (4 * (ib % 2))) & 15) | (((sh >> (2 * ib)) & 3) << 4);
      u8 q = B[8 + 16 * ib + (k & 15)];
      y[i] = h2f(B) * (float)(ls - 32) * (float)kv[k < 16 ? (q & 15) : (q >> 4)];
    }
  }
}
template <int T> __global__ void k_row_dev(const u8* base, size_t rb, const int* dt, float* y, int n) {
  // same as k_row on the selected row
  const u8* row = base + (size_t)(*dt) * rb;
  int lane = threadIdx.x;
  if constexpr (T == T_F32) { for (int i = lane; i < n; i += 32) y[i] = ((const float*)row)[i]; }
  else if constexpr (T == T_F16) { for (int i = lane; i < n; i += 32) y[i] = dh2f(((const dh16*)row)[i]); }
  else if constexpr (T == T_BF16) { for (int i = lane; i < n; i += 32) y[i] = dbf2f(((const dbf16*)row)[i]); }
  else if constexpr (T == T_Q8_0) { for (int b = 0; b < n / 32; b++) { const u8* B = row + (size_t)b * 34; y[b * 32 + lane] = h2f(B) * reinterpret_cast<const int8_t*>(B + 2)[lane]; } }
  else if constexpr (T == 20 || T == 23) { iq4_row<T>(row, y, n, lane); }
  else { for (int b = 0; b < n / 256; b++) { float v[8]; kvals<T>(row + (size_t)b * BS<T>::v, lane, v); for (int i = 0; i < 8; i++) y[b * 256 + kidx<T>(lane, i)] = v[i]; } }
}
template <int T> __global__ void k_row(const u8* row, float* y, int n) {
  int lane = threadIdx.x;
  if constexpr (T == T_F32) { for (int i = lane; i < n; i += 32) y[i] = ((const float*)row)[i]; }
  else if constexpr (T == T_F16) { for (int i = lane; i < n; i += 32) y[i] = dh2f(((const dh16*)row)[i]); }
  else if constexpr (T == T_BF16) { for (int i = lane; i < n; i += 32) y[i] = dbf2f(((const dbf16*)row)[i]); }
  else if constexpr (T == T_Q8_0) { for (int b = 0; b < n / 32; b++) { const u8* B = row + (size_t)b * 34; y[b * 32 + lane] = h2f(B) * reinterpret_cast<const int8_t*>(B + 2)[lane]; } }
  else {
    for (int b = 0; b < n / 256; b++) { float v[8]; kvals<T>(row + (size_t)b * BS<T>::v, lane, v); for (int i = 0; i < 8; i++) y[b * 256 + kidx<T>(lane, i)] = v[i]; }
  }
}

__global__ void k_rms(const float* x, const float* w, float* y, int n, float eps) {
  const float* xr = x + (size_t)blockIdx.x * n;
  float* yr = y + (size_t)blockIdx.x * n;
  float s = 0.f;
  for (int i = threadIdx.x; i < n; i += blockDim.x) s += xr[i] * xr[i];
  s = block_sum(s);
  float r = rsqrtf(s / n + eps);
  for (int i = threadIdx.x; i < n; i += blockDim.x) yr[i] = xr[i] * r * (w ? w[i] : 1.f);
}
__global__ void k_rope_neox(float* x, int stride, int rd, int pos, float theta, const int* dp = nullptr) {
  if (dp) pos = *dp;
  int i = threadIdx.x;
  if (i >= rd / 2) return;
  float* v = x + (size_t)blockIdx.x * stride;
  float a = (float)pos * powf(theta, -2.f * i / rd), c = cosf(a), s = sinf(a);
  float x0 = v[i], x1 = v[i + rd / 2];
  v[i] = x0 * c - x1 * s;
  v[i + rd / 2] = x0 * s + x1 * c;
}
__global__ void k_split_qg(const float* qg, float* q, float* g, int nh, int hd) {
  int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i >= nh * hd) return;
  int h = i / hd, d = i % hd;
  q[i] = qg[h * 2 * hd + d];
  g[i] = qg[h * 2 * hd + hd + d];
}
// ---- KV cache storage. fp16 (default build) or int8 (DUET_KV8): every (position, KV head) row of hd values is
// hd int8 values then one float scale (absmax / 127), hd + 4 bytes instead of 2 * hd: half the VRAM for long chats.
#if DUET_KV8
typedef signed char kvt;
__device__ __forceinline__ const kvt* kv_row(const kvt* base, size_t row, int hd) { return base + row * (size_t)(hd + 4); }
__device__ __forceinline__ float kv_sc(const kvt* r, int hd) { return *(const float*)(r + hd); }
__device__ __forceinline__ float kv_at(const kvt* r, int i, float s) { return (float)r[i] * s; }
__device__ __forceinline__ dh16 kv_h16(const kvt* r, int i, int hd) { return df2h((float)r[i] * kv_sc(r, hd)); }
#else
typedef dh16 kvt;
__device__ __forceinline__ const kvt* kv_row(const kvt* base, size_t row, int hd) { return base + row * (size_t)hd; }
__device__ __forceinline__ float kv_sc(const kvt*, int) { return 1.f; }
__device__ __forceinline__ float kv_at(const kvt* r, int i, float) { return dh2f(r[i]); }
__device__ __forceinline__ dh16 kv_h16(const kvt* r, int i, int) { return r[i]; }
#endif
// n = values written (rows of hd for nkv heads, one or many positions) starting at position pos (or *dp)
__global__ void k_store_kv(const float* k, const float* v, kvt* kc, kvt* vc, int pos, int n, const int* dp, int hd) {
  if (dp) pos = *dp;
#if DUET_KV8
  // one warp per row: absmax, scale, round
  int gw = (blockIdx.x * blockDim.x + threadIdx.x) >> 5, lane = threadIdx.x & 31, rows = n / hd;
  if (gw >= rows) return;
  size_t row = (size_t)pos * (n / hd) + gw;
  for (int which = 0; which < 2; which++) {
    const float* x = (which ? v : k) + (size_t)gw * hd;
    signed char* o = (which ? vc : kc) + row * (size_t)(hd + 4);
    float m = 0.f;
    for (int i = lane; i < hd; i += 32) m = fmaxf(m, fabsf(x[i]));
    m = warp_max(m);
    float s = m > 0.f ? m / 127.f : 1.f, inv = 1.f / s;
    for (int i = lane; i < hd; i += 32) o[i] = (signed char)__float2int_rn(fminf(fmaxf(x[i] * inv, -127.f), 127.f));
    if (!lane) *(float*)(o + hd) = s;
  }
#else
  int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i >= n) return;
  kc[(size_t)pos * n + i] = df2h(k[i]);
  vc[(size_t)pos * n + i] = df2h(v[i]);
#endif
}
// Decode attention: one block per query head; scores in global scratch.
__global__ void k_attn(const float* q, const kvt* kc, const kvt* vc, float* out, float* sc, int npos, int nkv, int hd, int group, float scale, int ctx, const int* dp = nullptr) {
  if (dp) npos = *dp + 1;
  extern __shared__ float qs[];
  int h = blockIdx.x, kvh = h / group, tid = threadIdx.x;
  for (int i = tid; i < hd; i += blockDim.x) qs[i] = q[h * hd + i];
  __syncthreads();
  float* S = sc + (size_t)h * ctx;
  int w = tid >> 5, lane = tid & 31, nw = blockDim.x >> 5;
  for (int p = w; p < npos; p += nw) {
    const kvt* kp = kv_row(kc, (size_t)p * nkv + kvh, hd);
    float ksc = kv_sc(kp, hd);
    float a = 0.f;
    for (int i = lane; i < hd; i += 32) a += qs[i] * kv_at(kp, i, ksc);
    a = warp_sum(a);
    if (!lane) S[p] = a * scale;
  }
  __syncthreads();
  float m = -INFINITY;
  for (int p = tid; p < npos; p += blockDim.x) m = fmaxf(m, S[p]);
  m = block_max(m);
  float sum = 0.f;
  for (int p = tid; p < npos; p += blockDim.x) { float e = __expf(S[p] - m); S[p] = e; sum += e; }
  sum = block_sum(sum);
  for (int d = tid; d < hd; d += blockDim.x) {
    float a = 0.f;
    for (int p = 0; p < npos; p++) { const kvt* vr = kv_row(vc, (size_t)p * nkv + kvh, hd); a += S[p] * kv_at(vr, d, kv_sc(vr, hd)); }
    out[h * hd + d] = a / sum;
  }
}
__global__ void k_sigmul(float* a, const float* g, int n) { int i = blockIdx.x * blockDim.x + threadIdx.x; if (i < n) a[i] *= 1.f / (1.f + __expf(-g[i])); }
// Directional ablation: x -= w * (x . d) d, with d a unit vector (one block).
__global__ void k_ablate(float* x, const float* d, float w, int n) {
  __shared__ float red[256];
  float s = 0.f;
  for (int i = threadIdx.x; i < n; i += blockDim.x) s += x[i] * d[i];
  red[threadIdx.x] = s; __syncthreads();
  for (int k = blockDim.x / 2; k > 0; k >>= 1) { if (threadIdx.x < k) red[threadIdx.x] += red[threadIdx.x + k]; __syncthreads(); }
  float c = w * red[0];
  for (int i = threadIdx.x; i < n; i += blockDim.x) x[i] -= c * d[i];
}
__global__ void k_add(float* a, const float* b, int n) { int i = blockIdx.x * blockDim.x + threadIdx.x; if (i < n) a[i] += b[i]; }
__global__ void k_silu_mul(const float* g, const float* u, float* y, int n) { int i = blockIdx.x * blockDim.x + threadIdx.x; if (i < n) { float v = g[i]; y[i] = v / (1.f + __expf(-v)) * u[i]; } }
// Causal depthwise conv over the last K inputs (state holds K-1), then SiLU.
__global__ void k_conv(const float* x, float* st, const float* w, float* y, int C, int K) {
  int c = blockIdx.x * blockDim.x + threadIdx.x;
  if (c >= C) return;
  float* s = st + (size_t)c * (K - 1);
  float a = w[(size_t)c * K + K - 1] * x[c];
  for (int k = 0; k < K - 1; k++) a += w[(size_t)c * K + k] * s[k];
  for (int k = 0; k < K - 2; k++) s[k] = s[k + 1];
  s[K - 2] = x[c];
  y[c] = a / (1.f + __expf(-a));
}
// Gated DeltaNet, one step: one block per value head, one thread per value channel.
__global__ void k_delta(const float* qkv, const float* z, const float* braw, const float* araw, const float* A, const float* dtb,
                        const float* nw, float* S_all, float* out, int nvh, int nkh, int dk, int dv, int kmap, float eps) {
  __shared__ float qs[256], ks[256];
  int h = blockIdx.x, j = threadIdx.x;
  int kh = kmap == 0 ? h / (nvh / nkh) : h % nkh;
  const float* q = qkv + (size_t)kh * dk;
  const float* k = qkv + (size_t)nkh * dk + (size_t)kh * dk;
  const float* v = qkv + (size_t)2 * nkh * dk + (size_t)h * dv;
  float sq = 0.f, sk = 0.f;
  for (int i = j; i < dk; i += blockDim.x) { qs[i] = q[i]; ks[i] = k[i]; sq += q[i] * q[i]; sk += k[i] * k[i]; }
  sq = block_sum(sq);
  sk = block_sum(sk);
  float rq = rsqrtf(sq + 1e-6f) * rsqrtf((float)dk), rk = rsqrtf(sk + 1e-6f);
  for (int i = j; i < dk; i += blockDim.x) { qs[i] *= rq; ks[i] *= rk; }
  __syncthreads();
  float sp = araw[h] + dtb[h];
  sp = sp > 20.f ? sp : log1pf(__expf(sp));
  float g = __expf(A[h] * sp), beta = 1.f / (1.f + __expf(-braw[h]));
  float* S = S_all + (size_t)h * dk * dv;
  float o = 0.f;
  if (j < dv) {
    float kv = 0.f;
    for (int i = 0; i < dk; i++) { float s = S[(size_t)i * dv + j] * g; S[(size_t)i * dv + j] = s; kv += s * ks[i]; }
    float dl = (v[j] - kv) * beta;
    for (int i = 0; i < dk; i++) { float s = S[(size_t)i * dv + j] + ks[i] * dl; S[(size_t)i * dv + j] = s; o += s * qs[i]; }
  }
  float ss = block_sum(j < dv ? o * o : 0.f);
  if (j < dv) {
    float zz = z[(size_t)h * dv + j];
    out[(size_t)h * dv + j] = o * rsqrtf(ss / dv + eps) * nw[j] * (zz / (1.f + __expf(-zz)));
  }
}
// The same step with the state column held in registers: S is read once and written once (the generic kernel
// reads and writes it twice). One block per value head, one thread per value channel, DK = key width.
template <int DK> __global__ void __launch_bounds__(128) k_delta_r(const float* qkv, const float* z, const float* braw, const float* araw, const float* A, const float* dtb,
                        const float* nw, float* S_all, float* out, int nvh, int nkh, int dv, int kmap, float eps) {
  __shared__ float qs[DK], ks[DK];
  int h = blockIdx.x, j = threadIdx.x;
  int kh = kmap == 0 ? h / (nvh / nkh) : h % nkh;
  const float* q = qkv + (size_t)kh * DK;
  const float* k = qkv + (size_t)nkh * DK + (size_t)kh * DK;
  const float* v = qkv + (size_t)2 * nkh * DK + (size_t)h * dv;
  float sq = 0.f, sk = 0.f;
  for (int i = j; i < DK; i += blockDim.x) { float a = q[i], b = k[i]; qs[i] = a; ks[i] = b; sq += a * a; sk += b * b; }
  sq = block_sum(sq);
  sk = block_sum(sk);
  float rq = rsqrtf(sq + 1e-6f) * rsqrtf((float)DK), rk = rsqrtf(sk + 1e-6f);
  float sp = araw[h] + dtb[h];
  sp = sp > 20.f ? sp : log1pf(__expf(sp));
  float g = __expf(A[h] * sp), beta = 1.f / (1.f + __expf(-braw[h]));
  float* S = S_all + (size_t)h * DK * dv;
  float o = 0.f;
  if (j < dv) {
    float c[DK];
#pragma unroll
    for (int i = 0; i < DK; i++) c[i] = S[(size_t)i * dv + j];
    float kv = 0.f;
#pragma unroll
    for (int i = 0; i < DK; i++) { c[i] *= g; kv += c[i] * (ks[i] * rk); }
    float dl = (v[j] - kv) * beta;
#pragma unroll
    for (int i = 0; i < DK; i++) { c[i] += (ks[i] * rk) * dl; o += c[i] * (qs[i] * rq); S[(size_t)i * dv + j] = c[i]; }
  }
  float ss = block_sum(j < dv ? o * o : 0.f);
  if (j < dv) {
    float zz = z[(size_t)h * dv + j];
    out[(size_t)h * dv + j] = o * rsqrtf(ss / dv + eps) * nw[j] * (zz / (1.f + __expf(-zz)));
  }
}
// Router: softmax over experts, top-k, renormalized.
// One warp: each lane keeps its strided share of the logits in shared memory; top-k by k warp argmax rounds.
// Same result as a serial scan: highest logit first, ties to the lower expert index.
__global__ void k_router(const float* lg, int ne, int k, int* ids, float* wts) {
  __shared__ float v[1024];
  int lane = threadIdx.x;
  if (lane >= 32) return;
  float m = -INFINITY;
  for (int e = lane; e < ne; e += 32) { float a = lg[e]; v[e] = a; m = fmaxf(m, a); }
  m = warp_max(m);
  float s = 0.f;
  for (int e = lane; e < ne; e += 32) s += __expf(v[e] - m);
  s = warp_sum(s);
  __syncwarp();
  float tot = 0.f, w[16];
  int id[16];
  for (int t = 0; t < k; t++) {
    float bv = -INFINITY; int bi = 0x7fffffff;
    for (int e = lane; e < ne; e += 32) { float a = v[e]; if (a > bv) { bv = a; bi = e; } }
    for (int o = 16; o; o >>= 1) {
      float ov = __shfl_xor_sync(0xffffffff, bv, o); int oi = __shfl_xor_sync(0xffffffff, bi, o);
      if (ov > bv || (ov == bv && oi < bi)) { bv = ov; bi = oi; }
    }
    if (bi == 0x7fffffff) bi = 0;  // all -inf: cannot happen with finite logits
    id[t] = bi; w[t] = __expf(bv - m) / s; tot += w[t];
    __syncwarp();
    if (lane == (bi & 31)) v[bi] = -INFINITY;
    __syncwarp();
  }
  if (lane < k) { ids[lane] = id[lane]; wts[lane] = w[lane] / tot; }
}
__global__ void k_combine(float* x, const float* eo, const float* w, int k, const float* sh, const float* sg, int n) {
  int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i >= n) return;
  float a = 0.f;
  for (int t = 0; t < k; t++) a += w[t] * eo[(size_t)t * n + i];
  if (sh) a += sh[i] * (sg ? 1.f / (1.f + __expf(-sg[0])) : 1.f);
  x[i] += a;
}



// ================================================================================================ Duet Core 2
// ---- activations as int8 + one float scale per 32 (q8): weights are dotted with __dp4a
// rows of n floats (row stride xs) -> q[r*n + i], d[r*(n/32) + g]. One warp per 32-group.
// RMS norm of one row and its q8 copy in one launch (decode: the norm before every q8 matmul; was k_rms + k_quant_q8,
// ~8 us as two graph nodes, ~3 us fused). Same maths as both: y = x * rsqrt(mean(x^2)+eps) * w, then per 32: absmax/127.
// grid 1, block 1024; n <= 8192, n % 32 == 0.
extern "C" __global__ void __launch_bounds__(1024) k_rms_q8(const float* x, const float* w, float* y, signed char* q, float* d, int n, float eps) {
  __shared__ float red[32];
  int tid = threadIdx.x, lane = tid & 31, wid = tid >> 5;
  float s = 0.f;
  for (int i = tid; i < n; i += blockDim.x) s += x[i] * x[i];
  s = warp_sum(s);
  if (!lane) red[wid] = s;
  __syncthreads();
  if (wid == 0) { float v = lane < (blockDim.x >> 5) ? red[lane] : 0.f; v = warp_sum(v); if (!lane) red[0] = v; }
  __syncthreads();
  float r = rsqrtf(red[0] / n + eps);
  for (int g = wid; g < (n >> 5); g += (blockDim.x >> 5)) {   // one warp per group of 32
    int i = g * 32 + lane;
    float v = x[i] * r * (w ? w[i] : 1.f);
    y[i] = v;
    float a = warp_max(fabsf(v));
    float dd = a / 127.f;
    q[i] = (signed char)(a > 0.f ? __float2int_rn(v / dd) : 0);
    if (!lane) d[g] = dd;
  }
}
extern "C" __global__ void k_quant_q8(const float* x, int n, int rows, int xs, signed char* q, float* d) {
  int gw = (blockIdx.x * blockDim.x + threadIdx.x) >> 5, lane = threadIdx.x & 31;
  int gpr = n >> 5;
  if (gw >= rows * gpr) return;
  int r = gw / gpr, g = gw - r * gpr;
  float v = x[(size_t)r * xs + g * 32 + lane];
  float a = warp_max(fabsf(v));
  float dd = a / 127.f;
  int qi = a > 0.f ? __float2int_rn(v / dd) : 0;
  q[(size_t)r * n + g * 32 + lane] = (signed char)qi;
  if (!lane) d[(size_t)r * gpr + g] = dd;
}

template <int T> struct QK { static const int LPB = 8, BE = 256, BB = 144; };
template <> struct QK<T_Q5_K> { static const int LPB = 8, BE = 256, BB = 176; };
template <> struct QK<T_Q6_K> { static const int LPB = 8, BE = 256, BB = 210; };
template <> struct QK<T_Q8_0> { static const int LPB = 4, BE = 32, BB = 34; };

// ---- IQ4 (non-linear 4-bit): 16-entry int8 table, looked up 4 nibbles at a time with byte permutes
__device__ __forceinline__ unsigned iq4_lut4(unsigned q) {   // q: 4 bytes each holding a value 0..15 -> 4 int8 table values
  const unsigned t0 = 0xBFAD9881u, t1 = 0xF6EADDCFu, t2 = 0x26190D01u, t3 = 0x71594535u;  // -127,-104,-83,-65 | -49,-35,-22,-10 | 1,13,25,38 | 53,69,89,113
  unsigned sel = (q & 7u) | ((q >> 4) & 0x70u) | ((q >> 8) & 0x700u) | ((q >> 12) & 0x7000u);
  unsigned lo = __byte_perm(t0, t1, sel), hi = __byte_perm(t2, t3, sel);
  unsigned m = ((q >> 3) & 0x01010101u) * 0xFFu;
  return (lo & ~m) | (hi & m);
}
template <> struct QK<20> { static const int LPB = 4, BE = 32, BB = 18; };
template <> struct QK<23> { static const int LPB = 8, BE = 256, BB = 136; };

__device__ __forceinline__ void ld8u16(const u8* p, unsigned& a, unsigned& b) {  // 8 bytes from a 2-aligned address
  const unsigned short* s = (const unsigned short*)p;
  a = (unsigned)s[0] | ((unsigned)s[1] << 16); b = (unsigned)s[2] | ((unsigned)s[3] << 16);
}

template <int T> __device__ __forceinline__ size_t rb_of(int n) { return (size_t)(n / QK<T>::BE) * QK<T>::BB; }// One lane's share (t < LPB) of one weight block dotted with the block's q8 activations.
template <int T> __device__ __forceinline__ float qdot(const u8* B, int t, const signed char* xq, const float* xd) {
  if constexpr (T == T_Q4_K || T == T_Q5_K) {
    int j = t >> 1, h = t & 1;
    uint4 q = *(const uint4*)(B + (T == T_Q4_K ? 16 : 48) + 32 * j + 16 * h);
    int4 A = *(const int4*)(xq + 64 * j + 16 * h);
    int4 C = *(const int4*)(xq + 64 * j + 32 + 16 * h);
    uint4 qh = make_uint4(0, 0, 0, 0);
    if (T == T_Q5_K) qh = *(const uint4*)(B + 16 + 16 * h);
    int ia = 0, ib = 0, sa = 0, sb = 0;
#define DUET_Q45(w, hw, xa, xb) { int lo = (int)((w) & 0x0F0F0F0Fu), hi = (int)(((w) >> 4) & 0x0F0F0F0Fu); \
      if (T == T_Q5_K) { lo |= (int)((((hw) >> (2 * j)) & 0x01010101u) << 4); hi |= (int)((((hw) >> (2 * j + 1)) & 0x01010101u) << 4); } \
      ia = __dp4a(lo, xa, ia); ib = __dp4a(hi, xb, ib); sa = __dp4a(0x01010101, xa, sa); sb = __dp4a(0x01010101, xb, sb); }
    DUET_Q45(q.x, qh.x, A.x, C.x) DUET_Q45(q.y, qh.y, A.y, C.y) DUET_Q45(q.z, qh.z, A.z, C.z) DUET_Q45(q.w, qh.w, A.w, C.w)
#undef DUET_Q45
    float s1, m1, s2, m2;
    get_sm(2 * j, B + 4, s1, m1); get_sm(2 * j + 1, B + 4, s2, m2);
    float da = xd[2 * j], db = xd[2 * j + 1];
    return h2f(B) * (s1 * da * (float)ia + s2 * db * (float)ib) - h2f(B + 2) * (m1 * da * (float)sa + m2 * db * (float)sb);
  } else if constexpr (T == T_Q6_K) {
    int hf = t >> 2, l0 = 8 * (t & 3), is = l0 >> 4;
    unsigned A0, A1, C0, C1, H0, H1;
    ld8u16(B + 64 * hf + l0, A0, A1);
    ld8u16(B + 64 * hf + 32 + l0, C0, C1);
    ld8u16(B + 128 + 32 * hf + l0, H0, H1);
    const signed char* sc = (const signed char*)(B + 192) + 8 * hf + is;
    float acc = 0.f;
#pragma unroll
    for (int g = 0; g < 4; g++) {
      unsigned L0 = g & 1 ? C0 : A0, L1 = g & 1 ? C1 : A1;
      int sh = g >> 1 ? 4 : 0;
      int u0 = (int)(((L0 >> sh) & 0x0F0F0F0Fu) | (((H0 >> (2 * g)) & 0x03030303u) << 4));
      int u1 = (int)(((L1 >> sh) & 0x0F0F0F0Fu) | (((H1 >> (2 * g)) & 0x03030303u) << 4));
      int2 X = *(const int2*)(xq + 128 * hf + 32 * g + l0);
      int s = __dp4a(u0, X.x, __dp4a(u1, X.y, 0));
      int sx = __dp4a(0x01010101, X.x, __dp4a(0x01010101, X.y, 0));
      acc += (float)sc[2 * g] * xd[4 * hf + g] * (float)(s - 32 * sx);
    }
    return h2f(B + 208) * acc;
  } else if constexpr (T == 23) {  // IQ4_XS: lane t = sub-block t (32 values)
    unsigned a0, a1, a2, a3;
    ld8u16(B + 8 + 16 * t, a0, a1); ld8u16(B + 16 + 16 * t, a2, a3);
    int sh = (int)(*(const unsigned short*)(B + 2)), sl = B[4 + t / 2];
    int ls = ((sl >> (4 * (t & 1))) & 0xF) | (((sh >> (2 * t)) & 3) << 4);
    int4 X0 = *(const int4*)(xq + 32 * t), X1 = *(const int4*)(xq + 32 * t + 16);
    int s = 0;
    s = __dp4a((int)iq4_lut4(a0 & 0x0F0F0F0Fu), X0.x, s); s = __dp4a((int)iq4_lut4(a1 & 0x0F0F0F0Fu), X0.y, s);
    s = __dp4a((int)iq4_lut4(a2 & 0x0F0F0F0Fu), X0.z, s); s = __dp4a((int)iq4_lut4(a3 & 0x0F0F0F0Fu), X0.w, s);
    s = __dp4a((int)iq4_lut4((a0 >> 4) & 0x0F0F0F0Fu), X1.x, s); s = __dp4a((int)iq4_lut4((a1 >> 4) & 0x0F0F0F0Fu), X1.y, s);
    s = __dp4a((int)iq4_lut4((a2 >> 4) & 0x0F0F0F0Fu), X1.z, s); s = __dp4a((int)iq4_lut4((a3 >> 4) & 0x0F0F0F0Fu), X1.w, s);
    return h2f(B) * (float)(ls - 32) * xd[t] * (float)s;
  } else if constexpr (T == 20) {  // IQ4_NL: lane t = 4 bytes = values 4t..4t+3 and 16+4t..16+4t+3
    const unsigned short* p = (const unsigned short*)(B + 2 + 4 * t);
    unsigned w = (unsigned)p[0] | ((unsigned)p[1] << 16);
    int x0 = *(const int*)(xq + 4 * t), x1 = *(const int*)(xq + 16 + 4 * t);
    int s = __dp4a((int)iq4_lut4(w & 0x0F0F0F0Fu), x0, __dp4a((int)iq4_lut4((w >> 4) & 0x0F0F0F0Fu), x1, 0));
    return h2f(B) * xd[0] * (float)s;
  } else {  // Q8_0
    unsigned a, b;
    ld8u16(B + 2 + 8 * t, a, b);
    int2 X = *(const int2*)(xq + 8 * t);
    return h2f(B) * xd[0] * (float)__dp4a((int)a, X.x, __dp4a((int)b, X.y, 0));
  }
}

// One lane's share of one weight block against nr activation rows: the weight block is loaded and its scales decoded
// once, then reused for every row (x pointers already at this block). acc[j] += dot.
template <int T, int NR> __device__ __forceinline__ void qdot_m(const u8* B, int t, const signed char* const* xq, const float* const* xd, int nr, float* acc) {
  if constexpr (T == 23 || T == 20) {   // IQ4: the one-row dot per row (the weight block stays in registers/L1)
#pragma unroll
    for (int j = 0; j < NR; j++) if (j < nr) acc[j] += qdot<T>(B, t, xq[j], xd[j]);
    return;
  }
  if constexpr (T == T_Q4_K || T == T_Q5_K) {
    int j = t >> 1, h = t & 1;
    uint4 q = *(const uint4*)(B + (T == T_Q4_K ? 16 : 48) + 32 * j + 16 * h);
    uint4 qh = make_uint4(0, 0, 0, 0);
    if (T == T_Q5_K) qh = *(const uint4*)(B + 16 + 16 * h);
    unsigned qw[4] = {q.x, q.y, q.z, q.w}, hw[4] = {qh.x, qh.y, qh.z, qh.w};
    int lo[4], hi[4];
#pragma unroll
    for (int i = 0; i < 4; i++) {
      lo[i] = (int)(qw[i] & 0x0F0F0F0Fu); hi[i] = (int)((qw[i] >> 4) & 0x0F0F0F0Fu);
      if (T == T_Q5_K) { lo[i] |= (int)(((hw[i] >> (2 * j)) & 0x01010101u) << 4); hi[i] |= (int)(((hw[i] >> (2 * j + 1)) & 0x01010101u) << 4); }
    }
    float s1, m1, s2, m2;
    get_sm(2 * j, B + 4, s1, m1); get_sm(2 * j + 1, B + 4, s2, m2);
    float d = h2f(B), dm = h2f(B + 2);
    float ds1 = d * s1, ds2 = d * s2, dm1 = dm * m1, dm2 = dm * m2;
#pragma unroll
    for (int r = 0; r < NR; r++) if (r < nr) {
      int4 A = *(const int4*)(xq[r] + 64 * j + 16 * h);
      int4 C = *(const int4*)(xq[r] + 64 * j + 32 + 16 * h);
      int Aw[4] = {A.x, A.y, A.z, A.w}, Cw[4] = {C.x, C.y, C.z, C.w};
      int ia = 0, ib = 0, sa = 0, sb = 0;
#pragma unroll
      for (int i = 0; i < 4; i++) { ia = __dp4a(lo[i], Aw[i], ia); ib = __dp4a(hi[i], Cw[i], ib); sa = __dp4a(0x01010101, Aw[i], sa); sb = __dp4a(0x01010101, Cw[i], sb); }
      float da = xd[r][2 * j], db = xd[r][2 * j + 1];
      acc[r] += ds1 * da * (float)ia + ds2 * db * (float)ib - (dm1 * da * (float)sa + dm2 * db * (float)sb);
    }
  } else if constexpr (T == T_Q6_K) {
    int hf = t >> 2, l0 = 8 * (t & 3), is = l0 >> 4;
    unsigned A0, A1, C0, C1, H0, H1;
    ld8u16(B + 64 * hf + l0, A0, A1); ld8u16(B + 64 * hf + 32 + l0, C0, C1); ld8u16(B + 128 + 32 * hf + l0, H0, H1);
    const signed char* sc = (const signed char*)(B + 192) + 8 * hf + is;
    float d = h2f(B + 208);
    int u0[4], u1[4]; float scg[4];
#pragma unroll
    for (int g = 0; g < 4; g++) {
      unsigned L0 = g & 1 ? C0 : A0, L1 = g & 1 ? C1 : A1;
      int sh = g >> 1 ? 4 : 0;
      u0[g] = (int)(((L0 >> sh) & 0x0F0F0F0Fu) | (((H0 >> (2 * g)) & 0x03030303u) << 4));
      u1[g] = (int)(((L1 >> sh) & 0x0F0F0F0Fu) | (((H1 >> (2 * g)) & 0x03030303u) << 4));
      scg[g] = d * (float)sc[2 * g];
    }
#pragma unroll
    for (int r = 0; r < NR; r++) if (r < nr) {
      float a = 0.f;
#pragma unroll
      for (int g = 0; g < 4; g++) {
        int2 X = *(const int2*)(xq[r] + 128 * hf + 32 * g + l0);
        int s = __dp4a(u0[g], X.x, __dp4a(u1[g], X.y, 0));
        int sx = __dp4a(0x01010101, X.x, __dp4a(0x01010101, X.y, 0));
        a += scg[g] * xd[r][4 * hf + g] * (float)(s - 32 * sx);
      }
      acc[r] += a;
    }
  } else {  // Q8_0
    unsigned a, b;
    ld8u16(B + 2 + 8 * t, a, b);
    float d = h2f(B);
#pragma unroll
    for (int r = 0; r < NR; r++) if (r < nr) {
      int2 X = *(const int2*)(xq[r] + 8 * t);
      acc[r] += d * xd[r][0] * (float)__dp4a((int)a, X.x, __dp4a((int)b, X.y, 0));
    }
  }
}// Lanes per row G (power of two, <= 32): a warp does 32/G rows; 8 warps a block.
// y[m][r] = W_m[r] . x_m   (m = blockIdx.y; W_m = Wt ? Wt[m] : W0; x_m at m*xs elements, xs = 0: shared)
template <int T> __global__ void __launch_bounds__(256) k_mmvq(const unsigned long long* Wt, const u8* W0, size_t rb,
    const signed char* xq, const float* xd, int xs, float* y, int ys, int n, int rows, int G) {
  constexpr int LPB = QK<T>::LPB, BE = QK<T>::BE, BB = QK<T>::BB;
  int m = blockIdx.y, nb = n / BE;
  const u8* W = Wt ? (const u8*)Wt[m] : W0;
  const signed char* q = xq + (size_t)m * xs;
  const float* d = xd + (size_t)m * (xs >> 5);
  int lane = threadIdx.x & 31, sub = lane / G, t = lane - sub * G;
  int r = (blockIdx.x * 8 + (threadIdx.x >> 5)) * (32 / G) + sub;
  float acc = 0.f;
  if (r < rows) {
    const u8* row = W + (size_t)r * rb;
    for (int b = t / LPB; b < nb; b += G / LPB) acc += qdot<T>(row + (size_t)b * BB, t % LPB, q + b * BE, d + b * (BE / 32));
  }
  for (int o = G >> 1; o; o >>= 1) acc += __shfl_xor_sync(0xffffffff, acc, o);
  if (r < rows && !t) y[(size_t)m * ys + r] = acc;
}
// Fused gate/up: a[m][r] = silu(Wg_m[r] . x) * (Wu_m[r] . x), x shared (or per m with xs).
template <int T> __global__ void __launch_bounds__(256) k_mmvq_gu(const unsigned long long* Gt, const unsigned long long* Ut, const u8* G0, const u8* U0,
    size_t rb, const signed char* xq, const float* xd, int xs, const int* ptok, float* a, int as, int n, int rows, int G) {
  constexpr int LPB = QK<T>::LPB, BE = QK<T>::BE, BB = QK<T>::BB;
  int m = blockIdx.y, nb = n / BE;
  const u8* Wg = Gt ? (const u8*)Gt[m] : G0;
  const u8* Wu = Ut ? (const u8*)Ut[m] : U0;
  int xr = ptok ? ptok[m] : m;
  const signed char* q = xq + (size_t)xr * xs;
  const float* d = xd + (size_t)xr * (xs >> 5);
  int lane = threadIdx.x & 31, sub = lane / G, t = lane - sub * G;
  int r = (blockIdx.x * 8 + (threadIdx.x >> 5)) * (32 / G) + sub;
  if (!Wg) { if (r < rows && !t) a[(size_t)m * as + r] = 0.f; return; }  // pair computed by the CPU expert tier
  float g = 0.f, u = 0.f;
  if (r < rows) {
    const u8* rg = Wg + (size_t)r * rb; const u8* ru = Wu + (size_t)r * rb;
    for (int b = t / LPB; b < nb; b += G / LPB) {
      g += qdot<T>(rg + (size_t)b * BB, t % LPB, q + b * BE, d + b * (BE / 32));
      u += qdot<T>(ru + (size_t)b * BB, t % LPB, q + b * BE, d + b * (BE / 32));
    }
  }
  for (int o = G >> 1; o; o >>= 1) { g += __shfl_xor_sync(0xffffffff, g, o); u += __shfl_xor_sync(0xffffffff, u, o); }
  if (r < rows && !t) a[(size_t)m * as + r] = g / (1.f + __expf(-g)) * u;
}
// Fused down + combine: x[r] += sum_m w_m * (Wd_m[r] . a_m); sig: w is a gate logit (shared expert), use sigmoid(w[0]).
template <int T> __global__ void __launch_bounds__(256) k_mmvq_down(const unsigned long long* Dt, const u8* D0, int nm, size_t rb,
    const signed char* xq, const float* xd, int xs, const float* w, int sig, float* x, int xrs, int n, int rows, int G) {
  { int bb = blockIdx.y; if (Dt) Dt += (size_t)bb * nm; xq += (size_t)bb * nm * xs; xd += (size_t)bb * nm * (xs >> 5); if (w) w += (size_t)bb * nm; x += (size_t)bb * xrs; }
  constexpr int LPB = QK<T>::LPB, BE = QK<T>::BE, BB = QK<T>::BB;
  int nb = n / BE;
  int lane = threadIdx.x & 31, sub = lane / G, t = lane - sub * G;
  int r = (blockIdx.x * 8 + (threadIdx.x >> 5)) * (32 / G) + sub;
  float acc = 0.f;
  if (r < rows) {
    for (int m = 0; m < nm; m++) {
      if (Dt && !Dt[m]) continue;  // CPU expert tier pair
      const u8* row = (Dt ? (const u8*)Dt[m] : D0) + (size_t)r * rb;
      const signed char* q = xq + (size_t)m * xs;
      const float* d = xd + (size_t)m * (xs >> 5);
      float s = 0.f;
      for (int b = t / LPB; b < nb; b += G / LPB) s += qdot<T>(row + (size_t)b * BB, t % LPB, q + b * BE, d + b * (BE / 32));
      float wm = w ? w[m] : 1.f;
      if (sig) wm = 1.f / (1.f + __expf(-wm));
      acc += wm * s;
    }
  }
  for (int o = G >> 1; o; o >>= 1) acc += __shfl_xor_sync(0xffffffff, acc, o);
  if (r < rows && !t) x[r] += acc;
}

// ---- routing through a per-expert pointer table: every expert is either in VRAM or mapped host memory
// eptr[3*key + 0/1/2] = gate/up/down; res[key] = 1 when in VRAM (0: RAM, CPU tier computes it when on; 2: RAM, GPU reads it). Counts feed the adaptive placement.
extern "C" __global__ void k_route_t(const int* eid, int l, int n_exp, int k, const unsigned long long* eptr, const unsigned char* res,
                                     unsigned long long* G, unsigned long long* U, unsigned long long* D, unsigned* counts, unsigned* misses) {
  int t = threadIdx.x;
  if (t >= k) return;
  size_t key = (size_t)l * n_exp + eid[t];
  G[t] = eptr[3 * key]; U[t] = eptr[3 * key + 1]; D[t] = eptr[3 * key + 2];
  atomicAdd(counts + key, 1u);
  if (res[key] != 1) atomicAdd(misses, 1u);
}
// Batched: pairs (row b, expert t) -> pointer tables, token index and weight per pair.
extern "C" __global__ void k_route_pairs_t(const int* eid, const float* ew, int B, int k, int l, int n_exp, const unsigned long long* eptr,
                                           const unsigned char* res, unsigned long long* G, unsigned long long* U, unsigned long long* D,
                                           int* ptok, float* pw, unsigned* counts, unsigned* misses) {
  int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i >= B * k) return;
  int b = i / k, t = i - b * k;
  size_t key = (size_t)l * n_exp + eid[b * 16 + t];
  G[i] = eptr[3 * key]; U[i] = eptr[3 * key + 1]; D[i] = eptr[3 * key + 2];
  ptok[i] = b; pw[i] = ew[b * 16 + t];
  atomicAdd(counts + key, 1u);
  if (res[key] != 1) atomicAdd(misses, 1u);
}


// ---- repetition penalty, applied sequentially like the reference sampler (duplicates count again)
extern "C" __global__ void k_rep(float* lg, const int* hist, const int* dp, int win, float rep) {
  if (threadIdx.x || blockIdx.x) return;
  int end = *dp + 1, from = end - win < 0 ? 0 : end - win;
  for (int i = from; i < end; i++) { float v = lg[hist[i]]; lg[hist[i]] = v > 0.f ? v / rep : v * rep; }
}
// hist[pos] = token (device-side history for the penalty window)
extern "C" __global__ void k_hist_put(int* hist, const int* meta) { if (!threadIdx.x) hist[meta[1]] = meta[0]; }

// ---- argmax over the vocabulary in two passes (ties -> lowest index, like std::max_element)
extern "C" __global__ void k_argmax1(const float* v, int n, float* bv, int* bi) {
  float best = -INFINITY; int idx = 0x7fffffff;
  for (int i = blockIdx.x * blockDim.x + threadIdx.x; i < n; i += gridDim.x * blockDim.x) { float a = v[i]; if (a > best) { best = a; idx = i; } }
  for (int o = 16; o; o >>= 1) { float ov = __shfl_xor_sync(0xffffffff, best, o); int oi = __shfl_xor_sync(0xffffffff, idx, o); if (ov > best || (ov == best && oi < idx)) { best = ov; idx = oi; } }
  __shared__ float sv[32]; __shared__ int si[32];
  int w = threadIdx.x >> 5, lane = threadIdx.x & 31;
  if (!lane) { sv[w] = best; si[w] = idx; }
  __syncthreads();
  if (!w) {
    best = lane < (blockDim.x >> 5) ? sv[lane] : -INFINITY; idx = lane < (blockDim.x >> 5) ? si[lane] : 0x7fffffff;
    for (int o = 16; o; o >>= 1) { float ov = __shfl_xor_sync(0xffffffff, best, o); int oi = __shfl_xor_sync(0xffffffff, idx, o); if (ov > best || (ov == best && oi < idx)) { best = ov; idx = oi; } }
    if (!lane) { bv[blockIdx.x] = best; bi[blockIdx.x] = idx; }
  }
}
extern "C" __global__ void k_argmax2(const float* bv, const int* bi, int nb, int* out) {
  float best = -INFINITY; int idx = 0x7fffffff;
  for (int i = threadIdx.x; i < nb; i += 32) { float a = bv[i]; int j = bi[i]; if (a > best || (a == best && j < idx)) { best = a; idx = j; } }
  for (int o = 16; o; o >>= 1) { float ov = __shfl_xor_sync(0xffffffff, best, o); int oi = __shfl_xor_sync(0xffffffff, idx, o); if (ov > best || (ov == best && oi < idx)) { best = ov; idx = oi; } }
  if (!threadIdx.x) *out = idx;
}
// the same for a draft: always a token that exists. When every score is NaN nothing is "best", and the marker 0x7fffffff
// taken as a token number would read far outside the embedding table (the whole engine died of that once).
extern "C" __global__ void k_argmax2d(const float* bv, const int* bi, int nb, int* out) {
  float best = -INFINITY; int idx = 0x7fffffff;
  for (int i = threadIdx.x; i < nb; i += 32) { float a = bv[i]; int j = bi[i]; if (a > best || (a == best && j < idx)) { best = a; idx = j; } }
  for (int o = 16; o; o >>= 1) { float ov = __shfl_xor_sync(0xffffffff, best, o); int oi = __shfl_xor_sync(0xffffffff, idx, o); if (ov > best || (ov == best && oi < idx)) { best = ov; idx = oi; } }
  if (!threadIdx.x) *out = idx == 0x7fffffff ? 0 : idx;
}
// ---- top-k candidates for sampling: every block returns its K best (value, index); the host finishes on <= nb*K items
extern "C" __global__ void k_topk_blocks(const float* v, int n, int K, float* cv, int* ci) {
  extern __shared__ float s[];
  int per = (n + gridDim.x - 1) / gridDim.x, lo = blockIdx.x * per, hi = min(n, lo + per), cnt = max(0, hi - lo);
  for (int i = threadIdx.x; i < cnt; i += blockDim.x) s[i] = v[lo + i];
  __syncthreads();
  __shared__ float wv[32]; __shared__ int wi[32];
  for (int k = 0; k < K; k++) {
    float best = -INFINITY; int idx = 0x7fffffff;
    for (int i = threadIdx.x; i < cnt; i += blockDim.x) { float a = s[i]; if (a > best) { best = a; idx = i; } }
    for (int o = 16; o; o >>= 1) { float ov = __shfl_xor_sync(0xffffffff, best, o); int oi = __shfl_xor_sync(0xffffffff, idx, o); if (ov > best || (ov == best && oi < idx)) { best = ov; idx = oi; } }
    int w = threadIdx.x >> 5, lane = threadIdx.x & 31;
    if (!lane) { wv[w] = best; wi[w] = idx; }
    __syncthreads();
    if (!threadIdx.x) {
      for (int j = 1; j < (int)(blockDim.x >> 5); j++) if (wv[j] > best || (wv[j] == best && wi[j] < idx)) { best = wv[j]; idx = wi[j]; }
      cv[blockIdx.x * K + k] = best; ci[blockIdx.x * K + k] = idx == 0x7fffffff ? -1 : lo + idx;
      if (idx != 0x7fffffff) s[idx] = -INFINITY;
    }
    __syncthreads();
  }
}
extern "C" __global__ void k_copy_f(const float* a, float* b, int n) { int i = blockIdx.x * blockDim.x + threadIdx.x; if (i < n) b[i] = a[i]; }
extern "C" __global__ void k_sleep(unsigned ns) {
#if __CUDA_ARCH__ >= 700
  if (!threadIdx.x) __nanosleep(ns);
#else
  // Pascal (GTX 10xx) has no __nanosleep: spin on the global timer instead
  if (!threadIdx.x) { unsigned long long t0, t; asm volatile("mov.u64 %0, %%globaltimer;" : "=l"(t0)); do { asm volatile("mov.u64 %0, %%globaltimer;" : "=l"(t)); } while (t - t0 < ns); }
#endif
}

// ---- batched (prompt / verify window) expert kernels over pointer tables: pair i = (row ptok[i], expert table entry i)
template <int T> __global__ void k_mvpp_t(const unsigned long long* Wt, const int* ptok, size_t rb, const float* X, int xs, int use_tok, float* Y, int ys, int n, int rows) {
  extern __shared__ float xsm[];
  int k = blockIdx.y;
  const float* xk = X + (size_t)(use_tok ? ptok[k] : k) * xs;
  for (int i = threadIdx.x; i < n; i += blockDim.x) xsm[i] = xk[i];
  __syncthreads();
  int r = blockIdx.x * (blockDim.x >> 5) + (threadIdx.x >> 5), lane = threadIdx.x & 31;
  if (r >= rows) return;
  float a = warp_sum(dot_row<T>((const u8*)Wt[k] + (size_t)r * rb, xsm, n, lane));
  if (!lane) Y[(size_t)k * ys + r] = a;
}
extern "C" __global__ void k_pair_add_t(float* ACC, const float* O, const int* ptok, const float* pw, int np, int n) {
  int j = blockIdx.x * blockDim.x + threadIdx.x;
  if (j >= n) return;
  for (int k = 0; k < np; k++) ACC[(size_t)ptok[k] * n + j] += pw[k] * O[(size_t)k * n + j];
}
// Dense matvec over NR activation rows at once (verify windows): every weight row is read once for all rows.
// acc: Y[b][r] += ..., else Y[b][r] = ... ; activations q8 rows of n, row stride n.
template <int T, int NR> __global__ void __launch_bounds__(256) k_mmvq_n(const u8* W0, size_t rb, const signed char* xq, const float* xd,
    float* Y, int ys, int n, int rows, int G, int acc) {
  constexpr int LPB = QK<T>::LPB, BE = QK<T>::BE, BB = QK<T>::BB;
  int nb = n / BE;
  int lane = threadIdx.x & 31, sub = lane / G, t = lane - sub * G;
  int r = (blockIdx.x * 8 + (threadIdx.x >> 5)) * (32 / G) + sub;
  float a[NR];
#pragma unroll
  for (int j = 0; j < NR; j++) a[j] = 0.f;
  if (r < rows) {
    const u8* row = W0 + (size_t)r * rb;
    for (int b = t / LPB; b < nb; b += G / LPB) {
      const signed char* xp[NR]; const float* dp[NR];
#pragma unroll
      for (int j = 0; j < NR; j++) { xp[j] = xq + (size_t)j * n + b * BE; dp[j] = xd + (size_t)j * (n >> 5) + b * (BE / 32); }
      qdot_m<T, NR>(row + (size_t)b * BB, t % LPB, xp, dp, NR, a);
    }
  }
#pragma unroll
  for (int j = 0; j < NR; j++) { for (int o = G >> 1; o; o >>= 1) a[j] += __shfl_xor_sync(0xffffffff, a[j], o); }
  if (r < rows && !t) {
#pragma unroll
    for (int j = 0; j < NR; j++) { float* p = Y + (size_t)j * ys + r; if (acc) *p += a[j]; else *p = a[j]; }
  }
}
// window history: hist[pos_j] = tok_j for j < R (meta: toks at 0.., positions at 4..)
extern "C" __global__ void k_hist_win(int* hist, const int* tok, const int* pos, int R) { int j = threadIdx.x; if (j < R) hist[pos[j]] = tok[j]; }
// parallel slots: one row's token into its slot's history (token and position read from the device)
extern "C" __global__ void k_hist_at(int* hist, const int* tok, const int* pos) { hist[*pos] = *tok; }
// ---- Gated DeltaNet step, split: grid (value heads, dv/64), 256 threads = 64 value channels x 4 parts of the key width.
// Each thread keeps DK/4 state values in registers (no spills); the parts meet in shared memory for k.S and q.S.
// Writes the raw head output; k_gnorm applies the per-head RMS norm and the SiLU gate.
template <int DK> __global__ void __launch_bounds__(256) k_delta_p(const float* qkv, const float* braw, const float* araw, const float* A, const float* dtb,
                                                                   float* S_all, float* oraw, int nvh, int nkh, int dv, int kmap) {
  __shared__ float qs[DK], ks[DK], red[4][64];
  int h = blockIdx.x, tid = threadIdx.x, jc = tid & 63, part = tid >> 6, j = blockIdx.y * 64 + jc;
  int kh = kmap == 0 ? h / (nvh / nkh) : h % nkh;
  const float* q = qkv + (size_t)kh * DK;
  const float* k = qkv + (size_t)nkh * DK + (size_t)kh * DK;
  const float* v = qkv + (size_t)2 * nkh * DK + (size_t)h * dv;
  float sq = 0.f, sk = 0.f;
  for (int i = tid; i < DK; i += blockDim.x) { float a = q[i], b = k[i]; qs[i] = a; ks[i] = b; sq += a * a; sk += b * b; }
  sq = block_sum(sq);
  sk = block_sum(sk);
  float rq = rsqrtf(sq + 1e-6f) * rsqrtf((float)DK), rk = rsqrtf(sk + 1e-6f);
  float sp = araw[h] + dtb[h];
  sp = sp > 20.f ? sp : log1pf(__expf(sp));
  float g = __expf(A[h] * sp), beta = 1.f / (1.f + __expf(-braw[h]));
  constexpr int P = DK / 4;
  int i0 = part * P;
  float* S = S_all + (size_t)h * DK * dv;
  bool on = j < dv;
  float c[P];
  float kvp = 0.f;
#pragma unroll
  for (int i = 0; i < P; i++) { c[i] = on ? S[(size_t)(i0 + i) * dv + j] * g : 0.f; kvp += c[i] * (ks[i0 + i] * rk); }
  red[part][jc] = kvp;
  __syncthreads();
  float kv = red[0][jc] + red[1][jc] + red[2][jc] + red[3][jc];
  __syncthreads();
  float dl = on ? (v[j] - kv) * beta : 0.f;
  float op = 0.f;
#pragma unroll
  for (int i = 0; i < P; i++) { c[i] += (ks[i0 + i] * rk) * dl; op += c[i] * (qs[i0 + i] * rq); if (on) S[(size_t)(i0 + i) * dv + j] = c[i]; }
  red[part][jc] = op;
  __syncthreads();
  if (part == 0 && on) oraw[(size_t)h * dv + j] = red[0][jc] + red[1][jc] + red[2][jc] + red[3][jc];
}
// per value head: out = o * rsqrt(mean(o^2) + eps) * nw * silu(z); one block per head, dv threads
extern "C" __global__ void k_gnorm(const float* oraw, const float* z, const float* nw, float* out, int dv, float eps) {
  int h = blockIdx.x, j = threadIdx.x;
  float o = j < dv ? oraw[(size_t)h * dv + j] : 0.f;
  float ss = block_sum(o * o);
  if (j < dv) { float zz = z[(size_t)h * dv + j]; out[(size_t)h * dv + j] = o * rsqrtf(ss / dv + eps) * nw[j] * (zz / (1.f + __expf(-zz))); }
}
// fp32 weights (router, shared-expert gate) over NR activation rows; a warp per weight row, 16-byte loads
template <int NR> __global__ void __launch_bounds__(256) k_mvn_f32(const float* W, const float* X, int xs, float* Y, int ys, int n, int rows) {
  int r = blockIdx.x * 8 + (threadIdx.x >> 5), lane = threadIdx.x & 31;
  if (r >= rows) return;
  const float4* w = (const float4*)(W + (size_t)r * n);
  float a[NR];
#pragma unroll
  for (int j = 0; j < NR; j++) a[j] = 0.f;
  for (int i = lane; i < (n >> 2); i += 32) {
    float4 wv = w[i];
#pragma unroll
    for (int j = 0; j < NR; j++) { float4 xv = ((const float4*)(X + (size_t)j * xs))[i]; a[j] += wv.x * xv.x + wv.y * xv.y + wv.z * xv.z + wv.w * xv.w; }
  }
#pragma unroll
  for (int j = 0; j < NR; j++) { float s = warp_sum(a[j]); if (!lane) Y[(size_t)j * ys + r] = s; }
}
// ---- one kernel per row: softmax top-k over the router logits, then the row's expert pointer tables.
// Pair b*kk + t, t < k: routed expert; t == k (has_sh): the shared expert with weight sigmoid(sg[b]) (1 without a gate).
// Same picks as k_router (ties -> lower index). grid R rows, block 32.
extern "C" __global__ void k_moe_route(const float* lgs, int ne, int k, int l, const unsigned long long* eptr, const unsigned char* res,
    unsigned long long* G, unsigned long long* U, unsigned long long* D, int* ptok, float* pw, unsigned* counts, unsigned* misses,
    unsigned long long shG, unsigned long long shU, unsigned long long shD, const float* sg, int has_sh, int* cid, float* cw) {
  __shared__ float v[1024];
  int b = blockIdx.x, lane = threadIdx.x, kk = k + has_sh;
  const float* lg = lgs + (size_t)b * ne;
  float m = -INFINITY;
  for (int e = lane; e < ne; e += 32) { float a = lg[e]; v[e] = a; m = fmaxf(m, a); }
  m = warp_max(m);
  float s = 0.f;
  for (int e = lane; e < ne; e += 32) s += __expf(v[e] - m);
  s = warp_sum(s);
  __syncwarp();
  float tot = 0.f, w[16]; int id[16];
  for (int t = 0; t < k; t++) {
    float bv = -INFINITY; int bi = 0x7fffffff;
    for (int e = lane; e < ne; e += 32) { float a = v[e]; if (a > bv) { bv = a; bi = e; } }
    for (int o = 16; o; o >>= 1) { float ov = __shfl_xor_sync(0xffffffff, bv, o); int oi = __shfl_xor_sync(0xffffffff, bi, o); if (ov > bv || (ov == bv && oi < bi)) { bv = ov; bi = oi; } }
    if (bi == 0x7fffffff) bi = 0;
    id[t] = bi; w[t] = __expf(bv - m) / s; tot += w[t];
    __syncwarp();
    if (lane == (bi & 31)) v[bi] = -INFINITY;
    __syncwarp();
  }
  if (lane < k) {
    size_t key = (size_t)l * ne + id[lane];
    int i = b * kk + lane;
    G[i] = eptr[3 * key]; U[i] = eptr[3 * key + 1]; D[i] = eptr[3 * key + 2];
    ptok[i] = b; pw[i] = w[lane] / tot;
    atomicAdd(counts + key, 1u);
    if (res[key] != 1) atomicAdd(misses, 1u);
    if (cid) {  // CPU expert tier: experts outside VRAM are computed by the CPU from RAM; the GPU skips them (null pointers)
      int cpu = res[key] == 0;  // 2 = outside VRAM but read by the GPU over PCIe (bandwidth split)
      cid[b * 16 + lane] = cpu ? id[lane] : -1; cw[b * 16 + lane] = pw[i];
      if (cpu) { G[i] = 0; U[i] = 0; D[i] = 0; }
    }
  } else if (has_sh && lane == k) {
    int i = b * kk + k;
    G[i] = shG; U[i] = shU; D[i] = shD; ptok[i] = b;
    pw[i] = sg ? 1.f / (1.f + __expf(-sg[b])) : 1.f;
  }
}
// ---- decode attention, grouped + split over positions (flash decoding)
// grid (n_kv, nsplit), 256 threads. Each block: one KV head, positions [s*CH, s*CH+CH) for all GQ query heads of the group:
// every K/V row is read once for the whole group. Partials (m, l, o) are merged by k_attn_merge.
template <int HD, int GQ, int CH> __global__ void __launch_bounds__(256) k_attn_gs(const float* q, const kvt* kc, const kvt* vc,
    float* po, float* pml, int nkv, int nsplit, float scale, const int* dp) {
  __shared__ float s[GQ][CH];
  __shared__ float qs[GQ][HD];
  int kvh = blockIdx.x, sp = blockIdx.y, tid = threadIdx.x, w = tid >> 5, lane = tid & 31;
  int npos = *dp + 1, p0 = sp * CH, p1 = min(npos, p0 + CH), cnt = p1 - p0;
  size_t pidx = ((size_t)kvh * nsplit + sp) * GQ;
  if (cnt <= 0) { if (tid < GQ) { pml[2 * (pidx + tid)] = -INFINITY; pml[2 * (pidx + tid) + 1] = 0.f; } return; }
  for (int i = tid; i < GQ * HD; i += 256) qs[i / HD][i % HD] = q[(size_t)(kvh * GQ + i / HD) * HD + i % HD];
  __syncthreads();
  constexpr int PL = HD / 32;
  // This thread's part of every query row stays in registers: read once, not once a position (the shared-memory reads
  // were what limited this kernel, not the cache's bandwidth). K rows are fetched four at a time.
  constexpr int KB = 4;
  float qr[GQ][PL];
#pragma unroll
  for (int h = 0; h < GQ; h++)
#pragma unroll
    for (int i = 0; i < PL; i++) qr[h][i] = qs[h][lane + 32 * i];
  for (int p = w; p < cnt; p += 8 * KB) {
    float kv[KB][PL];
#pragma unroll
    for (int j = 0; j < KB; j++) {
      int pp = min(p + 8 * j, cnt - 1);
      const kvt* kp = kv_row(kc, (size_t)(p0 + pp) * nkv + kvh, HD);
      float ksc = kv_sc(kp, HD);
#pragma unroll
      for (int i = 0; i < PL; i++) kv[j][i] = kv_at(kp, lane + 32 * i, ksc);
    }
#pragma unroll
    for (int j = 0; j < KB; j++) {
      if (p + 8 * j >= cnt) break;
#pragma unroll
      for (int h = 0; h < GQ; h++) {
        float a = 0.f;
#pragma unroll
        for (int i = 0; i < PL; i++) a += qr[h][i] * kv[j][i];
        a = warp_sum(a);
        if (!lane) s[h][p + 8 * j] = a * scale;
      }
    }
  }
  __syncthreads();
  // per head: max and exp over the chunk (warp h handles head h)
  for (int h = w; h < GQ; h += 8) {
    float m = -INFINITY;
    for (int p = lane; p < cnt; p += 32) m = fmaxf(m, s[h][p]);
    m = warp_max(m);
    float l = 0.f;
    for (int p = lane; p < cnt; p += 32) { float e = __expf(s[h][p] - m); s[h][p] = e; l += e; }
    l = warp_sum(l);
    if (!lane) { pml[2 * (pidx + h)] = m; pml[2 * (pidx + h) + 1] = l; }
  }
  __syncthreads();
  // values: a warp owns every 8th position and all HD channels (PL a thread), so a weight is read once a position
  float acc[GQ][PL];
#pragma unroll
  for (int h = 0; h < GQ; h++)
#pragma unroll
    for (int i = 0; i < PL; i++) acc[h][i] = 0.f;
  for (int p = w; p < cnt; p += 8 * KB) {
    float v[KB][PL];
#pragma unroll
    for (int j = 0; j < KB; j++) {
      int pp = min(p + 8 * j, cnt - 1);
      const kvt* vr = kv_row(vc, (size_t)(p0 + pp) * nkv + kvh, HD);
      float vsc = kv_sc(vr, HD);
#pragma unroll
      for (int i = 0; i < PL; i++) v[j][i] = kv_at(vr, lane + 32 * i, vsc);
    }
#pragma unroll
    for (int j = 0; j < KB; j++) {
      if (p + 8 * j >= cnt) break;
#pragma unroll
      for (int h = 0; h < GQ; h++) {
        float g = s[h][p + 8 * j];
#pragma unroll
        for (int i = 0; i < PL; i++) acc[h][i] += g * v[j][i];
      }
    }
  }
  __syncthreads();
  // the eight warps' parts are added in a fixed order: the same input always gives the same bits (qs is free again)
  for (int t = 0; t < 8; t++) {
    if (w == t) {
#pragma unroll
      for (int h = 0; h < GQ; h++)
#pragma unroll
        for (int i = 0; i < PL; i++) qs[h][lane + 32 * i] = t ? qs[h][lane + 32 * i] + acc[h][i] : acc[h][i];
    }
    __syncthreads();
  }
  for (int i = tid; i < GQ * HD; i += 256) po[(pidx + i / HD) * HD + i % HD] = qs[i / HD][i % HD];
}
// out[head][d] = sum_s e^(m_s - M) o_s / sum_s e^(m_s - M) l_s ; grid n_head, block HD
extern "C" __global__ void k_attn_merge(const float* po, const float* pml, float* out, int nsplit, int gq, int hd, const int* dp, int ch) {
  int head = blockIdx.x, kvh = head / gq, h = head % gq, d = threadIdx.x;
  int used = (*dp + ch) / ch;
  if (used > nsplit) used = nsplit;
  float M = -INFINITY;
  for (int s2 = 0; s2 < used; s2++) M = fmaxf(M, pml[2 * (((size_t)kvh * nsplit + s2) * gq + h)]);
  float L = 0.f, o = 0.f;
  for (int s2 = 0; s2 < used; s2++) {
    size_t i = ((size_t)kvh * nsplit + s2) * gq + h;
    float f = __expf(pml[2 * i] - M);
    L += f * pml[2 * i + 1];
    if (d < hd) o += f * po[i * hd + d];
  }
  if (d < hd) out[(size_t)head * hd + d] = o / L;
}
// ================================================================================================ prompt reading (prefill)
// ---- dense: 8 activation rows per block row-group, grid (weight row tiles, ceil(B/8)); weights stream once per 8 rows
template <int T> __global__ void __launch_bounds__(256) k_mmvq_t(const u8* W0, size_t rb, const signed char* xq, const float* xd,
    float* Y, int ys, int n, int rows, int B, int G, int acc) {
  // NG groups of 8 activation rows per weight block: the block comes from memory once and is reused for 32 rows
  // (it was 8, so a 256-row chunk read every dense weight 32 times; now 8)
  constexpr int LPB = QK<T>::LPB, BE = QK<T>::BE, BB = QK<T>::BB, NR = 8, NG = 4;
  int nb = n / BE, g0 = blockIdx.y * NR * NG;
  int lane = threadIdx.x & 31, sub = lane / G, t = lane - sub * G;
  int r = (blockIdx.x * 8 + (threadIdx.x >> 5)) * (32 / G) + sub;
  float a[NG][NR];
#pragma unroll
  for (int q = 0; q < NG; q++)
#pragma unroll
    for (int j = 0; j < NR; j++) a[q][j] = 0.f;
  if (r < rows) {
    const u8* row = W0 + (size_t)r * rb;
    for (int b = t / LPB; b < nb; b += G / LPB) {
#pragma unroll
      for (int q = 0; q < NG; q++) {
        int base = g0 + q * NR, nr = min(NR, B - base);
        if (nr <= 0) break;
        const signed char* xp[NR]; const float* dp[NR];
#pragma unroll
        for (int j = 0; j < NR; j++) { int rr = base + (j < nr ? j : 0); xp[j] = xq + (size_t)rr * n + b * BE; dp[j] = xd + (size_t)rr * (n >> 5) + b * (BE / 32); }
        qdot_m<T, NR>(row + (size_t)b * BB, t % LPB, xp, dp, nr, a[q]);
      }
    }
  }
#pragma unroll
  for (int q = 0; q < NG; q++)
#pragma unroll
    for (int j = 0; j < NR; j++) { for (int o = G >> 1; o; o >>= 1) a[q][j] += __shfl_xor_sync(0xffffffff, a[q][j], o); }
  if (r < rows && !t) {
#pragma unroll
    for (int q = 0; q < NG; q++)
#pragma unroll
      for (int j = 0; j < NR; j++) {
        int gr = g0 + q * NR + j;
        if (gr < B) { float* p = Y + (size_t)gr * ys + r; if (acc) *p += a[q][j]; else *p = a[q][j]; }
      }
  }
}
// ---- dense, tensor cores (sm_80+): 64 weight rows x 64 activation rows per block, int8 mma m16n8k16.
// Each 256-value weight block is unpacked once into shared memory as int8 (Q4_K: 0..15 with a per-32 min;
// Q6_K: -32..31) with its per-16 scales; activations are the q8 rows (per-32 scales, per-16 sums for the mins).
#if __CUDA_ARCH__ >= 800
__device__ __forceinline__ void mma_s8_16816(int* c, int a0, int a1, int b0) {
  asm volatile("mma.sync.aligned.m16n8k16.row.col.s32.s8.s8.s32 {%0,%1,%2,%3}, {%4,%5}, {%6}, {%0,%1,%2,%3};"
               : "+r"(c[0]), "+r"(c[1]), "+r"(c[2]), "+r"(c[3]) : "r"(a0), "r"(a1), "r"(b0));
}
#endif
template <int T> __device__ __forceinline__ void mmq_unpack(const u8* blk, int h, signed char* dst, float* ws, float* wm) {
  // half h (0/1) of one 256-value block: 128 int8 values into dst, scales/mins for its 8 groups of 16 (Q8_0: 8 blocks)
  if constexpr (T == T_Q4_K) {
    float d = h2f(blk), dm = h2f(blk + 2);
    const u8* qs = blk + 16;
#pragma unroll
    for (int s = 4 * h; s < 4 * h + 4; s++) {
      float sc, mn; get_sm(s, blk + 4, sc, mn);
      ws[2 * s - 8 * h] = ws[2 * s + 1 - 8 * h] = d * sc; wm[2 * s - 8 * h] = wm[2 * s + 1 - 8 * h] = dm * mn;
      const unsigned* q = (const unsigned*)(qs + 32 * (s >> 1));
      unsigned* o = (unsigned*)(dst + 32 * (s - 4 * h));
#pragma unroll
      for (int i = 0; i < 8; i++) o[i] = (s & 1) ? (q[i] >> 4) & 0x0F0F0F0Fu : q[i] & 0x0F0F0F0Fu;
    }
  } else if constexpr (T == T_Q5_K) {
    // 176-byte blocks: d, dmin, 12 scale bytes, 32 high-bit bytes (bit s = sub-block s), 128 low-nibble bytes;
    // values 0..31 with a per-32 min, like Q4_K plus one bit
    float d = h2f(blk), dm = h2f(blk + 2);
    const u8* qh = blk + 16; const u8* qs = blk + 48;
#pragma unroll
    for (int s = 4 * h; s < 4 * h + 4; s++) {
      float sc, mn; get_sm(s, blk + 4, sc, mn);
      ws[2 * s - 8 * h] = ws[2 * s + 1 - 8 * h] = d * sc; wm[2 * s - 8 * h] = wm[2 * s + 1 - 8 * h] = dm * mn;
      const unsigned* q = (const unsigned*)(qs + 32 * (s >> 1));
      const unsigned* hb = (const unsigned*)qh;
      unsigned* o = (unsigned*)(dst + 32 * (s - 4 * h));
#pragma unroll
      for (int i = 0; i < 8; i++) {
        unsigned lo = (s & 1) ? (q[i] >> 4) & 0x0F0F0F0Fu : q[i] & 0x0F0F0F0Fu;
        o[i] = lo | (((hb[i] >> s) & 0x01010101u) << 4);
      }
    }
  } else if constexpr (T == T_Q8_0) {
    // 256 values = 8 blocks of 34 bytes (fp16 scale + 32 int8), only 2-byte aligned: copied as 16-bit halves
#pragma unroll
    for (int j = 0; j < 4; j++) {
      const u8* b8 = blk + 34 * (4 * h + j);
      float d = h2f(b8);
      ws[2 * j] = ws[2 * j + 1] = d; wm[2 * j] = wm[2 * j + 1] = 0.f;
      const unsigned short* s = (const unsigned short*)(b8 + 2);
      unsigned* o = (unsigned*)(dst + 32 * j);
#pragma unroll
      for (int i = 0; i < 8; i++) o[i] = (unsigned)s[2 * i] | ((unsigned)s[2 * i + 1] << 16);
    }
  } else {  // Q6_K
    float d = h2f(blk + 208);
    const u8* ql = blk + 64 * h; const u8* qh = blk + 128 + 32 * h; const signed char* sc = (const signed char*)(blk + 192) + 8 * h;
#pragma unroll
    for (int i = 0; i < 8; i++) { ws[i] = d * (float)sc[i]; wm[i] = 0.f; }
    // Q6_K blocks are 210 bytes: only 2-byte aligned, so 32-bit values are read as two halves
    auto ld32 = [](const u8* p) { const unsigned short* s = (const unsigned short*)p; return (unsigned)s[0] | ((unsigned)s[1] << 16); };
    for (int l = 0; l < 32; l += 4) {
      unsigned L0 = ld32(ql + l), L1 = ld32(ql + l + 32), H = ld32(qh + l);
      unsigned v0 = (L0 & 0x0F0F0F0Fu) | ((H & 0x03030303u) << 4), v1 = (L1 & 0x0F0F0F0Fu) | (((H >> 2) & 0x03030303u) << 4);
      unsigned v2 = ((L0 >> 4) & 0x0F0F0F0Fu) | (((H >> 4) & 0x03030303u) << 4), v3 = ((L1 >> 4) & 0x0F0F0F0Fu) | (((H >> 6) & 0x03030303u) << 4);
      // subtract 32 from each byte (values 0..63 -> -32..31): per-byte subtract without borrow across bytes
      *(unsigned*)(dst + l) = __vsub4(v0, 0x20202020u); *(unsigned*)(dst + l + 32) = __vsub4(v1, 0x20202020u);
      *(unsigned*)(dst + l + 64) = __vsub4(v2, 0x20202020u); *(unsigned*)(dst + l + 96) = __vsub4(v3, 0x20202020u);
    }
  }
}
// shared by k_mmq and k_mmq_g: one 256-value K block from shared memory into the 16x64 accumulators of this warp.
// Q4_K/Q5_K: one m16n8k32 per 32-value group (their scales and mins are per 32), x mins folded in as xs*sum(q8);
// Q6_K: m16n8k16 per 16-value group (per-16 scales, no mins).
#if __CUDA_ARCH__ >= 800
__device__ __forceinline__ void mma_s8_16832(int* c, int a0, int a1, int a2, int a3, int b0, int b1) {
  asm volatile("mma.sync.aligned.m16n8k32.row.col.s32.s8.s8.s32 {%0,%1,%2,%3}, {%4,%5,%6,%7}, {%8,%9}, {%0,%1,%2,%3};"
               : "+r"(c[0]), "+r"(c[1]), "+r"(c[2]), "+r"(c[3]) : "r"(a0), "r"(a1), "r"(a2), "r"(a3), "r"(b0), "r"(b1));
}
#endif
template <int T, int KS> __device__ __forceinline__ void mmq_block(const signed char* Wq, const signed char* Xq, const float (*Ws)[16],
    const float (*Wm)[16], const float (*Xs)[8], const float (*Xm)[8], float (*accf)[4], int wr, int g, int q4, int ntl) {
#if __CUDA_ARCH__ >= 800
  if constexpr (T == T_Q6_K) {
#pragma unroll 4
    for (int gi = 0; gi < 16; gi++) {
      int a0 = *(const int*)(Wq + (wr + g) * KS + gi * 16 + q4 * 4);
      int a1 = *(const int*)(Wq + (wr + g + 8) * KS + gi * 16 + q4 * 4);
      float ws0 = Ws[wr + g][gi], ws1 = Ws[wr + g + 8][gi];
#pragma unroll
      for (int nt = 0; nt < 8; nt++) {
        if (nt >= ntl) break;
        int b0 = *(const int*)(Xq + (nt * 8 + g) * KS + gi * 16 + q4 * 4);
        int c[4] = {0, 0, 0, 0};
        mma_s8_16816(c, a0, a1, b0);
        int ta = nt * 8 + q4 * 2;
        float xa = Xs[ta][gi >> 1], xb = Xs[ta + 1][gi >> 1];
        accf[nt][0] = fmaf(xa * ws0, (float)c[0], accf[nt][0]);
        accf[nt][1] = fmaf(xb * ws0, (float)c[1], accf[nt][1]);
        accf[nt][2] = fmaf(xa * ws1, (float)c[2], accf[nt][2]);
        accf[nt][3] = fmaf(xb * ws1, (float)c[3], accf[nt][3]);
      }
    }
  } else {
#pragma unroll 2
    for (int gi = 0; gi < 8; gi++) {
      const signed char* wa = Wq + (wr + g) * KS + gi * 32 + q4 * 4;
      const signed char* wb = Wq + (wr + g + 8) * KS + gi * 32 + q4 * 4;
      int a0 = *(const int*)wa, a1 = *(const int*)wb, a2 = *(const int*)(wa + 16), a3 = *(const int*)(wb + 16);
      float ws0 = Ws[wr + g][2 * gi], ws1 = Ws[wr + g + 8][2 * gi], wm0 = Wm[wr + g][2 * gi], wm1 = Wm[wr + g + 8][2 * gi];
#pragma unroll
      for (int nt = 0; nt < 8; nt++) {
        if (nt >= ntl) break;
        const signed char* xp = Xq + (nt * 8 + g) * KS + gi * 32 + q4 * 4;
        int c[4] = {0, 0, 0, 0};
        mma_s8_16832(c, a0, a1, a2, a3, *(const int*)xp, *(const int*)(xp + 16));
        int ta = nt * 8 + q4 * 2;
        float xa = Xs[ta][gi], xb = Xs[ta + 1][gi], ma = Xm[ta][gi], mb = Xm[ta + 1][gi];
        accf[nt][0] = fmaf(xa * ws0, (float)c[0], fmaf(-wm0, ma, accf[nt][0]));
        accf[nt][1] = fmaf(xb * ws0, (float)c[1], fmaf(-wm0, mb, accf[nt][1]));
        accf[nt][2] = fmaf(xa * ws1, (float)c[2], fmaf(-wm1, ma, accf[nt][2]));
        accf[nt][3] = fmaf(xb * ws1, (float)c[3], fmaf(-wm1, mb, accf[nt][3]));
      }
    }
  }
#endif
}
// activations of one token row for K block b: half h (128 values) into Xq, its 4 per-32 scales and xs*sum(q8) terms
template <int KS> __device__ __forceinline__ void mmq_load_x(const signed char* xq, const float* xd, int src, int n, int b, int tt, int h,
    signed char* Xq, float (*Xs)[8], float (*Xm)[8]) {
  signed char* dst = Xq + tt * KS + 128 * h;
  if (src >= 0) {
    const int4* sp = (const int4*)(xq + (size_t)src * n + (size_t)b * 256 + 128 * h);
    int sums[4] = {0, 0, 0, 0};
#pragma unroll
    for (int i = 0; i < 8; i++) {
      int4 v = sp[i]; ((int4*)dst)[i] = v;
      sums[i >> 1] += __dp4a(v.x, 0x01010101, __dp4a(v.y, 0x01010101, __dp4a(v.z, 0x01010101, __dp4a(v.w, 0x01010101, 0))));
    }
#pragma unroll
    for (int i = 0; i < 4; i++) { float s = xd[(size_t)src * (n >> 5) + (size_t)b * 8 + 4 * h + i]; Xs[tt][4 * h + i] = s; Xm[tt][4 * h + i] = s * (float)sums[i]; }
  } else {
#pragma unroll
    for (int i = 0; i < 8; i++) ((int4*)dst)[i] = make_int4(0, 0, 0, 0);
#pragma unroll
    for (int i = 0; i < 4; i++) { Xs[tt][4 * h + i] = 0.f; Xm[tt][4 * h + i] = 0.f; }
  }
}
// k_mmq with the next K block's raw weights and activations prefetched into registers during the mma loop
// (Q4_K/Q5_K: weight halves are warp-uniform, so the unpack runs from registers with compile-time byte offsets).
template <int T> __device__ __forceinline__ void mmq_fetch_w(const u8* blk, int h, int4* raw) {
  const int4* p = (const int4*)blk;
  raw[0] = p[0];
  if constexpr (T == T_Q5_K) {
    raw[1] = p[1]; raw[2] = p[2];
#pragma unroll
    for (int i = 0; i < 4; i++) raw[3 + i] = p[3 + 4 * h + i];
  } else {
#pragma unroll
    for (int i = 0; i < 4; i++) raw[1 + i] = p[1 + 4 * h + i];
  }
}
template <int T> __device__ __forceinline__ void mmq_unpack_r(const int4* raw, int h, signed char* dst, float* ws, float* wm) {
  unsigned hx = (unsigned)raw[0].x;
  float d = dh2f(dh16{(unsigned short)(hx & 0xffff)}), dm = dh2f(dh16{(unsigned short)(hx >> 16)});
  unsigned Y = (unsigned)raw[0].y, Z = (unsigned)raw[0].z, Wd = (unsigned)raw[0].w;
  constexpr int QB = (T == T_Q5_K) ? 3 : 1;
#pragma unroll
  for (int j = 0; j < 4; j++) {
    unsigned yj = (Y >> (8 * j)) & 0xFF, zj = (Z >> (8 * j)) & 0xFF, wj = (Wd >> (8 * j)) & 0xFF;
    float sc, mn;
    if (h == 0) { sc = (float)(yj & 63); mn = (float)(zj & 63); }
    else { sc = (float)((wj & 0xF) | ((yj >> 6) << 4)); mn = (float)((wj >> 4) | ((zj >> 6) << 4)); }
    ws[2 * j] = ws[2 * j + 1] = d * sc; wm[2 * j] = wm[2 * j + 1] = dm * mn;
    const int4 q0 = raw[QB + 2 * (j >> 1)], q1 = raw[QB + 2 * (j >> 1) + 1];
    unsigned qw[8] = {(unsigned)q0.x, (unsigned)q0.y, (unsigned)q0.z, (unsigned)q0.w, (unsigned)q1.x, (unsigned)q1.y, (unsigned)q1.z, (unsigned)q1.w};
    unsigned o[8];
#pragma unroll
    for (int i = 0; i < 8; i++) o[i] = (j & 1) ? (qw[i] >> 4) & 0x0F0F0F0Fu : qw[i] & 0x0F0F0F0Fu;
    if constexpr (T == T_Q5_K) {
      int s = 4 * h + j;
      unsigned hb[8] = {(unsigned)raw[1].x, (unsigned)raw[1].y, (unsigned)raw[1].z, (unsigned)raw[1].w,
                        (unsigned)raw[2].x, (unsigned)raw[2].y, (unsigned)raw[2].z, (unsigned)raw[2].w};
#pragma unroll
      for (int i = 0; i < 8; i++) o[i] |= ((hb[i] >> s) & 0x01010101u) << 4;
    }
    int4* od = (int4*)(dst + 32 * j);
    od[0] = make_int4((int)o[0], (int)o[1], (int)o[2], (int)o[3]);
    od[1] = make_int4((int)o[4], (int)o[5], (int)o[6], (int)o[7]);
  }
}
// K loop shared by k_mmq and k_mmq_g. Q4_K/Q5_K: the next block's raw weight bytes and activation row are fetched
// into registers while the tensor cores work on this one, and unpacked from registers with compile-time offsets
// (weights: two warps per half block, so the half is warp-uniform). Q6_K keeps the direct path.
// xsrc: this thread's activation row (tid / 2), -1 for an empty row.
template <int T, int KS> __device__ __forceinline__ void mmq_run(const u8* W, size_t rb, int rows, int r0, const signed char* xq,
    const float* xd, int n, int xsrc, int ntl, signed char* Wq, signed char* Xq, float (*Ws)[16], float (*Wm)[16],
    float (*Xs)[8], float (*Xm)[8], float (*accf)[4]) {
#if __CUDA_ARCH__ >= 800
  constexpr int BB = QK<T>::BB;
  int tid = threadIdx.x, warp = tid >> 5, lane = tid & 31, g = lane >> 2, q4 = lane & 3;
  int nb = n / 256;
  if constexpr (T == T_Q4_K || T == T_Q5_K) {
    constexpr int NR = (T == T_Q5_K) ? 7 : 5;
    int wr_ = tid & 63, wh = tid >> 6, r = r0 + wr_;
    int xt = tid >> 1, xh = tid & 1;
    bool ok = xsrc >= 0;
    const u8* wrow = W + (size_t)min(r, rows - 1) * rb;
    const signed char* xrow = xq + (size_t)(ok ? xsrc : 0) * n + 128 * xh;
    const float* drow = xd + (size_t)(ok ? xsrc : 0) * (n >> 5) + 4 * xh;
    int4 raw[NR], xr[8];
    float xs4[4];
    mmq_fetch_w<T>(wrow, wh, raw);
#pragma unroll
    for (int i = 0; i < 8; i++) xr[i] = ((const int4*)xrow)[i];
#pragma unroll
    for (int i = 0; i < 4; i++) xs4[i] = drow[i];
    for (int b = 0; b < nb; b++) {
      {
        signed char* dst = Wq + wr_ * KS + 128 * wh;
        if (r < rows) mmq_unpack_r<T>(raw, wh, dst, &Ws[wr_][8 * wh], &Wm[wr_][8 * wh]);
        else { for (int i = 0; i < 8; i++) { ((int4*)dst)[i] = make_int4(0, 0, 0, 0); Ws[wr_][8 * wh + i] = 0.f; Wm[wr_][8 * wh + i] = 0.f; } }
        signed char* xdst = Xq + xt * KS + 128 * xh;
        int sums[4] = {0, 0, 0, 0};
#pragma unroll
        for (int i = 0; i < 8; i++) {
          int4 v = ok ? xr[i] : make_int4(0, 0, 0, 0);
          ((int4*)xdst)[i] = v;
          sums[i >> 1] += __dp4a(v.x, 0x01010101, __dp4a(v.y, 0x01010101, __dp4a(v.z, 0x01010101, __dp4a(v.w, 0x01010101, 0))));
        }
#pragma unroll
        for (int i = 0; i < 4; i++) { float s = ok ? xs4[i] : 0.f; Xs[xt][4 * xh + i] = s; Xm[xt][4 * xh + i] = s * (float)sums[i]; }
      }
      __syncthreads();
      if (b + 1 < nb) {   // next block in flight while the tensor cores work
        mmq_fetch_w<T>(wrow + (size_t)(b + 1) * BB, wh, raw);
#pragma unroll
        for (int i = 0; i < 8; i++) xr[i] = ((const int4*)(xrow + (size_t)(b + 1) * 256))[i];
#pragma unroll
        for (int i = 0; i < 4; i++) xs4[i] = drow[(b + 1) * 8 + i];
      }
      mmq_block<T, KS>(Wq, Xq, Ws, Wm, Xs, Xm, accf, warp * 16, g, q4, ntl);
      __syncthreads();
    }
  } else {
    constexpr int BS = (T == T_Q8_0) ? 8 * 34 : BB;   // bytes per 256 values
    for (int b = 0; b < nb; b++) {
      {
        int rr = tid >> 1, h = tid & 1, r = r0 + rr;
        signed char* dst = Wq + rr * KS + 128 * h;
        if (r < rows) mmq_unpack<T>(W + (size_t)r * rb + (size_t)b * BS, h, dst, &Ws[rr][8 * h], &Wm[rr][8 * h]);
        else { for (int i = 0; i < 8; i++) { ((int4*)dst)[i] = make_int4(0, 0, 0, 0); Ws[rr][8 * h + i] = 0.f; Wm[rr][8 * h + i] = 0.f; } }
      }
      mmq_load_x<KS>(xq, xd, xsrc, n, b, tid >> 1, tid & 1, Xq, Xs, Xm);
      __syncthreads();
      mmq_block<T, KS>(Wq, Xq, Ws, Wm, Xs, Xm, accf, warp * 16, g, q4, ntl);
      __syncthreads();
    }
  }
#endif
}
template <int T> __global__ void __launch_bounds__(128) k_mmq(const u8* W, size_t rb, const signed char* xq, const float* xd,
    float* Y, int ys, int n, int rows, int B, int acc) {
#if __CUDA_ARCH__ >= 800
  constexpr int TR = 64, TT = 64, KS = 272;
  __shared__ __align__(16) signed char Wq[TR * KS];
  __shared__ __align__(16) signed char Xq[TT * KS];
  __shared__ float Ws[TR][16], Wm[TR][16], Xs[TT][8], Xm[TT][8];
  int tid = threadIdx.x, warp = tid >> 5, lane = tid & 31, g = lane >> 2, q4 = lane & 3;
  int r0 = blockIdx.x * TR, t0 = blockIdx.y * TT;
  float accf[8][4];
#pragma unroll
  for (int i = 0; i < 8; i++) { accf[i][0] = accf[i][1] = accf[i][2] = accf[i][3] = 0.f; }
  int tok = t0 + (tid >> 1);
  mmq_run<T, KS>(W, rb, rows, r0, xq, xd, n, tok < B ? tok : -1, min(8, (B - t0 + 7) >> 3), Wq, Xq, Ws, Wm, Xs, Xm, accf);
  int ra = r0 + warp * 16 + g, rb2 = ra + 8;
#pragma unroll
  for (int nt = 0; nt < 8; nt++) {
    int ta = t0 + nt * 8 + q4 * 2, tb = ta + 1;
    float v[4] = {accf[nt][0], accf[nt][1], accf[nt][2], accf[nt][3]};
    int rr[4] = {ra, ra, rb2, rb2}, tk[4] = {ta, tb, ta, tb};
#pragma unroll
    for (int i = 0; i < 4; i++) if (rr[i] < rows && tk[i] < B) { float* p = Y + (size_t)tk[i] * ys + rr[i]; if (acc) *p += v[i]; else *p = v[i]; }
  }
#endif
}
// ---- experts on tensor cores: one tile = up to 64 (token, expert) pairs of one expert (k_group with ts = 64).
// which: 0 gate, 1 up, 2 down (the expert's pointer-table entry); activation row of pair p = p / div
// (div = k for gate/up: the token's q8 row; 1 for down: the pair's own q8 row). Output O[p * rows + r].
template <int T> __global__ void __launch_bounds__(128) k_mmq_g(const unsigned long long* eptr, int l, int n_exp, const int* tiles, const int* ntiles,
    const int* order, int div, int which, const signed char* xq, const float* xd, float* O, int n, int rows) {
#if __CUDA_ARCH__ >= 800
  constexpr int TR = 64, TT = 64, KS = 272;
  if ((int)blockIdx.y >= *ntiles) return;
  __shared__ __align__(16) signed char Wq[TR * KS];
  __shared__ __align__(16) signed char Xq[TT * KS];
  __shared__ float Ws[TR][16], Wm[TR][16], Xs[TT][8], Xm[TT][8];
  int e = tiles[3 * blockIdx.y], st = tiles[3 * blockIdx.y + 1], cnt = tiles[3 * blockIdx.y + 2];
  const u8* W = (const u8*)eptr[3 * ((size_t)l * n_exp + e) + which];
  int tid = threadIdx.x, warp = tid >> 5, lane = tid & 31, g = lane >> 2, q4 = lane & 3;
  int r0 = blockIdx.x * TR;
  float accf[8][4];
#pragma unroll
  for (int i = 0; i < 8; i++) { accf[i][0] = accf[i][1] = accf[i][2] = accf[i][3] = 0.f; }
  int my_tt = tid >> 1;
  mmq_run<T, KS>(W, rb_of<T>(n), rows, r0, xq, xd, n, my_tt < cnt ? order[st + my_tt] / div : -1, (cnt + 7) >> 3, Wq, Xq, Ws, Wm, Xs, Xm, accf);
  int ra = r0 + warp * 16 + g, rb2 = ra + 8;
#pragma unroll
  for (int nt = 0; nt < 8; nt++) {
    int ta = nt * 8 + q4 * 2;
    float v[4] = {accf[nt][0], accf[nt][1], accf[nt][2], accf[nt][3]};
    int rr[4] = {ra, ra, rb2, rb2}, tk[4] = {ta, ta + 1, ta, ta + 1};
#pragma unroll
    for (int i = 0; i < 4; i++) if (rr[i] < rows && tk[i] < cnt) O[(size_t)order[st + tk[i]] * rows + rr[i]] = v[i];
  }
#endif
}
// ---- experts grouped: pairs sorted by expert, tiles of up to 8 pairs of one expert; weights stream once per tile
// group: one block of 1024 threads. pairs i = b*k + t (expert EIDB[b*16+t]); outputs order[] (pairs sorted by expert),
// tiles[3*j] = (expert, start, count), ntiles.
// a tile = up to GRP_TILE pairs of one expert; the expert's weights are read once per tile (was 8 pairs)
#define GRP_TILE 8
extern "C" __global__ void k_group(const int* eid, int B, int k, int n_exp, int* order, int* tiles, int* ntiles, int ts) {
  __shared__ int cnt[1024], off[1024], tbase[1024];
  int tid = threadIdx.x, np = B * k;
  for (int e = tid; e < n_exp; e += blockDim.x) cnt[e] = 0;
  __syncthreads();
  for (int i = tid; i < np; i += blockDim.x) atomicAdd(&cnt[eid[(i / k) * 16 + i % k]], 1);
  __syncthreads();
  if (tid == 0) {
    int o = 0, tb = 0;
    for (int e = 0; e < n_exp; e++) { off[e] = o; tbase[e] = tb; o += cnt[e]; tb += (cnt[e] + ts - 1) / ts; }
    *ntiles = tb;
  }
  __syncthreads();
  for (int e = tid; e < n_exp; e += blockDim.x) {
    int c = cnt[e], nt = (c + ts - 1) / ts;
    for (int j = 0; j < nt; j++) { int ti = tbase[e] + j; tiles[3 * ti] = e; tiles[3 * ti + 1] = off[e] + ts * j; tiles[3 * ti + 2] = min(ts, c - ts * j); }
    cnt[e] = 0;
  }
  __syncthreads();
  for (int i = tid; i < np; i += blockDim.x) { int e = eid[(i / k) * 16 + i % k]; int s = atomicAdd(&cnt[e], 1); order[off[e] + s] = i; }
}
// gate/up for one tile: a[pair][r] = silu(g) * u ; x rows are token rows (pair / k) of the q8 activations
template <int T> __global__ void __launch_bounds__(256) k_grp_gu(const unsigned long long* eptr, int l, int n_exp, const int* tiles, const int* ntiles,
    const int* order, int k, const signed char* xq, const float* xd, float* A, int n, int rows, int G) {
  constexpr int LPB = QK<T>::LPB, BE = QK<T>::BE, BB = QK<T>::BB, NR = 8, NG = GRP_TILE / 8;
  if ((int)blockIdx.y >= *ntiles) return;
  int e = tiles[3 * blockIdx.y], st = tiles[3 * blockIdx.y + 1], ntot = tiles[3 * blockIdx.y + 2];
  size_t key = (size_t)l * n_exp + e;
  const u8* Wg = (const u8*)eptr[3 * key]; const u8* Wu = (const u8*)eptr[3 * key + 1];
  int nb = n / BE, lane = threadIdx.x & 31, sub = lane / G, t = lane - sub * G;
  int r = (blockIdx.x * 8 + (threadIdx.x >> 5)) * (32 / G) + sub;
  float g[NG][NR], u[NG][NR];
#pragma unroll
  for (int q = 0; q < NG; q++)
#pragma unroll
    for (int j = 0; j < NR; j++) { g[q][j] = 0.f; u[q][j] = 0.f; }
  if (r < rows) {
    const u8* rg = Wg + (size_t)r * rb_of<T>(n); const u8* ru = Wu + (size_t)r * rb_of<T>(n);
    for (int b = t / LPB; b < nb; b += G / LPB) {
#pragma unroll
      for (int q = 0; q < NG; q++) {
        int nr = min(NR, ntot - q * NR);
        if (nr <= 0) break;
        const signed char* xp[NR]; const float* dp[NR];
#pragma unroll
        for (int j = 0; j < NR; j++) { int tk = order[st + q * NR + (j < nr ? j : 0)] / k; xp[j] = xq + (size_t)tk * n + b * BE; dp[j] = xd + (size_t)tk * (n >> 5) + b * (BE / 32); }
        qdot_m<T, NR>(rg + (size_t)b * BB, t % LPB, xp, dp, nr, g[q]);
        qdot_m<T, NR>(ru + (size_t)b * BB, t % LPB, xp, dp, nr, u[q]);
      }
    }
  }
#pragma unroll
  for (int q = 0; q < NG; q++)
#pragma unroll
    for (int j = 0; j < NR; j++) { for (int o = G >> 1; o; o >>= 1) { g[q][j] += __shfl_xor_sync(0xffffffff, g[q][j], o); u[q][j] += __shfl_xor_sync(0xffffffff, u[q][j], o); } }
  if (r < rows && !t) {
#pragma unroll
    for (int q = 0; q < NG; q++)
#pragma unroll
      for (int j = 0; j < NR; j++) if (q * NR + j < ntot) { int pr = order[st + q * NR + j]; A[(size_t)pr * rows + r] = g[q][j] / (1.f + __expf(-g[q][j])) * u[q][j]; }
  }
}
// down for one tile: O[pair][r] = Wd[r] . a_pair (q8 rows per pair)
template <int T> __global__ void __launch_bounds__(256) k_grp_down(const unsigned long long* eptr, int l, int n_exp, const int* tiles, const int* ntiles,
    const int* order, const signed char* xq, const float* xd, float* O, int n, int rows, int G) {
  constexpr int LPB = QK<T>::LPB, BE = QK<T>::BE, BB = QK<T>::BB, NR = 8, NG = GRP_TILE / 8;
  if ((int)blockIdx.y >= *ntiles) return;
  int e = tiles[3 * blockIdx.y], st = tiles[3 * blockIdx.y + 1], ntot = tiles[3 * blockIdx.y + 2];
  size_t key = (size_t)l * n_exp + e;
  const u8* Wd = (const u8*)eptr[3 * key + 2];
  int nb = n / BE, lane = threadIdx.x & 31, sub = lane / G, t = lane - sub * G;
  int r = (blockIdx.x * 8 + (threadIdx.x >> 5)) * (32 / G) + sub;
  float a[NG][NR];
#pragma unroll
  for (int q = 0; q < NG; q++)
#pragma unroll
    for (int j = 0; j < NR; j++) a[q][j] = 0.f;
  if (r < rows) {
    const u8* rw = Wd + (size_t)r * rb_of<T>(n);
    for (int b = t / LPB; b < nb; b += G / LPB) {
#pragma unroll
      for (int q = 0; q < NG; q++) {
        int nr = min(NR, ntot - q * NR);
        if (nr <= 0) break;
        const signed char* xp[NR]; const float* dp[NR];
#pragma unroll
        for (int j = 0; j < NR; j++) { int pr = order[st + q * NR + (j < nr ? j : 0)]; xp[j] = xq + (size_t)pr * n + b * BE; dp[j] = xd + (size_t)pr * (n >> 5) + b * (BE / 32); }
        qdot_m<T, NR>(rw + (size_t)b * BB, t % LPB, xp, dp, nr, a[q]);
      }
    }
  }
#pragma unroll
  for (int q = 0; q < NG; q++)
#pragma unroll
    for (int j = 0; j < NR; j++) { for (int o = G >> 1; o; o >>= 1) a[q][j] += __shfl_xor_sync(0xffffffff, a[q][j], o); }
  if (r < rows && !t) {
#pragma unroll
    for (int q = 0; q < NG; q++)
#pragma unroll
      for (int j = 0; j < NR; j++) if (q * NR + j < ntot) O[(size_t)order[st + q * NR + j] * rows + r] = a[q][j];
  }
}
// X[b][j] += sum_t w[b*16+t] * O[(b*k+t)][j]   (fixed order: deterministic); grid (ceil(n/256), B)
extern "C" __global__ void k_combine_rows(const float* O, const float* w, int k, float* X, int n) {
  int j = blockIdx.x * blockDim.x + threadIdx.x, b = blockIdx.y;
  if (j >= n) return;
  float a = 0.f;
  for (int t = 0; t < k; t++) a += w[b * 16 + t] * O[((size_t)b * k + t) * n + j];
  X[(size_t)b * n + j] += a;
}
// shared expert weight per row: sg[b] -> sigmoid, applied while adding the shared output: X[b][j] += sig(sg[b]) * S[b][j]
extern "C" __global__ void k_add_sig(float* X, const float* S, const float* sg, int n) {
  int j = blockIdx.x * blockDim.x + threadIdx.x, b = blockIdx.y;
  if (j >= n) return;
  float w = sg ? 1.f / (1.f + __expf(-sg[b])) : 1.f;
  X[(size_t)b * n + j] += w * S[(size_t)b * n + j];
}
// RoPE (neox) for B rows x nh heads at positions p0 + b; grid (nh, B)
extern "C" __global__ void k_rope_rows(float* x, int hd, int rd, int p0, float theta, int nh) {
  int i = threadIdx.x, h = blockIdx.x, b = blockIdx.y;
  if (i >= rd / 2) return;
  float* v = x + ((size_t)b * nh + h) * hd;
  float a = (float)(p0 + b) * powf(theta, -2.f * i / rd), c = cosf(a), s = sinf(a);
  float x0 = v[i], x1 = v[i + rd / 2];
  v[i] = x0 * c - x1 * s; v[i + rd / 2] = x0 * s + x1 * c;
}
// causal conv + SiLU over B rows in order (thread = channel; its K-1 taps stay in registers); x rows stride xs, y rows stride C
extern "C" __global__ void k_conv_seq(const float* x, int xs, float* st, const float* w, float* y, int C, int K, int B) {
  int c = blockIdx.x * blockDim.x + threadIdx.x;
  if (c >= C || K > 8) return;
  float tap[8], wc[8];
  for (int k = 0; k < K; k++) wc[k] = w[(size_t)c * K + k];
  for (int k = 0; k < K - 1; k++) tap[k] = st[(size_t)c * (K - 1) + k];
  for (int b = 0; b < B; b++) {
    float xv = x[(size_t)b * xs + c];
    float a = wc[K - 1] * xv;
    for (int k = 0; k < K - 1; k++) a += wc[k] * tap[k];
    for (int k = 0; k < K - 2; k++) tap[k] = tap[k + 1];
    tap[K - 2] = xv;
    y[(size_t)b * C + c] = a / (1.f + __expf(-a));
  }
  for (int k = 0; k < K - 1; k++) st[(size_t)c * (K - 1) + k] = tap[k];
}
// Gated DeltaNet over B rows in order, state held in registers for the whole chunk (k_delta_p, looped).
// qkv rows stride C (conv output), beta/alpha rows stride bs, raw output rows [B][nvh][dv]
template <int DK> __global__ void __launch_bounds__(256) k_delta_seq(const float* qkv, int C, const float* braw, const float* araw, int bs,
    const float* A, const float* dtb, float* S_all, float* oraw, int nvh, int nkh, int dv, int kmap, int B) {
  __shared__ float qs[DK], ks[DK], red[4][64];
  int h = blockIdx.x, tid = threadIdx.x, jc = tid & 63, part = tid >> 6, j = blockIdx.y * 64 + jc;
  int kh = kmap == 0 ? h / (nvh / nkh) : h % nkh;
  constexpr int P = DK / 4;
  int i0 = part * P;
  float* S = S_all + (size_t)h * DK * dv;
  bool on = j < dv;
  float c[P];
#pragma unroll
  for (int i = 0; i < P; i++) c[i] = on ? S[(size_t)(i0 + i) * dv + j] : 0.f;
  float Ah = A[h], dth = dtb[h];
  for (int b = 0; b < B; b++) {
    const float* row = qkv + (size_t)b * C;
    const float* q = row + (size_t)kh * DK;
    const float* k = row + (size_t)nkh * DK + (size_t)kh * DK;
    const float* v = row + (size_t)2 * nkh * DK + (size_t)h * dv;
    float sq = 0.f, sk = 0.f;
    for (int i = tid; i < DK; i += blockDim.x) { float a = q[i], bb = k[i]; qs[i] = a; ks[i] = bb; sq += a * a; sk += bb * bb; }
    sq = block_sum(sq);
    sk = block_sum(sk);
    float rq = rsqrtf(sq + 1e-6f) * rsqrtf((float)DK), rk = rsqrtf(sk + 1e-6f);
    float sp = araw[(size_t)b * bs + h] + dth;
    sp = sp > 20.f ? sp : log1pf(__expf(sp));
    float g = __expf(Ah * sp), beta = 1.f / (1.f + __expf(-braw[(size_t)b * bs + h]));
    float kvp = 0.f;
#pragma unroll
    for (int i = 0; i < P; i++) { c[i] *= g; kvp += c[i] * (ks[i0 + i] * rk); }
    red[part][jc] = kvp;
    __syncthreads();
    float kv = red[0][jc] + red[1][jc] + red[2][jc] + red[3][jc];
    __syncthreads();
    float dl = on ? (v[j] - kv) * beta : 0.f;
    float op = 0.f;
#pragma unroll
    for (int i = 0; i < P; i++) { c[i] += (ks[i0 + i] * rk) * dl; op += c[i] * (qs[i0 + i] * rq); }
    red[part][jc] = op;
    __syncthreads();
    if (part == 0 && on) oraw[((size_t)b * nvh + h) * dv + j] = red[0][jc] + red[1][jc] + red[2][jc] + red[3][jc];
    __syncthreads();
  }
#pragma unroll
  for (int i = 0; i < P; i++) if (on) S[(size_t)(i0 + i) * dv + j] = c[i];
}
// Causal attention for a chunk of B query rows at positions p0.. (their K/V already in the cache).
// grid (n_kv, ceil(B/QT)), 256 threads = head dim; QT rows x GQ heads of one KV group per block, K tiles in shared memory,
// online softmax, every thread keeps QT*GQ accumulators for its dimension. q rows [B][H][HD], out rows [B][H][HD].
template <int HD, int GQ, int QT, int KT> __global__ void __launch_bounds__(256) k_attn_pf(const float* Q, const kvt* kc, const kvt* vc,
    float* out, int nkv, int H, int p0, int B, float scale) {
  extern __shared__ float sm[];
  float* qs = sm;                                  // [QT*GQ][HD]
  float* ps = qs + QT * GQ * HD;                   // [QT*GQ][KT]
  float* mx = ps + QT * GQ * KT;                   // [QT*GQ]
  float* lsum = mx + QT * GQ;                      // [QT*GQ]
  float* fac = lsum + QT * GQ;                     // [QT*GQ]
  constexpr int KS = HD + 2;                       // padded row: lanes on different positions hit different banks
  dh16* ks = (dh16*)(fac + QT * GQ);               // [KT][KS]
  int kvh = blockIdx.x, r0 = blockIdx.y * QT, tid = threadIdx.x;
  int nq = min(QT, B - r0);
  constexpr int NQ = QT * GQ;
  for (int i = tid; i < NQ * HD; i += 256) {
    int qh = i / HD, d = i % HD, r = qh / GQ, h = qh % GQ;
    qs[i] = r < nq ? Q[((size_t)(r0 + r) * H + kvh * GQ + h) * HD + d] * scale : 0.f;
  }
  if (tid < NQ) { mx[tid] = -INFINITY; lsum[tid] = 0.f; }
  float acc[NQ];
#pragma unroll
  for (int i = 0; i < NQ; i++) acc[i] = 0.f;
  __syncthreads();
  int last = p0 + r0 + nq - 1;  // last position any row of this tile may see
  for (int t0 = 0; t0 <= last; t0 += KT) {
    int tn = min(KT, last + 1 - t0);
    for (int i = tid; i < KT * HD; i += 256) { int p = i / HD, d = i % HD; ks[p * KS + d] = p < tn ? kv_h16(kv_row(kc, (size_t)(t0 + p) * nkv + kvh, HD), d, HD) : dh16{0}; }
    __syncthreads();
    // scores: thread -> (qh = tid % NQ, positions tid/NQ, +8, ...)
    // lanes = positions (KT == 32), warps = query-heads: q is a broadcast, padded K rows avoid bank conflicts
    for (int idx = tid; idx < NQ * KT; idx += 256) {
      int p = idx % KT, qh = idx / KT, r = qh / GQ;
      const float* qv = qs + qh * HD; const unsigned* kv = (const unsigned*)(ks + p * KS);
      float a = 0.f;
#pragma unroll 8
      for (int d2 = 0; d2 < HD / 2; d2++) {
        unsigned w = kv[d2];
        a += qv[2 * d2] * dh2f(dh16{(unsigned short)(w & 0xffff)}) + qv[2 * d2 + 1] * dh2f(dh16{(unsigned short)(w >> 16)});
      }
      bool ok = p < tn && t0 + p <= p0 + r0 + r && r < nq;
      ps[qh * KT + p] = ok ? a : -INFINITY;
    }
    __syncthreads();
    // online softmax per query-head (8 warps x NQ/8 each)
    for (int qh = tid >> 5; qh < NQ; qh += 8) {
      int lane = tid & 31;
      float v = lane < KT ? ps[qh * KT + lane] : -INFINITY;
      float m = warp_max(v), mo = mx[qh], mn = fmaxf(mo, m);
      float e = (lane < KT && v > -INFINITY) ? __expf(v - mn) : 0.f;
      if (lane < KT) ps[qh * KT + lane] = e;
      float s = warp_sum(e);
      if (!lane) { float f = mo == -INFINITY ? 0.f : __expf(mo - mn); fac[qh] = f; lsum[qh] = lsum[qh] * f + s; mx[qh] = mn; }
    }
    __syncthreads();
    int d = tid;
#pragma unroll
    for (int i = 0; i < NQ; i++) acc[i] *= fac[i];
    for (int p = 0; p < tn; p++) {
      const kvt* vr = kv_row(vc, (size_t)(t0 + p) * nkv + kvh, HD);
      float vv = kv_at(vr, d, kv_sc(vr, HD));
#pragma unroll
      for (int i = 0; i < NQ; i++) acc[i] += ps[i * KT + p] * vv;
    }
    __syncthreads();
  }
#pragma unroll
  for (int i = 0; i < NQ; i++) {
    int r = i / GQ, h = i % GQ;
    if (r < nq) out[((size_t)(r0 + r) * H + kvh * GQ + h) * HD + tid] = acc[i] / lsum[i];
  }
}
// ---- causal prompt attention on tensor cores (sm_80+), head dim 256: fp16 mma m16n8k16 with fp32 accumulation.
// Block = 4 warps x 16 query rows (rows = (token, head of the KV group), 64/GQ tokens; GQ 6: 60 rows + 4 idle), keys in tiles of 32.
// Q stays in registers as A fragments; K tile row-major and V tile transposed in shared memory (int8 cache values
// are exact in fp16; K's row scale is applied to the fp32 scores, V's is folded into the fp16 V tile);
// S = Q K^T goes straight from accumulators to the A fragments of P V (flash-attention 2 layout).
// Same maths as k_attn_pf (online softmax, scale on q), ~10-20x faster on long prompts.
#if __CUDA_ARCH__ >= 800
__device__ __forceinline__ void mma_f16_16816(float* c, const unsigned* a, unsigned b0, unsigned b1) {
  asm volatile("mma.sync.aligned.m16n8k16.row.col.f32.f16.f16.f32 {%0,%1,%2,%3}, {%4,%5,%6,%7}, {%8,%9}, {%0,%1,%2,%3};"
               : "+f"(c[0]), "+f"(c[1]), "+f"(c[2]), "+f"(c[3]) : "r"(a[0]), "r"(a[1]), "r"(a[2]), "r"(a[3]), "r"(b0), "r"(b1));
}
__device__ __forceinline__ unsigned pk_h2(float lo, float hi) {
  unsigned r; asm("cvt.rn.f16x2.f32 %0, %1, %2;" : "=r"(r) : "f"(hi), "f"(lo)); return r;
}
#endif
template <int GQ> __global__ void __launch_bounds__(128, 1) k_attn_tc(const float* Q, const kvt* kc, const kvt* vc,
    float* out, int nkv, int H, int p0, int B, float scale) {
#if __CUDA_ARCH__ >= 800
  constexpr int HD = 256, KT = 32, KSH = HD + 8, VSH = KT + 8, QT = 64 / GQ;
  __shared__ __align__(16) unsigned short Ks[KT * KSH];
  __shared__ __align__(16) unsigned short Vt[HD * VSH];
  __shared__ float sk[KT];
  int kvh = blockIdx.x, r0 = blockIdx.y * QT, tid = threadIdx.x, warp = tid >> 5, lane = tid & 31, g = lane >> 2, q4 = lane & 3;
  int nq = min(QT, B - r0);
  int qa = warp * 16 + g, qb = qa + 8, ra = qa / GQ, rb = qb / GQ;
  int last = p0 + r0 + nq - 1;
  int lima = min(p0 + r0 + ra, last), limb = min(p0 + r0 + rb, last);   // last key each row sees
  unsigned qf[16][4];
  {
    const float* QA = Q + ((size_t)(r0 + min(ra, nq - 1)) * H + kvh * GQ + qa % GQ) * HD;
    const float* QB = Q + ((size_t)(r0 + min(rb, nq - 1)) * H + kvh * GQ + qb % GQ) * HD;
#pragma unroll
    for (int ks = 0; ks < 16; ks++) {
      int d = ks * 16 + 2 * q4;
      float2 a0 = *(const float2*)(QA + d), b0 = *(const float2*)(QB + d), a1 = *(const float2*)(QA + d + 8), b1 = *(const float2*)(QB + d + 8);
      qf[ks][0] = pk_h2(a0.x * scale, a0.y * scale); qf[ks][1] = pk_h2(b0.x * scale, b0.y * scale);
      qf[ks][2] = pk_h2(a1.x * scale, a1.y * scale); qf[ks][3] = pk_h2(b1.x * scale, b1.y * scale);
    }
  }
  float o[32][4];
#pragma unroll
  for (int j = 0; j < 32; j++) { o[j][0] = o[j][1] = o[j][2] = o[j][3] = 0.f; }
  float ma = -INFINITY, mb = -INFINITY, la = 0.f, lb = 0.f;
  for (int t0 = 0; t0 <= last; t0 += KT) {
    int tn = min(KT, last + 1 - t0);
    __syncthreads();
    // K tile: row-major (threads along d); V tile: transposed (threads along positions)
    for (int i = tid; i < KT * (HD / 4); i += 128) {
      int p = i / (HD / 4), d = (i % (HD / 4)) * 4;
      unsigned short* dst = Ks + p * KSH + d;
      if (p < tn) {
        const kvt* kr = kv_row(kc, (size_t)(t0 + p) * nkv + kvh, HD);
#pragma unroll
        for (int j = 0; j < 4; j++) dst[j] = df2h(kv_at(kr, d + j, 1.f)).x;
        if (d == 0) sk[p] = kv_sc(kr, HD);
      } else {
#pragma unroll
        for (int j = 0; j < 4; j++) dst[j] = 0;
        if (d == 0) sk[p] = 0.f;
      }
    }
    for (int i = tid; i < KT * (HD / 4); i += 128) {
      int p = i % KT, d = (i / KT) * 4;
      if (p < tn) {
        const kvt* vr = kv_row(vc, (size_t)(t0 + p) * nkv + kvh, HD);
        float vs = kv_sc(vr, HD);
#pragma unroll
        for (int j = 0; j < 4; j++) Vt[(d + j) * VSH + p] = df2h(kv_at(vr, d + j, vs)).x;
      } else {
#pragma unroll
        for (int j = 0; j < 4; j++) Vt[(d + j) * VSH + p] = 0;
      }
    }
    __syncthreads();
    float s[4][4];
#pragma unroll
    for (int nt = 0; nt < 4; nt++) { s[nt][0] = s[nt][1] = s[nt][2] = s[nt][3] = 0.f; }
#pragma unroll
    for (int ks = 0; ks < 16; ks++) {
#pragma unroll
      for (int nt = 0; nt < 4; nt++) {
        const unsigned short* kp = Ks + (nt * 8 + g) * KSH + ks * 16 + 2 * q4;
        mma_f16_16816(s[nt], qf[ks], *(const unsigned*)kp, *(const unsigned*)(kp + 8));
      }
    }
    float xa = -INFINITY, xb = -INFINITY;
#pragma unroll
    for (int nt = 0; nt < 4; nt++) {
#pragma unroll
      for (int c = 0; c < 2; c++) {
        int p = nt * 8 + 2 * q4 + c, key = t0 + p;
        float f = sk[p];
        s[nt][c] = key <= lima ? s[nt][c] * f : -INFINITY;
        s[nt][2 + c] = key <= limb ? s[nt][2 + c] * f : -INFINITY;
        xa = fmaxf(xa, s[nt][c]); xb = fmaxf(xb, s[nt][2 + c]);
      }
    }
    xa = fmaxf(xa, __shfl_xor_sync(0xffffffff, xa, 1)); xa = fmaxf(xa, __shfl_xor_sync(0xffffffff, xa, 2));
    xb = fmaxf(xb, __shfl_xor_sync(0xffffffff, xb, 1)); xb = fmaxf(xb, __shfl_xor_sync(0xffffffff, xb, 2));
    float na = fmaxf(ma, xa), nb = fmaxf(mb, xb);
    float fa = ma == -INFINITY ? 0.f : __expf(ma - na), fb = mb == -INFINITY ? 0.f : __expf(mb - nb);
    float sa = 0.f, sb = 0.f;
#pragma unroll
    for (int nt = 0; nt < 4; nt++) {
#pragma unroll
      for (int c = 0; c < 2; c++) {
        s[nt][c] = s[nt][c] == -INFINITY ? 0.f : __expf(s[nt][c] - na);
        s[nt][2 + c] = s[nt][2 + c] == -INFINITY ? 0.f : __expf(s[nt][2 + c] - nb);
        sa += s[nt][c]; sb += s[nt][2 + c];
      }
    }
    sa += __shfl_xor_sync(0xffffffff, sa, 1); sa += __shfl_xor_sync(0xffffffff, sa, 2);
    sb += __shfl_xor_sync(0xffffffff, sb, 1); sb += __shfl_xor_sync(0xffffffff, sb, 2);
    la = la * fa + sa; lb = lb * fb + sb; ma = na; mb = nb;
#pragma unroll
    for (int j = 0; j < 32; j++) { o[j][0] *= fa; o[j][1] *= fa; o[j][2] *= fb; o[j][3] *= fb; }
#pragma unroll
    for (int kk = 0; kk < 2; kk++) {
      unsigned pa[4] = {pk_h2(s[2 * kk][0], s[2 * kk][1]), pk_h2(s[2 * kk][2], s[2 * kk][3]),
                        pk_h2(s[2 * kk + 1][0], s[2 * kk + 1][1]), pk_h2(s[2 * kk + 1][2], s[2 * kk + 1][3])};
#pragma unroll
      for (int j = 0; j < 32; j++) {
        const unsigned short* vp = Vt + (j * 8 + g) * VSH + kk * 16 + 2 * q4;
        mma_f16_16816(o[j], pa, *(const unsigned*)vp, *(const unsigned*)(vp + 8));
      }
    }
  }
  float ia = la > 0.f ? 1.f / la : 0.f, ib = lb > 0.f ? 1.f / lb : 0.f;
  float* OA = out + ((size_t)(r0 + ra) * H + kvh * GQ + qa % GQ) * HD;
  float* OB = out + ((size_t)(r0 + rb) * H + kvh * GQ + qb % GQ) * HD;
#pragma unroll
  for (int j = 0; j < 32; j++) {
    int d = j * 8 + 2 * q4;
    if (ra < nq) *(float2*)(OA + d) = make_float2(o[j][0] * ia, o[j][1] * ia);
    if (rb < nq) *(float2*)(OB + d) = make_float2(o[j][2] * ib, o[j][3] * ib);
  }
#endif
}
// token embeddings for B rows (ids on the device); grid B, block 32
template <int T> __global__ void k_embed_rows(const u8* base, size_t rb, const int* toks, float* y, int n) {
  const u8* row = base + (size_t)toks[blockIdx.x] * rb;
  float* o = y + (size_t)blockIdx.x * n;
  int lane = threadIdx.x;
  if constexpr (T == T_F32) { for (int i = lane; i < n; i += 32) o[i] = ((const float*)row)[i]; }
  else if constexpr (T == T_F16) { for (int i = lane; i < n; i += 32) o[i] = dh2f(((const dh16*)row)[i]); }
  else if constexpr (T == T_BF16) { for (int i = lane; i < n; i += 32) o[i] = dbf2f(((const dbf16*)row)[i]); }
  else if constexpr (T == T_Q8_0) { for (int b = 0; b < n / 32; b++) { const u8* B = row + (size_t)b * 34; o[b * 32 + lane] = h2f(B) * reinterpret_cast<const int8_t*>(B + 2)[lane]; } }
  else { for (int b = 0; b < n / 256; b++) { float v[8]; kvals<T>(row + (size_t)b * BS<T>::v, lane, v); for (int i = 0; i < 8; i++) o[b * 256 + kidx<T>(lane, i)] = v[i]; } }
}
// fp32 weights over B rows in groups of 4 (grid (rows/8, ceil(B/4)))
extern "C" __global__ void __launch_bounds__(256) k_mvf_t(const float* W, const float* X, int xs, float* Y, int ys, int n, int rows, int B) {
  int r = blockIdx.x * 8 + (threadIdx.x >> 5), lane = threadIdx.x & 31, g0 = blockIdx.y * 4;
  if (r >= rows) return;
  const float4* w = (const float4*)(W + (size_t)r * n);
  float a[4] = {0.f, 0.f, 0.f, 0.f};
  int nr = min(4, B - g0);
  for (int i = lane; i < (n >> 2); i += 32) {
    float4 wv = w[i];
#pragma unroll
    for (int j = 0; j < 4; j++) if (j < nr) { float4 xv = ((const float4*)(X + (size_t)(g0 + j) * xs))[i]; a[j] += wv.x * xv.x + wv.y * xv.y + wv.z * xv.z + wv.w * xv.w; }
  }
#pragma unroll
  for (int j = 0; j < 4; j++) { float s = warp_sum(a[j]); if (!lane && j < nr) Y[(size_t)(g0 + j) * ys + r] = s; }
}
// router top-k for B rows (grid B, block 32): same picks as k_router
extern "C" __global__ void k_router_rows(const float* lgs, int ne, int k, int* ids, float* wts) {
  __shared__ float v[1024];
  int b = blockIdx.x, lane = threadIdx.x;
  const float* lg = lgs + (size_t)b * ne;
  float m = -INFINITY;
  for (int e = lane; e < ne; e += 32) { float a = lg[e]; v[e] = a; m = fmaxf(m, a); }
  m = warp_max(m);
  float s = 0.f;
  for (int e = lane; e < ne; e += 32) s += __expf(v[e] - m);
  s = warp_sum(s);
  __syncwarp();
  float tot = 0.f, w[16]; int id[16];
  for (int t = 0; t < k; t++) {
    float bv = -INFINITY; int bi = 0x7fffffff;
    for (int e = lane; e < ne; e += 32) { float a = v[e]; if (a > bv) { bv = a; bi = e; } }
    for (int o = 16; o; o >>= 1) { float ov = __shfl_xor_sync(0xffffffff, bv, o); int oi = __shfl_xor_sync(0xffffffff, bi, o); if (ov > bv || (ov == bv && oi < bi)) { bv = ov; bi = oi; } }
    if (bi == 0x7fffffff) bi = 0;
    id[t] = bi; w[t] = __expf(bv - m) / s; tot += w[t];
    __syncwarp();
    if (lane == (bi & 31)) v[bi] = -INFINITY;
    __syncwarp();
  }
  if (lane < k) { ids[b * 16 + lane] = id[lane]; wts[b * 16 + lane] = w[lane] / tot; }
}
// Y[b][j] += bias[j] for B rows of n (row stride n); grid (ceil(n/256), B)
extern "C" __global__ void k_add_bias(float* Y, const float* bias, int n) {
  int j = blockIdx.x * blockDim.x + threadIdx.x;
  if (j < n) Y[(size_t)blockIdx.y * n + j] += bias[j];
}

// ================================================================================================ Qwen4-Exp (qwen4exp)
// grouped RMSNorm: G groups of n (blockIdx.x = group); weight per group (w + g*n), already (1 + w) in the file
extern "C" __global__ void k_rms_g(const float* x, const float* w, float* y, int n, float eps) {
  const float* xr = x + (size_t)blockIdx.x * n; float* yr = y + (size_t)blockIdx.x * n; const float* wr = w + (size_t)blockIdx.x * n;
  float s = 0.f;
  for (int i = threadIdx.x; i < n; i += blockDim.x) s += xr[i] * xr[i];
  s = block_sum(s);
  float r = rsqrtf(s / n + eps);
  for (int i = threadIdx.x; i < n; i += blockDim.x) yr[i] = xr[i] * r * wr[i];
}
// H[h*n + i] = x[i] for every stream (embedding into the hyper-connection streams)
extern "C" __global__ void k_hc_fill(float* H, const float* x, int n, int hc) {
  int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i < n) { float v = x[i]; for (int h = 0; h < hc; h++) H[(size_t)h * n + i] = v; }
}
// x = silu(x / s) in place (the low-rank mix activation)
extern "C" __global__ void k_silu_div(float* x, int n, float s) {
  int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i < n) { float v = x[i] / s; x[i] = v / (1.f + __expf(-v)); }
}
// mixed[i] = mean_h sigmoid(up[h*n+i]) * Hn[h*n+i]
extern "C" __global__ void k_hc_mix(const float* up, const float* Hn, float* mixed, int n, int hc) {
  int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i >= n) return;
  float a = 0.f;
  for (int h = 0; h < hc; h++) { float u = up[(size_t)h * n + i]; a += Hn[(size_t)h * n + i] / (1.f + __expf(-u)); }
  mixed[i] = a / hc;
}
// H[h*n+i] += y[i] * 2 * sigmoid(inj[h] / hc)    (inj: the hc inject logits)
extern "C" __global__ void k_hc_inject(float* H, const float* y, const float* inj, int n, int hc) {
  int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i >= n) return;
  float v = y[i];
  for (int h = 0; h < hc; h++) H[(size_t)h * n + i] += v * 2.f / (1.f + __expf(-inj[h] / hc));
}
// PLE: gather 16 hashed IQ4_NL rows (128 values each, 4 blocks of 32) into E[h*128 + j]; ids on the device
extern "C" __global__ void k_ple_gather(const u8* table, size_t rb, const int* ids, float* E, int heads, int hd) {
  int h = blockIdx.x, j = threadIdx.x;
  if (h >= heads || j >= hd) return;
  const u8* row = table + (size_t)(unsigned)ids[h] * rb;
  const u8* B = row + (size_t)(j / 32) * 18;
  int e = j % 32;
  u8 q = B[2 + (e & 15)];
  int v = e < 16 ? (q & 15) : (q >> 4);
  const signed char kv[16] = {-127, -104, -83, -65, -49, -35, -22, -10, 1, 13, 25, 38, 53, 69, 89, 113};
  E[(size_t)h * hd + j] = h2f(B) * (float)kv[v];
}
// PLE gate per stream: g = <kn_h, qn_h> / sqrt(n); g = sign(g) sqrt(max(|g|, 1e-6)); gv[h*n+i] = sigmoid(g) * value[i]
extern "C" __global__ void k_ple_gate(const float* kn, const float* qn, const float* value, float* gv, int n) {
  int h = blockIdx.x;
  float s = 0.f;
  for (int i = threadIdx.x; i < n; i += blockDim.x) s += kn[(size_t)h * n + i] * qn[(size_t)h * n + i];
  s = block_sum(s) / sqrtf((float)n);
  float g = copysignf(sqrtf(fmaxf(fabsf(s), 1e-6f)), s);
  float sg = 1.f / (1.f + __expf(-g));
  for (int i = threadIdx.x; i < n; i += blockDim.x) gv[(size_t)h * n + i] = sg * value[i];
}
// PLE dilated causal conv (kernel K, dilation D) + SiLU over the normed gated values, then H += gv + conv.
// st: ring of the last (K-1)*D inputs per channel, laid out [(K-1)*D][C], oldest first; shifted after use.
extern "C" __global__ void k_ple_conv(const float* xn, const float* gv, float* st, const float* w, float* H, int C, int K, int D) {
  int c = blockIdx.x * blockDim.x + threadIdx.x;
  if (c >= C) return;
  int L = (K - 1) * D;
  float a = w[(size_t)c * K + K - 1] * xn[c];
  for (int k = 0; k < K - 1; k++) a += w[(size_t)c * K + k] * st[(size_t)(k * D) * C + c];   // x_{t-(K-1-k)*D}
  for (int i = 0; i < L - 1; i++) st[(size_t)i * C + c] = st[(size_t)(i + 1) * C + c];
  st[(size_t)(L - 1) * C + c] = xn[c];
  H[c] += gv[c] + a / (1.f + __expf(-a));
}
// Qwen4 (output_gate_type = sigmoid): same gated RMS norm, gate is sigmoid(z) instead of silu(z)
extern "C" __global__ void k_gnorm_sig(const float* oraw, const float* z, const float* nw, float* out, int dv, float eps) {
  int h = blockIdx.x, j = threadIdx.x;
  float o = j < dv ? oraw[(size_t)h * dv + j] : 0.f;
  float ss = block_sum(o * o);
  if (j < dv) { float zz = z[(size_t)h * dv + j]; out[(size_t)h * dv + j] = o * rsqrtf(ss / dv + eps) * nw[j] / (1.f + __expf(-zz)); }
}
// ---- Qwen4 hyper-connections, fused (3 launches per GatedResidual instead of 7)
// HD[r] = W[r] . Hn (fp32 normed streams, any weight type); rows < lowrank get silu(v / hc), the rest (inject logits) stay raw
template <int T> __global__ void k_hc_down(const u8* W, size_t rb, const float* Hn, float* HD, int n, int rows, int lowrank, float hc) {
  int r = blockIdx.x * (blockDim.x >> 5) + (threadIdx.x >> 5), lane = threadIdx.x & 31;
  if (r >= rows) return;
  float a = warp_sum(dot_row<T>(W + (size_t)r * rb, Hn, n, lane));
  if (!lane) { if (r < lowrank) { float v = a / hc; a = v / (1.f + __expf(-v)); } HD[r] = a; }
}
// mix[i] = mean_h sigmoid(Wup[h*n+i] . HD[0:lowrank]) * Hn[h*n+i]   (a warp per output i, HD staged in shared memory)
template <int T> __global__ void k_hc_upmix(const u8* W, size_t rb, const float* HD, const float* Hn, float* mix, int n, int hc, int lowrank) {
  extern __shared__ float xs[];
  for (int i = threadIdx.x; i < lowrank; i += blockDim.x) xs[i] = HD[i];
  __syncthreads();
  int i = blockIdx.x * (blockDim.x >> 5) + (threadIdx.x >> 5), lane = threadIdx.x & 31;
  if (i >= n) return;
  float acc = 0.f;
  for (int h = 0; h < hc; h++) {
    float u = warp_sum(dot_row<T>(W + (size_t)(h * n + i) * rb, xs, lowrank, lane));
    acc += Hn[(size_t)h * n + i] / (1.f + __expf(-u));
  }
  if (!lane) mix[i] = acc / hc;
}

// ---- Qwen4 hyper-connections over R rows (blockIdx.y = row): one launch per step for every row of a window
// grouped RMSNorm: row r, stream g at (r*hc + g)*n; weight per stream
extern "C" __global__ void k_rms_gr(const float* x, const float* w, float* y, int n, float eps, int hc) {
  size_t o = ((size_t)blockIdx.y * hc + blockIdx.x) * n;
  const float* xr = x + o; float* yr = y + o; const float* wr = w + (size_t)blockIdx.x * n;
  float s = 0.f;
  for (int i = threadIdx.x; i < n; i += blockDim.x) s += xr[i] * xr[i];
  s = block_sum(s);
  float r = rsqrtf(s / n + eps);
  for (int i = threadIdx.x; i < n; i += blockDim.x) yr[i] = xr[i] * r * wr[i];
}
template <int T> __global__ void k_hc_down_r(const u8* W, size_t rb, const float* Hn, int hs, float* HD, int ds, int n, int rows, int lowrank, float hc) {
  int r = blockIdx.x * (blockDim.x >> 5) + (threadIdx.x >> 5), lane = threadIdx.x & 31;
  if (r >= rows) return;
  Hn += (size_t)blockIdx.y * hs; HD += (size_t)blockIdx.y * ds;
  float a = warp_sum(dot_row<T>(W + (size_t)r * rb, Hn, n, lane));
  if (!lane) { if (r < lowrank) { float v = a / hc; a = v / (1.f + __expf(-v)); } HD[r] = a; }
}
template <int T> __global__ void k_hc_upmix_r(const u8* W, size_t rb, const float* HD, int ds, const float* Hn, int hs, float* mix, int n, int hc, int lowrank) {
  extern __shared__ float xs[];
  HD += (size_t)blockIdx.y * ds; Hn += (size_t)blockIdx.y * hs; mix += (size_t)blockIdx.y * n;
  for (int i = threadIdx.x; i < lowrank; i += blockDim.x) xs[i] = HD[i];
  __syncthreads();
  int i = blockIdx.x * (blockDim.x >> 5) + (threadIdx.x >> 5), lane = threadIdx.x & 31;
  if (i >= n) return;
  float acc = 0.f;
  for (int h = 0; h < hc; h++) {
    float u = warp_sum(dot_row<T>(W + (size_t)(h * n + i) * rb, xs, lowrank, lane));
    acc += Hn[(size_t)h * n + i] / (1.f + __expf(-u));
  }
  if (!lane) mix[i] = acc / hc;
}
extern "C" __global__ void k_hc_inject_r(float* H, int hs, const float* y, const float* inj, int ds, int n, int hc) {
  int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i >= n) return;
  H += (size_t)blockIdx.y * hs; y += (size_t)blockIdx.y * n; inj += (size_t)blockIdx.y * ds;
  float v = y[i];
  for (int h = 0; h < hc; h++) H[(size_t)h * n + i] += v * 2.f / (1.f + __expf(-inj[h] / hc));
}

// ---- Qwen4 launch fusions
// inject the previous block's output into the streams, then the next block's grouped RMSNorm (rows: blockIdx.y)
extern "C" __global__ void k_hc_inject_rms(float* H, int hs, const float* y, const float* inj, int ds, const float* w, float* Hn, int n, int hc, float eps) {
  int g = blockIdx.x, r = blockIdx.y;
  float* Hg = H + (size_t)r * hs + (size_t)g * n; float* Ng = Hn + (size_t)r * hs + (size_t)g * n;
  const float* yr = y + (size_t)r * n; const float* wg = w + (size_t)g * n;
  float sc = 2.f / (1.f + __expf(-inj[(size_t)r * ds + g] / hc));
  float s = 0.f;
  for (int i = threadIdx.x; i < n; i += blockDim.x) { float v = Hg[i] + yr[i] * sc; Hg[i] = v; s += v * v; }
  s = block_sum(s);
  float rr = rsqrtf(s / n + eps);
  for (int i = threadIdx.x; i < n; i += blockDim.x) Ng[i] = Hg[i] * rr * wg[i];
}
// stream mixer that also writes the q8 copy of its output (the next block's matmuls take it as is: no quant launch)
template <int T> __global__ void k_hc_upmix_rq(const u8* W, size_t rb, const float* HD, int ds, const float* Hn, int hs, float* mix,
                                              signed char* q, float* d, int n, int hc, int lowrank) {
  extern __shared__ float xs[];
  int r = blockIdx.y;
  HD += (size_t)r * ds; Hn += (size_t)r * hs; mix += (size_t)r * n;
  for (int i = threadIdx.x; i < lowrank; i += blockDim.x) xs[i] = HD[i];
  __syncthreads();
  float* m = xs + lowrank;
  int warp = threadIdx.x >> 5, lane = threadIdx.x & 31;
  for (int li = warp; li < 32; li += (blockDim.x >> 5)) {   // 32 outputs per block, one warp each when blockDim = 1024
    int i = blockIdx.x * 32 + li;
    float acc = 0.f;
    for (int h = 0; h < hc; h++) {
      float u = warp_sum(dot_row<T>(W + (size_t)(h * n + i) * rb, xs, lowrank, lane));
      acc += Hn[(size_t)h * n + i] / (1.f + __expf(-u));
    }
    if (!lane) { m[li] = acc / hc; mix[i] = acc / hc; }
  }
  __syncthreads();
  if (warp == 0) {
    float v = m[lane], a = warp_max(fabsf(v)), dd = a / 127.f;
    int qi = a > 0.f ? __float2int_rn(v / dd) : 0;
    q[(size_t)r * n + blockIdx.x * 32 + lane] = (signed char)qi;
    if (!lane) d[(size_t)r * (n >> 5) + blockIdx.x] = dd;
  }
}
// attention prologue in one launch: split gated q, RMSNorm q heads and k heads, partial NeoX RoPE (k in place)
extern "C" __global__ void k_qk_prep(const float* qg, float* k, float* q, float* g, const float* qn, const float* kn, int nh, int hd, int rd,
                                     float theta, const int* dp, float eps) {
  __shared__ float sv[512];
  int h = blockIdx.x, i = threadIdx.x;
  bool isq = h < nh;
  const float* src = isq ? qg + (size_t)h * 2 * hd : k + (size_t)(h - nh) * hd;
  float* out = isq ? q + (size_t)h * hd : k + (size_t)(h - nh) * hd;
  const float* w = isq ? qn : kn;
  float x = i < hd ? src[i] : 0.f;
  if (isq && i < hd) g[(size_t)h * hd + i] = qg[(size_t)h * 2 * hd + hd + i];
  float ss = block_sum(x * x);
  float r = rsqrtf(ss / hd + eps);
  if (i < hd) sv[i] = x * r * w[i];
  __syncthreads();
  if (i < hd) {
    float v = sv[i];
    int half = rd / 2;
    if (i < rd) {
      int j = i < half ? i : i - half;
      float a = (float)(*dp) * powf(theta, -2.f * j / rd), c = cosf(a), s = sinf(a);
      v = i < half ? sv[i] * c - sv[i + half] * s : sv[i - half] * s + sv[i] * c;
    }
    out[i] = v;
  }
}

// hyper-connection down projection with each long row (hc*n values) split over the 8 warps of a block:
// one row per block, rows x R blocks (the warp-per-row version left the GPU mostly idle on 8192-long rows)
template <int T> __global__ void k_hc_down_r2(const u8* W, size_t rb, const float* Hn, int hs, float* HD, int ds, int n, int rows, int lowrank, float hc) {
  __shared__ float part[8];
  int r = blockIdx.x, warp = threadIdx.x >> 5, lane = threadIdx.x & 31;
  Hn += (size_t)blockIdx.y * hs; HD += (size_t)blockIdx.y * ds;
  int ch = n >> 3;
  float a = warp_sum(dot_row<T>(W + (size_t)r * rb + (size_t)warp * (rb >> 3), Hn + (size_t)warp * ch, ch, lane));
  if (!lane) part[warp] = a;
  __syncthreads();
  if (threadIdx.x == 0) {
    float s = 0.f;
    for (int i = 0; i < 8; i++) s += part[i];
    if (r < lowrank) { float v = s / hc; s = v / (1.f + __expf(-v)); }
    HD[r] = s;
  }
}

// ---- hyper-connections with every row of a multi-row step sharing one read of the weights
// down: one block per weight row; each of the 8 warps takes 1/8 of the row for all R input rows
template <int T> __global__ void k_hc_down_rm(const u8* W, size_t rb, const float* Hn, int hs, float* HD, int ds, int n, int rows, int lowrank, float hc, int R) {
  __shared__ float part[8][8];
  int r = blockIdx.x, warp = threadIdx.x >> 5, lane = threadIdx.x & 31;
  int ch = n >> 3;
  const u8* w = W + (size_t)r * rb + (size_t)warp * (rb >> 3);
  for (int j = 0; j < R; j++) {
    float a = warp_sum(dot_row<T>(w, Hn + (size_t)j * hs + (size_t)warp * ch, ch, lane));
    if (!lane) part[j][warp] = a;
  }
  __syncthreads();
  if (threadIdx.x < R) {
    int j = threadIdx.x;
    float s = 0.f;
    for (int i = 0; i < 8; i++) s += part[j][i];
    if (r < lowrank) { float v = s / hc; s = v / (1.f + __expf(-v)); }
    HD[(size_t)j * ds + r] = s;
  }
}
// up + mix + q8 for R rows: 32 outputs per block, one warp per output, every row; the weight rows stay in cache across rows
template <int T> __global__ void k_hc_upmix_rqm(const u8* W, size_t rb, const float* HD, int ds, const float* Hn, int hs, float* mix,
                                               signed char* q, float* d, int n, int hc, int lowrank, int R) {
  extern __shared__ float sm[];
  float* xs = sm;                       // R x lowrank
  float* m = sm + R * lowrank;          // R x 32
  for (int t = threadIdx.x; t < R * lowrank; t += blockDim.x) xs[t] = HD[(size_t)(t / lowrank) * ds + t % lowrank];
  __syncthreads();
  int warp = threadIdx.x >> 5, lane = threadIdx.x & 31;
  for (int li = warp; li < 32; li += (blockDim.x >> 5)) {
    int i = blockIdx.x * 32 + li;
    for (int j = 0; j < R; j++) {
      float acc = 0.f;
      for (int h = 0; h < hc; h++) {
        float u = warp_sum(dot_row<T>(W + (size_t)(h * n + i) * rb, xs + j * lowrank, lowrank, lane));
        acc += Hn[(size_t)j * hs + (size_t)h * n + i] / (1.f + __expf(-u));
      }
      if (!lane) { m[j * 32 + li] = acc / hc; mix[(size_t)j * n + i] = acc / hc; }
    }
  }
  __syncthreads();
  if (warp < R) {
    int j = warp;
    float v = m[j * 32 + lane], a = warp_max(fabsf(v)), dd = a / 127.f;
    int qi = a > 0.f ? __float2int_rn(v / dd) : 0;
    q[(size_t)j * n + blockIdx.x * 32 + lane] = (signed char)qi;
    if (!lane) d[(size_t)j * (n >> 5) + blockIdx.x] = dd;
  }
}

// shared expert for R rows after multi-row gate/up matmuls: out[r][i] = silu(g[r][i]) * u[r][i] * sigmoid(sg[r]) (sg may be null)
extern "C" __global__ void k_silu_mul_sg(const float* g, const float* u, float* out, int ff, int gs, const float* sg) {
  int i = blockIdx.x * blockDim.x + threadIdx.x, r = blockIdx.y;
  if (i >= ff) return;
  float v = g[(size_t)r * gs + i], w = sg ? 1.f / (1.f + __expf(-sg[r])) : 1.f;
  out[(size_t)r * ff + i] = v / (1.f + __expf(-v)) * u[(size_t)r * gs + i] * w;
}

// Qwen4 capture: mean over the hyper-connection streams (the residual a refusal direction is measured on)
extern "C" __global__ void k_hc_mean(const float* H, float* out, int n, int hc) {
  int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i >= n) return;
  float a = 0.f;
  for (int h = 0; h < hc; h++) a += H[(size_t)h * n + i];
  out[i] = a / hc;
}
// ================================================================================================ window rows together
// A verify window has 1 to 4 rows. Row by row a layer took up to 16 small launches, and the attention cache and the
// DeltaNet state were read once a row. Here every launch handles all rows. Same maths as the kernels they replace.
// ---- k_rms_q8 for R rows: grid R, block 1024
extern "C" __global__ void __launch_bounds__(1024) k_rms_q8_rows(const float* x0, const float* w, float* y0, signed char* q0, float* d0, int n, float eps) {
  __shared__ float red[32];
  size_t r0 = blockIdx.x;
  const float* x = x0 + r0 * n; float* y = y0 + r0 * n; signed char* q = q0 + r0 * n; float* d = d0 + r0 * (n >> 5);
  int tid = threadIdx.x, lane = tid & 31, wid = tid >> 5;
  float s = 0.f;
  for (int i = tid; i < n; i += blockDim.x) s += x[i] * x[i];
  s = warp_sum(s);
  if (!lane) red[wid] = s;
  __syncthreads();
  if (wid == 0) { float v = lane < (blockDim.x >> 5) ? red[lane] : 0.f; v = warp_sum(v); if (!lane) red[0] = v; }
  __syncthreads();
  float r = rsqrtf(red[0] / n + eps);
  for (int g = wid; g < (n >> 5); g += (blockDim.x >> 5)) {
    int i = g * 32 + lane;
    float v = x[i] * r * (w ? w[i] : 1.f);
    y[i] = v;
    float a = warp_max(fabsf(v)), dd = a / 127.f;
    q[i] = (signed char)(a > 0.f ? __float2int_rn(v / dd) : 0);
    if (!lane) d[g] = dd;
  }
}
// ---- attention prologue: grid (heads + KV heads, R), 256 threads = one head's 256 channels.
// Query heads: gate split off, RMS norm, partial rope. KV heads: K normed and rotated, K and V into the cache.
// sl (or 0): the conversation of each row, whose cache starts ks bytes further on for each one.
extern "C" __global__ void __launch_bounds__(256) k_win_qkv(const float* qg, const float* kk, const float* vv, int xs, const float* qn, const float* kn,
    float* q, float* g, kvt* kc, kvt* vc, int H, int nkv, int hd, int rd, float theta, const int* dpos, float eps, const int* sl, size_t ks) {
  __shared__ float sv[256];
  int h = blockIdx.x, r = blockIdx.y, i = threadIdx.x, pos = dpos[r], kh = h - H;
  bool isq = h < H;
  const float* src = isq ? qg + (size_t)r * xs + (size_t)h * 2 * hd : kk + (size_t)r * xs + (size_t)kh * hd;
  float x = src[i];
  float ss = block_sum(x * x), rr = rsqrtf(ss / hd + eps);
  sv[i] = x * rr * (isq ? qn : kn)[i];
  __syncthreads();
  float v = sv[i];
  int half = rd / 2;
  if (i < rd) {
    int j = i < half ? i : i - half;
    float a = (float)pos * powf(theta, -2.f * j / rd), c = cosf(a), s = sinf(a);
    v = i < half ? sv[i] * c - sv[i + half] * s : sv[i - half] * s + sv[i] * c;
  }
  if (isq) { size_t o = ((size_t)r * H + h) * hd + i; q[o] = v; g[o] = src[hd + i]; return; }
  if (sl) { kc = (kvt*)((char*)kc + (size_t)sl[r] * ks); vc = (kvt*)((char*)vc + (size_t)sl[r] * ks); }
  size_t row = (size_t)pos * nkv + kh;
  float u = vv[(size_t)r * xs + (size_t)kh * hd + i];
#if DUET_KV8
  float mk = block_max(fabsf(v)), mv = block_max(fabsf(u));
  float sk = mk > 0.f ? mk / 127.f : 1.f, su = mv > 0.f ? mv / 127.f : 1.f;
  kvt *ko = kc + row * (size_t)(hd + 4), *vo = vc + row * (size_t)(hd + 4);
  ko[i] = (signed char)__float2int_rn(fminf(fmaxf(v * (1.f / sk), -127.f), 127.f));
  vo[i] = (signed char)__float2int_rn(fminf(fmaxf(u * (1.f / su), -127.f), 127.f));
  if (!i) { *(float*)(ko + hd) = sk; *(float*)(vo + hd) = su; }
#else
  kc[row * hd + i] = df2h(v);
  vc[row * hd + i] = df2h(u);
#endif
}
// ---- k_attn_gs for NR rows at positions dp[0], dp[0]+1, ..: every K/V row is read once for all of them; row r sees r keys
// more than row 0. Partials [kv head][split][row][head of the group].
template <int HD, int GQ, int CH, int NR> __global__ void __launch_bounds__(256) k_attn_win(const float* q, const kvt* kc, const kvt* vc,
    float* po, float* pml, int nkv, int nsplit, float scale, const int* dp) {
  constexpr int NQ = GQ * NR, PL = HD / 32, KB = 4;
  __shared__ float s[NQ][CH];
  __shared__ float qs[NQ][HD];
  int kvh = blockIdx.x, sp = blockIdx.y, tid = threadIdx.x, w = tid >> 5, lane = tid & 31;
  int npos = *dp + 1, p0 = sp * CH, cnt = min(npos + NR - 1, p0 + CH) - p0;      // the last row's keys in this split
  size_t pidx = ((size_t)kvh * nsplit + sp) * NQ;
  if (cnt <= 0) { if (tid < NQ) { pml[2 * (pidx + tid)] = -INFINITY; pml[2 * (pidx + tid) + 1] = 0.f; } return; }
  for (int i = tid; i < NQ * HD; i += 256) { int n = i / HD; qs[n][i % HD] = q[((size_t)(n / GQ) * nkv * GQ + kvh * GQ + n % GQ) * HD + i % HD]; }
  __syncthreads();
  float qr[NQ][PL];
#pragma unroll
  for (int h = 0; h < NQ; h++)
#pragma unroll
    for (int i = 0; i < PL; i++) qr[h][i] = qs[h][lane + 32 * i];
  for (int p = w; p < cnt; p += 8 * KB) {
    float kv[KB][PL];
#pragma unroll
    for (int j = 0; j < KB; j++) {
      int pp = min(p + 8 * j, cnt - 1);
      const kvt* kp = kv_row(kc, (size_t)(p0 + pp) * nkv + kvh, HD);
      float ksc = kv_sc(kp, HD);
#pragma unroll
      for (int i = 0; i < PL; i++) kv[j][i] = kv_at(kp, lane + 32 * i, ksc);
    }
#pragma unroll
    for (int j = 0; j < KB; j++) {
      if (p + 8 * j >= cnt) break;
#pragma unroll
      for (int h = 0; h < NQ; h++) {
        float a = 0.f;
#pragma unroll
        for (int i = 0; i < PL; i++) a += qr[h][i] * kv[j][i];
        a = warp_sum(a);
        if (!lane) s[h][p + 8 * j] = a * scale;
      }
    }
  }
  __syncthreads();
  for (int h = w; h < NQ; h += 8) {
    int c = min(npos + h / GQ, p0 + CH) - p0;                                    // this row's keys; may be none
    float m = -INFINITY;
    for (int p = lane; p < c; p += 32) m = fmaxf(m, s[h][p]);
    m = warp_max(m);
    float l = 0.f;
    for (int p = lane; p < cnt; p += 32) { float e = p < c ? __expf(s[h][p] - m) : 0.f; s[h][p] = e; l += e; }
    l = warp_sum(l);
    if (!lane) { pml[2 * (pidx + h)] = m; pml[2 * (pidx + h) + 1] = l; }
  }
  __syncthreads();
  float acc[NQ][PL];
#pragma unroll
  for (int h = 0; h < NQ; h++)
#pragma unroll
    for (int i = 0; i < PL; i++) acc[h][i] = 0.f;
  for (int p = w; p < cnt; p += 8 * KB) {
    float v[KB][PL];
#pragma unroll
    for (int j = 0; j < KB; j++) {
      int pp = min(p + 8 * j, cnt - 1);
      const kvt* vr = kv_row(vc, (size_t)(p0 + pp) * nkv + kvh, HD);
      float vsc = kv_sc(vr, HD);
#pragma unroll
      for (int i = 0; i < PL; i++) v[j][i] = kv_at(vr, lane + 32 * i, vsc);
    }
#pragma unroll
    for (int j = 0; j < KB; j++) {
      if (p + 8 * j >= cnt) break;
#pragma unroll
      for (int h = 0; h < NQ; h++) {
        float g = s[h][p + 8 * j];
#pragma unroll
        for (int i = 0; i < PL; i++) acc[h][i] += g * v[j][i];
      }
    }
  }
  __syncthreads();
  for (int t = 0; t < 8; t++) {                                                  // fixed order: same input, same bits
    if (w == t) {
#pragma unroll
      for (int h = 0; h < NQ; h++)
#pragma unroll
        for (int i = 0; i < PL; i++) qs[h][lane + 32 * i] = t ? qs[h][lane + 32 * i] + acc[h][i] : acc[h][i];
    }
    __syncthreads();
  }
  for (int i = tid; i < NQ * HD; i += 256) po[(pidx + i / HD) * HD + i % HD] = qs[i / HD][i % HD];
}
// merge, gate and q8 copy: out = sigmoid(g) * (sum of parts) ; grid (heads, NR), block HD (a multiple of 32)
extern "C" __global__ void k_attn_win_merge(const float* po, const float* pml, const float* g, int nsplit, int gq, int H, int hd, const int* dp, int ch, int NR,
    signed char* q8, float* d8) {
  int head = blockIdx.x, r = blockIdx.y, kvh = head / gq, h = r * gq + head % gq, d = threadIdx.x, NQ = gq * NR, n = H * hd;
  int used = min((*dp + NR - 1 + ch) / ch, nsplit);
  float M = -INFINITY;
  for (int s = d; s < used; s += hd) M = fmaxf(M, pml[2 * (((size_t)kvh * nsplit + s) * NQ + h)]);
  M = block_max(M);
  float L = 0.f, o = 0.f;
  for (int s = 0; s < used; s++) {
    size_t i = ((size_t)kvh * nsplit + s) * NQ + h;
    float f = __expf(pml[2 * i] - M);
    L += f * pml[2 * i + 1];
    o += f * po[i * hd + d];
  }
  int c = head * hd + d;
  float v = o / L * (1.f / (1.f + __expf(-g[(size_t)r * n + c])));
  float a = warp_max(fabsf(v)), dd = a / 127.f;
  q8[(size_t)r * n + c] = (signed char)(a > 0.f ? __float2int_rn(v / dd) : 0);
  if (!(d & 31)) d8[(size_t)r * (n >> 5) + (c >> 5)] = dd;
}
// ---- k_conv for R rows in order; the taps after row b (b < R-1) also go to snapshot b
extern "C" __global__ void k_conv_win(const float* x, int xs, float* st, const float* w, float* y, int C, int K, int R, float* s0, float* s1, float* s2, const int* src, const int* sl, size_t cs) {
  int c = blockIdx.x * blockDim.x + threadIdx.x, z = blockIdx.z * R;     // z: first row of this conversation (sl set)
  if (c >= C || K > 8) return;
  if (sl) { x += (size_t)z * xs; y += (size_t)z * C; st += (size_t)sl[z] * cs; if (blockIdx.z) { s0 = s1; if (src) src++; } }   // two conversations, two rows each: a snapshot and a src each
  float tap[8], wc[8];
  for (int k = 0; k < K; k++) wc[k] = w[(size_t)c * K + k];
  int from = src ? *src : 0;
  const float* in = from == 1 ? s0 : from == 2 ? s1 : from == 3 ? s2 : st;
  for (int k = 0; k < K - 1; k++) tap[k] = in[(size_t)c * (K - 1) + k];
  for (int b = 0; b < R; b++) {
    float xv = x[(size_t)b * xs + c], a = wc[K - 1] * xv;
    for (int k = 0; k < K - 1; k++) a += wc[k] * tap[k];
    for (int k = 0; k < K - 2; k++) tap[k] = tap[k + 1];
    tap[K - 2] = xv;
    y[(size_t)b * C + c] = a / (1.f + __expf(-a));
    float* sn = b == 0 ? s0 : b == 1 ? s1 : s2;
    if (b < R - 1 && sn) for (int k = 0; k < K - 1; k++) sn[(size_t)c * (K - 1) + k] = tap[k];
  }
  for (int k = 0; k < K - 1; k++) st[(size_t)c * (K - 1) + k] = tap[k];
}
// ---- k_delta_seq with the state after row b (b < R-1) also written to snapshot b: read once, no copies in VRAM
template <int DK> __global__ void __launch_bounds__(256) k_delta_win(const float* qkv, int C, const float* braw, const float* araw, int bs,
    const float* A, const float* dtb, float* S_all, float* oraw, int nvh, int nkh, int dv, int kmap, int R, float* s0, float* s1, float* s2, const int* src, const int* sl, size_t ss) {
  __shared__ float qs[DK], ks[DK], red[4][64];
  int h = blockIdx.x, tid = threadIdx.x, jc = tid & 63, part = tid >> 6, j = blockIdx.y * 64 + jc;
  int kh = kmap == 0 ? h / (nvh / nkh) : h % nkh;
  if (sl) { size_t z = (size_t)blockIdx.z * R; qkv += z * C; braw += z * bs; araw += z * bs; oraw += z * nvh * dv; S_all += (size_t)sl[z] * ss; if (blockIdx.z) { s0 = s1; if (src) src++; } }
  constexpr int P = DK / 4;
  int i0 = part * P;
  size_t at = (size_t)h * DK * dv;
  bool on = j < dv;
  int from = src ? *src : 0;
  const float* S_in = from == 1 ? s0 : from == 2 ? s1 : from == 3 ? s2 : S_all;
  float c[P];
#pragma unroll
  for (int i = 0; i < P; i++) c[i] = on ? S_in[at + (size_t)(i0 + i) * dv + j] : 0.f;
  float Ah = A[h], dth = dtb[h];
  for (int b = 0; b < R; b++) {
    const float* row = qkv + (size_t)b * C;
    const float* q = row + (size_t)kh * DK;
    const float* k = row + (size_t)nkh * DK + (size_t)kh * DK;
    const float* v = row + (size_t)2 * nkh * DK + (size_t)h * dv;
    float sq = 0.f, sk = 0.f;
    for (int i = tid; i < DK; i += blockDim.x) { float a = q[i], bb = k[i]; qs[i] = a; ks[i] = bb; sq += a * a; sk += bb * bb; }
    sq = block_sum(sq);
    sk = block_sum(sk);
    float rq = rsqrtf(sq + 1e-6f) * rsqrtf((float)DK), rk = rsqrtf(sk + 1e-6f);
    float sp = araw[(size_t)b * bs + h] + dth;
    sp = sp > 20.f ? sp : log1pf(__expf(sp));
    float g = __expf(Ah * sp), beta = 1.f / (1.f + __expf(-braw[(size_t)b * bs + h]));
    float kvp = 0.f;
#pragma unroll
    for (int i = 0; i < P; i++) { c[i] *= g; kvp += c[i] * (ks[i0 + i] * rk); }
    red[part][jc] = kvp;
    __syncthreads();
    float kv = red[0][jc] + red[1][jc] + red[2][jc] + red[3][jc];
    __syncthreads();
    float dl = on ? (v[j] - kv) * beta : 0.f, op = 0.f;
#pragma unroll
    for (int i = 0; i < P; i++) { c[i] += (ks[i0 + i] * rk) * dl; op += c[i] * (qs[i0 + i] * rq); }
    red[part][jc] = op;
    __syncthreads();
    if (part == 0 && on) oraw[((size_t)b * nvh + h) * dv + j] = red[0][jc] + red[1][jc] + red[2][jc] + red[3][jc];
    float* sn = b == 0 ? s0 : b == 1 ? s1 : s2;
    if (b < R - 1 && sn && on)
#pragma unroll
      for (int i = 0; i < P; i++) sn[at + (size_t)(i0 + i) * dv + j] = c[i];
    __syncthreads();
  }
#pragma unroll
  for (int i = 0; i < P; i++) if (on) S_all[at + (size_t)(i0 + i) * dv + j] = c[i];
}
// ---- per value head: RMS norm, gate, q8 copy; grid (value heads, R), block dv (a multiple of 32)
extern "C" __global__ void k_gnorm_q8(const float* oraw, const float* z, int zs, const float* nw, int nvh, int dv, float eps, int sig, signed char* q8, float* d8) {
  int h = blockIdx.x, r = blockIdx.y, j = threadIdx.x, n = nvh * dv, c = h * dv + j;
  float o = oraw[(size_t)r * n + c], ss = block_sum(o * o), zz = z[(size_t)r * zs + c];
  float gate = sig ? 1.f / (1.f + __expf(-zz)) : zz / (1.f + __expf(-zz));
  float v = o * rsqrtf(ss / dv + eps) * nw[j] * gate;
  float a = warp_max(fabsf(v)), dd = a / 127.f;
  q8[(size_t)r * n + c] = (signed char)(a > 0.f ? __float2int_rn(v / dd) : 0);
  if (!(j & 31)) d8[(size_t)r * (n >> 5) + (c >> 5)] = dd;
}
// ---- two small matrices with the same input in one launch: rows 0..rows-1 from W1, the next `rows` from W2 (no acc)
template <int T, int NR> __global__ void __launch_bounds__(256) k_mmvq_two(const u8* W1, const u8* W2, size_t rb, const signed char* xq, const float* xd,
    float* Y, int ys, int n, int rows, int G) {
  constexpr int LPB = QK<T>::LPB, BE = QK<T>::BE, BB = QK<T>::BB;
  int nb = n / BE, lane = threadIdx.x & 31, sub = lane / G, t = lane - sub * G;
  int r = (blockIdx.x * 8 + (threadIdx.x >> 5)) * (32 / G) + sub;
  float a[NR];
#pragma unroll
  for (int j = 0; j < NR; j++) a[j] = 0.f;
  if (r < 2 * rows) {
    const u8* row = r < rows ? W1 + (size_t)r * rb : W2 + (size_t)(r - rows) * rb;
    for (int b = t / LPB; b < nb; b += G / LPB) {
      const signed char* xp[NR]; const float* dp[NR];
#pragma unroll
      for (int j = 0; j < NR; j++) { xp[j] = xq + (size_t)j * n + b * BE; dp[j] = xd + (size_t)j * (n >> 5) + b * (BE / 32); }
      qdot_m<T, NR>(row + (size_t)b * BB, t % LPB, xp, dp, NR, a);
    }
  }
#pragma unroll
  for (int j = 0; j < NR; j++) { for (int o = G >> 1; o; o >>= 1) a[j] += __shfl_xor_sync(0xffffffff, a[j], o); }
  if (r < 2 * rows && !t) {
#pragma unroll
    for (int j = 0; j < NR; j++) Y[(size_t)j * ys + r] = a[j];
  }
}
// ---- router logits and the shared expert's gate (one more fp32 row, at Wg) in one launch
template <int NR> __global__ void __launch_bounds__(256) k_mvn_route(const float* W, const float* Wg, const float* X, int xs, float* Y, int ys, float* SG, int n, int rows) {
  int r = blockIdx.x * 8 + (threadIdx.x >> 5), lane = threadIdx.x & 31;
  if (r > rows) return;
  const float4* w = (const float4*)(r < rows ? W + (size_t)r * n : Wg);
  float a[NR];
#pragma unroll
  for (int j = 0; j < NR; j++) a[j] = 0.f;
  for (int i = lane; i < (n >> 2); i += 32) {
    float4 wv = w[i];
#pragma unroll
    for (int j = 0; j < NR; j++) { float4 xv = ((const float4*)(X + (size_t)j * xs))[i]; a[j] += wv.x * xv.x + wv.y * xv.y + wv.z * xv.z + wv.w * xv.w; }
  }
#pragma unroll
  for (int j = 0; j < NR; j++) { float s = warp_sum(a[j]); if (!lane) { if (r < rows) Y[(size_t)j * ys + r] = s; else SG[j] = s; } }
}
// ---- the draft layer's input for R pairs: embedding normed, hidden state normed by the model's (or the head's own) last
// norm and then by the head's input norm, side by side as q8. grid R, block 1024, n a multiple of 32
extern "C" __global__ void __launch_bounds__(1024) k_draft_in(const float* e0, const float* h0, const float* we, const float* w1, const float* wh, signed char* q0, float* d0, int n, float eps) {
  size_t r = blockIdx.x;
  const float *e = e0 + r * n, *h = h0 + r * n;
  signed char* q = q0 + r * 2 * n; float* d = d0 + r * (n >> 4);
  int tid = threadIdx.x, lane = tid & 31, wid = tid >> 5;
  float a = 0.f, b = 0.f, c = 0.f;
  for (int i = tid; i < n; i += 1024) { a += e[i] * e[i]; b += h[i] * h[i]; }
  float ra = rsqrtf(block_sum(a) / n + eps), rb = rsqrtf(block_sum(b) / n + eps);
  for (int i = tid; i < n; i += 1024) { float v = h[i] * rb * w1[i]; c += v * v; }
  float rc = rsqrtf(block_sum(c) / n + eps);
  for (int g = wid; g < (n >> 4); g += 32) {
    int i = g * 32 + lane, j = i - n;
    float v = j < 0 ? e[i] * ra * we[i] : h[j] * rb * w1[j] * rc * wh[j];
    float m = warp_max(fabsf(v)), dd = m / 127.f;
    q[i] = (signed char)(m > 0.f ? __float2int_rn(v / dd) : 0);
    if (!lane) d[g] = dd;
  }
}
// best of a short list: position -> token number (ids; null: the position itself); always a real token
extern "C" __global__ void k_argmax2m(const float* bv, const int* bi, int nb, const int* ids, int* out) {
  float best = -INFINITY; int idx = 0x7fffffff;
  for (int i = threadIdx.x; i < nb; i += 32) { float a = bv[i]; int j = bi[i]; if (a > best || (a == best && j < idx)) { best = a; idx = j; } }
  for (int o = 16; o; o >>= 1) { float ov = __shfl_xor_sync(0xffffffff, best, o); int oi = __shfl_xor_sync(0xffffffff, idx, o); if (ov > best || (ov == best && oi < idx)) { best = ov; idx = oi; } }
  if (!threadIdx.x) { if (idx == 0x7fffffff) idx = 0; *out = ids ? ids[idx] : idx; }
}
// rows ids[0..] of a weight matrix, next to each other: grid rows, block 256
extern "C" __global__ void k_gather_rows(const u8* W, size_t rb, const int* ids, u8* out) {
  const unsigned* a = (const unsigned*)(W + (size_t)ids[blockIdx.x] * rb); unsigned* b = (unsigned*)(out + (size_t)blockIdx.x * rb);
  for (size_t i = threadIdx.x; i < (rb >> 2); i += blockDim.x) b[i] = a[i];
}
// k_topk_blocks for R rows of logits: grid (blocks a row, R); row r's candidates at r * blocks * K
extern "C" __global__ void k_topk_rows(const float* v0, int n, int K, float* cv0, int* ci0) {
  extern __shared__ float s[];
  const float* v = v0 + (size_t)blockIdx.y * n; float* cv = cv0 + (size_t)blockIdx.y * gridDim.x * K; int* ci = ci0 + (size_t)blockIdx.y * gridDim.x * K;
  int per = (n + gridDim.x - 1) / gridDim.x, lo = blockIdx.x * per, hi = min(n, lo + per), cnt = max(0, hi - lo);
  for (int i = threadIdx.x; i < cnt; i += blockDim.x) s[i] = v[lo + i];
  __syncthreads();
  __shared__ float wv[32]; __shared__ int wi[32];
  for (int k = 0; k < K; k++) {
    float best = -INFINITY; int idx = 0x7fffffff;
    for (int i = threadIdx.x; i < cnt; i += blockDim.x) { float a = s[i]; if (a > best) { best = a; idx = i; } }
    for (int o = 16; o; o >>= 1) { float ov = __shfl_xor_sync(0xffffffff, best, o); int oi = __shfl_xor_sync(0xffffffff, idx, o); if (ov > best || (ov == best && oi < idx)) { best = ov; idx = oi; } }
    int w = threadIdx.x >> 5, lane = threadIdx.x & 31;
    if (!lane) { wv[w] = best; wi[w] = idx; }
    __syncthreads();
    if (!threadIdx.x) {
      for (int j = 1; j < (int)(blockDim.x >> 5); j++) if (wv[j] > best || (wv[j] == best && wi[j] < idx)) { best = wv[j]; idx = wi[j]; }
      cv[blockIdx.x * K + k] = best; ci[blockIdx.x * K + k] = idx == 0x7fffffff ? -1 : lo + idx;
      if (idx != 0x7fffffff) s[idx] = -INFINITY;
    }
    __syncthreads();
  }
}

// ================================================================================================ fast weight readers
// What held the matvecs back was not the weights: every weight row read the activations again from L1 (NR x 2 KB a row).
// Here a warp keeps its share of the activations in registers and walks over many weight rows, and the grid is a fixed
// number of blocks per SM (all resident at once, no waves). One lane = 64 weights: block b = lane / 4, part u = lane % 4
// (hf = u / 2: half of the 256, h = u % 2: which 16 of every 32); its activations are 128 hf + 16 h + 32 g + 0..15, g < 4,
// the same for Q6_K, Q5_K, Q4_K and Q8_0, so one launch can mix weight types. Grid of k_fw_set and k_fw_wide: 8 * SMs, block 64.
// How to launch (dcore.py names; R = rows 1..4, S = self.d.sms, kk = k + 1 with a shared expert, also when its down has another type):
//   TAB: 4096 bytes, one for all layers, memset 0 ONCE after the allocation (it holds a counter the kernel resets itself)
//   k_fw_route<R>          grid n_exp + 1, block 128: U(router.dev), U(sgate.dev), U(Xn), ne, U(RB), U(SGB), n_exp, k, l, U(d_eptr), U(d_res),
//                          U(d_counts), U(d_miss), U(gs.dev), U(us.dev), U(ds.dev), U(TAB)       replaces k_mvn_route + k_moe_route
//   k_fw_gu<12, R>         grid 10 * S, block 64: U(TAB), U(WQ), U(WD), U(EAB), ne, ff
//   k_quant_q8             as now, npair = R * kk
//   k_fw_down<13, 14, R>   grid ne / 4, block 128: U(TAB), kk, U(EQ2), U(ED2), U(X), ne, ff       <type of the experts' down, type of the shared one's, R>
//     these take the shared expert along: its own gate/up, q8 and down launches fall away
//   k_fw_set<R>            grid 8 * S, block 64: FwSet, U(WQ), U(WD), ys, 2048
//     class FwSet(ctypes.Structure): _fields_ = [("W", c_uint64 * 8), ("Y", c_uint64 * 8), ("rows", c_int * 8)]; unused slots 0, filled from
//     the front of each group (0-2 Q6_K, 3-5 Q4_K, 6-7 Q8_0). qkv, gate, beta, alpha: BB[0], BB[1], RBA, RBA + 4 * nvh; q, k, v: BB[0..2].
//     One ys for all slots: k_mmvq_two wrote RBA with ys = 2 * nvh, k_fw_set writes it with ys = big, so RBA must grow and k_delta_win gets big.
//   k_fw_wide<T, R>        grid 8 * S, block 64: U(sout or o .dev), U(WQ), U(WD), U(X), ne, 4096, ne, 1
#define FW_M 0x4B400000          // bits of 12582912.f: int + FW_M read as a float is 12582912 + int (exact below 2^22)
#define FW_F 12582912.f
__device__ __forceinline__ uint4 fw_rd16(const u8* p) {   // 16 bytes from an even address: 5 aligned words, funnel shifts
  const unsigned* q = (const unsigned*)((size_t)p & ~(size_t)3); unsigned s = ((unsigned)(size_t)p & 2u) * 8u;
  unsigned a = q[0], b = q[1], c = q[2], d = q[3], e = q[4];
  return make_uint4(__funnelshift_r(a, b, s), __funnelshift_r(b, c, s), __funnelshift_r(c, d, s), __funnelshift_r(d, e, s));
}
__device__ __forceinline__ float fw_h(unsigned short x) { return dh2f(dh16{x}); }
// ---- a lane's share of one weight block, as read
template <int T> struct FwW;
template <> struct FwW<T_Q6_K> { uint4 A, C, H; int s0, s1, s2, s3; unsigned short d; };
template <> struct FwW<T_Q4_K> { uint4 h, a, b; };
template <> struct FwW<T_Q5_K> { uint4 h, t, a, b; };
template <> struct FwW<T_Q8_0> { uint4 q[4]; unsigned short d[4]; };
template <int T> struct FwB { static const int v = T == T_Q8_0 ? 8 * 34 : QK<T>::BB; static const bool mins = T == T_Q4_K || T == T_Q5_K; };   // bytes per 256 weights
template <int T> __device__ __forceinline__ void fw_load(const u8* B, int u, FwW<T>& w) {
  int hf = u >> 1, h = u & 1;
  if constexpr (T == T_Q6_K) {
    w.A = fw_rd16(B + 64 * hf + 16 * h); w.C = fw_rd16(B + 64 * hf + 16 * h + 32); w.H = fw_rd16(B + 128 + 32 * hf + 16 * h);
    const signed char* s = (const signed char*)(B + 192 + 8 * hf + h);
    w.s0 = s[0]; w.s1 = s[2]; w.s2 = s[4]; w.s3 = s[6]; w.d = *(const unsigned short*)(B + 208);
  } else if constexpr (T == T_Q4_K) {
    w.h = *(const uint4*)B; w.a = *(const uint4*)(B + 16 + 64 * hf + 16 * h); w.b = *(const uint4*)(B + 48 + 64 * hf + 16 * h);
  } else if constexpr (T == T_Q5_K) {
    w.h = *(const uint4*)B; w.t = *(const uint4*)(B + 16 + 16 * h); w.a = *(const uint4*)(B + 48 + 64 * hf + 16 * h); w.b = *(const uint4*)(B + 80 + 64 * hf + 16 * h);
  } else {
#pragma unroll
    for (int g = 0; g < 4; g++) { const u8* b = B + 34 * (4 * hf + g); w.d[g] = *(const unsigned short*)b; w.q[g] = fw_rd16(b + 2 + 16 * h); }
  }
}
// ---- the lane's activations, NR rows: 4 groups of 16 with the scale of each; m: scale x sum, for the formats with minimums (Q4_K, Q5_K)
template <int NR> struct FwX { int4 x[NR][4]; float4 d[NR], m[NR]; };
__device__ __forceinline__ float fw_at(const float4& v, int g) { return g == 0 ? v.x : g == 1 ? v.y : g == 2 ? v.z : v.w; }
__device__ __forceinline__ float fw_sum(int4 a) { return __int_as_float(__dp4a(0x01010101, a.x, __dp4a(0x01010101, a.y, __dp4a(0x01010101, a.z, __dp4a(0x01010101, a.w, FW_M))))) - FW_F; }
__device__ __forceinline__ float fw_dot(const unsigned* v, int4 a) { return __int_as_float(__dp4a((int)v[0], a.x, __dp4a((int)v[1], a.y, __dp4a((int)v[2], a.z, __dp4a((int)v[3], a.w, FW_M))))) - FW_F; }
__device__ __forceinline__ void fw_loadx(const signed char* q, const float* d, int b, int u, int4* x, float4& xd) {
  q += b * 256 + 128 * (u >> 1) + 16 * (u & 1); xd = *(const float4*)(d + b * 8 + 4 * (u >> 1));
#pragma unroll
  for (int g = 0; g < 4; g++) x[g] = *(const int4*)(q + 32 * g);
}
template <int NR> __device__ __forceinline__ void fw_mins(FwX<NR>& X) {
#pragma unroll
  for (int r = 0; r < NR; r++) X.m[r] = make_float4(X.d[r].x * fw_sum(X.x[r][0]), X.d[r].y * fw_sum(X.x[r][1]), X.d[r].z * fw_sum(X.x[r][2]), X.d[r].w * fw_sum(X.x[r][3]));
}
// ---- weights of group g as 16 signed bytes in v, its scale in s; Q4_K, Q5_K: the minimums' scale in mn
template <int T> struct FwS { float s[4], mn[4]; };
template <int T> __device__ __forceinline__ void fw_scales(const FwW<T>& w, int u, FwS<T>& S) {
  if constexpr (T == T_Q6_K) {
    float d = fw_h(w.d); S.s[0] = d * (float)w.s0; S.s[1] = d * (float)w.s1; S.s[2] = d * (float)w.s2; S.s[3] = d * (float)w.s3;
  } else if constexpr (T == T_Q4_K || T == T_Q5_K) {
    float d = fw_h((unsigned short)w.h.x), dm = fw_h((unsigned short)(w.h.x >> 16)); bool up = u >> 1;
    unsigned sc = up ? (w.h.w & 0x0F0F0F0Fu) | ((w.h.y >> 2) & 0x30303030u) : w.h.y & 0x3F3F3F3Fu;
    unsigned mn = up ? ((w.h.w >> 4) & 0x0F0F0F0Fu) | ((w.h.z >> 2) & 0x30303030u) : w.h.z & 0x3F3F3F3Fu;
#pragma unroll
    for (int g = 0; g < 4; g++) { S.s[g] = d * (float)((sc >> (8 * g)) & 255u); S.mn[g] = dm * (float)((mn >> (8 * g)) & 255u); }
  } else {
#pragma unroll
    for (int g = 0; g < 4; g++) S.s[g] = fw_h(w.d[g]);
  }
}
template <int T> __device__ __forceinline__ void fw_group(const FwW<T>& w, int u, int g, unsigned* v) {
  if constexpr (T == T_Q6_K) {
    const uint4 &L = g & 1 ? w.C : w.A; const unsigned l4[4] = {L.x, L.y, L.z, L.w}, h4[4] = {w.H.x, w.H.y, w.H.z, w.H.w};
#pragma unroll
    for (int i = 0; i < 4; i++) {
      unsigned l = g >> 1 ? l4[i] >> 4 : l4[i], h = g == 0 ? h4[i] << 4 : g == 1 ? h4[i] << 2 : g == 2 ? h4[i] : h4[i] >> 2;
      l = (l & 0x0F0F0F0Fu) | (h & 0xF0F0F0F0u);
      v[i] = (((l & 0x3F3F3F3Fu) | 0x80808080u) - 0x20202020u) ^ 0x80808080u;     // 0..63 -> -32..31 in every byte
    }
  } else if constexpr (T == T_Q4_K) {
    const uint4 &L = g >> 1 ? w.b : w.a; const unsigned l4[4] = {L.x, L.y, L.z, L.w};
#pragma unroll
    for (int i = 0; i < 4; i++) v[i] = (g & 1 ? l4[i] >> 4 : l4[i]) & 0x0F0F0F0Fu;
  } else if constexpr (T == T_Q5_K) {
    const uint4 &L = g >> 1 ? w.b : w.a; const unsigned l4[4] = {L.x, L.y, L.z, L.w}, t4[4] = {w.t.x, w.t.y, w.t.z, w.t.w}; int bit = 4 * (u >> 1) + g;
#pragma unroll
    for (int i = 0; i < 4; i++) v[i] = ((g & 1 ? l4[i] >> 4 : l4[i]) & 0x0F0F0F0Fu) | (((t4[i] >> bit) & 0x01010101u) << 4);
  } else { v[0] = w.q[g].x; v[1] = w.q[g].y; v[2] = w.q[g].z; v[3] = w.q[g].w; }
}
template <int T, int NR> __device__ __forceinline__ void fw_mul(const FwW<T>& w, int u, const FwX<NR>& X, float* a) {
  FwS<T> S; fw_scales<T>(w, u, S);
#pragma unroll
  for (int r = 0; r < NR; r++) a[r] = 0.f;
#pragma unroll
  for (int g = 0; g < 4; g++) {
    unsigned v[4]; fw_group<T>(w, u, g, v);
#pragma unroll
    for (int r = 0; r < NR; r++) { a[r] += S.s[g] * (fw_at(X.d[r], g) * fw_dot(v, X.x[r][g])); if (FwB<T>::mins) a[r] -= S.mn[g] * fw_at(X.m[r], g); }
  }
}
// ---- sums over the warp for NR rows at once: lane j < NR gets row j's sum (6 shuffles for 4 rows instead of 20)
template <int NR> __device__ __forceinline__ float fw_sums(const float* a, int lane, int top = 16) {
  float v;
  if constexpr (NR == 1) { v = a[0]; v += __shfl_xor_sync(0xffffffff, v, 2); v += __shfl_xor_sync(0xffffffff, v, 1); }   // same order as below: the same bits
  else {
    float p = a[0], q = a[1];
    if constexpr (NR > 2) {
      float c = a[2], e = NR > 3 ? a[3] : 0.f; bool hi = lane & 2;
      float gp = hi ? p : c, gq = hi ? q : e; p = hi ? c : p; q = hi ? e : q;
      p += __shfl_xor_sync(0xffffffff, gp, 2); q += __shfl_xor_sync(0xffffffff, gq, 2);
    } else { p += __shfl_xor_sync(0xffffffff, p, 2); q += __shfl_xor_sync(0xffffffff, q, 2); }
    float give = lane & 1 ? p : q; v = lane & 1 ? q : p; v += __shfl_xor_sync(0xffffffff, give, 1);
  }
  for (int o = 4; o <= top; o <<= 1) v += __shfl_xor_sync(0xffffffff, v, o);
  return v;
}
// ---- several matrices with the same input (n = 2048) in one launch: slots 0-2 Q6_K, 3-5 Q4_K, 6-7 Q8_0; Y[slot][j * ys + r] = W[slot][r] . x_j
struct FwSet { const u8* W[8]; float* Y[8]; int rows[8]; };
template <int T, int NR, int S0, int NS> __device__ __forceinline__ int fw_walk(const FwSet& s, int at, int step, int b, int u, const FwX<NR>& X, int ys, int lane) {
  int r0 = s.rows[S0], r1 = r0 + s.rows[S0 + 1], all = r1 + (NS > 2 ? s.rows[S0 + 2] : 0);
  constexpr int RB = 8 * FwB<T>::v;
  FwW<T> w;
  for (; at < all; at += step) {
    int k = at < r0 ? 0 : at < r1 ? 1 : 2, r = at - (k == 0 ? 0 : k == 1 ? r0 : r1);
    const u8* W = k == 0 ? s.W[S0] : k == 1 ? s.W[S0 + 1] : s.W[S0 + (NS > 2 ? 2 : 1)];
    float* Y = k == 0 ? s.Y[S0] : k == 1 ? s.Y[S0 + 1] : s.Y[S0 + (NS > 2 ? 2 : 1)];
    fw_load<T>(W + (size_t)r * RB + b * FwB<T>::v, u, w);
    float a[NR]; fw_mul<T, NR>(w, u, X, a);
    float v = fw_sums<NR>(a, lane);
    if (lane < NR) Y[(size_t)lane * ys + r] = v;
  }
  return at - all;     // where this warp goes on in the next list
}
template <int NR> __global__ void __launch_bounds__(64, 8) k_fw_set(FwSet s, const signed char* xq, const float* xd, int ys, int n) {
  int lane = threadIdx.x & 31, at = blockIdx.x * 2 + (threadIdx.x >> 5), step = gridDim.x * 2, b = lane >> 2, u = lane & 3;
  FwX<NR> X;
#pragma unroll
  for (int r = 0; r < NR; r++) fw_loadx(xq + (size_t)r * n, xd + (size_t)r * (n >> 5), b, u, X.x[r], X.d[r]);
  at = fw_walk<T_Q6_K, NR, 0, 3>(s, at, step, b, u, X, ys, lane);
  if (s.rows[3]) { fw_mins<NR>(X); at = fw_walk<T_Q4_K, NR, 3, 3>(s, at, step, b, u, X, ys, lane); }
  fw_walk<T_Q8_0, NR, 6, 2>(s, at, step, b, u, X, ys, lane);
}
// ---- one matrix 4096 wide: the two warps of a block take half a row each and meet in shared memory. Y[j * ys + r] = or += ...
template <int T, int NR> __global__ void __launch_bounds__(64, 8) k_fw_wide(const u8* W, const signed char* xq, const float* xd, float* Y, int ys, int n, int rows, int acc) {
  __shared__ float half[2][4];
  int lane = threadIdx.x & 31, wid = threadIdx.x >> 5, b = (lane >> 2) + 8 * wid, u = lane & 3;
  constexpr int RB = 16 * FwB<T>::v;
  FwX<NR> X; FwW<T> w;
  int r = blockIdx.x; if (r >= rows) return;
  fw_load<T>(W + (size_t)r * RB + b * FwB<T>::v, u, w);
#pragma unroll
  for (int j = 0; j < NR; j++) fw_loadx(xq + (size_t)j * n, xd + (size_t)j * (n >> 5), b, u, X.x[j], X.d[j]);
  if (FwB<T>::mins) fw_mins<NR>(X);
  for (int k = 0;; k ^= 1) {
    float y0 = 0.f; if (acc && !wid && lane < NR) y0 = Y[(size_t)lane * ys + r];
    float a[NR]; fw_mul<T, NR>(w, u, X, a);
    int nx = r + gridDim.x; if (nx < rows) fw_load<T>(W + (size_t)nx * RB + b * FwB<T>::v, u, w);
    float v = fw_sums<NR>(a, lane);
    if (wid && lane < NR) half[k][lane] = v;
    __syncthreads();
    if (!wid && lane < NR) Y[(size_t)lane * ys + r] = y0 + (v + half[k][lane]);
    r = nx; if (r >= rows) break;
  }
}
// ---- the experts of a window (rows j < NR), every one once. Table: 16 bytes {nu, counter, 0, 0} (cleared once by the host), then
// one FwE per expert. Rows that picked the same expert share its weights; every row's own numbers stay the same, bit for bit,
// whatever the others picked. Every expert must be readable by the card (no CPU tier).
struct FwE { unsigned long long g, u, d; signed char slot[4]; int sh; float w[4]; };   // slot[j]: pair j * kk + t of row j (-1: not picked), w: its weight
// routing of row b by the 32 threads of warp b (k_moe_route's picks and weights), then the table by all rows together
template <int NR> __device__ __forceinline__ void fw_table(const float* lgs, int ne, int k, int l, const unsigned long long* eptr, const unsigned char* res,
    unsigned* counts, unsigned* misses, unsigned long long shG, unsigned long long shU, unsigned long long shD, const float* sg, u8* tab) {
  __shared__ int ids[NR][32]; __shared__ float ws[NR][32]; __shared__ unsigned bal[NR];
  int lane = threadIdx.x & 31, b = threadIdx.x >> 5, kk = k + (shG ? 1 : 0);
  // k_fw_route has 128 threads; NR < 4 leaves warps b >= NR idle. Those warps still meet every __syncthreads.
  FwE x; bool on = false, first = false; int me = 0;
  if (b < NR) {
    const volatile float* lg = lgs + (size_t)b * ne;
    float v[8]; int nv = ne >> 5;                        // a lane's logits stay in registers for up to 256 experts
    float m = -INFINITY, s = 0.f, tot = 0.f, myw = 0.f;     // lane t keeps pick t
#pragma unroll
    for (int i = 0; i < 8; i++) v[i] = i < nv ? lg[i * 32 + lane] : -INFINITY;
#pragma unroll
    for (int i = 0; i < 8; i++) m = fmaxf(m, v[i]);
    m = warp_max(m);
#pragma unroll
    for (int i = 0; i < 8; i++) if (i < nv) s += __expf(v[i] - m);
    s = warp_sum(s);
    for (int t = 0; t < k; t++) {
      float a[4]; int c[4];
#pragma unroll
      for (int i = 0; i < 4; i++) { bool h = v[i + 4] > v[i]; a[i] = h ? v[i + 4] : v[i]; c[i] = h ? i + 4 : i; }
      // the lowest index wins a tie, as in k_moe_route
      bool h0 = a[2] > a[0] || (a[2] == a[0] && c[2] < c[0]), h1 = a[3] > a[1] || (a[3] == a[1] && c[3] < c[1]);
      float p = h0 ? a[2] : a[0], q = h1 ? a[3] : a[1]; int pc = h0 ? c[2] : c[0], qc = h1 ? c[3] : c[1];
      bool h2 = q > p || (q == p && qc < pc); float bv = h2 ? q : p; int bc = h2 ? qc : pc;
      float g = warp_max(bv); unsigned who = __ballot_sync(0xffffffff, bv == g);
      int bi = bc * 32 + lane;
      if (who & (who - 1)) { if (bv != g) bi = 0x7fffffff; for (int o = 16; o; o >>= 1) { int oi = __shfl_xor_sync(0xffffffff, bi, o); bi = oi < bi ? oi : bi; } }
      else bi = __shfl_sync(0xffffffff, bi, __ffs(who) - 1);
      float wt = __expf(g - m) / s; tot += wt; if (t == lane) { me = bi; myw = wt; }
      bool mine = lane == (bi & 31); int at = bi >> 5;
#pragma unroll
      for (int i = 0; i < 8; i++) v[i] = mine & (i == at) ? -INFINITY : v[i];
    }
    on = lane < k; size_t key = 0;
    if (on) {
      key = (size_t)l * ne + me; ids[b][lane] = me; ws[b][lane] = myw / tot;
      x.g = eptr[3 * key]; x.u = eptr[3 * key + 1]; x.d = eptr[3 * key + 2]; x.sh = 0;
      atomicAdd(counts + key, 1u); if (res[key] != 1) atomicAdd(misses, 1u);
    } else if (lane == k) ws[b][k] = sg ? 1.f / (1.f + __expf(-((const volatile float*)sg)[b])) : 1.f;
  }
  __syncthreads();
  if (b < NR) {
    first = on;
#pragma unroll
    for (int j = 0; j < 4; j++) { x.slot[j] = -1; x.w[j] = 0.f; }
    if (on) {
#pragma unroll
      for (int j = 0; j < NR; j++) for (int t = 0; t < k; t++) if (ids[j][t] == me) { x.slot[j] = (signed char)(j * kk + t); x.w[j] = ws[j][t]; if (j < b) first = false; }
    }
    bal[b] = __ballot_sync(0xffffffff, first);
  }
  __syncthreads();
  FwE* T = (FwE*)(tab + 16);
  int nu = 0;
  if (b < NR) {
    int at = __popc(bal[b] & ((1u << lane) - 1u));
#pragma unroll
    for (int j = 0; j < NR; j++) { int c = __popc(bal[j]); nu += c; if (j < b) at += c; }
    if (first) T[at] = x;
  } else {
#pragma unroll
    for (int j = 0; j < NR; j++) nu += __popc(bal[j]);
  }
  if (!threadIdx.x) {
    if (shG) {
      x.g = shG; x.u = shU; x.d = shD; x.sh = 1;
#pragma unroll
      for (int j = 0; j < NR; j++) { x.slot[j] = (signed char)(j * kk + k); x.w[j] = ws[j][k]; }
      T[nu] = x; nu++;
    }
    *(int4*)tab = make_int4(nu, 0, 0, 0);               // the counter starts at 0 for the next launch
  }
}
// k_mvn_route and k_moe_route in one launch: a block per router row (the last one: the shared expert's gate at Wg), and the block
// that finishes last makes the table. Router fp32, n = 2048, ne <= 256. Grid ne + 1, block 128.
template <int NR> __global__ void __launch_bounds__(128) k_fw_route(const float* W, const float* Wg, const float* X, int n, float* Y, float* SG, int ne, int k, int l,
    const unsigned long long* eptr, const unsigned char* res, unsigned* counts, unsigned* misses, unsigned long long shG, unsigned long long shU, unsigned long long shD, u8* tab) {
  __shared__ float part[4][4]; __shared__ int last;
  int r = blockIdx.x, t = threadIdx.x, lane = t & 31;
  const float4* w = (const float4*)(r < ne ? W + (size_t)r * n : Wg);
  float a[NR];
#pragma unroll
  for (int j = 0; j < NR; j++) a[j] = 0.f;
  if (r < ne || Wg) for (int i = t; i < (n >> 2); i += 128) {
    float4 wv = w[i];
#pragma unroll
    for (int j = 0; j < NR; j++) { float4 xv = ((const float4*)(X + (size_t)j * n))[i]; a[j] += wv.x * xv.x + wv.y * xv.y + wv.z * xv.z + wv.w * xv.w; }
  }
  float v = fw_sums<NR>(a, lane);
  if (lane < NR) part[t >> 5][lane] = v;
  __syncthreads();
  if (t < NR) { v = part[0][t] + part[1][t] + part[2][t] + part[3][t]; if (r < ne) Y[(size_t)t * ne + r] = v; else SG[t] = v; }
  __threadfence(); __syncthreads();
  if (!t) last = atomicAdd((int*)tab + 1, 1) == ne;
  __syncthreads();
  if (last) fw_table<NR>(Y, ne, k, l, eptr, res, counts, misses, shG, shU, shD, Wg ? SG : nullptr, tab);
}
// ---- gate and up: A[pair * ff + r] = silu(gate[r] . x_j) * (up[r] . x_j) (k_mmvq_gu), n = 2048. Grid 10 * SMs, block 64: the grid
// fills the card exactly and every warp walks over the rows of all experts. (A block per 32 rows, with the q8 copy made in the
// block, was slower: the hardware then gives some SMs 6 blocks and others 4, and the launch lasts as long as the fullest.)
template <int T, int NR> __global__ void __launch_bounds__(64, 10) k_fw_gu(const u8* tab, const signed char* xq, const float* xd, float* A, int n, int ff) {
  int lane = threadIdx.x & 31, b = lane >> 2, u = lane & 3, step = gridDim.x * 2;
  constexpr int RB = 8 * FwB<T>::v;
  int all = *(const int*)tab * ff;
  const FwE* L = (const FwE*)(tab + 16);
  for (int at = blockIdx.x * 2 + (threadIdx.x >> 5); at < all; at += step) {
    int e = at / ff, r = at - e * ff; const FwE* E = L + e; size_t o = (size_t)r * RB + b * FwB<T>::v;
    int slot = *(const int*)E->slot;
    FwW<T> g, p; fw_load<T>((const u8*)E->g + o, u, g); fw_load<T>((const u8*)E->u + o, u, p);
    FwS<T> S, Q; fw_scales<T>(g, u, S); fw_scales<T>(p, u, Q);
    unsigned v[4][4], w[4][4]; float ga[NR], ua[NR];
#pragma unroll
    for (int c = 0; c < 4; c++) { fw_group<T>(g, u, c, v[c]); fw_group<T>(p, u, c, w[c]); }
#pragma unroll
    for (int j = 0; j < NR; j++) {
      ga[j] = ua[j] = 0.f;
      if ((signed char)(slot >> (8 * j)) >= 0) {
        int4 x[4]; float4 xd4; fw_loadx(xq + (size_t)j * n, xd + (size_t)j * (n >> 5), b, u, x, xd4);
        float gs = 0.f, us = 0.f;
#pragma unroll
        for (int c = 0; c < 4; c++) {
          float f = fw_at(xd4, c); gs += S.s[c] * (f * fw_dot(v[c], x[c])); us += Q.s[c] * (f * fw_dot(w[c], x[c]));
          if (FwB<T>::mins) { float m = f * fw_sum(x[c]); gs -= S.mn[c] * m; us -= Q.mn[c] * m; }
        }
        ga[j] = gs; ua[j] = us;
      }
    }
    float gs = fw_sums<NR>(ga, lane), us = fw_sums<NR>(ua, lane);
    if (lane < NR) { int k = (signed char)(slot >> (8 * lane)); if (k >= 0) A[(size_t)k * ff + r] = gs / (1.f + __expf(-gs)) * us; }
  }
}
// ---- down and the weighted sum: x[j * n + r] += sum over row j's pairs of w * (down[r] . a_pair), ff = 512. A block takes 4
// weight rows (8 lanes a row), its 4 warps share out the experts; the parts meet in shared memory and are added in the order
// of the row's own pairs. Every block starts at another expert: in step they all want the same activations at once, and the
// L2 slice that holds them becomes the limit (38 -> 23 us). TS: type of the shared expert's down (it may differ). Grid n / 4, block 128.
template <int T, int NR> __device__ __forceinline__ void fw_down1(const FwE* E, int r, int b, int u, int lane, const signed char* xq, const float* xd, int ff, float (*part)[4]) {
  FwW<T> w; fw_load<T>((const u8*)E->d + (size_t)r * (2 * FwB<T>::v) + b * FwB<T>::v, u, w);
  int slot = *(const int*)E->slot;
  FwS<T> S; fw_scales<T>(w, u, S);
  unsigned v[4][4]; float a[NR];
#pragma unroll
  for (int c = 0; c < 4; c++) fw_group<T>(w, u, c, v[c]);
#pragma unroll
  for (int j = 0; j < NR; j++) {
    a[j] = 0.f; int k = (signed char)(slot >> (8 * j));
    if (k >= 0) {
      int4 x[4]; float4 d4; fw_loadx(xq + (size_t)k * ff, xd + (size_t)k * (ff >> 5), b, u, x, d4);
      float s = 0.f;
#pragma unroll
      for (int c = 0; c < 4; c++) { float d = fw_at(d4, c); s += S.s[c] * (d * fw_dot(v[c], x[c])); if (FwB<T>::mins) s -= S.mn[c] * (d * fw_sum(x[c])); }
      a[j] = s;
    }
  }
  float y = fw_sums<NR>(a, lane, 4);
  int j = lane & 7; if (j < NR) { int k = (signed char)(slot >> (8 * j)); if (k >= 0) part[k][lane >> 3] = y * E->w[j]; }
}
template <int T, int TS, int NR> __global__ void __launch_bounds__(128, 8) k_fw_down(const u8* tab, int kk, const signed char* xq, const float* xd, float* x, int n, int ff) {
  __shared__ float part[NR * 17][4];
  int lane = threadIdx.x & 31, u = lane & 3, b = (lane >> 2) & 1, r = blockIdx.x * 4 + (lane >> 3), nu = *(const int*)tab, rot = blockIdx.x % nu;
  const FwE* L = (const FwE*)(tab + 16);
  for (int i = threadIdx.x >> 5; i < nu; i += 4) {
    int e = i + rot; const FwE* E = L + (e >= nu ? e - nu : e);
    if (T != TS && E->sh) fw_down1<TS, NR>(E, r, b, u, lane, xq, xd, ff, part);
    else fw_down1<T, NR>(E, r, b, u, lane, xq, xd, ff, part);
  }
  __syncthreads();
  int j = threadIdx.x >> 2, q = threadIdx.x & 3;
  if (j < NR) { float s = 0.f; for (int t = 0; t < kk; t++) s += part[j * kk + t][q]; x[(size_t)j * n + blockIdx.x * 4 + q] += s; }
}

#if DUET_KV8
// ================================================================================================ attention over a long chat
// k_attn_win and its merge again, for the 8-bit cache and heads of 256. What cost the time was not reading the cache:
//  - every score was summed over the warp on its own (5 shuffles each). Folded together, 16 scores take 16 shuffles, not 80
//  - keys and values were read a byte a lane; now 4 bytes a lane, 128 in one instruction
//  - scores lie position by position in shared memory, so 16 threads writing one position do not wait for each other
//  - the largest score is kept while the keys are read; the weights are made while the values are read
// A row's numbers are the same bits alone or with another row: the tree of the sums and the order do not depend on NR.
__device__ __forceinline__ float aw_b(unsigned w, int j) { return (float)(signed char)(w >> (8 * j)); }
// NP values a lane -> lane l holds the warp's sum of value l * NP / 32. Pairs 16 lanes apart are added first, then 8, 4, 2, 1.
template <int N, int O> struct AwFold { static __device__ __forceinline__ float go(const float* a, int lane) {
  if constexpr (N == 1) { float v = a[0]; if constexpr (O >= 16) v += __shfl_xor_sync(0xffffffff, v, 16); if constexpr (O >= 8) v += __shfl_xor_sync(0xffffffff, v, 8); if constexpr (O >= 4) v += __shfl_xor_sync(0xffffffff, v, 4);
    if constexpr (O >= 2) v += __shfl_xor_sync(0xffffffff, v, 2); if constexpr (O >= 1) v += __shfl_xor_sync(0xffffffff, v, 1); return v; }
  else {
    float b[N / 2]; bool hi = lane & O;
#pragma unroll
    for (int i = 0; i < N / 2; i++) { float x = a[i], y = a[i + N / 2]; b[i] = (hi ? y : x) + __shfl_xor_sync(0xffffffff, hi ? x : y, O); }
    return AwFold<N / 2, O / 2>::go(b, lane);
  }
} };
template <int NP> __device__ __forceinline__ float aw_fold(const float* a, int lane) { return AwFold<NP, 16>::go(a, lane); }template <int GQ, int CH, int NR> __global__ void __launch_bounds__(256) k_attn_long(const float* q, const kvt* kc, const kvt* vc,
    float* po, float* pml, int nkv, int nsplit, float scale, const int* dp, const int* sl, size_t ks) {
  constexpr int HD = 256, NQ = GQ * NR, NP = NQ <= 2 ? 2 : NQ <= 4 ? 4 : NQ <= 8 ? 8 : 16, LP = 32 / NP, KB = CH > 64 ? 8 : 4;
  if (sl) {                                                                     // grid z: conversations, NR rows each
    int z = blockIdx.z; size_t part = (size_t)z * nkv * nsplit * NQ;
    kc = (const kvt*)((const char*)kc + (size_t)sl[z * NR] * ks); vc = (const kvt*)((const char*)vc + (size_t)sl[z * NR] * ks);
    q += (size_t)z * nkv * NQ * HD; dp += z * NR; po += part * HD; pml += 2 * part;
  }
  __shared__ float s[CH][NP], mm[8][NP], sum[NQ][HD], ll[8][NP];
  int kvh = blockIdx.x, sp = blockIdx.y, tid = threadIdx.x, w = tid >> 5, lane = tid & 31, me = lane / LP;     // me: the head this lane speaks for
  bool one = lane % LP == 0;
  int npos = *dp + 1, p0 = sp * CH, cnt = min(npos + NR - 1, p0 + CH) - p0;
  size_t pidx = ((size_t)kvh * nsplit + sp) * NQ;
  if (cnt <= 0) { if (tid < NQ) { pml[2 * (pidx + tid)] = -INFINITY; pml[2 * (pidx + tid) + 1] = 0.f; } return; }
  int mine = min(npos + me / GQ, p0 + CH) - p0;                                 // keys of that head's row
  float m = -INFINITY;
  {
    float4 qr[NQ][2];                                                           // a lane's 8 dimensions: 4 lane + 0..3 and 128 + 4 lane + 0..3
#pragma unroll
    for (int h = 0; h < NQ; h++) { const float4* b = (const float4*)(q + ((size_t)(h / GQ) * nkv * GQ + kvh * GQ + h % GQ) * HD); qr[h][0] = b[lane]; qr[h][1] = b[lane + 32]; }
    for (int p = w; p < cnt; p += 8 * KB) {
      unsigned k0[KB], k1[KB]; float sc[KB];
#pragma unroll
      for (int j = 0; j < KB; j++) { const unsigned* r = (const unsigned*)kv_row(kc, (size_t)(p0 + min(p + 8 * j, cnt - 1)) * nkv + kvh, HD); k0[j] = r[lane]; k1[j] = r[lane + 32]; sc[j] = *(const float*)(r + 64); }
#pragma unroll
      for (int j = 0; j < KB; j++) {
        int pp = p + 8 * j; if (pp >= cnt) break;
        float x0 = aw_b(k0[j], 0), x1 = aw_b(k0[j], 1), x2 = aw_b(k0[j], 2), x3 = aw_b(k0[j], 3), y0 = aw_b(k1[j], 0), y1 = aw_b(k1[j], 1), y2 = aw_b(k1[j], 2), y3 = aw_b(k1[j], 3);
        float a[NP];
#pragma unroll
        for (int h = 0; h < NP; h++) a[h] = h < NQ ? qr[h < NQ ? h : 0][0].x * x0 + qr[h < NQ ? h : 0][0].y * x1 + qr[h < NQ ? h : 0][0].z * x2 + qr[h < NQ ? h : 0][0].w * x3
                                                   + qr[h < NQ ? h : 0][1].x * y0 + qr[h < NQ ? h : 0][1].y * y1 + qr[h < NQ ? h : 0][1].z * y2 + qr[h < NQ ? h : 0][1].w * y3 : 0.f;
        float v = aw_fold<NP>(a, lane) * (sc[j] * scale);
        if (one) s[pp][me] = v;
        if (pp < mine) m = fmaxf(m, v);
      }
    }
  }
  if (one) mm[w][me] = m;
  __syncthreads();
#pragma unroll
  for (int t = 0; t < 8; t++) m = fmaxf(m, mm[t][me]);
  float acc[NQ][8], l = 0.f;
#pragma unroll
  for (int h = 0; h < NQ; h++)
#pragma unroll
    for (int i = 0; i < 8; i++) acc[h][i] = 0.f;
  for (int p = w; p < cnt; p += 8 * KB) {
    unsigned v0[KB], v1[KB]; float sc[KB];
#pragma unroll
    for (int j = 0; j < KB; j++) {
      int pp = p + 8 * j; const unsigned* r = (const unsigned*)kv_row(vc, (size_t)(p0 + min(pp, cnt - 1)) * nkv + kvh, HD); v0[j] = r[lane]; v1[j] = r[lane + 32]; sc[j] = *(const float*)(r + 64);
      if (one && pp < cnt) { float e = pp < mine ? __expf(s[pp][me] - m) : 0.f; s[pp][me] = e; l += e; }
    }
    __syncwarp();
#pragma unroll
    for (int j = 0; j < KB; j++) {
      int pp = p + 8 * j; if (pp >= cnt) break;
      float x[8] = {aw_b(v0[j], 0), aw_b(v0[j], 1), aw_b(v0[j], 2), aw_b(v0[j], 3), aw_b(v1[j], 0), aw_b(v1[j], 1), aw_b(v1[j], 2), aw_b(v1[j], 3)};
      float g[NP];
#pragma unroll
      for (int h = 0; h < NP; h++) g[h] = s[pp][h];
#pragma unroll
      for (int h = 0; h < NQ; h++) {
        float f = g[h] * sc[j];
#pragma unroll
        for (int i = 0; i < 8; i++) acc[h][i] += f * x[i];
      }
    }
  }
  if (one) ll[w][me] = l;
  __syncthreads();
#pragma unroll
  for (int t = 0; t < 8; t++) {                                                 // one warp after the other: a fixed order, and no index that would put acc into slow memory
    if (w == t) {
#pragma unroll
      for (int h = 0; h < NQ; h++)
#pragma unroll
        for (int i = 0; i < 8; i++) sum[h][i * 32 + lane] = t ? sum[h][i * 32 + lane] + acc[h][i] : acc[h][i];
    }
    __syncthreads();
  }  int dim = (w >> 2) * 128 + 4 * lane + (w & 3);
#pragma unroll
  for (int h = 0; h < NQ; h++) po[(pidx + h) * HD + dim] = sum[h][tid];
  if (one && !w && me < NQ) {
    float L = 0.f;
#pragma unroll
    for (int t = 0; t < 8; t++) L += ll[t][me];
    pml[2 * (pidx + me)] = m; pml[2 * (pidx + me) + 1] = L;
  }
}
// k_attn_win_merge, 8 parts in flight at a time instead of one after the other
extern "C" __global__ void k_attn_long_merge(const float* po, const float* pml, const float* g, int nsplit, int gq, int H, int hd, const int* dp, int ch, int NR,
    signed char* q8, float* d8) {
  if (blockIdx.z) {
    size_t z = blockIdx.z, part = z * (H / gq) * nsplit * gq * NR, n = (size_t)H * hd;
    po += part * hd; pml += 2 * part; g += z * NR * n; dp += z * NR; q8 += z * NR * n; d8 += z * NR * (n >> 5);
  }
  int head = blockIdx.x, r = blockIdx.y, kvh = head / gq, h = r * gq + head % gq, d = threadIdx.x, NQ = gq * NR, n = H * hd;
  int used = min((*dp + NR - 1 + ch) / ch, nsplit);
  const float* P = po + (((size_t)kvh * nsplit) * NQ + h) * hd + d; const float2* W = (const float2*)pml + ((size_t)kvh * nsplit) * NQ + h;
  float M = -INFINITY;
  for (int s = d; s < used; s += hd) M = fmaxf(M, W[(size_t)s * NQ].x);
  M = block_max(M);
  float L = 0.f, o = 0.f;
  for (int s = 0; s < used; s += 8) {
    float2 a[8]; float v[8];
#pragma unroll
    for (int j = 0; j < 8; j++) { size_t t = (size_t)min(s + j, used - 1) * NQ; a[j] = W[t]; v[j] = P[t * hd]; }
#pragma unroll
    for (int j = 0; j < 8; j++) if (s + j < used) { float f = __expf(a[j].x - M); L += f * a[j].y; o += f * v[j]; }
  }
  int c = head * hd + d;
  float v = o / L * (1.f / (1.f + __expf(-g[(size_t)r * n + c])));
  float a = warp_max(fabsf(v)), dd = a / 127.f;
  q8[(size_t)r * n + c] = (signed char)(a > 0.f ? __float2int_rn(v / dd) : 0);
  if (!(d & 31)) d8[(size_t)r * (n >> 5) + (c >> 5)] = dd;
}
#endif
