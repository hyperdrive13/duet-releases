//! AVX2 kernels (ported from cpumoe.c): K-quant / Q8_0 / IQ4_XS weight rows against int8 activations, plus the
//! scalar dequant used for embeddings and small tensors.
#![allow(clippy::missing_safety_doc)]
use std::arch::x86_64::*;

pub const QK: usize = 256;
pub const MAXR: usize = 8;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct Q8K { pub d: f32, pub bs: [i16; 16], pub q: [i8; QK] }
impl Q8K { pub const ZERO: Q8K = Q8K { d: 0.0, bs: [0; 16], q: [0; QK] }; }

#[inline]
pub fn f16(h: u16) -> f32 {
    let s = ((h >> 15) as u32) << 31;
    let e = ((h >> 10) & 0x1f) as u32;
    let m = (h & 0x3ff) as u32;
    let bits = if e == 0 {
        if m == 0 { s } else {
            let mut e2: i32 = 127 - 15 + 1; let mut m2 = m;
            while m2 & 0x400 == 0 { m2 <<= 1; e2 -= 1; }
            s | ((e2 as u32) << 23) | ((m2 & 0x3ff) << 13)
        }
    } else if e == 31 { s | 0x7f80_0000 | (m << 13) } else { s | ((e + 112) << 23) | (m << 13) };
    f32::from_bits(bits)
}
#[inline]
unsafe fn h2f(p: *const u8) -> f32 { f16(u16::from_le_bytes([*p, *p.add(1)])) }

#[inline]
#[target_feature(enable = "avx2,fma")]
pub unsafe fn hsum(v: __m256) -> f32 {
    let a = _mm_add_ps(_mm256_castps256_ps128(v), _mm256_extractf128_ps::<1>(v));
    let a = _mm_add_ps(a, _mm_movehl_ps(a, a));
    let a = _mm_add_ss(a, _mm_movehdup_ps(a));
    _mm_cvtss_f32(a)
}

#[target_feature(enable = "avx2,fma")]
pub unsafe fn dot(a: *const f32, b: *const f32, n: usize) -> f32 {
    let mut s0 = _mm256_setzero_ps(); let mut s1 = _mm256_setzero_ps();
    let mut i = 0;
    while i + 16 <= n {
        s0 = _mm256_fmadd_ps(_mm256_loadu_ps(a.add(i)), _mm256_loadu_ps(b.add(i)), s0);
        s1 = _mm256_fmadd_ps(_mm256_loadu_ps(a.add(i + 8)), _mm256_loadu_ps(b.add(i + 8)), s1);
        i += 16;
    }
    let mut r = hsum(_mm256_add_ps(s0, s1));
    while i < n { r += *a.add(i) * *b.add(i); i += 1; }
    r
}

/// a[i] += w * b[i]
#[target_feature(enable = "avx2,fma")]
pub unsafe fn axpy(a: *mut f32, w: f32, b: *const f32, n: usize) {
    let vw = _mm256_set1_ps(w);
    let mut i = 0;
    while i + 8 <= n { _mm256_storeu_ps(a.add(i), _mm256_fmadd_ps(vw, _mm256_loadu_ps(b.add(i)), _mm256_loadu_ps(a.add(i)))); i += 8; }
    while i < n { *a.add(i) += w * *b.add(i); i += 1; }
}

/// dot of an f32 vector with an fp16 vector (n % 8 == 0)
#[target_feature(enable = "avx2,fma,f16c")]
pub unsafe fn dot_h(a: *const f32, h: *const u16, n: usize) -> f32 {
    let mut s = _mm256_setzero_ps();
    let mut i = 0;
    while i < n { s = _mm256_fmadd_ps(_mm256_loadu_ps(a.add(i)), _mm256_cvtph_ps(_mm_loadu_si128(h.add(i) as *const __m128i)), s); i += 8; }
    hsum(s)
}
/// a += w * fp16 vector (n % 8 == 0)
#[target_feature(enable = "avx2,fma,f16c")]
pub unsafe fn axpy_h(a: *mut f32, w: f32, h: *const u16, n: usize) {
    let vw = _mm256_set1_ps(w);
    let mut i = 0;
    while i < n { _mm256_storeu_ps(a.add(i), _mm256_fmadd_ps(vw, _mm256_cvtph_ps(_mm_loadu_si128(h.add(i) as *const __m128i)), _mm256_loadu_ps(a.add(i)))); i += 8; }
}
/// fp16 vector -> f32 (n % 8 == 0)
#[target_feature(enable = "avx2,f16c")]
pub unsafe fn h_to_f(h: *const u16, x: *mut f32, n: usize) {
    let mut i = 0;
    while i < n { _mm256_storeu_ps(x.add(i), _mm256_cvtph_ps(_mm_loadu_si128(h.add(i) as *const __m128i))); i += 8; }
}
#[target_feature(enable = "avx2,f16c")]
pub unsafe fn to_h(x: *const f32, h: *mut u16, n: usize) {
    let mut i = 0;
    while i < n { _mm_storeu_si128(h.add(i) as *mut __m128i, _mm256_cvtps_ph::<0>(_mm256_loadu_ps(x.add(i)))); i += 8; }
}

#[target_feature(enable = "avx2,fma")]
pub unsafe fn quant_row(x: *const f32, n: usize, y: *mut Q8K) {
    let sgn = _mm256_set1_ps(-0.0);
    let perm = _mm256_setr_epi32(0, 4, 1, 5, 2, 6, 3, 7);
    for b in 0..n / QK {
        let xb = x.add(b * QK);
        let mut mx = _mm256_setzero_ps();
        let mut i = 0;
        while i < QK { mx = _mm256_max_ps(mx, _mm256_andnot_ps(sgn, _mm256_loadu_ps(xb.add(i)))); i += 8; }
        let mut t = [0f32; 8]; _mm256_storeu_ps(t.as_mut_ptr(), mx);
        let amax = t.iter().fold(0f32, |a, &v| if v > a { v } else { a });
        let o = &mut *y.add(b);
        if amax == 0.0 { *o = Q8K::ZERO; continue; }
        o.d = amax / 127.0;
        let vid = _mm256_set1_ps(127.0 / amax);
        let mut i = 0;
        while i < QK {
            let a = _mm256_cvtps_epi32(_mm256_mul_ps(_mm256_loadu_ps(xb.add(i)), vid));
            let b2 = _mm256_cvtps_epi32(_mm256_mul_ps(_mm256_loadu_ps(xb.add(i + 8)), vid));
            let c = _mm256_cvtps_epi32(_mm256_mul_ps(_mm256_loadu_ps(xb.add(i + 16)), vid));
            let d = _mm256_cvtps_epi32(_mm256_mul_ps(_mm256_loadu_ps(xb.add(i + 24)), vid));
            let q = _mm256_packs_epi16(_mm256_packs_epi32(a, b2), _mm256_packs_epi32(c, d));
            _mm256_storeu_si256(o.q.as_mut_ptr().add(i) as *mut __m256i, _mm256_permutevar8x32_epi32(q, perm));
            i += 32;
        }
        for j in 0..16 { let mut s = 0i32; for i in 0..16 { s += o.q[16 * j + i] as i32; } o.bs[j] = s as i16; }
    }
}

#[inline]
fn scale_min_k4(j: usize, q: &[u8]) -> (u8, u8) {
    if j < 4 { (q[j] & 63, q[j + 4] & 63) } else { ((q[j + 4] & 0xF) | ((q[j - 4] >> 6) << 4), (q[j + 4] >> 4) | ((q[j] >> 6) << 4)) }
}

pub type RowFn = unsafe fn(*const u8, usize, &[*const Q8K], &mut [f32]);

#[target_feature(enable = "avx2,fma")]
unsafe fn row_q4k_i(mut w: *const u8, nb: usize, xs: &[*const Q8K], out: &mut [f32]) {
    let nx = xs.len();
    let mut acc = [_mm256_setzero_ps(); MAXR]; let mut cm = [0f32; MAXR];
    let m4 = _mm256_set1_epi8(0xF);
    for b in 0..nb {
        let d = h2f(w); let dmin = h2f(w.add(2));
        let sc = std::slice::from_raw_parts(w.add(4), 12); let qs = w.add(16);
        let mut s = [0u8; 8]; let mut m = [0u8; 8];
        for i in 0..8 { let (a, bb) = scale_min_k4(i, sc); s[i] = a; m[i] = bb; }
        let mut wv = [_mm256_setzero_si256(); 8]; let mut sv = [_mm256_setzero_si256(); 8];
        for c in 0..4 {
            let q = _mm256_loadu_si256(qs.add(32 * c) as *const __m256i);
            wv[2 * c] = _mm256_and_si256(q, m4); wv[2 * c + 1] = _mm256_and_si256(_mm256_srli_epi16::<4>(q), m4);
            sv[2 * c] = _mm256_set1_epi16(s[2 * c] as i16); sv[2 * c + 1] = _mm256_set1_epi16(s[2 * c + 1] as i16);
        }
        for j in 0..nx {
            let x = &*xs[j].add(b);
            let mut is = _mm256_setzero_si256();
            for c in 0..8 { is = _mm256_add_epi32(is, _mm256_madd_epi16(_mm256_maddubs_epi16(wv[c], _mm256_loadu_si256(x.q.as_ptr().add(32 * c) as *const __m256i)), sv[c])); }
            acc[j] = _mm256_fmadd_ps(_mm256_cvtepi32_ps(is), _mm256_set1_ps(x.d * d), acc[j]);
            let mut mins = 0i32;
            for c in 0..8 { mins += m[c] as i32 * (x.bs[2 * c] as i32 + x.bs[2 * c + 1] as i32); }
            cm[j] += x.d * dmin * mins as f32;
        }
        w = w.add(144);
    }
    for j in 0..nx { out[j] = hsum(acc[j]) - cm[j]; }
}

#[target_feature(enable = "avx2,fma")]
unsafe fn row_q5k_i(mut w: *const u8, nb: usize, xs: &[*const Q8K], out: &mut [f32]) {
    let nx = xs.len();
    let mut acc = [_mm256_setzero_ps(); MAXR]; let mut cm = [0f32; MAXR];
    let m4 = _mm256_set1_epi8(0xF); let one = _mm256_set1_epi8(1);
    for b in 0..nb {
        let d = h2f(w); let dmin = h2f(w.add(2));
        let sc = std::slice::from_raw_parts(w.add(4), 12); let qh = w.add(16); let qs = w.add(48);
        let mut s = [0u8; 8]; let mut m = [0u8; 8];
        for i in 0..8 { let (a, bb) = scale_min_k4(i, sc); s[i] = a; m[i] = bb; }
        let mut wv = [_mm256_setzero_si256(); 8]; let mut sv = [_mm256_setzero_si256(); 8];
        let h = _mm256_loadu_si256(qh as *const __m256i);
        for c in 0..4 {
            let q = _mm256_loadu_si256(qs.add(32 * c) as *const __m256i);
            let h0 = _mm256_and_si256(_mm256_srl_epi16(h, _mm_cvtsi32_si128(2 * c as i32)), one);
            let h1 = _mm256_and_si256(_mm256_srl_epi16(h, _mm_cvtsi32_si128(2 * c as i32 + 1)), one);
            wv[2 * c] = _mm256_or_si256(_mm256_and_si256(q, m4), _mm256_slli_epi16::<4>(h0));
            wv[2 * c + 1] = _mm256_or_si256(_mm256_and_si256(_mm256_srli_epi16::<4>(q), m4), _mm256_slli_epi16::<4>(h1));
            sv[2 * c] = _mm256_set1_epi16(s[2 * c] as i16); sv[2 * c + 1] = _mm256_set1_epi16(s[2 * c + 1] as i16);
        }
        for j in 0..nx {
            let x = &*xs[j].add(b);
            let mut is = _mm256_setzero_si256();
            for c in 0..8 { is = _mm256_add_epi32(is, _mm256_madd_epi16(_mm256_maddubs_epi16(wv[c], _mm256_loadu_si256(x.q.as_ptr().add(32 * c) as *const __m256i)), sv[c])); }
            acc[j] = _mm256_fmadd_ps(_mm256_cvtepi32_ps(is), _mm256_set1_ps(x.d * d), acc[j]);
            let mut mins = 0i32;
            for c in 0..8 { mins += m[c] as i32 * (x.bs[2 * c] as i32 + x.bs[2 * c + 1] as i32); }
            cm[j] += x.d * dmin * mins as f32;
        }
        w = w.add(176);
    }
    for j in 0..nx { out[j] = hsum(acc[j]) - cm[j]; }
}

#[target_feature(enable = "avx2,fma")]
unsafe fn row_q6k_i(mut w: *const u8, nb: usize, xs: &[*const Q8K], out: &mut [f32]) {
    let nx = xs.len();
    let mut acc = [_mm256_setzero_ps(); MAXR];
    let m4 = _mm256_set1_epi8(0xF); let m2 = _mm256_set1_epi8(3);
    for b in 0..nb {
        let ql = w; let qh = w.add(128); let sc = std::slice::from_raw_parts(w.add(192) as *const i8, 16);
        let d = h2f(w.add(208));
        let mut wv = [_mm256_setzero_si256(); 8]; let mut sv = [_mm256_setzero_si256(); 8];
        for n in 0..2 {
            let a = _mm256_loadu_si256(ql.add(64 * n) as *const __m256i);
            let bq = _mm256_loadu_si256(ql.add(64 * n + 32) as *const __m256i);
            let hh = _mm256_loadu_si256(qh.add(32 * n) as *const __m256i);
            wv[4 * n] = _mm256_or_si256(_mm256_and_si256(a, m4), _mm256_slli_epi16::<4>(_mm256_and_si256(hh, m2)));
            wv[4 * n + 1] = _mm256_or_si256(_mm256_and_si256(bq, m4), _mm256_slli_epi16::<4>(_mm256_and_si256(_mm256_srli_epi16::<2>(hh), m2)));
            wv[4 * n + 2] = _mm256_or_si256(_mm256_and_si256(_mm256_srli_epi16::<4>(a), m4), _mm256_slli_epi16::<4>(_mm256_and_si256(_mm256_srli_epi16::<4>(hh), m2)));
            wv[4 * n + 3] = _mm256_or_si256(_mm256_and_si256(_mm256_srli_epi16::<4>(bq), m4), _mm256_slli_epi16::<4>(_mm256_and_si256(_mm256_srli_epi16::<6>(hh), m2)));
            for c in 0..4 { sv[4 * n + c] = _mm256_set_m128i(_mm_set1_epi16(sc[8 * n + 2 * c + 1] as i16), _mm_set1_epi16(sc[8 * n + 2 * c] as i16)); }
        }
        for j in 0..nx {
            let x = &*xs[j].add(b);
            let mut is = _mm256_setzero_si256();
            for c in 0..8 { is = _mm256_add_epi32(is, _mm256_madd_epi16(_mm256_maddubs_epi16(wv[c], _mm256_loadu_si256(x.q.as_ptr().add(32 * c) as *const __m256i)), sv[c])); }
            let mut off = 0i32;
            for g in 0..16 { off += sc[g] as i32 * x.bs[g] as i32; }
            is = _mm256_sub_epi32(is, _mm256_setr_epi32(32 * off, 0, 0, 0, 0, 0, 0, 0));
            acc[j] = _mm256_fmadd_ps(_mm256_cvtepi32_ps(is), _mm256_set1_ps(x.d * d), acc[j]);
        }
        w = w.add(210);
    }
    for j in 0..nx { out[j] = hsum(acc[j]); }
}

#[target_feature(enable = "avx2,fma")]
unsafe fn row_q80_i(mut w: *const u8, nb: usize, xs: &[*const Q8K], out: &mut [f32]) {
    let nx = xs.len();
    let mut acc = [_mm256_setzero_ps(); MAXR];
    let ones = _mm256_set1_epi16(1);
    for c in 0..nb * 8 {
        let dw = h2f(w);
        let q = _mm256_loadu_si256(w.add(2) as *const __m256i);
        let aq = _mm256_abs_epi8(q);
        for j in 0..nx {
            let x = &*xs[j].add(c >> 3);
            let xv = _mm256_loadu_si256(x.q.as_ptr().add(32 * (c & 7)) as *const __m256i);
            let p = _mm256_madd_epi16(_mm256_maddubs_epi16(aq, _mm256_sign_epi8(xv, q)), ones);
            acc[j] = _mm256_fmadd_ps(_mm256_cvtepi32_ps(p), _mm256_set1_ps(dw * x.d), acc[j]);
        }
        w = w.add(34);
    }
    for j in 0..nx { out[j] = hsum(acc[j]); }
}

#[target_feature(enable = "avx2,fma")]
unsafe fn row_iq4xs_i(mut w: *const u8, nb: usize, xs: &[*const Q8K], out: &mut [f32]) {
    let nx = xs.len();
    let mut acc = [_mm256_setzero_ps(); MAXR];
    let lut = _mm256_setr_epi8(-127, -104, -83, -65, -49, -35, -22, -10, 1, 13, 25, 38, 53, 69, 89, 113,
                               -127, -104, -83, -65, -49, -35, -22, -10, 1, 13, 25, 38, 53, 69, 89, 113);
    let m4 = _mm_set1_epi8(0xF);
    for b in 0..nb {
        let d = h2f(w);
        let sh = *w.add(2) as u32 | ((*w.add(3) as u32) << 8);
        let sl = w.add(4); let qs = w.add(8);
        let mut wv = [_mm256_setzero_si256(); 8]; let mut sv = [_mm256_setzero_si256(); 8];
        for ib in 0..8 {
            let q = _mm_loadu_si128(qs.add(16 * ib) as *const __m128i);
            let idx = _mm256_set_m128i(_mm_and_si128(_mm_srli_epi16::<4>(q), m4), _mm_and_si128(q, m4));
            wv[ib] = _mm256_shuffle_epi8(lut, idx);
            let ls = ((*sl.add(ib / 2) as u32 >> (4 * (ib & 1))) & 0xF) | (((sh >> (2 * ib)) & 3) << 4);
            sv[ib] = _mm256_set1_epi16(ls as i16 - 32);
        }
        for j in 0..nx {
            let x = &*xs[j].add(b);
            let mut is = _mm256_setzero_si256();
            for c in 0..8 {
                let xv = _mm256_loadu_si256(x.q.as_ptr().add(32 * c) as *const __m256i);
                let p = _mm256_maddubs_epi16(_mm256_abs_epi8(wv[c]), _mm256_sign_epi8(xv, wv[c]));
                is = _mm256_add_epi32(is, _mm256_madd_epi16(p, sv[c]));
            }
            acc[j] = _mm256_fmadd_ps(_mm256_cvtepi32_ps(is), _mm256_set1_ps(x.d * d), acc[j]);
        }
        w = w.add(136);
    }
    for j in 0..nx { out[j] = hsum(acc[j]); }
}

unsafe fn row_q4k(w: *const u8, nb: usize, xs: &[*const Q8K], out: &mut [f32]) { row_q4k_i(w, nb, xs, out) }
unsafe fn row_q5k(w: *const u8, nb: usize, xs: &[*const Q8K], out: &mut [f32]) { row_q5k_i(w, nb, xs, out) }
unsafe fn row_q6k(w: *const u8, nb: usize, xs: &[*const Q8K], out: &mut [f32]) { row_q6k_i(w, nb, xs, out) }
unsafe fn row_q80(w: *const u8, nb: usize, xs: &[*const Q8K], out: &mut [f32]) { row_q80_i(w, nb, xs, out) }
unsafe fn row_iq4xs(w: *const u8, nb: usize, xs: &[*const Q8K], out: &mut [f32]) { row_iq4xs_i(w, nb, xs, out) }

pub fn rowfn(ty: u32) -> Option<RowFn> {
    Some(match ty { 12 => row_q4k, 13 => row_q5k, 14 => row_q6k, 8 => row_q80, 23 => row_iq4xs, _ => return None })
}

/// One row of any supported type as f32 (embeddings, norms, routers, float weights).
pub unsafe fn dequant_row(ty: u32, w: *const u8, n: usize, out: &mut [f32]) -> Result<(), String> {
    match ty {
        0 => { for i in 0..n { out[i] = f32::from_le_bytes(*(w.add(4 * i) as *const [u8; 4])); } }
        1 => { for i in 0..n { out[i] = h2f(w.add(2 * i)); } }
        30 => { for i in 0..n { out[i] = f32::from_bits((u16::from_le_bytes([*w.add(2 * i), *w.add(2 * i + 1)]) as u32) << 16); } }
        8 => {
            for b in 0..n / 32 {
                let p = w.add(34 * b); let d = h2f(p);
                for i in 0..32 { out[32 * b + i] = d * (*p.add(2 + i) as i8) as f32; }
            }
        }
        12 | 13 => {
            let bs = if ty == 12 { 144 } else { 176 };
            for b in 0..n / 256 {
                let p = w.add(bs * b);
                let d = h2f(p); let dm = h2f(p.add(2));
                let sc = std::slice::from_raw_parts(p.add(4), 12);
                let (qs, qh) = if ty == 12 { (p.add(16), None) } else { (p.add(48), Some(p.add(16))) };
                for j in 0..8 {
                    let (s, m) = scale_min_k4(j, sc);
                    for l in 0..32 {
                        let q = *qs.add(32 * (j / 2) + l);
                        let mut v = if j % 2 == 0 { q & 0xF } else { q >> 4 } as f32;
                        if let Some(h) = qh { v += (((*h.add(l) >> j) & 1) as f32) * 16.0; }
                        out[256 * b + 32 * j + l] = d * s as f32 * v - dm * m as f32;
                    }
                }
            }
        }
        14 => {
            for b in 0..n / 256 {
                let p = w.add(210 * b);
                let (ql, qh) = (p, p.add(128));
                let sc = std::slice::from_raw_parts(p.add(192) as *const i8, 16);
                let d = h2f(p.add(208));
                for h in 0..2 {
                    for l in 0..32 {
                        let lo = *ql.add(64 * h + l) as i32; let lo2 = *ql.add(64 * h + l + 32) as i32; let hi = *qh.add(32 * h + l) as i32;
                        let q1 = ((lo & 0xF) | ((hi & 3) << 4)) - 32;
                        let q2 = ((lo2 & 0xF) | (((hi >> 2) & 3) << 4)) - 32;
                        let q3 = ((lo >> 4) | (((hi >> 4) & 3) << 4)) - 32;
                        let q4 = ((lo2 >> 4) | (((hi >> 6) & 3) << 4)) - 32;
                        let is = 8 * h + l / 16; let base = 256 * b + 128 * h;
                        out[base + l] = d * sc[is] as f32 * q1 as f32;
                        out[base + l + 32] = d * sc[is + 2] as f32 * q2 as f32;
                        out[base + l + 64] = d * sc[is + 4] as f32 * q3 as f32;
                        out[base + l + 96] = d * sc[is + 6] as f32 * q4 as f32;
                    }
                }
            }
        }
        _ => return Err(format!("no dequant for tensor type {ty}")),
    }
    Ok(())
}
