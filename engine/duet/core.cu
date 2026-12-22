// Duet Core: Duet Matrix's own inference engine (CUDA). See docs/DUET-ENGINE.md.
// Reads GGUF blocks in place, keeps dense weights in VRAM, streams MoE experts through a VRAM LRU cache
// backed by the OS page cache (read-only file mapping) and the SSD.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#ifdef _WIN32
#include <windows.h>
#else
#include <fcntl.h>
#include <immintrin.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>
#endif
#include <cuda_runtime.h>
#include <cuda_fp16.h>
#include <cuda_bf16.h>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <cmath>
#include <string>
#include <vector>
#include <map>
#include <thread>
#include <chrono>
#include <algorithm>
#include <random>
#include <stdexcept>
#include <omp.h>

typedef uint8_t u8;
typedef int64_t i64;
enum { T_F32 = 0, T_F16 = 1, T_Q8_0 = 8, T_Q4_K = 12, T_Q5_K = 13, T_Q6_K = 14, T_BF16 = 30 };

#define CK(x) do { cudaError_t e_ = (x); if (e_ != cudaSuccess) throw std::runtime_error(std::string("cuda: ") + cudaGetErrorString(e_) + " at " #x); } while (0)

static size_t row_bytes(int t, i64 n) {
  switch (t) {
    case T_F32: return n * 4;
    case T_F16: case T_BF16: return n * 2;
    case T_Q8_0: return n / 32 * 34;
    case T_Q4_K: return n / 256 * 144;
    case T_Q5_K: return n / 256 * 176;
    case T_Q6_K: return n / 256 * 210;
  }
  throw std::runtime_error("unsupported tensor type " + std::to_string(t));
}

// ------------------------------------------------------------------------------------------------ device
__device__ __forceinline__ float h2f(const u8* p) { return __half2float(*reinterpret_cast<const __half*>(p)); }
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
  else if constexpr (T == T_F16) { const __half* w = (const __half*)row; for (int i = lane; i < n; i += 32) acc += __half2float(w[i]) * x[i]; }
  else if constexpr (T == T_BF16) { const __nv_bfloat16* w = (const __nv_bfloat16*)row; for (int i = lane; i < n; i += 32) acc += __bfloat162float(w[i]) * x[i]; }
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
      float w = T == T_F32 ? ((const float*)row)[i] : T == T_F16 ? __half2float(((const __half*)row)[i]) : __bfloat162float(((const __nv_bfloat16*)row)[i]);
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
template <int T> __global__ void k_row_dev(const u8* base, size_t rb, const int* dt, float* y, int n) {
  // same as k_row on the selected row
  const u8* row = base + (size_t)(*dt) * rb;
  int lane = threadIdx.x;
  if constexpr (T == T_F32) { for (int i = lane; i < n; i += 32) y[i] = ((const float*)row)[i]; }
  else if constexpr (T == T_F16) { for (int i = lane; i < n; i += 32) y[i] = __half2float(((const __half*)row)[i]); }
  else if constexpr (T == T_BF16) { for (int i = lane; i < n; i += 32) y[i] = __bfloat162float(((const __nv_bfloat16*)row)[i]); }
  else if constexpr (T == T_Q8_0) { for (int b = 0; b < n / 32; b++) { const u8* B = row + (size_t)b * 34; y[b * 32 + lane] = h2f(B) * reinterpret_cast<const int8_t*>(B + 2)[lane]; } }
  else { for (int b = 0; b < n / 256; b++) { float v[8]; kvals<T>(row + (size_t)b * BS<T>::v, lane, v); for (int i = 0; i < 8; i++) y[b * 256 + kidx<T>(lane, i)] = v[i]; } }
}
template <int T> __global__ void k_row(const u8* row, float* y, int n) {
  int lane = threadIdx.x;
  if constexpr (T == T_F32) { for (int i = lane; i < n; i += 32) y[i] = ((const float*)row)[i]; }
  else if constexpr (T == T_F16) { for (int i = lane; i < n; i += 32) y[i] = __half2float(((const __half*)row)[i]); }
  else if constexpr (T == T_BF16) { for (int i = lane; i < n; i += 32) y[i] = __bfloat162float(((const __nv_bfloat16*)row)[i]); }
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
__global__ void k_store_kv(const float* k, const float* v, __half* kc, __half* vc, int pos, int n, const int* dp = nullptr) {
  if (dp) pos = *dp;
  int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i >= n) return;
  kc[(size_t)pos * n + i] = __float2half(k[i]);
  vc[(size_t)pos * n + i] = __float2half(v[i]);
}
// Decode attention: one block per query head; scores in global scratch.
__global__ void k_attn(const float* q, const __half* kc, const __half* vc, float* out, float* sc, int npos, int nkv, int hd, int group, float scale, int ctx, const int* dp = nullptr) {
  if (dp) npos = *dp + 1;
  extern __shared__ float qs[];
  int h = blockIdx.x, kvh = h / group, tid = threadIdx.x;
  for (int i = tid; i < hd; i += blockDim.x) qs[i] = q[h * hd + i];
  __syncthreads();
  float* S = sc + (size_t)h * ctx;
  int w = tid >> 5, lane = tid & 31, nw = blockDim.x >> 5;
  for (int p = w; p < npos; p += nw) {
    const __half* kp = kc + ((size_t)p * nkv + kvh) * hd;
    float a = 0.f;
    for (int i = lane; i < hd; i += 32) a += qs[i] * __half2float(kp[i]);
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
    for (int p = 0; p < npos; p++) a += S[p] * __half2float(vc[((size_t)p * nkv + kvh) * hd + d]);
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
static void delta_launch(const float* qkv, const float* z, const float* braw, const float* araw, const float* A, const float* dtb,
                         const float* nw, float* S, float* out, int nvh, int nkh, int dk, int dv, int kmap, float eps) {
  if (dk == 128 && dv <= 128) k_delta_r<128><<<nvh, 128>>>(qkv, z, braw, araw, A, dtb, nw, S, out, nvh, nkh, dv, kmap, eps);
  else k_delta<<<nvh, std::max(128, ((dv + 31) / 32) * 32)>>>(qkv, z, braw, araw, A, dtb, nw, S, out, nvh, nkh, dk, dv, kmap, eps);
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

// ------------------------------------------------------------------------------------------------ CPU tier
// Experts that are not in VRAM are computed here, straight from RAM (the mapped file / page cache), in
// parallel with the GPU working on the cached ones.
static float hf(const u8* p) {
  uint16_t h; memcpy(&h, p, 2);
  uint32_t s = (h >> 15) & 1, e = (h >> 10) & 31, m = h & 1023, f;
  if (e == 0) { if (!m) f = s << 31; else { e = 1; while (!(m & 1024)) { m <<= 1; e--; } m &= 1023; f = (s << 31) | ((e + 112) << 23) | (m << 13); } }
  else if (e == 31) f = (s << 31) | 0x7f800000 | (m << 13);
  else f = (s << 31) | ((e + 112) << 23) | (m << 13);
  float r; memcpy(&r, &f, 4); return r;
}
static void hsm(int j, const u8* q, float& d, float& m) {
  if (j < 4) { d = q[j] & 63; m = q[j + 4] & 63; }
  else { d = (q[j + 4] & 0xF) | ((q[j - 4] >> 6) << 4); m = (q[j + 4] >> 4) | ((q[j] >> 6) << 4); }
}
// Dequantize one block; returns its element count.
static int cpu_deq(int t, const u8* B, float* y) {
  switch (t) {
    case T_Q8_0: { float d = hf(B); const int8_t* q = (const int8_t*)(B + 2); for (int i = 0; i < 32; i++) y[i] = d * q[i]; return 32; }
    case T_Q4_K: case T_Q5_K: {
      float d = hf(B), dm = hf(B + 2); const u8* sc = B + 4; const u8* qh = B + 16; const u8* q = B + (t == T_Q4_K ? 16 : 48);
      for (int j = 0; j < 4; j++) {
        float s1, m1, s2, m2; hsm(2 * j, sc, s1, m1); hsm(2 * j + 1, sc, s2, m2);
        float a1 = d * s1, b1 = dm * m1, a2 = d * s2, b2 = dm * m2;
        for (int l = 0; l < 32; l++) {
          float lo = q[32 * j + l] & 0xF, hi = q[32 * j + l] >> 4;
          if (t == T_Q5_K) { lo += ((qh[l] >> (2 * j)) & 1) * 16.f; hi += ((qh[l] >> (2 * j + 1)) & 1) * 16.f; }
          y[64 * j + l] = a1 * lo - b1; y[64 * j + 32 + l] = a2 * hi - b2;
        }
      }
      return 256;
    }
    case T_Q6_K: {
      const u8* ql = B; const u8* qh = B + 128; const int8_t* sc = (const int8_t*)(B + 192); float d = hf(B + 208);
      for (int h = 0; h < 2; h++) {
        const u8* L = ql + 64 * h; const u8* H = qh + 32 * h; const int8_t* S = sc + 8 * h; float* o = y + 128 * h;
        for (int l = 0; l < 32; l++) {
          int is = l / 16;
          o[l] = d * S[is] * (float)((int)((L[l] & 0xF) | ((H[l] & 3) << 4)) - 32);
          o[l + 32] = d * S[is + 2] * (float)((int)((L[l + 32] & 0xF) | (((H[l] >> 2) & 3) << 4)) - 32);
          o[l + 64] = d * S[is + 4] * (float)((int)((L[l] >> 4) | (((H[l] >> 4) & 3) << 4)) - 32);
          o[l + 96] = d * S[is + 6] * (float)((int)((L[l + 32] >> 4) | (((H[l] >> 6) & 3) << 4)) - 32);
        }
      }
      return 256;
    }
    case T_F32: memcpy(y, B, 256 * 4); return 256;
    case T_F16: for (int i = 0; i < 256; i++) y[i] = hf(B + 2 * i); return 256;
    case T_BF16: for (int i = 0; i < 256; i++) { uint32_t f = (uint32_t)(B[2 * i] | (B[2 * i + 1] << 8)) << 16; memcpy(&y[i], &f, 4); } return 256;
  }
  return 0;
}
static size_t blk_bytes(int t) { switch (t) { case T_Q8_0: return 34; case T_Q4_K: return 144; case T_Q5_K: return 176; case T_Q6_K: return 210; case T_F32: return 1024; default: return 512; } }
static void cpu_mv(int t, const u8* W, size_t rb, const float* x, float* y, int n, int rows) {
  size_t bb = blk_bytes(t);
#pragma omp parallel for schedule(static)
  for (int r = 0; r < rows; r++) {
    const u8* row = W + (size_t)r * rb;
    float tmp[256], acc = 0.f;
    int i = 0;
    for (const u8* B = row; i < n; B += bb) {
      int k = cpu_deq(t, B, tmp);
      for (int j = 0; j < k; j++) acc += tmp[j] * x[i + j];
      i += k;
    }
    y[r] = acc;
  }
}

// ------------------------------------------------------------------------------------------------ host
#ifndef _WIN32
struct MappedFile {
  const u8* base = nullptr;
  size_t size = 0;
  void open(const std::string& path) {
    int f = ::open(path.c_str(), O_RDONLY | O_CLOEXEC);
    if (f < 0) throw std::runtime_error("cannot open " + path);
    struct stat st;
    if (fstat(f, &st)) { ::close(f); throw std::runtime_error("cannot size " + path); }
    size = (size_t)st.st_size;
    void* p = mmap(nullptr, size, PROT_READ, MAP_SHARED, f, 0);
    ::close(f);                                  // the mapping keeps the file open
    if (p == MAP_FAILED) throw std::runtime_error("cannot map " + path);
    base = (const u8*)p;
  }
  void close() { if (base) munmap((void*)base, size); base = nullptr; }
};
#else
struct MappedFile {
  HANDLE f = INVALID_HANDLE_VALUE, m = nullptr;
  const u8* base = nullptr;
  size_t size = 0;
  void open(const std::string& path) {
    f = CreateFileA(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_FLAG_RANDOM_ACCESS, nullptr);
    if (f == INVALID_HANDLE_VALUE) throw std::runtime_error("cannot open " + path);
    LARGE_INTEGER li; GetFileSizeEx(f, &li); size = (size_t)li.QuadPart;
    m = CreateFileMappingA(f, nullptr, PAGE_READONLY, 0, 0, nullptr);
    if (!m) throw std::runtime_error("cannot map " + path);
    base = (const u8*)MapViewOfFile(m, FILE_MAP_READ, 0, 0, 0);
    if (!base) throw std::runtime_error("cannot view " + path);
  }
  void close() { if (base) UnmapViewOfFile(base); if (m) CloseHandle(m); if (f != INVALID_HANDLE_VALUE) CloseHandle(f); base = nullptr; m = nullptr; f = INVALID_HANDLE_VALUE; }
};
#endif

struct Tensor {
  std::string name;
  int type = 0;
  i64 ne[4] = {1, 1, 1, 1};
  int nd = 0;
  const u8* host = nullptr;
  u8* dev = nullptr;
  size_t bytes = 0;
  size_t rb() const { return row_bytes(type, ne[0]); }
};

struct Gguf {
  std::map<std::string, double> num;
  std::map<std::string, std::string> str;
  std::map<std::string, std::vector<double>> arr;
};

struct Reader {
  const u8* p; const u8* end;
  template <class T> T get() { if (p + sizeof(T) > end) throw std::runtime_error("gguf: truncated"); T v; memcpy(&v, p, sizeof(T)); p += sizeof(T); return v; }
  std::string s() { uint64_t n = get<uint64_t>(); if (p + n > end) throw std::runtime_error("gguf: truncated"); std::string r((const char*)p, n); p += n; return r; }
  double scalar(uint32_t t) {
    switch (t) {
      case 0: return get<uint8_t>(); case 1: return get<int8_t>(); case 2: return get<uint16_t>(); case 3: return get<int16_t>();
      case 4: return get<uint32_t>(); case 5: return get<int32_t>(); case 6: return get<float>(); case 7: return get<uint8_t>();
      case 10: return (double)get<uint64_t>(); case 11: return (double)get<int64_t>(); case 12: return get<double>();
    }
    throw std::runtime_error("gguf: bad value type");
  }
};

static void parse_gguf(const MappedFile& mf, Gguf& meta, std::map<std::string, Tensor>& out) {
  Reader r{mf.base, mf.base + mf.size};
  if (r.get<uint32_t>() != 0x46554747) throw std::runtime_error("not a GGUF file");
  uint32_t ver = r.get<uint32_t>();
  if (ver < 2) throw std::runtime_error("GGUF version too old");
  uint64_t nt = r.get<uint64_t>(), nk = r.get<uint64_t>();
  for (uint64_t i = 0; i < nk; i++) {
    std::string k = r.s();
    uint32_t t = r.get<uint32_t>();
    if (t == 8) meta.str[k] = r.s();
    else if (t == 9) {
      uint32_t et = r.get<uint32_t>();
      uint64_t n = r.get<uint64_t>();
      std::vector<double> v;
      for (uint64_t j = 0; j < n; j++) { if (et == 8) r.s(); else { double d = r.scalar(et); if (n <= 64) v.push_back(d); } }
      if (et != 8 && n <= 64) meta.arr[k] = v;
    } else meta.num[k] = r.scalar(t);
  }
  std::vector<std::pair<Tensor, uint64_t>> ts;
  for (uint64_t i = 0; i < nt; i++) {
    Tensor t;
    t.name = r.s();
    t.nd = r.get<uint32_t>();
    for (int d = 0; d < t.nd; d++) t.ne[d] = (i64)r.get<uint64_t>();
    t.type = r.get<uint32_t>();
    uint64_t off = r.get<uint64_t>();
    ts.push_back({t, off});
  }
  size_t align = meta.num.count("general.alignment") ? (size_t)meta.num["general.alignment"] : 32;
  size_t data = ((size_t)(r.p - mf.base) + align - 1) / align * align;
  for (auto& pr : ts) {
    Tensor t = pr.first;
    t.bytes = t.rb() * (size_t)(t.ne[1] * t.ne[2] * t.ne[3]);
    t.host = mf.base + data + pr.second;
    if (t.host + t.bytes > mf.base + mf.size) throw std::runtime_error("tensor out of file: " + t.name);
    out[t.name] = t;
  }
}

struct Layer {
  bool full = false;
  Tensor *attn_norm = 0, *post_norm = 0;
  Tensor *q = 0, *k = 0, *v = 0, *qn = 0, *kn = 0, *o = 0;                     // full attention
  Tensor *qkv = 0, *gate = 0, *beta = 0, *alpha = 0, *conv = 0, *a = 0, *dt = 0, *snorm = 0, *sout = 0;  // DeltaNet
  Tensor *router = 0, *ge = 0, *ue = 0, *de = 0, *gs = 0, *us = 0, *ds = 0, *sgate = 0;  // MoE
  int fi = -1, li = -1;  // index among full / linear layers
};

struct Engine {
  std::vector<MappedFile> files;
  std::map<std::string, Tensor> T;
  Gguf meta;
  std::string arch, name;
  int n_embd = 0, n_layer = 0, n_head = 0, n_kv = 0, hd = 0, rot = 0, n_exp = 0, k_exp = 0, n_ff_exp = 0, n_ff_sh = 0, n_vocab = 0;
  int ssm_conv = 4, ssm_state = 128, ssm_groups = 16, ssm_dtrank = 32, ssm_inner = 4096, full_every = 4, ctx = 8192, kmap = 0;
  float eps = 1e-6f, theta = 1e7f;
  std::vector<Layer> L;
  int n_full = 0, n_lin = 0;
  Tensor *tok_embd = 0, *out_norm = 0, *output = 0;
  // device state
  // batched prompt reading (up to 16 tokens per layer pass)
  static const int BMAX = 16;
  bool batch_on = true;
  int gpu_pct = 100;
  // CUDA graph for one decode token (needs zero-copy routing: no host round trips inside a token)
  bool graph_on = true;
  cudaGraphExec_t gx[2] = {nullptr, nullptr};
  int *d_meta = nullptr, *h_meta = nullptr;
  float* h_logits = nullptr;
  const int *gdp = nullptr, *gdt = nullptr;
  void graph_drop() { for (auto& g : gx) if (g) { cudaGraphExecDestroy(g); g = nullptr; } }
  // zero-copy experts: the model file is pinned and mapped into the GPU's address space
  bool zc = false, zc_want = true;
  std::vector<std::pair<const u8*, size_t>> zc_regs;
  int *d_slot_of = 0, *d_mlog = 0, *d_mcount = 0;
  const u8 **d_hptr = 0, **d_G = 0, **d_U = 0, **d_D = 0;
  static const int MCAP = 4096;
  uint64_t zc_reads = 0;
  bool prof_on = false; double prof[8] = {0}; std::chrono::steady_clock::time_point prof_t;
  void pmark(int k) { if (!prof_on) return; cudaDeviceSynchronize(); auto n = std::chrono::steady_clock::now(); prof[k] += std::chrono::duration<double, std::milli>(n - prof_t).count(); prof_t = n; }
  // MTP head (nextn layer): drafts the token after next; the main model verifies, so output is unchanged
  bool has_mtp = false, spec_on = true, hprev_ok = false;
  Layer M;
  Tensor *eh = 0, *enorm = 0, *hnorm = 0, *shnorm = 0;
  float *HPREV = 0, *MEB = 0, *MHB = 0, *MXB = 0, *MYB = 0, *LB = 0, *mlogd = 0;
  Pair* PAIRS = 0;
  const u8 **PUP = 0, **PDN = 0;
  std::vector<float> hlogB, mlog;
  uint64_t spec_tries = 0, spec_hits = 0;
  int n_kvl() const { return n_full + (has_mtp ? 1 : 0); }  // compute duty cycle: below 100 the engine rests after each step so the desktop stays smooth
  float *XB = 0, *XNB = 0, *BB1 = 0, *BB2 = 0, *BB3 = 0, *BB6 = 0, *RB = 0, *GX = 0, *EGB = 0, *EUB = 0, *EAB = 0, *EOB = 0, *ACC = 0, *SHB = 0, *SGB = 0, *EWB = 0;
  int *EIDB = 0;
  size_t bigb = 0;
  float *cap = 0, *abl = 0; std::vector<float> abl_w; bool cap_on = false, abl_on = false; int abl_mode = 3;
  float *x = 0, *xn = 0, *b1 = 0, *b2 = 0, *b3 = 0, *b4 = 0, *b5 = 0, *b6 = 0, *logits = 0, *scores = 0;
  float *eg = 0, *eu = 0, *ea = 0, *eo = 0, *ew = 0, *sh = 0, *shg = 0;
  int* eid = 0;
  __half *kc = 0, *vc = 0;
  float *ssm = 0, *convst = 0, *ck_ssm = 0, *ck_conv = 0;
  size_t ssm_n = 0, conv_n = 0;
  int pos = 0, ck_pos = -1;
  std::vector<int> hist, ck_hist;
  std::vector<float> hlog;
  // expert cache
  u8* pool = 0;
  size_t slot_bytes = 0;
  int slots = 0, used = 0;
  std::vector<int> slot_of, owner;
  std::vector<uint64_t> last;
  uint64_t clk = 0, hits = 0, misses = 0;
  double miss_bytes = 0;
  bool all_in_vram = false;
  // CPU tier
  int cpu_threads = 0, promote_per_token = 4;
  uint64_t cpu_experts = 0, promoted = 0;
  std::vector<uint8_t> cpu_uses;
  std::vector<int> promote_q;
  std::vector<float> h_x, h_g, h_u, h_o, h_w;
  float* ew2 = 0;
  std::mt19937 rng{1234};
  std::string notes;

  Tensor* get(const std::string& n, bool req = true) {
    auto it = T.find(n);
    if (it == T.end()) { if (req) throw std::runtime_error("missing tensor " + n); return nullptr; }
    return &it->second;
  }
  double num(const std::string& k, double d) { auto it = meta.num.find(arch + "." + k); return it == meta.num.end() ? d : it->second; }

  void upload(Tensor* t) {
    if (!t || t->dev) return;
    CK(cudaMalloc(&t->dev, t->bytes));
    CK(cudaMemcpy(t->dev, t->host, t->bytes, cudaMemcpyHostToDevice));
  }
  // F32 tensor uploaded with a transform (norm offset, A = -exp(A_log)).
  void upload_f32(Tensor* t, int mode) {
    if (!t) return;
    if (t->type != T_F32) { upload(t); return; }
    size_t n = t->bytes / 4;
    std::vector<float> v(n);
    memcpy(v.data(), t->host, t->bytes);
    for (auto& f : v) { if (mode == 1) f += 1.f; else if (mode == 2) f = -expf(f); }
    CK(cudaMalloc(&t->dev, t->bytes));
    CK(cudaMemcpy(t->dev, v.data(), t->bytes, cudaMemcpyHostToDevice));
  }
  float* falloc(size_t n) { float* p; CK(cudaMalloc(&p, n * sizeof(float))); CK(cudaMemset(p, 0, n * sizeof(float))); return p; }

  void load(const std::vector<std::string>& paths, int ctx_, float reserve_gb, int kmap_) {
    // spin on GPU waits instead of sleeping: each per-layer expert-id wait costs far less on WDDM
    cudaSetDeviceFlags(cudaDeviceScheduleSpin);
    ctx = ctx_; kmap = kmap_;
    files.resize(paths.size());
    for (size_t i = 0; i < paths.size(); i++) { files[i].open(paths[i]); parse_gguf(files[i], meta, T); }
    arch = meta.str["general.architecture"];
    name = meta.str.count("general.name") ? meta.str["general.name"] : arch;
    if (arch != "qwen35moe") throw std::runtime_error("Duet Core v1 runs the qwen35moe family (Qwen3.5/3.6 MoE); this file is '" + arch + "'");
    n_embd = (int)num("embedding_length", 0);
    int blocks = (int)num("block_count", 0);
    n_layer = blocks - (int)num("nextn_predict_layers", 0);
    n_head = (int)num("attention.head_count", 0);
    n_kv = (int)num("attention.head_count_kv", 0);
    hd = (int)num("attention.key_length", 256);
    rot = (int)num("rope.dimension_count", hd);
    theta = (float)num("rope.freq_base", 1e7);
    eps = (float)num("attention.layer_norm_rms_epsilon", 1e-6);
    n_exp = (int)num("expert_count", 0);
    k_exp = (int)num("expert_used_count", 0);
    n_ff_exp = (int)num("expert_feed_forward_length", 0);
    n_ff_sh = (int)num("expert_shared_feed_forward_length", 0);
    ssm_conv = (int)num("ssm.conv_kernel", 4);
    ssm_state = (int)num("ssm.state_size", 128);
    ssm_groups = (int)num("ssm.group_count", 16);
    ssm_dtrank = (int)num("ssm.time_step_rank", 32);
    ssm_inner = (int)num("ssm.inner_size", 4096);
    full_every = (int)num("full_attention_interval", 4);
    if (k_exp > 16) throw std::runtime_error("too many experts per token");
    if (n_exp > 1024) throw std::runtime_error("more than 1024 experts per layer");
    tok_embd = get("token_embd.weight");
    out_norm = get("output_norm.weight");
    output = get("output.weight", false);
    if (!output) output = tok_embd;
    n_vocab = (int)output->ne[1];

    // Norm weights stored zero-centred (HF Qwen3-Next style) need +1; detect from the data.
    const float* an = (const float*)get("blk.0.attn_norm.weight")->host;
    double mean = 0; for (int i = 0; i < n_embd; i++) mean += an[i]; mean /= n_embd;
    int norm_mode = mean < 0.5 ? 1 : 0;
    notes += norm_mode ? "norms+1 " : "norms-as-is ";

    L.resize(n_layer);
    size_t sb = 0;
    for (int l = 0; l < n_layer; l++) {
      Layer& y = L[l];
      std::string p = "blk." + std::to_string(l) + ".";
      y.full = (l + 1) % full_every == 0;
      y.attn_norm = get(p + "attn_norm.weight");
      y.post_norm = get(p + "post_attention_norm.weight");
      if (y.full) {
        y.fi = n_full++;
        y.q = get(p + "attn_q.weight"); y.k = get(p + "attn_k.weight"); y.v = get(p + "attn_v.weight");
        y.qn = get(p + "attn_q_norm.weight"); y.kn = get(p + "attn_k_norm.weight"); y.o = get(p + "attn_output.weight");
      } else {
        y.li = n_lin++;
        y.qkv = get(p + "attn_qkv.weight"); y.gate = get(p + "attn_gate.weight");
        y.beta = get(p + "ssm_beta.weight"); y.alpha = get(p + "ssm_alpha.weight"); y.conv = get(p + "ssm_conv1d.weight");
        y.a = get(p + "ssm_a"); y.dt = get(p + "ssm_dt.bias"); y.snorm = get(p + "ssm_norm.weight"); y.sout = get(p + "ssm_out.weight");
      }
      y.router = get(p + "ffn_gate_inp.weight");
      y.ge = get(p + "ffn_gate_exps.weight"); y.ue = get(p + "ffn_up_exps.weight"); y.de = get(p + "ffn_down_exps.weight");
      y.gs = get(p + "ffn_gate_shexp.weight", false); y.us = get(p + "ffn_up_shexp.weight", false); y.ds = get(p + "ffn_down_shexp.weight", false);
      y.sgate = get(p + "ffn_gate_inp_shexp.weight", false);
      sb = std::max(sb, (y.ge->bytes + y.ue->bytes + y.de->bytes) / n_exp);
    }
    if (num("nextn_predict_layers", 0) > 0) {
      std::string p = "blk." + std::to_string(n_layer) + ".";
      if (T.count(p + "nextn.eh_proj.weight") && T.count(p + "attn_q.weight")) {
        M.full = true; M.fi = n_full;  // its attention cache sits after the main model's
        M.attn_norm = get(p + "attn_norm.weight"); M.post_norm = get(p + "post_attention_norm.weight");
        M.q = get(p + "attn_q.weight"); M.k = get(p + "attn_k.weight"); M.v = get(p + "attn_v.weight");
        M.qn = get(p + "attn_q_norm.weight"); M.kn = get(p + "attn_k_norm.weight"); M.o = get(p + "attn_output.weight");
        M.router = get(p + "ffn_gate_inp.weight");
        M.ge = get(p + "ffn_gate_exps.weight"); M.ue = get(p + "ffn_up_exps.weight"); M.de = get(p + "ffn_down_exps.weight");
        M.gs = get(p + "ffn_gate_shexp.weight", false); M.us = get(p + "ffn_up_shexp.weight", false); M.ds = get(p + "ffn_down_shexp.weight", false);
        M.sgate = get(p + "ffn_gate_inp_shexp.weight", false);
        eh = get(p + "nextn.eh_proj.weight"); enorm = get(p + "nextn.enorm.weight"); hnorm = get(p + "nextn.hnorm.weight");
        shnorm = get(p + "nextn.shared_head_norm.weight", false);
        has_mtp = true;
        notes += "mtp ";
      }
    }
    slot_bytes = (sb + 255) / 256 * 256;

    // Dense weights -> VRAM.
    upload(tok_embd); upload_f32(out_norm, norm_mode); upload(output);
    bool a_log = false;
    for (auto& y : L) if (y.a) { const float* av = (const float*)y.a->host; if (av[0] > 0) a_log = true; break; }
    if (a_log) notes += "A=-exp(A_log) ";
    for (auto& y : L) {
      upload_f32(y.attn_norm, norm_mode); upload_f32(y.post_norm, norm_mode);
      if (y.full) { upload(y.q); upload(y.k); upload(y.v); upload_f32(y.qn, norm_mode); upload_f32(y.kn, norm_mode); upload(y.o); }
      else { upload(y.qkv); upload(y.gate); upload(y.beta); upload(y.alpha); upload(y.conv); upload_f32(y.a, a_log ? 2 : 0); upload(y.dt); upload(y.snorm); upload(y.sout); }
      upload(y.router); upload(y.gs); upload(y.us); upload(y.ds); upload(y.sgate);
    }
    if (has_mtp) {
      upload_f32(M.attn_norm, norm_mode); upload_f32(M.post_norm, norm_mode);
      upload(M.q); upload(M.k); upload(M.v); upload_f32(M.qn, norm_mode); upload_f32(M.kn, norm_mode); upload(M.o);
      upload(M.router); upload(M.gs); upload(M.us); upload(M.ds); upload(M.sgate);
      upload(eh); upload_f32(enorm, norm_mode); upload_f32(hnorm, norm_mode); if (shnorm) upload_f32(shnorm, norm_mode);
    }
    // Activations, caches, state.
    size_t big = std::max<size_t>({(size_t)n_head * hd * 2, (size_t)ssm_inner * 2 + ssm_groups * ssm_state * 2, (size_t)n_embd, (size_t)16384});
    x = falloc(n_embd); xn = falloc(n_embd);
    b1 = falloc(big); b2 = falloc(big); b3 = falloc(big); b4 = falloc(big); b5 = falloc(big); b6 = falloc(big);
    logits = falloc(n_vocab);
    scores = falloc((size_t)n_head * ctx);
    eg = falloc((size_t)16 * n_ff_exp); eu = falloc((size_t)16 * n_ff_exp); ea = falloc((size_t)16 * n_ff_exp);
    eo = falloc((size_t)16 * n_embd); ew = falloc(16); sh = falloc(std::max(n_embd, n_ff_sh) * 3 + 16); shg = falloc(16);
    CK(cudaMalloc(&eid, 16 * sizeof(int)));
    ew2 = falloc(16);
    size_t kvn = (size_t)n_kvl() * ctx * n_kv * hd;
    CK(cudaMalloc(&kc, kvn * sizeof(__half))); CK(cudaMalloc(&vc, kvn * sizeof(__half)));
    int nvh = ssm_dtrank, dv = ssm_inner / nvh;
    ssm_n = (size_t)n_lin * nvh * ssm_state * dv;
    conv_n = (size_t)n_lin * (ssm_inner + 2 * ssm_groups * ssm_state) * (ssm_conv - 1);
    ssm = falloc(ssm_n); convst = falloc(conv_n); ck_ssm = falloc(ssm_n); ck_conv = falloc(conv_n);

    // Expert pool: what is left minus the reserve.
    size_t fr, tot; CK(cudaMemGetInfo(&fr, &tot));
    size_t reserve = (size_t)(reserve_gb * (1ull << 30));
    i64 total_exp = (i64)(n_layer + (has_mtp ? 1 : 0)) * n_exp;
    i64 can = fr > reserve ? (i64)((fr - reserve) / slot_bytes) : 0;
    slots = (int)std::min<i64>(can, total_exp);
    if (slots < 2 * k_exp) throw std::runtime_error("not enough VRAM for the expert cache (raise free memory or lower the reserve)");
    // WDDM oversubscribes silently (spills to system RAM and thrashes): verify real headroom after allocating.
    for (;;) {
      CK(cudaMalloc(&pool, (size_t)slots * slot_bytes));
      size_t f2, t2; CK(cudaMemGetInfo(&f2, &t2));
      if (f2 + (64ull << 20) >= reserve || slots <= 2 * k_exp) break;
      CK(cudaFree(pool)); pool = nullptr;
      i64 cut = (i64)((reserve - f2) / slot_bytes) + 1;
      slots = (int)std::max<i64>(2 * k_exp, slots - cut);
    }
    slot_of.assign(total_exp, -1); owner.assign(slots, -1); last.assign(slots, 0);
    cpu_uses.assign(total_exp, 0);
    all_in_vram = slots >= total_exp;
    // Fill the VRAM pool now (everything when it fits); the CPU tier then only serves the overflow.
    for (int l = 0; l < n_layer && used < slots; l++) for (int e = 0; e < n_exp && used < slots; e++) slot(l, e);
    hits = misses = 0; miss_bytes = 0;
    if (zc_want && !all_in_vram) zc_setup();
  }

  void zc_setup() {
    // Pin + map every expert tensor's pages (merged, page aligned) so kernels can read misses directly.
    std::vector<std::pair<uintptr_t, uintptr_t>> rs;
    auto add = [&](Tensor* t) { if (!t) return; uintptr_t a = (uintptr_t)t->host & ~(uintptr_t)4095, b = ((uintptr_t)t->host + t->bytes + 4095) & ~(uintptr_t)4095; rs.push_back({a, b}); };
    for (auto& y : L) { add(y.ge); add(y.ue); add(y.de); }
    if (has_mtp) { add(M.ge); add(M.ue); add(M.de); }
    std::sort(rs.begin(), rs.end());
    std::vector<std::pair<uintptr_t, uintptr_t>> mg;
    for (auto& r : rs) { if (!mg.empty() && r.first <= mg.back().second) mg.back().second = std::max(mg.back().second, r.second); else mg.push_back(r); }
    for (auto& r : mg) {
      cudaError_t e = cudaHostRegister((void*)r.first, r.second - r.first, cudaHostRegisterMapped | cudaHostRegisterReadOnly);
      if (e != cudaSuccess) { cudaGetLastError(); zc_teardown(); notes += "zero-copy unavailable "; return; }
      zc_regs.push_back({(const u8*)r.first, r.second - r.first});
    }
    i64 TE = (i64)(n_layer + (has_mtp ? 1 : 0)) * n_exp;
    std::vector<const u8*> hp((size_t)TE * 3);
    for (int l = 0; l < n_layer + (has_mtp ? 1 : 0); l++) {
      Layer& y = l < n_layer ? L[l] : M;
      size_t gsz = y.ge->bytes / n_exp, usz = y.ue->bytes / n_exp, dsz = y.de->bytes / n_exp;
      for (int e = 0; e < n_exp; e++) {
        void *g, *u, *d;
        if (cudaHostGetDevicePointer(&g, (void*)(y.ge->host + (size_t)e * gsz), 0) != cudaSuccess ||
            cudaHostGetDevicePointer(&u, (void*)(y.ue->host + (size_t)e * usz), 0) != cudaSuccess ||
            cudaHostGetDevicePointer(&d, (void*)(y.de->host + (size_t)e * dsz), 0) != cudaSuccess) { cudaGetLastError(); zc_teardown(); notes += "zero-copy unavailable "; return; }
        size_t key = (size_t)l * n_exp + e;
        hp[3 * key] = (const u8*)g; hp[3 * key + 1] = (const u8*)u; hp[3 * key + 2] = (const u8*)d;
      }
    }
    CK(cudaMalloc(&d_hptr, hp.size() * sizeof(void*)));
    CK(cudaMemcpy(d_hptr, hp.data(), hp.size() * sizeof(void*), cudaMemcpyHostToDevice));
    CK(cudaMalloc(&d_slot_of, TE * sizeof(int)));
    CK(cudaMemcpy(d_slot_of, slot_of.data(), TE * sizeof(int), cudaMemcpyHostToDevice));
    CK(cudaMalloc(&d_G, 16 * sizeof(void*))); CK(cudaMalloc(&d_U, 16 * sizeof(void*))); CK(cudaMalloc(&d_D, 16 * sizeof(void*)));
    CK(cudaMalloc(&d_mlog, MCAP * sizeof(int))); CK(cudaMalloc(&d_mcount, sizeof(int))); CK(cudaMemset(d_mcount, 0, sizeof(int)));
    zc = true;
    notes += "zero-copy ";
  }
  void zc_teardown() {
    for (auto& r : zc_regs) cudaHostUnregister((void*)r.first);
    zc_regs.clear();
    zc = false;
  }
  void zc_set(int key, int val) { if (zc) CK(cudaMemcpy(d_slot_of + key, &val, sizeof(int), cudaMemcpyHostToDevice)); }
  // After a token: count the misses the GPU read over PCIe and promote experts that keep missing.
  void zc_after_token() {
    if (!zc) return;
    int n = 0;
    CK(cudaMemcpy(&n, d_mcount, sizeof(int), cudaMemcpyDeviceToHost));
    if (!n) { hits += (uint64_t)n_layer * k_exp; return; }
    n = std::min(n, MCAP);
    std::vector<int> keys(n);
    CK(cudaMemcpy(keys.data(), d_mlog, n * sizeof(int), cudaMemcpyDeviceToHost));
    CK(cudaMemset(d_mcount, 0, sizeof(int)));
    misses += n; zc_reads += n;
    hits += (uint64_t)n_layer * k_exp - std::min<uint64_t>((uint64_t)n_layer * k_exp, n);
    int promoted_now = 0;
    for (int key : keys) {
      if (cpu_uses[key] < 255) cpu_uses[key]++;
      if (cpu_uses[key] >= 2 && slot_of[key] < 0 && promoted_now < promote_per_token) { slot(key / n_exp, key % n_exp); misses--; promoted++; promoted_now++; }
    }
  }

  int cached(int l, int e) {
    int s = slot_of[l * n_exp + e];
    if (s >= 0) { hits++; last[s] = ++clk; }
    return s;
  }
  int slot(int l, int e) {
    int key = l * n_exp + e;
    int s = slot_of[key];
    if (s >= 0) { hits++; last[s] = ++clk; return s; }
    misses++;
    if (used < slots) s = used++;
    else { s = 0; uint64_t best = UINT64_MAX; for (int i = 0; i < slots; i++) if (last[i] < best) { best = last[i]; s = i; } }
    if (owner[s] >= 0) { slot_of[owner[s]] = -1; zc_set(owner[s], -1); }
    owner[s] = key; slot_of[key] = s; last[s] = ++clk;
    Layer& y = l < n_layer ? L[l] : M;  // index n_layer is the MTP head
    u8* dst = pool + (size_t)s * slot_bytes;
    size_t gsz = y.ge->bytes / n_exp, usz = y.ue->bytes / n_exp, dsz = y.de->bytes / n_exp;
    CK(cudaMemcpy(dst, y.ge->host + (size_t)e * gsz, gsz, cudaMemcpyHostToDevice));
    CK(cudaMemcpy(dst + gsz, y.ue->host + (size_t)e * usz, usz, cudaMemcpyHostToDevice));
    CK(cudaMemcpy(dst + gsz + usz, y.de->host + (size_t)e * dsz, dsz, cudaMemcpyHostToDevice));
    miss_bytes += gsz + usz + dsz;
    zc_set(key, s);
    return s;
  }

  // ---- launch helpers
  template <int TT> void mv_t(const u8* W, size_t rb, const float* x_, float* y_, int n, int rows) {
    k_mv<TT><<<(rows + 7) / 8, 256, n * sizeof(float)>>>(W, rb, x_, y_, n, rows);
  }
  void mv(Tensor* t, const float* x_, float* y_) {
    int n = (int)t->ne[0], rows = (int)(t->ne[1] * t->ne[2]);
    size_t rb = t->rb();
    switch (t->type) {
      case T_F32: mv_t<T_F32>(t->dev, rb, x_, y_, n, rows); break;
      case T_F16: mv_t<T_F16>(t->dev, rb, x_, y_, n, rows); break;
      case T_BF16: mv_t<T_BF16>(t->dev, rb, x_, y_, n, rows); break;
      case T_Q8_0: mv_t<T_Q8_0>(t->dev, rb, x_, y_, n, rows); break;
      case T_Q4_K: mv_t<T_Q4_K>(t->dev, rb, x_, y_, n, rows); break;
      case T_Q5_K: mv_t<T_Q5_K>(t->dev, rb, x_, y_, n, rows); break;
      case T_Q6_K: mv_t<T_Q6_K>(t->dev, rb, x_, y_, n, rows); break;
      default: throw std::runtime_error("unsupported type in " + t->name);
    }
  }
  template <int TT> void mvxp_t(const u8* const* Wp, int k, size_t rb, const float* x_, int xs, float* y_, int ys, int n, int rows) {
    k_mvx_p<TT><<<dim3((rows + 7) / 8, k), 256, n * sizeof(float)>>>(Wp, rb, x_, xs, y_, ys, n, rows);
  }
  void mvx_p(int type, const u8* const* Wp, int k, size_t rb, const float* x_, int xs, float* y_, int ys, int n, int rows) {
    switch (type) {
      case T_F32: mvxp_t<T_F32>(Wp, k, rb, x_, xs, y_, ys, n, rows); break;
      case T_F16: mvxp_t<T_F16>(Wp, k, rb, x_, xs, y_, ys, n, rows); break;
      case T_BF16: mvxp_t<T_BF16>(Wp, k, rb, x_, xs, y_, ys, n, rows); break;
      case T_Q8_0: mvxp_t<T_Q8_0>(Wp, k, rb, x_, xs, y_, ys, n, rows); break;
      case T_Q4_K: mvxp_t<T_Q4_K>(Wp, k, rb, x_, xs, y_, ys, n, rows); break;
      case T_Q5_K: mvxp_t<T_Q5_K>(Wp, k, rb, x_, xs, y_, ys, n, rows); break;
      case T_Q6_K: mvxp_t<T_Q6_K>(Wp, k, rb, x_, xs, y_, ys, n, rows); break;
      default: throw std::runtime_error("experts: unsupported tensor type");
    }
  }
  void mvx(int type, const PtrSet& P, int k, size_t rb, const float* x_, int xs, float* y_, int ys, int n, int rows) {
    dim3 g((rows + 7) / 8, k);
    size_t sm = n * sizeof(float);
    switch (type) {
      case T_F32: k_mvx<T_F32><<<g, 256, sm>>>(P, rb, x_, xs, y_, ys, n, rows); break;
      case T_F16: k_mvx<T_F16><<<g, 256, sm>>>(P, rb, x_, xs, y_, ys, n, rows); break;
      case T_BF16: k_mvx<T_BF16><<<g, 256, sm>>>(P, rb, x_, xs, y_, ys, n, rows); break;
      case T_Q8_0: k_mvx<T_Q8_0><<<g, 256, sm>>>(P, rb, x_, xs, y_, ys, n, rows); break;
      case T_Q4_K: k_mvx<T_Q4_K><<<g, 256, sm>>>(P, rb, x_, xs, y_, ys, n, rows); break;
      case T_Q5_K: k_mvx<T_Q5_K><<<g, 256, sm>>>(P, rb, x_, xs, y_, ys, n, rows); break;
      case T_Q6_K: k_mvx<T_Q6_K><<<g, 256, sm>>>(P, rb, x_, xs, y_, ys, n, rows); break;
      default: throw std::runtime_error("unsupported expert type");
    }
  }
  template <int TT> void mvb_t(const u8* W, size_t rb, const float* X, int xs, float* Y, int ys, int n, int rows, int B) {
    k_mvb<TT><<<(rows + 7) / 8, 256>>>(W, rb, X, xs, Y, ys, n, rows, B);
  }
  void mvb_raw(int type, const u8* W, size_t rb, const float* X, int xs, float* Y, int ys, int n, int rows, int B) {
    switch (type) {
      case T_F32: mvb_t<T_F32>(W, rb, X, xs, Y, ys, n, rows, B); break;
      case T_F16: mvb_t<T_F16>(W, rb, X, xs, Y, ys, n, rows, B); break;
      case T_BF16: mvb_t<T_BF16>(W, rb, X, xs, Y, ys, n, rows, B); break;
      case T_Q8_0: mvb_t<T_Q8_0>(W, rb, X, xs, Y, ys, n, rows, B); break;
      case T_Q4_K: mvb_t<T_Q4_K>(W, rb, X, xs, Y, ys, n, rows, B); break;
      case T_Q5_K: mvb_t<T_Q5_K>(W, rb, X, xs, Y, ys, n, rows, B); break;
      case T_Q6_K: mvb_t<T_Q6_K>(W, rb, X, xs, Y, ys, n, rows, B); break;
      default: throw std::runtime_error("batched matmul: unsupported tensor type " + std::to_string(type));
    }
  }
  void mvb(Tensor* t, const float* X, int xs, float* Y, int ys, int B) {
    mvb_raw(t->type, t->dev, t->rb(), X, xs, Y, ys, (int)t->ne[0], (int)(t->ne[1] * t->ne[2]), B);
  }
  void rms(const float* a, Tensor* w, float* y_, int n, int rows) { k_rms<<<rows, 256>>>(a, w ? (const float*)w->dev : nullptr, y_, n, eps); }
  static int nb(int n, int b = 256) { return (n + b - 1) / b; }

  void embed(int tok, float* x = nullptr) {
    if (!x) x = this->x;
    const u8* row = tok_embd->dev + (size_t)tok * tok_embd->rb();
    int n = n_embd;
    switch (tok_embd->type) {
      case T_F32: k_row<T_F32><<<1, 32>>>(row, x, n); break;
      case T_F16: k_row<T_F16><<<1, 32>>>(row, x, n); break;
      case T_BF16: k_row<T_BF16><<<1, 32>>>(row, x, n); break;
      case T_Q8_0: k_row<T_Q8_0><<<1, 32>>>(row, x, n); break;
      case T_Q4_K: k_row<T_Q4_K><<<1, 32>>>(row, x, n); break;
      case T_Q5_K: k_row<T_Q5_K><<<1, 32>>>(row, x, n); break;
      case T_Q6_K: k_row<T_Q6_K><<<1, 32>>>(row, x, n); break;
      default: throw std::runtime_error("unsupported embedding type");
    }
  }

  void embed_dev() {
    int n = n_embd; const u8* b = tok_embd->dev; size_t rb = tok_embd->rb();
    switch (tok_embd->type) {
      case T_F32: k_row_dev<T_F32><<<1, 32>>>(b, rb, gdt, x, n); break;
      case T_F16: k_row_dev<T_F16><<<1, 32>>>(b, rb, gdt, x, n); break;
      case T_BF16: k_row_dev<T_BF16><<<1, 32>>>(b, rb, gdt, x, n); break;
      case T_Q8_0: k_row_dev<T_Q8_0><<<1, 32>>>(b, rb, gdt, x, n); break;
      case T_Q4_K: k_row_dev<T_Q4_K><<<1, 32>>>(b, rb, gdt, x, n); break;
      case T_Q5_K: k_row_dev<T_Q5_K><<<1, 32>>>(b, rb, gdt, x, n); break;
      case T_Q6_K: k_row_dev<T_Q6_K><<<1, 32>>>(b, rb, gdt, x, n); break;
      default: throw std::runtime_error("unsupported embedding type");
    }
  }
  void step(int tok, bool want_logits) {
    if (graph_on && zc && !prof_on && !cap_on && promote_q.empty() && pos < ctx && tok >= 0 && tok < (int)tok_embd->ne[1]) { step_graphed(tok, want_logits); return; }
    step_impl(tok, want_logits);
  }
  void step_graphed(int tok, bool want_logits) {
    if (!d_meta) { CK(cudaMalloc(&d_meta, 2 * sizeof(int))); CK(cudaMallocHost(&h_meta, 2 * sizeof(int))); CK(cudaMallocHost(&h_logits, (size_t)n_vocab * sizeof(float))); }
    h_meta[0] = tok; h_meta[1] = pos;
    int g = want_logits ? 1 : 0;
    cudaStream_t st = cudaStreamPerThread;
    if (!gx[g]) {
      CK(cudaStreamSynchronize(st));
      CK(cudaStreamBeginCapture(st, cudaStreamCaptureModeThreadLocal));
      gdt = d_meta; gdp = d_meta + 1;
      try { step_impl(tok, want_logits); } catch (...) { gdt = gdp = nullptr; cudaGraph_t junk; cudaStreamEndCapture(st, &junk); if (junk) cudaGraphDestroy(junk); cudaGetLastError(); graph_on = false; step_impl(tok, want_logits); return; }
      gdt = gdp = nullptr;
      cudaGraph_t gr;
      CK(cudaStreamEndCapture(st, &gr));
      CK(cudaGraphInstantiate(&gx[g], gr, 0));
      cudaGraphDestroy(gr);
    }
    CK(cudaGraphLaunch(gx[g], st));
    CK(cudaStreamSynchronize(st));
    if (want_logits) hlog.assign(h_logits, h_logits + n_vocab);
    pos++;
    hist.push_back(tok);
    zc_after_token();
  }
  void step_impl(int tok, bool want_logits) {
    if (pos >= ctx) throw std::runtime_error("context full (" + std::to_string(ctx) + " tokens)");
    if (tok < 0 || tok >= (int)tok_embd->ne[1]) throw std::runtime_error("token out of range");
    if (prof_on) { cudaDeviceSynchronize(); prof_t = std::chrono::steady_clock::now(); }
    if (gdt) { CK(cudaMemcpyAsync(d_meta, h_meta, 2 * sizeof(int), cudaMemcpyHostToDevice, cudaStreamPerThread)); embed_dev(); }
    else embed(tok);
    int nvh = ssm_dtrank, dv = ssm_inner / nvh, C = ssm_inner + 2 * ssm_groups * ssm_state;
    for (int l = 0; l < n_layer; l++) {
      Layer& y = L[l];
      pmark(0);
      rms(x, y.attn_norm, xn, n_embd, 1);
      if (y.full) {
        mv(y.q, xn, b1); mv(y.k, xn, b2); mv(y.v, xn, b3);
        k_split_qg<<<nb(n_head * hd), 256>>>(b1, b4, b5, n_head, hd);
        rms(b4, y.qn, b4, hd, n_head);
        rms(b2, y.kn, b2, hd, n_kv);
        k_rope_neox<<<n_head, std::max(32, rot / 2)>>>(b4, hd, rot, pos, theta, gdp);
        k_rope_neox<<<n_kv, std::max(32, rot / 2)>>>(b2, hd, rot, pos, theta, gdp);
        size_t off = (size_t)y.fi * ctx * n_kv * hd;
        k_store_kv<<<nb(n_kv * hd), 256>>>(b2, b3, kc + off, vc + off, pos, n_kv * hd, gdp);
        k_attn<<<n_head, 256, hd * sizeof(float)>>>(b4, kc + off, vc + off, b6, scores, pos + 1, n_kv, hd, n_head / n_kv, 1.f / sqrtf((float)hd), ctx, gdp);
        k_sigmul<<<nb(n_head * hd), 256>>>(b6, b5, n_head * hd);
        mv(y.o, b6, b1);
      } else {
        mv(y.qkv, xn, b1); mv(y.gate, xn, b2); mv(y.beta, xn, b3); mv(y.alpha, xn, b3 + 64);
        k_conv<<<nb(C), 256>>>(b1, convst + (size_t)y.li * C * (ssm_conv - 1), (const float*)y.conv->dev, b4, C, ssm_conv);
        delta_launch(b4, b2, b3, b3 + 64, (const float*)y.a->dev, (const float*)y.dt->dev,
            (const float*)y.snorm->dev, ssm + (size_t)y.li * nvh * ssm_state * dv, b5, nvh, ssm_groups, ssm_state, dv, kmap, eps);
        mv(y.sout, b5, b1);
      }
      k_add<<<nb(n_embd), 256>>>(x, b1, n_embd);
      if (abl_on && (abl_mode & 1) && abl_w[l] != 0.f) k_ablate<<<1, 256>>>(x, abl + (size_t)l * n_embd, abl_w[l], n_embd);
      pmark(y.full ? 1 : 2);
      // MoE
      rms(x, y.post_norm, xn, n_embd, 1);
      mv(y.router, xn, b6);
      k_router<<<1, 32>>>(b6, n_exp, k_exp, eid, ew);
      const float* use_w = ew;
      if (zc) {
        // routing stays on the GPU: no host round trip for this layer
        size_t gsz = y.ge->bytes / n_exp, usz = y.ue->bytes / n_exp;
        int ff = (int)y.ge->ne[1];
        k_route<<<1, 32>>>(eid, l, d_slot_of, pool, slot_bytes, gsz, usz, d_hptr, n_exp, k_exp, d_G, d_U, d_D, d_mlog, d_mcount, MCAP);
        mvx_p(y.ge->type, d_G, k_exp, y.ge->rb(), xn, 0, eg, ff, n_embd, ff);
        mvx_p(y.ue->type, d_U, k_exp, y.ue->rb(), xn, 0, eu, ff, n_embd, ff);
        k_silu_mul<<<nb(k_exp * ff), 256>>>(eg, eu, ea, k_exp * ff);
        mvx_p(y.de->type, d_D, k_exp, y.de->rb(), ea, ff, eo, n_embd, ff, n_embd);
      } else {
      int ids[16];
      float wts[16];
      CK(cudaMemcpy(ids, eid, k_exp * sizeof(int), cudaMemcpyDeviceToHost));
      pmark(3);
      PtrSet G{}, U{}, D{};
      size_t gsz = y.ge->bytes / n_exp, usz = y.ue->bytes / n_exp, dsz = y.de->bytes / n_exp;
      int ff = (int)y.ge->ne[1];
      // Split: experts in VRAM run on the GPU, the rest on the CPU (or are copied in when the CPU tier is off).
      int gpu_ids[16], cpu_ids[16], ng = 0, nc = 0, order[16];
      for (int t = 0; t < k_exp; t++) {
        int s = cpu_threads > 0 ? cached(l, ids[t]) : slot(l, ids[t]);
        if (s >= 0) { u8* p = pool + (size_t)s * slot_bytes; G.p[ng] = p; U.p[ng] = p + gsz; D.p[ng] = p + gsz + usz; order[ng] = t; gpu_ids[ng++] = ids[t]; }
        else cpu_ids[nc++] = t;
      }
      if (ng) {
        mvx(y.ge->type, G, ng, y.ge->rb(), xn, 0, eg, ff, n_embd, ff);
        mvx(y.ue->type, U, ng, y.ue->rb(), xn, 0, eu, ff, n_embd, ff);
        k_silu_mul<<<nb(ng * ff), 256>>>(eg, eu, ea, ng * ff);
        mvx(y.de->type, D, ng, y.de->rb(), ea, ff, eo, n_embd, ff, n_embd);
      }
      if (nc) {
        misses += nc;
        cpu_experts += nc;
        h_x.resize(n_embd); h_g.resize(ff); h_u.resize(ff); h_o.resize((size_t)nc * n_embd);
        CK(cudaMemcpy(h_x.data(), xn, n_embd * sizeof(float), cudaMemcpyDeviceToHost));
        CK(cudaMemcpy(wts, ew, k_exp * sizeof(float), cudaMemcpyDeviceToHost));
        for (int c = 0; c < nc; c++) {  // the GPU keeps working on its experts meanwhile
          int e = ids[cpu_ids[c]];
          cpu_mv(y.ge->type, y.ge->host + (size_t)e * gsz, y.ge->rb(), h_x.data(), h_g.data(), n_embd, ff);
          cpu_mv(y.ue->type, y.ue->host + (size_t)e * usz, y.ue->rb(), h_x.data(), h_u.data(), n_embd, ff);
          for (int i = 0; i < ff; i++) { float g = h_g[i]; h_g[i] = g / (1.f + expf(-g)) * h_u[i]; }
          cpu_mv(y.de->type, y.de->host + (size_t)e * dsz, y.de->rb(), h_g.data(), h_o.data() + (size_t)c * n_embd, ff, n_embd);
          int key = l * n_exp + e;
          if (cpu_uses[key] < 255 && ++cpu_uses[key] >= 2 && cpu_uses[key] < 4) promote_q.push_back(key);
        }
        CK(cudaMemcpy(eo + (size_t)ng * n_embd, h_o.data(), (size_t)nc * n_embd * sizeof(float), cudaMemcpyHostToDevice));
        float w2[16];
        for (int i = 0; i < ng; i++) w2[i] = wts[order[i]];
        for (int c = 0; c < nc; c++) w2[ng + c] = wts[cpu_ids[c]];
        CK(cudaMemcpy(ew2, w2, k_exp * sizeof(float), cudaMemcpyHostToDevice));
        use_w = ew2;
      }
      }
      pmark(4);
      float *shp = nullptr, *sgp = nullptr;
      if (y.gs) {
        int fs = (int)y.gs->ne[1];
        mv(y.gs, xn, sh); mv(y.us, xn, sh + fs); k_silu_mul<<<nb(fs), 256>>>(sh, sh + fs, sh + 2 * fs, fs);
        mv(y.ds, sh + 2 * fs, b2); shp = b2;
        if (y.sgate) { mv(y.sgate, xn, shg); sgp = shg; }
      }
      k_combine<<<nb(n_embd), 256>>>(x, eo, use_w, k_exp, shp, sgp, n_embd);
      pmark(5);
      if (abl_on && (abl_mode & 2) && abl_w[l] != 0.f) k_ablate<<<1, 256>>>(x, abl + (size_t)l * n_embd, abl_w[l], n_embd);
      if (cap_on) cudaMemcpyAsync(cap + (size_t)l * n_embd, x, n_embd * sizeof(float), cudaMemcpyDeviceToDevice);
    }
    if (gdt) {  // graph capture: logits go to pinned memory; bookkeeping happens after replay
      if (want_logits) {
        rms(x, out_norm, xn, n_embd, 1);
        mv(output, xn, logits);
        CK(cudaMemcpyAsync(h_logits, logits, n_vocab * sizeof(float), cudaMemcpyDeviceToHost, cudaStreamPerThread));
      }
      return;
    }
    pos++;
    hist.push_back(tok);
    // Promote experts the CPU keeps needing into VRAM, a few per token.
    for (int n = 0; n < promote_per_token && !promote_q.empty(); n++) {
      int key = promote_q.front();
      promote_q.erase(promote_q.begin());
      if (slot_of[key] >= 0) continue;
      slot(key / n_exp, key % n_exp);
      misses--; promoted++;
    }
    if (want_logits) {
      rms(x, out_norm, xn, n_embd, 1);
      mv(output, xn, logits);
      hlog.resize(n_vocab);
      CK(cudaMemcpy(hlog.data(), logits, n_vocab * sizeof(float), cudaMemcpyDeviceToHost));
    }
    pmark(6);
    zc_after_token();
    CK(cudaGetLastError());
  }

  void batch_alloc() {
    if (XB) return;
    bigb = std::max<size_t>({(size_t)n_head * hd * 2, (size_t)ssm_inner * 2 + ssm_groups * ssm_state * 2, (size_t)n_embd, (size_t)16384});
    int ffm = 0, fsm = 0;
    for (auto& y : L) { if (y.ge) ffm = std::max(ffm, (int)y.ge->ne[1]); if (y.gs) fsm = std::max(fsm, (int)y.gs->ne[1]); }
    size_t NP = (size_t)BMAX * 16;
    XB = falloc((size_t)BMAX * n_embd); XNB = falloc((size_t)BMAX * n_embd);
    BB1 = falloc(BMAX * bigb); BB2 = falloc(BMAX * bigb); BB3 = falloc(BMAX * bigb); BB6 = falloc(BMAX * bigb);
    RB = falloc((size_t)BMAX * n_exp); GX = falloc((size_t)BMAX * n_embd);
    EGB = falloc(NP * ffm); EUB = falloc(NP * ffm); EAB = falloc(NP * ffm); EOB = falloc(NP * n_embd);
    ACC = falloc((size_t)BMAX * n_embd); SHB = falloc((size_t)BMAX * (3 * std::max(fsm, 1) + n_embd)); SGB = falloc(BMAX); EWB = falloc(BMAX * 16);
    CK(cudaMalloc(&EIDB, BMAX * 16 * sizeof(int)));
    CK(cudaMalloc(&PAIRS, NP * sizeof(Pair)));
    CK(cudaMalloc(&PUP, NP * sizeof(void*))); CK(cudaMalloc(&PDN, NP * sizeof(void*)));
    if (has_mtp) {
      HPREV = falloc(n_embd); MEB = falloc((size_t)BMAX * n_embd); MHB = falloc((size_t)BMAX * n_embd);
      MXB = falloc((size_t)BMAX * 2 * n_embd); MYB = falloc((size_t)BMAX * n_embd); mlogd = falloc(n_vocab);
    }
    LB = falloc((size_t)2 * n_vocab);
  }
  template <int TT> void mvpp_t(const u8* const* Wp, size_t rb, const float* X, int xs, int use_tok, float* Y, int ys, int n, int rows, int np) {
    k_mvpp<TT><<<dim3((rows + 7) / 8, np), 256, n * sizeof(float)>>>(PAIRS, Wp, rb, X, xs, use_tok, Y, ys, n, rows);
  }
  void mvpp(int type, const u8* const* Wp, size_t rb, const float* X, int xs, int use_tok, float* Y, int ys, int n, int rows, int np) {
    switch (type) {
      case T_F32: mvpp_t<T_F32>(Wp, rb, X, xs, use_tok, Y, ys, n, rows, np); break;
      case T_F16: mvpp_t<T_F16>(Wp, rb, X, xs, use_tok, Y, ys, n, rows, np); break;
      case T_BF16: mvpp_t<T_BF16>(Wp, rb, X, xs, use_tok, Y, ys, n, rows, np); break;
      case T_Q8_0: mvpp_t<T_Q8_0>(Wp, rb, X, xs, use_tok, Y, ys, n, rows, np); break;
      case T_Q4_K: mvpp_t<T_Q4_K>(Wp, rb, X, xs, use_tok, Y, ys, n, rows, np); break;
      case T_Q5_K: mvpp_t<T_Q5_K>(Wp, rb, X, xs, use_tok, Y, ys, n, rows, np); break;
      case T_Q6_K: mvpp_t<T_Q6_K>(Wp, rb, X, xs, use_tok, Y, ys, n, rows, np); break;
      default: throw std::runtime_error("grouped experts: unsupported tensor type");
    }
  }
  template <int TT> void mvp_t(size_t off, size_t rb, const float* X, int xs, int use_tok, float* Y, int ys, int n, int rows, int np) {
    k_mvp<TT><<<dim3((rows + 7) / 8, np), 256, n * sizeof(float)>>>(PAIRS, off, rb, X, xs, use_tok, Y, ys, n, rows);
  }
  void mvp(int type, size_t off, size_t rb, const float* X, int xs, int use_tok, float* Y, int ys, int n, int rows, int np) {
    switch (type) {
      case T_F32: mvp_t<T_F32>(off, rb, X, xs, use_tok, Y, ys, n, rows, np); break;
      case T_F16: mvp_t<T_F16>(off, rb, X, xs, use_tok, Y, ys, n, rows, np); break;
      case T_BF16: mvp_t<T_BF16>(off, rb, X, xs, use_tok, Y, ys, n, rows, np); break;
      case T_Q8_0: mvp_t<T_Q8_0>(off, rb, X, xs, use_tok, Y, ys, n, rows, np); break;
      case T_Q4_K: mvp_t<T_Q4_K>(off, rb, X, xs, use_tok, Y, ys, n, rows, np); break;
      case T_Q5_K: mvp_t<T_Q5_K>(off, rb, X, xs, use_tok, Y, ys, n, rows, np); break;
      case T_Q6_K: mvp_t<T_Q6_K>(off, rb, X, xs, use_tok, Y, ys, n, rows, np); break;
      default: throw std::runtime_error("grouped experts: unsupported tensor type");
    }
  }

  /* One layer for B rows at positions p0.. (in order). `l` keys the expert cache and ablation; snap_row >= 0
     copies each DeltaNet layer's state right after that row into the checkpoint buffers (for rollback). */
  void layer_batch(Layer& y, int l, float* X, int B, int p0, int snap_row) {
    int nvh = ssm_dtrank, dv = ssm_inner / nvh, C = ssm_inner + 2 * ssm_groups * ssm_state;
    bool abl_here = abl_on && l < n_layer && abl_w[l] != 0.f;
    rms(X, y.attn_norm, XNB, n_embd, B);
    if (y.full) {
      mvb(y.q, XNB, n_embd, BB1, (int)bigb, B); mvb(y.k, XNB, n_embd, BB2, (int)bigb, B); mvb(y.v, XNB, n_embd, BB3, (int)bigb, B);
      size_t off = (size_t)y.fi * ctx * n_kv * hd;
      for (int b = 0; b < B; b++) {
        float *q = BB1 + b * bigb, *k = BB2 + b * bigb, *v = BB3 + b * bigb, *o = BB6 + b * bigb;
        int p = p0 + b;
        k_split_qg<<<nb(n_head * hd), 256>>>(q, b4, b5, n_head, hd);
        rms(b4, y.qn, b4, hd, n_head);
        rms(k, y.kn, k, hd, n_kv);
        k_rope_neox<<<n_head, std::max(32, rot / 2)>>>(b4, hd, rot, p, theta);
        k_rope_neox<<<n_kv, std::max(32, rot / 2)>>>(k, hd, rot, p, theta);
        k_store_kv<<<nb(n_kv * hd), 256>>>(k, v, kc + off, vc + off, p, n_kv * hd);
        k_attn<<<n_head, 256, hd * sizeof(float)>>>(b4, kc + off, vc + off, o, scores, p + 1, n_kv, hd, n_head / n_kv, 1.f / sqrtf((float)hd), ctx);
        k_sigmul<<<nb(n_head * hd), 256>>>(o, b5, n_head * hd);
      }
      mvb(y.o, BB6, (int)bigb, BB1, (int)bigb, B);
    } else {
      mvb(y.qkv, XNB, n_embd, BB1, (int)bigb, B); mvb(y.gate, XNB, n_embd, BB2, (int)bigb, B);
      mvb(y.beta, XNB, n_embd, BB3, (int)bigb, B); mvb(y.alpha, XNB, n_embd, BB3 + 64, (int)bigb, B);
      float* sst = ssm + (size_t)y.li * nvh * ssm_state * dv;
      float* cst = convst + (size_t)y.li * C * (ssm_conv - 1);
      for (int b = 0; b < B; b++) {
        k_conv<<<nb(C), 256>>>(BB1 + b * bigb, cst, (const float*)y.conv->dev, b4, C, ssm_conv);
        delta_launch(b4, BB2 + b * bigb, BB3 + b * bigb, BB3 + b * bigb + 64, (const float*)y.a->dev, (const float*)y.dt->dev,
            (const float*)y.snorm->dev, sst, BB6 + b * bigb, nvh, ssm_groups, ssm_state, dv, kmap, eps);
        if (b == snap_row) {
          CK(cudaMemcpyAsync(ck_ssm + (size_t)y.li * nvh * ssm_state * dv, sst, (size_t)nvh * ssm_state * dv * sizeof(float), cudaMemcpyDeviceToDevice));
          CK(cudaMemcpyAsync(ck_conv + (size_t)y.li * C * (ssm_conv - 1), cst, (size_t)C * (ssm_conv - 1) * sizeof(float), cudaMemcpyDeviceToDevice));
        }
      }
      mvb(y.sout, BB6, (int)bigb, BB1, (int)bigb, B);
    }
    for (int b = 0; b < B; b++) {
      k_add<<<nb(n_embd), 256>>>(X + (size_t)b * n_embd, BB1 + b * bigb, n_embd);
      if (abl_here && (abl_mode & 1)) k_ablate<<<1, 256>>>(X + (size_t)b * n_embd, abl + (size_t)l * n_embd, abl_w[l], n_embd);
    }
    // MoE: route every row, then all (row, expert) pairs in three grouped launches
    rms(X, y.post_norm, XNB, n_embd, B);
    mvb(y.router, XNB, n_embd, RB, n_exp, B);
    for (int b = 0; b < B; b++) k_router<<<1, 32>>>(RB + (size_t)b * n_exp, n_exp, k_exp, EIDB + b * 16, EWB + b * 16);
    size_t gsz = y.ge->bytes / n_exp, usz = y.ue->bytes / n_exp;
    int ff = (int)y.ge->ne[1];
    int np = B * k_exp;
    if (zc) {
      // routing on the GPU: no host round trip for this layer
      k_route_pairs<<<nb(np), 256>>>(EIDB, EWB, B, k_exp, l, d_slot_of, pool, slot_bytes, gsz, usz, d_hptr, n_exp, PAIRS, PUP, PDN, d_mlog, d_mcount, MCAP);
      mvpp(y.ge->type, nullptr, y.ge->rb(), XNB, n_embd, 1, EGB, ff, n_embd, ff, np);
      mvpp(y.ue->type, PUP, y.ue->rb(), XNB, n_embd, 1, EUB, ff, n_embd, ff, np);
      k_silu_mul<<<nb(np * ff), 256>>>(EGB, EUB, EAB, np * ff);
      mvpp(y.de->type, PDN, y.de->rb(), EAB, ff, 0, EOB, n_embd, ff, n_embd, np);
      CK(cudaMemsetAsync(ACC, 0, (size_t)B * n_embd * sizeof(float)));
      k_pair_add<<<nb(n_embd), 256>>>(ACC, EOB, PAIRS, np, n_embd);
    } else {
    int hid[BMAX * 16]; float hw[BMAX * 16];
    CK(cudaMemcpy(hid, EIDB, B * 16 * sizeof(int), cudaMemcpyDeviceToHost));
    CK(cudaMemcpy(hw, EWB, B * 16 * sizeof(float), cudaMemcpyDeviceToHost));
    Pair hp[BMAX * 16]; np = 0;
    for (int b = 0; b < B; b++) for (int t = 0; t < k_exp; t++) {
      int sl = slot(l, hid[b * 16 + t]);
      hp[np++] = { pool + (size_t)sl * slot_bytes, b, hw[b * 16 + t] };
    }
    CK(cudaMemcpyAsync(PAIRS, hp, np * sizeof(Pair), cudaMemcpyHostToDevice));
    mvp(y.ge->type, 0, y.ge->rb(), XNB, n_embd, 1, EGB, ff, n_embd, ff, np);
    mvp(y.ue->type, gsz, y.ue->rb(), XNB, n_embd, 1, EUB, ff, n_embd, ff, np);
    k_silu_mul<<<nb(np * ff), 256>>>(EGB, EUB, EAB, np * ff);
    mvp(y.de->type, gsz + usz, y.de->rb(), EAB, ff, 0, EOB, n_embd, ff, n_embd, np);
    CK(cudaMemsetAsync(ACC, 0, (size_t)B * n_embd * sizeof(float)));
    k_pair_add<<<nb(n_embd), 256>>>(ACC, EOB, PAIRS, np, n_embd);
    }
    float *shp = nullptr, *sgp = nullptr; int shs = 0;
    if (y.gs) {
      int fs = (int)y.gs->ne[1];
      shs = 3 * fs + n_embd;
      mvb(y.gs, XNB, n_embd, SHB, shs, B); mvb(y.us, XNB, n_embd, SHB + fs, shs, B);
      for (int b = 0; b < B; b++) k_silu_mul<<<nb(fs), 256>>>(SHB + (size_t)b * shs, SHB + (size_t)b * shs + fs, SHB + (size_t)b * shs + 2 * fs, fs);
      mvb(y.ds, SHB + 2 * fs, shs, SHB + 3 * fs, shs, B);
      shp = SHB + 3 * fs;
      if (y.sgate) { mvb(y.sgate, XNB, n_embd, SGB, 1, B); sgp = SGB; }
    }
    k_moe_finish<<<nb(n_embd), 256>>>(X, ACC, shp, shs, sgp, n_embd, B);
    if (abl_here && (abl_mode & 2)) for (int b = 0; b < B; b++) k_ablate<<<1, 256>>>(X + (size_t)b * n_embd, abl + (size_t)l * n_embd, abl_w[l], n_embd);
  }

  /* MTP head over R rows: row r = (hidden at position p0+r, the token that followed it). Builds the head's own
     attention cache; with want_draft, returns the argmax of the last row's prediction (the token after next). */
  int mtp_rows(const float* H, const int* next, int R, int p0, bool want_draft) {
    for (int r = 0; r < R; r++) embed(next[r], MEB + (size_t)r * n_embd);
    rms(MEB, enorm, MEB, n_embd, R);
    rms(H, hnorm, MHB, n_embd, R);
    k_cat2<<<nb(n_embd), 256>>>(MEB, MHB, MXB, n_embd, R);
    mvb(eh, MXB, 2 * n_embd, MYB, n_embd, R);
    layer_batch(M, n_layer, MYB, R, p0, -1);
    if (!want_draft) return -1;
    rms(MYB + (size_t)(R - 1) * n_embd, shnorm ? shnorm : out_norm, xn, n_embd, 1);
    mv(output, xn, mlogd);
    mlog.resize(n_vocab);
    CK(cudaMemcpy(mlog.data(), mlogd, n_vocab * sizeof(float), cudaMemcpyDeviceToHost));
    return (int)(std::max_element(mlog.begin(), mlog.end()) - mlog.begin());
  }

  /* Prompt reading / verification: B tokens through every layer together. logits: 0 none, 1 last row, 2 every
     row (into hlogB). mtp_build keeps the MTP head's cache in step with the main model. */
  void step_batch(const int* toks, int B, bool want_logits, int logits_rows = 1, int snap_row = -1, bool mtp_build = true) {
    if (B <= 0) return;
    if (pos + B > ctx) throw std::runtime_error("context full (" + std::to_string(ctx) + " tokens)");
    batch_alloc();
    for (int b = 0; b < B; b++) {
      if (toks[b] < 0 || toks[b] >= (int)tok_embd->ne[1]) throw std::runtime_error("token out of range");
      embed(toks[b], XB + (size_t)b * n_embd);
    }
    for (int l = 0; l < n_layer; l++) {
      layer_batch(L[l], l, XB, B, pos, snap_row);
      if (cap_on) cudaMemcpyAsync(cap + (size_t)l * n_embd, XB + (size_t)(B - 1) * n_embd, n_embd * sizeof(float), cudaMemcpyDeviceToDevice);
    }
    int p0 = pos;
    pos += B;
    for (int b = 0; b < B; b++) hist.push_back(toks[b]);
    CK(cudaMemcpyAsync(x, XB + (size_t)(B - 1) * n_embd, n_embd * sizeof(float), cudaMemcpyDeviceToDevice));
    if (want_logits) {
      int R = logits_rows == 2 ? B : 1;
      const float* src = logits_rows == 2 ? XB : XB + (size_t)(B - 1) * n_embd;
      rms(src, out_norm, XNB, n_embd, R);
      if (R == 1) {
        mv(output, XNB, logits);
        hlog.resize(n_vocab);
        CK(cudaMemcpy(hlog.data(), logits, n_vocab * sizeof(float), cudaMemcpyDeviceToHost));
      } else {
        if (R > 2) throw std::runtime_error("per-row logits are kept for up to 2 rows");
        mvb(output, XNB, n_embd, LB, n_vocab, R);
        hlogB.resize((size_t)R * n_vocab);
        CK(cudaMemcpy(hlogB.data(), LB, (size_t)R * n_vocab * sizeof(float), cudaMemcpyDeviceToHost));
        hlog.assign(hlogB.end() - n_vocab, hlogB.end());
      }
    }
    zc_after_token();
    if (has_mtp && spec_on && mtp_build) {
      // rows: (previous last hidden, toks[0]) at p0-1, then (row b, toks[b+1]) at p0+b
      int R = 0, start = p0;
      std::vector<int> nx;
      if (hprev_ok && p0 > 0) { CK(cudaMemcpyAsync(GX, HPREV, n_embd * sizeof(float), cudaMemcpyDeviceToDevice)); nx.push_back(toks[0]); R = 1; start = p0 - 1; }
      for (int b = 0; b + 1 < B; b++) { CK(cudaMemcpyAsync(GX + (size_t)R * n_embd, XB + (size_t)b * n_embd, n_embd * sizeof(float), cudaMemcpyDeviceToDevice)); nx.push_back(toks[b + 1]); R++; }
      if (R) {
        // mtp_rows uses XNB/BB* scratch; GX holds the hidden rows
        CK(cudaMemcpyAsync(MHB, GX, (size_t)R * n_embd * sizeof(float), cudaMemcpyDeviceToDevice));
        mtp_rows_from_mhb(nx.data(), R, start);
      }
      CK(cudaMemcpyAsync(HPREV, XB + (size_t)(B - 1) * n_embd, n_embd * sizeof(float), cudaMemcpyDeviceToDevice));
      hprev_ok = true;
    }
    CK(cudaGetLastError());
  }
  void mtp_rows_from_mhb(const int* next, int R, int p0) {
    // MHB already holds the hidden rows; copy them aside because mtp_rows normalizes into MHB
    CK(cudaMemcpyAsync(GX, MHB, (size_t)R * n_embd * sizeof(float), cudaMemcpyDeviceToDevice));
    mtp_rows(GX, next, R, p0, false);
  }

  /* Speculative step: sample the next token, let the MTP head draft the one after, verify both in one pass.
     Emits 1 or 2 tokens, all consumed; the result is exactly what plain decoding would produce. */
  int spec_step(float temp, int top_k, float top_p, float min_p, float rep, int rep_n, int* out) {
    int a = sample(temp, top_k, top_p, min_p, rep, rep_n);
    out[0] = a;
    if (!has_mtp || !spec_on || !hprev_ok || pos < 1 || pos + 2 >= ctx) {
      step_batch(&a, 1, true, 1, -1, true);
      return 1;
    }
    int p = pos;
    int d = mtp_rows(HPREV, &a, 1, p - 1, true);  // head cache at p-1, draft for p+1
    int tk[2] = { a, d };
    std::vector<int> h0 = hist;
    step_batch(tk, 2, true, 2, 0, false);
    spec_tries++;
    hlog.assign(hlogB.begin(), hlogB.begin() + n_vocab);
    std::vector<int> keep = hist;
    hist = h0; hist.push_back(a);  // sample the verifier's token with the same history plain decoding would have
    int b = sample(temp, top_k, top_p, min_p, rep, rep_n);
    hist = keep;
    if (b == d) {
      spec_hits++;
      hlog.assign(hlogB.begin() + n_vocab, hlogB.end());
      // head cache for position p (row 0 hidden, followed by d); row 1 becomes the hidden for the next draft
      CK(cudaMemcpyAsync(MHB, XB, n_embd * sizeof(float), cudaMemcpyDeviceToDevice));
      mtp_rows_from_mhb(&d, 1, p);
      CK(cudaMemcpyAsync(HPREV, XB + n_embd, n_embd * sizeof(float), cudaMemcpyDeviceToDevice));
      out[1] = d;
      return 2;
    }
    // rejected: roll the DeltaNet layers back to just after `a`; attention entries past pos are simply overwritten later
    int nvh = ssm_dtrank, dv = ssm_inner / nvh, C = ssm_inner + 2 * ssm_groups * ssm_state;
    CK(cudaMemcpyAsync(ssm, ck_ssm, (size_t)n_lin * nvh * ssm_state * dv * sizeof(float), cudaMemcpyDeviceToDevice));
    CK(cudaMemcpyAsync(convst, ck_conv, (size_t)n_lin * C * (ssm_conv - 1) * sizeof(float), cudaMemcpyDeviceToDevice));
    pos = p + 1;
    hist.pop_back();
    hlog.assign(hlogB.begin(), hlogB.begin() + n_vocab);
    CK(cudaMemcpyAsync(HPREV, XB, n_embd * sizeof(float), cudaMemcpyDeviceToDevice));
    return 1;
  }

  /* Tiered state cache: a whole sequence state (attention KV up to pos, DeltaNet + conv state, history)
     copied to host RAM, so many agents/conversations can each keep their place; Python spills cold ones to SSD. */
  struct Snap { int pos = 0; std::vector<__half> k, v; std::vector<float> ssm, conv; std::vector<int> hist; };
  std::map<int, Snap> snaps;
  size_t kvrow() const { return (size_t)n_kv * hd; }
  void slot_save(int id) {
    Snap& S = snaps[id];
    S.pos = pos; S.hist = hist;
    size_t per = (size_t)pos * kvrow();
    S.k.resize((size_t)n_kvl() * per); S.v.resize((size_t)n_kvl() * per);
    for (int f = 0; f < n_kvl(); f++) {
      size_t off = (size_t)f * ctx * kvrow();
      if (per) { CK(cudaMemcpy(S.k.data() + f * per, kc + off, per * sizeof(__half), cudaMemcpyDeviceToHost)); CK(cudaMemcpy(S.v.data() + f * per, vc + off, per * sizeof(__half), cudaMemcpyDeviceToHost)); }
    }
    S.ssm.resize(ssm_n); S.conv.resize(conv_n);
    CK(cudaMemcpy(S.ssm.data(), ssm, ssm_n * sizeof(float), cudaMemcpyDeviceToHost));
    CK(cudaMemcpy(S.conv.data(), convst, conv_n * sizeof(float), cudaMemcpyDeviceToHost));
  }
  bool slot_load(int id) {
    auto it = snaps.find(id);
    if (it == snaps.end()) return false;
    Snap& S = it->second;
    if (S.pos > ctx) return false;
    size_t per = (size_t)S.pos * kvrow();
    for (int f = 0; f < n_kvl(); f++) {
      size_t off = (size_t)f * ctx * kvrow();
      if (per) { CK(cudaMemcpy(kc + off, S.k.data() + f * per, per * sizeof(__half), cudaMemcpyHostToDevice)); CK(cudaMemcpy(vc + off, S.v.data() + f * per, per * sizeof(__half), cudaMemcpyHostToDevice)); }
    }
    CK(cudaMemcpy(ssm, S.ssm.data(), ssm_n * sizeof(float), cudaMemcpyHostToDevice));
    CK(cudaMemcpy(convst, S.conv.data(), conv_n * sizeof(float), cudaMemcpyHostToDevice));
    pos = S.pos; hist = S.hist; hlog.clear(); hprev_ok = false;
    return true;
  }
  size_t slot_bytes_of(int id) {
    auto it = snaps.find(id);
    if (it == snaps.end()) return 0;
    auto& S = it->second;
    return (S.k.size() + S.v.size()) * 2 + (S.ssm.size() + S.conv.size()) * 4 + S.hist.size() * 4;
  }
  bool slot_write(int id, const char* path) {
    auto it = snaps.find(id);
    if (it == snaps.end()) return false;
    auto& S = it->second;
    FILE* f = fopen(path, "wb");
    if (!f) return false;
    uint64_t h[6] = {0x44554554534E4150ull, (uint64_t)S.pos, S.k.size(), S.ssm.size(), S.conv.size(), S.hist.size()};
    fwrite(h, 8, 6, f);
    fwrite(S.k.data(), 2, S.k.size(), f); fwrite(S.v.data(), 2, S.v.size(), f);
    fwrite(S.ssm.data(), 4, S.ssm.size(), f); fwrite(S.conv.data(), 4, S.conv.size(), f); fwrite(S.hist.data(), 4, S.hist.size(), f);
    bool ok = !ferror(f);
    fclose(f);
    return ok;
  }
  bool slot_read(int id, const char* path) {
    FILE* f = fopen(path, "rb");
    if (!f) return false;
    uint64_t h[6];
    bool ok = fread(h, 8, 6, f) == 6 && h[0] == 0x44554554534E4150ull && h[3] == ssm_n && h[4] == conv_n && h[2] == (uint64_t)n_kvl() * h[1] * kvrow();
    if (ok) {
      Snap S; S.pos = (int)h[1]; S.k.resize(h[2]); S.v.resize(h[2]); S.ssm.resize(h[3]); S.conv.resize(h[4]); S.hist.resize(h[5]);
      ok = fread(S.k.data(), 2, h[2], f) == h[2] && fread(S.v.data(), 2, h[2], f) == h[2] && fread(S.ssm.data(), 4, h[3], f) == h[3] && fread(S.conv.data(), 4, h[4], f) == h[4] && fread(S.hist.data(), 4, h[5], f) == h[5];
      if (ok) snaps[id] = std::move(S);
    }
    fclose(f);
    return ok;
  }

  int sample(float temp, int top_k, float top_p, float min_p, float rep, int rep_n) {
    if (hlog.empty()) throw std::runtime_error("no logits yet");
    std::vector<float> lg = hlog;
    if (rep > 1.f && rep_n > 0) {
      int from = std::max(0, (int)hist.size() - rep_n);
      for (int i = from; i < (int)hist.size(); i++) { float& v = lg[hist[i]]; v = v > 0 ? v / rep : v * rep; }
    }
    if (temp <= 0.f) return (int)(std::max_element(lg.begin(), lg.end()) - lg.begin());
    int K = top_k > 0 ? std::min(top_k, n_vocab) : std::min(256, n_vocab);
    std::vector<int> idx(n_vocab);
    for (int i = 0; i < n_vocab; i++) idx[i] = i;
    std::partial_sort(idx.begin(), idx.begin() + K, idx.end(), [&](int a, int b) { return lg[a] > lg[b]; });
    idx.resize(K);
    std::vector<double> p(K);
    double mx = lg[idx[0]] / temp, s = 0;
    for (int i = 0; i < K; i++) { p[i] = std::exp(lg[idx[i]] / temp - mx); s += p[i]; }
    for (auto& v : p) v /= s;
    int keep = K;
    if (min_p > 0) { for (int i = 0; i < K; i++) if (p[i] < min_p * p[0]) { keep = std::max(1, i); break; } }
    if (top_p > 0 && top_p < 1) { double c = 0; for (int i = 0; i < keep; i++) { c += p[i]; if (c >= top_p) { keep = i + 1; break; } } }
    double tot = 0; for (int i = 0; i < keep; i++) tot += p[i];
    double r = std::uniform_real_distribution<double>(0, tot)(rng);
    for (int i = 0; i < keep; i++) { r -= p[i]; if (r <= 0) return idx[i]; }
    return idx[keep - 1];
  }

  void reset() {
    pos = 0; hist.clear(); hlog.clear(); hprev_ok = false;
    CK(cudaMemset(ssm, 0, ssm_n * sizeof(float)));
    CK(cudaMemset(convst, 0, conv_n * sizeof(float)));
  }
  void save() {
    CK(cudaMemcpy(ck_ssm, ssm, ssm_n * sizeof(float), cudaMemcpyDeviceToDevice));
    CK(cudaMemcpy(ck_conv, convst, conv_n * sizeof(float), cudaMemcpyDeviceToDevice));
    ck_pos = pos; ck_hist = hist;
  }
  bool restore() {
    if (ck_pos < 0) return false;
    CK(cudaMemcpy(ssm, ck_ssm, ssm_n * sizeof(float), cudaMemcpyDeviceToDevice));
    CK(cudaMemcpy(convst, ck_conv, conv_n * sizeof(float), cudaMemcpyDeviceToDevice));
    pos = ck_pos; hist = ck_hist; hlog.clear(); hprev_ok = false;
    return true;
  }
  void release() {
    cudaDeviceReset();
    for (auto& f : files) f.close();
  }
};

static Engine* E = nullptr;
static std::string g_err, g_info;

#ifdef _WIN32
#define API extern "C" __declspec(dllexport)
#else
#define API extern "C" __attribute__((visibility("default")))
#endif
#define GUARD(...) try { __VA_ARGS__ } catch (const std::exception& ex) { g_err = ex.what(); return -1; }


// ------------------------------------------------------------------------------------------------ bake
// Permanent abliteration: W' = W - w * d (d^T W) on every matrix that writes into the residual stream,
// then re-quantized to the tensor's own format so the file layout (and size) stays identical.
static void h_put(float f, u8* p) {
  uint32_t x; memcpy(&x, &f, 4);
  uint32_t s = (x >> 16) & 0x8000; int e = (int)((x >> 23) & 0xff) - 127 + 15; uint32_t m = x & 0x7fffff; uint16_t h;
  if (((x >> 23) & 0xff) == 0xff) h = (uint16_t)(s | 0x7c00 | (m ? 0x200 : 0));
  else if (e >= 31) h = (uint16_t)(s | 0x7c00);
  else if (e <= 0) { if (e < -10) h = (uint16_t)s; else { m |= 0x800000; int sh = 14 - e; uint32_t hm = m >> sh; if ((m >> (sh - 1)) & 1) hm++; h = (uint16_t)(s | hm); } }
  else { uint32_t hm = m >> 13; if (m & 0x1000) { hm++; if (hm == 0x400) { hm = 0; e++; } } h = (uint16_t)(s | (e >= 31 ? 0x7c00 : (e << 10) | hm)); }
  memcpy(p, &h, 2);
}
static void q8_0_blk(const float* x, u8* B) {
  float a = 0; for (int i = 0; i < 32; i++) a = std::max(a, fabsf(x[i]));
  float d = a / 127.f, id = d ? 1.f / d : 0.f; h_put(d, B);
  for (int i = 0; i < 32; i++) ((int8_t*)(B + 2))[i] = (int8_t)lrintf(x[i] * id);
}
// Q4_K / Q5_K: 8 sub-blocks of 32 with 6-bit scale and min; value = d*sc*q - dmin*m.
static void qk45_blk(int t, const float* x, u8* B) {
  const int top = t == T_Q4_K ? 15 : 31;
  float sc[8], mn[8], ms = 0, mm = 0;
  for (int j = 0; j < 8; j++) {
    float lo = x[32 * j], hi = lo;
    for (int i = 1; i < 32; i++) { lo = std::min(lo, x[32 * j + i]); hi = std::max(hi, x[32 * j + i]); }
    lo = std::min(lo, 0.f);
    sc[j] = (hi - lo) / top; mn[j] = -lo; ms = std::max(ms, sc[j]); mm = std::max(mm, mn[j]);
  }
  float d = ms / 63.f, dm = mm / 63.f;
  h_put(d, B); h_put(dm, B + 2);
  d = hf(B); dm = hf(B + 2);  // use the stored (rounded) values
  u8 L[8], M[8];
  for (int j = 0; j < 8; j++) { L[j] = (u8)std::min(63, (int)lrintf(d ? sc[j] / d : 0)); M[j] = (u8)std::min(63, (int)lrintf(dm ? mn[j] / dm : 0)); }
  u8* S = B + 4;
  for (int j = 0; j < 4; j++) { S[j] = (L[j] & 63) | ((L[j + 4] >> 4) << 6); S[j + 4] = (M[j] & 63) | ((M[j + 4] >> 4) << 6); S[j + 8] = (L[j + 4] & 15) | ((M[j + 4] & 15) << 4); }
  u8 q[256];
  for (int j = 0; j < 8; j++) {
    float a = d * L[j], b = dm * M[j];
    for (int i = 0; i < 32; i++) { int v = a ? (int)lrintf((x[32 * j + i] + b) / a) : 0; q[32 * j + i] = (u8)std::max(0, std::min(top, v)); }
  }
  u8* qh = B + 16; u8* qs = B + (t == T_Q4_K ? 16 : 48);
  if (t == T_Q5_K) memset(qh, 0, 32);
  for (int j = 0; j < 4; j++) for (int l = 0; l < 32; l++) {
    int a = q[64 * j + l], b = q[64 * j + 32 + l];
    qs[32 * j + l] = (u8)((a & 15) | ((b & 15) << 4));
    if (t == T_Q5_K) qh[l] |= (u8)(((a >> 4) & 1) << (2 * j) | ((b >> 4) & 1) << (2 * j + 1));
  }
}
// Q6_K: 16 sub-blocks of 16 with int8 scale; value = d*sc*(q-32).
static void q6k_blk(const float* x, u8* B) {
  float sc[16], ma = 0;
  for (int j = 0; j < 16; j++) { float a = 0, v = 0; for (int i = 0; i < 16; i++) if (fabsf(x[16 * j + i]) > a) { a = fabsf(x[16 * j + i]); v = x[16 * j + i]; } sc[j] = a / 31.f; (void)v; ma = std::max(ma, sc[j]); }
  float d = ma / 127.f; h_put(d, B + 208); d = hf(B + 208);
  int8_t* S = (int8_t*)(B + 192);
  int q[256];
  for (int j = 0; j < 16; j++) {
    S[j] = (int8_t)std::min(127, (int)lrintf(d ? sc[j] / d : 0));
    float a = d * S[j];
    for (int i = 0; i < 16; i++) q[16 * j + i] = std::max(0, std::min(63, (a ? (int)lrintf(x[16 * j + i] / a) : 0) + 32));
  }
  u8* ql = B; u8* qh = B + 128; memset(ql, 0, 128); memset(qh, 0, 64);
  for (int h = 0; h < 2; h++) {
    const int* Q = q + 128 * h; u8* L = ql + 64 * h; u8* H = qh + 32 * h;
    for (int l = 0; l < 32; l++) {
      int q1 = Q[l], q2 = Q[l + 32], q3 = Q[l + 64], q4 = Q[l + 96];
      L[l] = (u8)((q1 & 15) | ((q3 & 15) << 4)); L[l + 32] = (u8)((q2 & 15) | ((q4 & 15) << 4));
      H[l] = (u8)((q1 >> 4) | ((q2 >> 4) << 2) | ((q3 >> 4) << 4) | ((q4 >> 4) << 6));
    }
  }
}
static int blk_elems(int t) { return t == T_Q8_0 ? 32 : t == T_F32 || t == T_F16 || t == T_BF16 ? 1 : 256; }
static size_t elem_bytes(int t) { return t == T_F32 ? 4 : t == T_F16 || t == T_BF16 ? 2 : 0; }
static void row_get(int t, const u8* R, float* y, int64_t n) {
  if (elem_bytes(t)) {
    for (int64_t i = 0; i < n; i++) {
      if (t == T_F32) memcpy(&y[i], R + 4 * i, 4);
      else if (t == T_F16) y[i] = hf(R + 2 * i);
      else { uint32_t f = (uint32_t)(R[2 * i] | (R[2 * i + 1] << 8)) << 16; memcpy(&y[i], &f, 4); }
    }
    return;
  }
  size_t bb = blk_bytes(t); int be = blk_elems(t);
  for (int64_t b = 0; b < n / be; b++) cpu_deq(t, R + b * bb, y + b * be);
}
static void row_put(int t, const float* y, u8* R, int64_t n) {
  if (elem_bytes(t)) {
    for (int64_t i = 0; i < n; i++) {
      if (t == T_F32) memcpy(R + 4 * i, &y[i], 4);
      else if (t == T_F16) h_put(y[i], R + 2 * i);
      else { uint32_t f; memcpy(&f, &y[i], 4); f += 0x7fff + ((f >> 16) & 1); R[2 * i] = (u8)(f >> 16); R[2 * i + 1] = (u8)(f >> 24); }
    }
    return;
  }
  size_t bb = blk_bytes(t); int be = blk_elems(t);
  for (int64_t b = 0; b < n / be; b++) {
    if (t == T_Q8_0) q8_0_blk(y + b * be, R + b * bb);
    else if (t == T_Q6_K) q6k_blk(y + b * be, R + b * bb);
    else qk45_blk(t, y + b * be, R + b * bb);
  }
}
static size_t row_bytes_of(int t, int64_t n) { return elem_bytes(t) ? n * elem_bytes(t) : (size_t)(n / blk_elems(t)) * blk_bytes(t); }

// mode 0: `rows` rows of ne0 elements, grouped in slabs of dim rows (dim = residual width): W -= w d (d^T W)
// mode 1: every row is a residual vector (ne0 == dim): r -= w d (d . r)
static int bake_impl(void* data, int t, long long ne0, long long rows, const float* d, int dim, float w, int mode) {
    if (t != T_F32 && t != T_F16 && t != T_BF16 && t != T_Q8_0 && t != T_Q4_K && t != T_Q5_K && t != T_Q6_K) throw std::runtime_error("bake: unsupported tensor type " + std::to_string(t));
    if (ne0 % blk_elems(t)) throw std::runtime_error("bake: row length not a whole number of blocks");
    u8* base = (u8*)data; size_t rb = row_bytes_of(t, ne0);
    const bool keep_norm = (mode & 2) != 0;  // norm-preserving: every column / row keeps its original length
    mode &= 1;
    if (mode == 1) {
      if (ne0 != dim) throw std::runtime_error("bake: row width does not match the direction");
#pragma omp parallel
      {
        std::vector<float> y(ne0);
#pragma omp for schedule(dynamic, 64)
        for (long long r = 0; r < rows; r++) {
          row_get(t, base + r * rb, y.data(), ne0);
          double c = 0, n0 = 0, n1 = 0; for (int i = 0; i < dim; i++) { c += (double)y[i] * d[i]; n0 += (double)y[i] * y[i]; }
          for (int i = 0; i < dim; i++) { y[i] -= (float)(w * c) * d[i]; n1 += (double)y[i] * y[i]; }
          if (keep_norm && n1 > 0) { float k = (float)sqrt(n0 / n1); for (int i = 0; i < dim; i++) y[i] *= k; }
          row_put(t, y.data(), base + r * rb, ne0);
        }
      }
      return 0;
    }
    if (rows % dim) throw std::runtime_error("bake: output rows are not a multiple of the residual width");
    long long slabs = rows / dim;
#pragma omp parallel
    {
      std::vector<float> W((size_t)dim * ne0); std::vector<double> c(ne0), n0(ne0), n1(ne0);
#pragma omp for schedule(dynamic, 1)
      for (long long s = 0; s < slabs; s++) {
        u8* S = base + (size_t)s * dim * rb;
        for (int i = 0; i < dim; i++) row_get(t, S + i * rb, &W[(size_t)i * ne0], ne0);
        std::fill(c.begin(), c.end(), 0.0);
        for (int i = 0; i < dim; i++) { const float* r = &W[(size_t)i * ne0]; double di = d[i]; for (long long j = 0; j < ne0; j++) c[j] += di * r[j]; }
        if (keep_norm) { std::fill(n0.begin(), n0.end(), 0.0); std::fill(n1.begin(), n1.end(), 0.0); for (int i = 0; i < dim; i++) { const float* r = &W[(size_t)i * ne0]; for (long long j = 0; j < ne0; j++) n0[j] += (double)r[j] * r[j]; } }
        for (int i = 0; i < dim; i++) { float* r = &W[(size_t)i * ne0]; float k = w * d[i]; for (long long j = 0; j < ne0; j++) r[j] -= k * (float)c[j]; }
        if (keep_norm) {
          for (int i = 0; i < dim; i++) { const float* r = &W[(size_t)i * ne0]; for (long long j = 0; j < ne0; j++) n1[j] += (double)r[j] * r[j]; }
          for (long long j = 0; j < ne0; j++) n1[j] = n1[j] > 0 ? sqrt(n0[j] / n1[j]) : 1.0;
          for (int i = 0; i < dim; i++) { float* r = &W[(size_t)i * ne0]; for (long long j = 0; j < ne0; j++) r[j] *= (float)n1[j]; }
        }
        for (int i = 0; i < dim; i++) row_put(t, &W[(size_t)i * ne0], S + i * rb, ne0);
      }
    }
    return 0;
}
API int dc_bake(void* data, int t, long long ne0, long long rows, const float* d, int dim, float w, int mode) {
  GUARD({ return bake_impl(data, t, ne0, rows, d, dim, w, mode); })
}
API int dc_dequant(int t, const void* raw, float* out, long long n) { GUARD({ row_get(t, (const u8*)raw, out, n); return 0; }) }
// Round-trip check for one block of a type: quantize then dequantize, return max abs error.
API float dc_quant_check(int t, const float* x, int n) {
  std::vector<u8> buf(row_bytes_of(t, n)); std::vector<float> y(n);
  row_put(t, x, buf.data(), n); row_get(t, buf.data(), y.data(), n);
  float e = 0; for (int i = 0; i < n; i++) e = std::max(e, fabsf(x[i] - y[i])); return e;
}

API const char* dc_error() { return g_err.c_str(); }
API int dc_load(const char* paths, int ctx, float reserve_gb, int kmap) {
  GUARD({
    if (E) { E->release(); delete E; E = nullptr; }
    std::vector<std::string> ps;
    std::string s(paths), cur;
    for (char c : s) { if (c == '\n') { if (!cur.empty()) ps.push_back(cur); cur.clear(); } else cur += c; }
    if (!cur.empty()) ps.push_back(cur);
    E = new Engine();
    try { E->load(ps, ctx, reserve_gb, kmap); } catch (...) { E->release(); delete E; E = nullptr; throw; }
    return 0;
  })
}
API int dc_eval(const int* toks, int n, int want_logits) {
  GUARD({
    if (!E) throw std::runtime_error("no model loaded");
    auto rest = [&](std::chrono::steady_clock::time_point t0) {
      if (E->gpu_pct >= 100) return;
      CK(cudaDeviceSynchronize());
      double ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
      double nap = ms * (100.0 - E->gpu_pct) / std::max(5, E->gpu_pct);
      std::this_thread::sleep_for(std::chrono::microseconds((long long)(std::min(nap, 2000.0) * 1000)));
    };
    if ((E->batch_on && n > 1) || (E->has_mtp && E->spec_on)) {
      for (int i = 0; i < n; i += Engine::BMAX) { auto t0 = std::chrono::steady_clock::now(); int b = std::min(Engine::BMAX, n - i); E->step_batch(toks + i, b, want_logits && i + b == n); rest(t0); }
    } else for (int i = 0; i < n; i++) { auto t0 = std::chrono::steady_clock::now(); E->step(toks[i], want_logits && i == n - 1); rest(t0); }
    CK(cudaDeviceSynchronize());
    return E->pos;
  })
}
API int dc_sample(float temp, int top_k, float top_p, float min_p, float rep, int rep_n) {
  GUARD({ if (!E) throw std::runtime_error("no model loaded"); return E->sample(temp, top_k, top_p, min_p, rep, rep_n); })
}
API void dc_seed(unsigned s) { if (E) E->rng.seed(s); }
// CPU tier: threads that compute experts missing from VRAM (0 = copy them in instead), promotions per token.
API int dc_cpu(int threads, int promote) {
  if (!E) return -1;
  E->cpu_threads = std::max(0, threads);
  E->promote_per_token = std::max(0, promote);
  if (threads > 0) omp_set_num_threads(threads);
  return 0;
}
API int dc_pos() { return E ? E->pos : -1; }
API int dc_reset() { GUARD({ if (E) E->reset(); return 0; }) }
API int dc_save() { GUARD({ if (E) E->save(); return 0; }) }
API int dc_restore() { GUARD({ return E && E->restore() ? 0 : 1; }) }
API const char* dc_info() {
  if (!E) return "{}";
  size_t fr = 0, tot = 0;
  cudaMemGetInfo(&fr, &tot);
  char b[1024];
  snprintf(b, sizeof b,
           "{\"name\":\"%s\",\"arch\":\"%s\",\"layers\":%d,\"experts\":%d,\"experts_per_token\":%d,\"vocab\":%d,\"ctx\":%d,\"pos\":%d,"
           "\"expert_slots\":%d,\"experts_total\":%lld,\"all_in_vram\":%s,\"hits\":%llu,\"misses\":%llu,\"miss_gb\":%.3f,"
           "\"vram_used_gb\":%.2f,\"vram_total_gb\":%.2f,\"cpu_threads\":%d,\"cpu_experts\":%llu,\"promoted\":%llu,\"ablated\":%s,\"notes\":\"%s\"}",
           E->name.c_str(), E->arch.c_str(), E->n_layer, E->n_exp, E->k_exp, E->n_vocab, E->ctx, E->pos, E->slots,
           (long long)E->n_layer * E->n_exp, E->all_in_vram ? "true" : "false", (unsigned long long)E->hits, (unsigned long long)E->misses,
           E->miss_bytes / 1e9, (tot - fr) / 1073741824.0, tot / 1073741824.0, E->cpu_threads, (unsigned long long)E->cpu_experts,
           (unsigned long long)E->promoted, E->abl_on ? "true" : "false", E->notes.c_str());
  g_info = b;
  return g_info.c_str();
}
// Residual capture (for measuring a refusal direction) and live directional ablation.
API int dc_capture_on(int on) {
  GUARD({ if (!E) return 1; if (on && !E->cap) CK(cudaMalloc(&E->cap, (size_t)E->n_layer * E->n_embd * sizeof(float))); E->cap_on = on != 0; return 0; })
}
API int dc_capture_get(float* out) {
  GUARD({ if (!E || !E->cap) return 1; CK(cudaDeviceSynchronize()); CK(cudaMemcpy(out, E->cap, (size_t)E->n_layer * E->n_embd * sizeof(float), cudaMemcpyDeviceToHost)); return 0; })
}
API int dc_ablate(const float* dirs, const float* weights) {
  GUARD({
    if (!E) return 1;
    if (!dirs) { E->abl_on = false; E->graph_drop(); return 0; }
    size_t n = (size_t)E->n_layer * E->n_embd;
    if (!E->abl) CK(cudaMalloc(&E->abl, n * sizeof(float)));
    CK(cudaMemcpy(E->abl, dirs, n * sizeof(float), cudaMemcpyHostToDevice));
    E->abl_w.assign(weights, weights + E->n_layer);
    E->abl_on = true;
    E->graph_drop();
    return 0;
  })
}
API void dc_ablate_mode(int m) { if (E) { E->abl_mode = (m & 3) ? (m & 3) : 3; E->graph_drop(); } }
API int dc_slot_save(int id) { GUARD({ if (!E) return 1; E->slot_save(id); return 0; }) }
API int dc_slot_load(int id) { GUARD({ return E && E->slot_load(id) ? 0 : 1; }) }
API void dc_slot_drop(int id) { if (E) E->snaps.erase(id); }
API long long dc_slot_bytes(int id) { return E ? (long long)E->slot_bytes_of(id) : 0; }
API int dc_slot_write(int id, const char* path) { GUARD({ return E && E->slot_write(id, path) ? 0 : 1; }) }
API int dc_slot_read(int id, const char* path) { GUARD({ return E && E->slot_read(id, path) ? 0 : 1; }) }
API int dc_spec(float temp, int top_k, float top_p, float min_p, float rep, int rep_n, int* out) {
  GUARD({ if (!E) throw std::runtime_error("no model loaded"); auto t0 = std::chrono::steady_clock::now(); int k = E->spec_step(temp, top_k, top_p, min_p, rep, rep_n, out);
    if (E->gpu_pct < 100) { CK(cudaDeviceSynchronize()); double ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count(); std::this_thread::sleep_for(std::chrono::microseconds((long long)(std::min(ms * (100.0 - E->gpu_pct) / std::max(5, E->gpu_pct), 2000.0) * 1000))); }
    return k; })
}
API int dc_has_mtp() { return E && E->has_mtp ? 1 : 0; }
API void dc_spec_on(int on) { if (E) E->spec_on = on != 0; }
API void dc_spec_stats(unsigned long long* tries, unsigned long long* hits) { if (E) { *tries = E->spec_tries; *hits = E->spec_hits; } }
API void dc_profile(int on, double* out) { if (!E) return; if (out) for (int i = 0; i < 8; i++) out[i] = E->prof[i]; if (on >= 0) { E->prof_on = on != 0; for (double& v : E->prof) v = 0; } }
API void dc_zero_copy(int on) { if (E) { if (!on && E->zc) E->zc_teardown(); E->zc_want = on != 0; E->graph_drop(); } }
API void dc_graphs(int on) { if (E) { E->graph_on = on != 0; E->graph_drop(); } }
API void dc_gpu_limit(int pct) { if (E) E->gpu_pct = std::max(5, std::min(100, pct)); }
API void dc_batch(int on) { if (E) E->batch_on = on != 0; }
API int dc_dims(int* layers, int* embd) { if (!E) return 1; *layers = E->n_layer; *embd = E->n_embd; return 0; }
API void dc_free() { if (E) { E->release(); delete E; E = nullptr; } }
