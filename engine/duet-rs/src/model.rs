//! The model: Qwen3-MoE / Qwen3 / Qwen2 (and Llama-style) forward on the CPU, weights read in place from the map.
use crate::gguf::{Gguf, Tensor};
use crate::kernels::*;
use crate::pool::{Pool, Ptr};
use crate::tok::Bpe;
use std::cell::RefCell;

#[derive(Clone, Copy)]
pub struct W { pub ty: u32, pub p: *const u8, pub rb: usize, pub rows: usize, pub n: usize, pub eb: usize }
unsafe impl Send for W {}
unsafe impl Sync for W {}
impl W { #[inline] pub fn ptr(&self) -> *const u8 { self.p } }

struct Layer {
    an: Vec<f32>, fnw: Vec<f32>,
    q: W, k: W, v: W, o: W,
    qn: Option<Vec<f32>>, kn: Option<Vec<f32>>,
    bq: Option<Vec<f32>>, bk: Option<Vec<f32>>, bv: Option<Vec<f32>>,
    router: Option<Vec<f32>>, ge: Option<W>, ue: Option<W>, de: Option<W>,
    g: Option<W>, u: Option<W>, d: Option<W>,
}

pub struct Model {
    pub g: Gguf,
    pub tok: Bpe,
    pool: Pool,
    pub ne: usize, nl: usize, h: usize, kv: usize, hd: usize, eps: f32,
    pub n_exp: usize, pub k_exp: usize, pub ctx: usize, neox: bool,
    emb: W, out: W, norm: Vec<f32>, layers: Vec<Layer>,
    cos: Vec<f32>, sin: Vec<f32>,
    kc: Vec<u16>, vc: Vec<u16>,
    pub pos: usize, pub hist: Vec<u32>,
    pub topk: usize, pub exp_min: f32, pub pb: usize,
    think_tpl: bool, qwen_default_sys: bool,
    pub stops: Vec<u32>,
    pub arch: String,
    /// seconds spent per phase (qkv, attention, o, ffn/moe, head) since the last reset
    pub prof: std::cell::Cell<[f64; 5]>,
    /// NVMe expert streaming (DUET_CPU_STREAM=1): experts come from disk into this cache, not from the map
    pub stream: Option<crate::stream::Cache>,
}

const MCH: usize = 16;   // weight rows per item (matvec)
const CH: usize = 8;     // rows per item (experts)
const MAXB: usize = 128;  // activation rows per forward

thread_local! { static SCR: RefCell<Vec<f32>> = RefCell::new(Vec::new()); }

fn wt(g: &Gguf, t: &Tensor) -> W {
    let rows = if t.ne.len() > 1 { t.ne[1] as usize } else { 1 };
    W { ty: t.ty, p: unsafe { g.base().add(t.off) }, rb: t.rb(), rows, n: t.n(), eb: t.rb() * rows }
}
fn small(g: &Gguf, t: &Tensor) -> Result<Vec<f32>, String> {
    let (n, rows) = (t.n(), t.rows());
    let mut v = vec![0f32; n * rows];
    for r in 0..rows { unsafe { dequant_row(t.ty, g.base().add(t.off + r * t.rb()), n, &mut v[r * n..(r + 1) * n])?; } }
    Ok(v)
}

impl Model {
    pub fn load(path: &str, ctx: usize, threads: usize, lowpri: bool, pin: bool) -> Result<Model, String> {
        let mut g = Gguf::open(path)?;
        // weights into our own memory straight from the drive (DUET_CPU_DIRECT=0: use the memory map)
        let on = |k: &str, d: &str| std::env::var(k).unwrap_or_else(|_| d.into()) != "0";
        if on("DUET_CPU_DIRECT", "1") && !on("DUET_CPU_STREAM", "0") {
            match crate::stream::load_file(path, g.mm.len(), 6) { Ok(p) => g.own = p, Err(e) => eprintln!("{e}: using the memory map") }
        }
        let a = g.s("general.architecture").ok_or("no architecture")?.to_string();
        let k = |s: &str| format!("{a}.{s}");
        let ne = g.u(&k("embedding_length")).ok_or("no embedding_length")? as usize;
        let nl = g.u(&k("block_count")).ok_or("no block_count")? as usize;
        let h = g.u(&k("attention.head_count")).ok_or("no head_count")? as usize;
        let kv = g.u(&k("attention.head_count_kv")).unwrap_or(h as u64) as usize;
        let hd = g.u(&k("attention.key_length")).map(|v| v as usize).unwrap_or(ne / h);
        let eps = g.f(&k("attention.layer_norm_rms_epsilon")).unwrap_or(1e-6) as f32;
        let theta = g.f(&k("rope.freq_base")).unwrap_or(10000.0);
        let n_exp = g.u(&k("expert_count")).unwrap_or(0) as usize;
        let k_exp = g.u(&k("expert_used_count")).unwrap_or(0) as usize;
        let ctx = ctx.min(g.u(&k("context_length")).unwrap_or(ctx as u64) as usize);
        let neox = a.starts_with("qwen") || a.starts_with("phi") || a == "gemma" || a.starts_with("gpt");
        let t = |n: &str| g.t.get(n).ok_or_else(|| format!("missing tensor {n}"));
        let emb = wt(&g, t("token_embd.weight")?);
        let out = g.t.get("output.weight").map(|x| wt(&g, x)).unwrap_or(emb);
        let norm = small(&g, t("output_norm.weight")?)?;
        let mut layers = Vec::with_capacity(nl);
        for l in 0..nl {
            let p = |s: &str| format!("blk.{l}.{s}");
            let opt = |s: &str| -> Result<Option<Vec<f32>>, String> { match g.t.get(&p(s)) { Some(x) => Ok(Some(small(&g, x)?)), None => Ok(None) } };
            let moe = g.t.contains_key(&p("ffn_gate_inp.weight"));
            layers.push(Layer {
                an: small(&g, t(&p("attn_norm.weight"))?)?, fnw: small(&g, t(&p("ffn_norm.weight"))?)?,
                q: wt(&g, t(&p("attn_q.weight"))?), k: wt(&g, t(&p("attn_k.weight"))?), v: wt(&g, t(&p("attn_v.weight"))?), o: wt(&g, t(&p("attn_output.weight"))?),
                qn: opt("attn_q_norm.weight")?, kn: opt("attn_k_norm.weight")?,
                bq: opt("attn_q.bias")?, bk: opt("attn_k.bias")?, bv: opt("attn_v.bias")?,
                router: if moe { Some(small(&g, t(&p("ffn_gate_inp.weight"))?)?) } else { None },
                ge: if moe { Some(wt(&g, t(&p("ffn_gate_exps.weight"))?)) } else { None },
                ue: if moe { Some(wt(&g, t(&p("ffn_up_exps.weight"))?)) } else { None },
                de: if moe { Some(wt(&g, t(&p("ffn_down_exps.weight"))?)) } else { None },
                g: if moe { None } else { Some(wt(&g, t(&p("ffn_gate.weight"))?)) },
                u: if moe { None } else { Some(wt(&g, t(&p("ffn_up.weight"))?)) },
                d: if moe { None } else { Some(wt(&g, t(&p("ffn_down.weight"))?)) },
            });
        }
        let half = hd / 2;
        let mut cos = vec![0f32; ctx * half]; let mut sin = vec![0f32; ctx * half];
        for p in 0..ctx { for i in 0..half {
            let inv = 1.0 / theta.powf((2 * i) as f64 / hd as f64);
            let a = p as f64 * inv; cos[p * half + i] = a.cos() as f32; sin[p * half + i] = a.sin() as f32;
        } }
        let tok = Bpe::new(&g)?;
        let tpl = g.s("tokenizer.chat_template").unwrap_or("").to_string();
        let mut stops = Vec::new();
        if let Some(e) = g.u("tokenizer.ggml.eos_token_id") { stops.push(e as u32); }
        for s in ["<|im_end|>", "<|endoftext|>", "<|eot_id|>", "<|end|>"] { if let Some(i) = tok.special_id(s) { stops.push(i); } }
        let pool = Pool::new(threads, lowpri, pin);
        let stream = if std::env::var("DUET_CPU_STREAM").map(|v| v == "1").unwrap_or(false) && n_exp > 0 {
            let base = g.base() as usize;
            let mut big = crate::stream::ExpertLoc { parts: [(0, 0); 3] };
            for ly in &layers { if let (Some(ge), Some(ue), Some(de)) = (ly.ge, ly.ue, ly.de) {
                let l = crate::stream::ExpertLoc { parts: [((ge.p as usize - base) as u64, ge.eb), ((ue.p as usize - base) as u64, ue.eb), ((de.p as usize - base) as u64, de.eb)] };
                if l.parts.iter().map(|p| p.1).sum::<usize>() > big.parts.iter().map(|p| p.1).sum::<usize>() { big = l; }
            } }
            let gb: f64 = std::env::var("DUET_CPU_CACHE_GB").ok().and_then(|v| v.parse().ok()).unwrap_or(4.0);
            Some(crate::stream::Cache::new(path, &big, (gb * (1u64 << 30) as f64) as usize, n_exp + 16)?)
        } else { None };
        let env = |k: &str, d: f64| std::env::var(k).ok().and_then(|v| v.parse::<f64>().ok()).unwrap_or(d);
        let topk = { let t = env("DUET_CPU_TOPK", 0.0) as usize; if t == 0 { k_exp } else { t.min(k_exp).max(1) } };
        Ok(Model {
            tok, pool, ne, nl, h, kv, hd, eps, n_exp, k_exp, ctx, neox, emb, out, norm, layers, cos, sin,
            kc: vec![0u16; nl * ctx * kv * hd], vc: vec![0u16; nl * ctx * kv * hd],
            pos: 0, hist: Vec::new(), topk, exp_min: env("DUET_CPU_EXP_MIN", 0.0) as f32,
            pb: (env("DUET_CPU_PB", 128.0) as usize).clamp(1, MAXB),
            think_tpl: tpl.contains("enable_thinking"), qwen_default_sys: tpl.contains("You are Qwen, created by Alibaba Cloud"),
            stops, arch: a, prof: std::cell::Cell::new([0.0; 5]), stream, g,
        })
    }
    pub fn threads(&self) -> usize { self.pool.threads() }

    fn rms(&self, x: &[f32], w: &[f32], n: usize) -> Vec<f32> {
        let mut o = vec![0f32; x.len()];
        for (xr, or) in x.chunks(n).zip(o.chunks_mut(n)) {
            let ss: f32 = xr.iter().map(|v| v * v).sum::<f32>() / n as f32;
            let s = 1.0 / (ss + self.eps).sqrt();
            for i in 0..n { or[i] = xr[i] * s * w[i % w.len()]; }
        }
        o
    }

    /// X [r x n] times several weights sharing n: each weight row read once for all r rows.
    fn mvs(&self, ws: &[W], x: &[f32], r: usize) -> Vec<Vec<f32>> {
        let n = ws[0].n; let nb = n / QK;
        let anyq = ws.iter().any(|w| rowfn(w.ty).is_some());
        let mut xq = vec![Q8K::ZERO; if anyq { r * nb } else { 0 }];
        if anyq {
            let (xp, qp) = (Ptr(x.as_ptr() as *mut f32), Ptr(xq.as_mut_ptr()));
            self.pool.run(r, &|j| unsafe { quant_row(xp.at(j * n), n, qp.at(j * nb)) });
        }
        let mut outs: Vec<Vec<f32>> = ws.iter().map(|w| vec![0f32; r * w.rows]).collect();
        let mut starts = Vec::with_capacity(ws.len()); let mut tot = 0;
        for w in ws { starts.push(tot); tot += (w.rows + MCH - 1) / MCH; }
        let optr: Vec<Ptr<f32>> = outs.iter_mut().map(|o| Ptr(o.as_mut_ptr())).collect();
        let (xqp, xp) = (Ptr(xq.as_mut_ptr()), Ptr(x.as_ptr() as *mut f32));
        self.pool.run(tot, &|i| unsafe {
            let wi = starts.partition_point(|&s| s <= i) - 1;
            let w = ws[wi]; let r0 = (i - starts[wi]) * MCH; let r1 = (r0 + MCH).min(w.rows);
            let o = optr[wi];
            if let Some(f) = rowfn(w.ty) {
                let mut xs = [std::ptr::null::<Q8K>(); MAXB];
                for j in 0..r { xs[j] = xqp.at(j * nb); }
                let mut tmp = [0f32; MAXR];
                for row in r0..r1 {
                    let wr = w.p.add(row * w.rb);
                    let mut c = 0;
                    while c < r { let e = (c + MAXR).min(r); f(wr, nb, &xs[c..e], &mut tmp[..e - c]); for j in c..e { *o.at(j * w.rows + row) = tmp[j - c]; } c = e; }
                }
            } else {
                SCR.with(|s| {
                    let mut buf = s.borrow_mut(); if buf.len() < n { buf.resize(n, 0.0); }
                    for row in r0..r1 {
                        dequant_row(w.ty, w.p.add(row * w.rb), n, &mut buf[..n]).ok();
                        for j in 0..r { *o.at(j * w.rows + row) = dot(buf.as_ptr(), xp.at(j * n), n); }
                    }
                });
            }
        });
        outs
    }

    fn rope(&self, v: &mut [f32], heads: usize, p0: usize) {
        let (hd, half) = (self.hd, self.hd / 2);
        for (j, row) in v.chunks_mut(heads * hd).enumerate() {
            let (c, s) = (&self.cos[(p0 + j) * half..(p0 + j + 1) * half], &self.sin[(p0 + j) * half..(p0 + j + 1) * half]);
            for hh in row.chunks_mut(hd) {
                if self.neox {
                    for i in 0..half { let (a, b) = (hh[i], hh[i + half]); hh[i] = a * c[i] - b * s[i]; hh[i + half] = a * s[i] + b * c[i]; }
                } else {
                    for i in 0..half { let (a, b) = (hh[2 * i], hh[2 * i + 1]); hh[2 * i] = a * c[i] - b * s[i]; hh[2 * i + 1] = a * s[i] + b * c[i]; }
                }
            }
        }
    }

    fn attention(&self, l: usize, q: &[f32], r: usize, p0: usize, kc: Ptr<u16>, vc: Ptr<u16>) -> Vec<f32> {
        let (h, kvn, hd, ctx) = (self.h, self.kv, self.hd, self.ctx);
        let grp = h / kvn;
        let scale = 1.0 / (hd as f32).sqrt();
        // One item = one KV head x one chunk of positions for one row: each K/V row is converted once and used by all
        // `grp` query heads that share it (GQA), and a long context is split across threads (partial softmax per
        // chunk, merged after: flash-decoding).
        const ACH: usize = 256;
        let nch = (p0 + r + ACH - 1) / ACH;
        let parts = r * kvn * nch;
        let mut pm = vec![f32::NEG_INFINITY; parts * grp];
        let mut pl = vec![0f32; parts * grp];
        let mut po = vec![0f32; parts * grp * hd];
        let (pmp, plp, pop, qp) = (Ptr(pm.as_mut_ptr()), Ptr(pl.as_mut_ptr()), Ptr(po.as_mut_ptr()), Ptr(q.as_ptr() as *mut f32));
        self.pool.run(parts, &|i| unsafe {
            let c = i % nch; let jk = i / nch; let (j, kvh) = (jk / kvn, jk % kvn);
            let s_len = p0 + j + 1; let s0 = c * ACH;
            if s0 >= s_len { return; }
            let s1 = (s0 + ACH).min(s_len); let n = s1 - s0;
            SCR.with(|sc| {
                let mut sc = sc.borrow_mut();
                let need = grp * ACH + 2 * hd;
                if sc.len() < need { sc.resize(need, 0.0); }
                let (scores, rest) = sc.split_at_mut(grp * ACH);
                let (row, _) = rest.split_at_mut(hd);
                for s in s0..s1 {
                    h_to_f(kc.at(((l * ctx + s) * kvn + kvh) * hd), row.as_mut_ptr(), hd);
                    for g in 0..grp { scores[g * ACH + s - s0] = dot(qp.at((j * h + kvh * grp + g) * hd), row.as_ptr(), hd) * scale; }
                }
                for g in 0..grp {
                    let sg = &mut scores[g * ACH..g * ACH + n];
                    let mx = sg.iter().cloned().fold(f32::NEG_INFINITY, f32::max);
                    let mut sum = 0f32;
                    for v in sg.iter_mut() { *v = (*v - mx).exp(); sum += *v; }
                    *pmp.at(i * grp + g) = mx; *plp.at(i * grp + g) = sum;
                }
                for s in s0..s1 {
                    h_to_f(vc.at(((l * ctx + s) * kvn + kvh) * hd), row.as_mut_ptr(), hd);
                    for g in 0..grp { axpy(pop.at((i * grp + g) * hd), scores[g * ACH + s - s0], row.as_ptr(), hd); }
                }
            });
        });
        let mut out = vec![0f32; r * h * hd];
        let op = Ptr(out.as_mut_ptr());
        let (pm, pl, po) = (&pm, &pl, &po);
        self.pool.run(r * h, &|i| unsafe {
            let (j, hh) = (i / h, i % h); let (kvh, g) = (hh / grp, hh % grp);
            let base = (j * kvn + kvh) * nch;
            let mut mx = f32::NEG_INFINITY;
            for c in 0..nch { mx = mx.max(pm[(base + c) * grp + g]); }
            let mut den = 0f32;
            let o = op.at((j * h + hh) * hd);
            for c in 0..nch {
                let m = pm[(base + c) * grp + g];
                if m == f32::NEG_INFINITY { continue; }
                let w = (m - mx).exp();
                den += w * pl[(base + c) * grp + g];
                axpy(o, w, po.as_ptr().add(((base + c) * grp + g) * hd), hd);
            }
            let inv = 1.0 / den;
            for d in 0..hd { *o.add(d) *= inv; }
        });
        out
    }

    fn moe(&self, l: usize, ly: &Layer, hx: &[f32], r: usize) -> Vec<f32> {
        let (ne, ne_) = (self.ne, self.n_exp);
        let (ge, ue, de) = (ly.ge.unwrap(), ly.ue.unwrap(), ly.de.unwrap());
        let router = ly.router.as_ref().unwrap();
        let ff = ge.rows; let k = self.topk;
        // route
        let mut pair_row = Vec::new(); let mut pair_w = Vec::new(); let mut by_exp: Vec<Vec<usize>> = vec![Vec::new(); ne_];
        let mut lg = vec![0f32; ne_];
        for j in 0..r {
            for e in 0..ne_ { lg[e] = unsafe { dot(router.as_ptr().add(e * ne), hx.as_ptr().add(j * ne), ne) }; }
            let mut idx: Vec<usize> = (0..ne_).collect();
            idx.select_nth_unstable_by(k - 1, |a, b| lg[*b].partial_cmp(&lg[*a]).unwrap_or(std::cmp::Ordering::Equal));
            let top = &idx[..k];
            let mx = top.iter().map(|&e| lg[e]).fold(f32::NEG_INFINITY, f32::max);
            let mut w: Vec<f32> = top.iter().map(|&e| (lg[e] - mx).exp()).collect();
            let s: f32 = w.iter().sum(); for v in w.iter_mut() { *v /= s; }
            if self.exp_min > 0.0 {
                let best = w.iter().cloned().fold(0f32, f32::max);
                for v in w.iter_mut() { if *v < self.exp_min && *v < best { *v = 0.0; } }
                let s: f32 = w.iter().sum(); for v in w.iter_mut() { *v /= s; }
            }
            for (t, &e) in top.iter().enumerate() {
                if w[t] == 0.0 { continue; }
                by_exp[e].push(pair_row.len()); pair_row.push(j); pair_w.push(w[t]);
            }
        }
        let act: Vec<(usize, Vec<usize>)> = by_exp.into_iter().enumerate().filter(|(_, v)| !v.is_empty()).collect();
        // where each active expert's weights are: in the map, or (streaming) in a cache slot read from NVMe
        let mut eptr: Vec<[usize; 3]> = act.iter().map(|(e, _)| [ge.ptr() as usize + e * ge.eb, ue.ptr() as usize + e * ue.eb, de.ptr() as usize + e * de.eb]).collect();
        let mut claimed = Vec::new();
        if let Some(c) = &self.stream {
            let base = self.g.base() as usize;
            let locs: Vec<crate::stream::ExpertLoc> = eptr.iter().map(|p| crate::stream::ExpertLoc { parts: [((p[0] - base) as u64, ge.eb), ((p[1] - base) as u64, ue.eb), ((p[2] - base) as u64, de.eb)] }).collect();
            claimed = c.claim(l as u32, &act.iter().map(|(e, _)| *e as u32).collect::<Vec<_>>());
            let ep = Ptr(eptr.as_mut_ptr());
            let (claimed, locs) = (&claimed, &locs);
            self.pool.run(act.len(), &|u| unsafe {
                let (slot, need) = claimed[u];
                let p = if need { c.read(slot, &locs[u]).unwrap_or_else(|e| { eprintln!("stream read: {e}"); c.ptrs(slot, &locs[u]) }) } else { c.ptrs(slot, &locs[u]) };
                if std::env::var("DUET_CPU_STREAM_CHECK").is_ok() {
                    for k in 0..3 {
                        let len = locs[u].parts[k].1;
                        let a = std::slice::from_raw_parts(p[k], len);
                        let b = std::slice::from_raw_parts((base + locs[u].parts[k].0 as usize) as *const u8, len);
                        if a != b {
                            let diffs: Vec<usize> = a.iter().zip(b).enumerate().filter(|(_, (x, y))| x != y).map(|(i, _)| i).collect();
                            let at = diffs[0];
                            let bits: u32 = diffs.iter().map(|&i| (a[i] ^ b[i]).count_ones()).sum();
                            eprintln!("MISMATCH layer {l} expert {} part {k} hit={} file offset {} : {} bytes differ ({} bits), first at {at}: disk {:02x} vs cache {:02x}",
                                act[u].0, !need, locs[u].parts[k].0 as usize + at, diffs.len(), bits, a[at], b[at]);
                        }
                    }
                }
                *ep.at(u) = [p[0] as usize, p[1] as usize, p[2] as usize];
            });
        }
        let np = pair_row.len();
        let (nbx, nba) = (ne / QK, ff / QK);
        let mut xq = vec![Q8K::ZERO; r * nbx];
        { let (xp, qp) = (Ptr(hx.as_ptr() as *mut f32), Ptr(xq.as_mut_ptr())); self.pool.run(r, &|j| unsafe { quant_row(xp.at(j * ne), ne, qp.at(j * nbx)) }); }
        let mut a = vec![0f32; np * ff];
        let nch = (ff + CH - 1) / CH;
        let (fg, fu, fd) = (rowfn(ge.ty).unwrap(), rowfn(ue.ty).unwrap(), rowfn(de.ty).unwrap());
        {
            let (ap, xqp, prp) = (Ptr(a.as_mut_ptr()), Ptr(xq.as_mut_ptr()), Ptr(pair_row.as_ptr() as *mut usize));
            let (act, eptr) = (&act, &eptr);
            self.pool.run(act.len() * nch, &|i| unsafe {
                let (u, c) = (i / nch, i % nch); let pairs = &act[u].1;
                let (r0, r1) = (c * CH, ((c + 1) * CH).min(ff));
                let mut xs = [std::ptr::null::<Q8K>(); MAXB];
                for (t, &p) in pairs.iter().enumerate() { xs[t] = xqp.at(*prp.at(p) * nbx); }
                let (gb, ub) = (eptr[u][0] as *const u8, eptr[u][1] as *const u8);
                let (mut gv, mut uv) = ([0f32; MAXR], [0f32; MAXR]);
                for row in r0..r1 {
                    let mut c0 = 0;
                    while c0 < pairs.len() {
                        let c1 = (c0 + MAXR).min(pairs.len());
                        fg(gb.add(row * ge.rb), nbx, &xs[c0..c1], &mut gv[..c1 - c0]);
                        fu(ub.add(row * ue.rb), nbx, &xs[c0..c1], &mut uv[..c1 - c0]);
                        for t in c0..c1 { let g = gv[t - c0]; *ap.at(pairs[t] * ff + row) = g / (1.0 + (-g).exp()) * uv[t - c0]; }
                        c0 = c1;
                    }
                }
            });
        }
        let mut aq = vec![Q8K::ZERO; np * nba];
        { let (ap, qp) = (Ptr(a.as_mut_ptr()), Ptr(aq.as_mut_ptr())); self.pool.run(np, &|p| unsafe { quant_row(ap.at(p * ff), ff, qp.at(p * nba)) }); }
        let mut out = vec![0f32; r * ne];
        {
            let (op, aqp) = (Ptr(out.as_mut_ptr()), Ptr(aq.as_mut_ptr()));
            let (act, pair_row, pair_w, eptr) = (&act, &pair_row, &pair_w, &eptr);
            self.pool.run((ne + CH - 1) / CH, &|i| unsafe {
                let (r0, r1) = (i * CH, ((i + 1) * CH).min(ne));
                let mut xs = [std::ptr::null::<Q8K>(); MAXB];
                let mut v = [0f32; MAXR];
                for (u, (_, pairs)) in act.iter().enumerate() {
                    for (t, &p) in pairs.iter().enumerate() { xs[t] = aqp.at(p * nba); }
                    let db = eptr[u][2] as *const u8;
                    for row in r0..r1 {
                        let mut c0 = 0;
                        while c0 < pairs.len() {
                            let c1 = (c0 + MAXR).min(pairs.len());
                            fd(db.add(row * de.rb), nba, &xs[c0..c1], &mut v[..c1 - c0]);
                            for t in c0..c1 { let p = pairs[t]; *op.at(pair_row[p] * ne + row) += pair_w[p] * v[t - c0]; }
                            c0 = c1;
                        }
                    }
                }
            });
        }
        if let Some(c) = &self.stream { c.release(&claimed); }
        out
    }

    /// Reads up to MAXB tokens; returns the logits of the last one.
    pub fn forward(&mut self, toks: &[u32]) -> Result<Vec<f32>, String> {
        let r = toks.len(); let p0 = self.pos;
        if r == 0 || r > MAXB { return Err("bad batch".into()); }
        if p0 + r > self.ctx { return Err("context full".into()); }
        let (kc, vc) = (Ptr(self.kc.as_mut_ptr()), Ptr(self.vc.as_mut_ptr()));
        let me = &*self;
        let (ne, h, kvn, hd, ctx) = (me.ne, me.h, me.kv, me.hd, me.ctx);
        let mut x = vec![0f32; r * ne];
        for (j, &t) in toks.iter().enumerate() {
            unsafe { dequant_row(me.emb.ty, me.emb.p.add(t as usize * me.emb.rb), ne, &mut x[j * ne..(j + 1) * ne])?; }
        }
        for (l, ly) in me.layers.iter().enumerate() {
            let hx = me.rms(&x, &ly.an, ne);
            let t0 = std::time::Instant::now();
            let mut qkv = me.mvs(&[ly.q, ly.k, ly.v], &hx, r);
            let mut vv = qkv.pop().unwrap(); let mut kk = qkv.pop().unwrap(); let mut qq = qkv.pop().unwrap();
            if let (Some(bq), Some(bk), Some(bv)) = (&ly.bq, &ly.bk, &ly.bv) {
                for (v, b) in [(&mut qq, bq), (&mut kk, bk), (&mut vv, bv)] { for row in v.chunks_mut(b.len()) { for i in 0..b.len() { row[i] += b[i]; } } }
            }
            if let (Some(qn), Some(kn)) = (&ly.qn, &ly.kn) { qq = me.rms(&qq, qn, hd); kk = me.rms(&kk, kn, hd); }
            me.rope(&mut qq, h, p0); me.rope(&mut kk, kvn, p0);
            for j in 0..r {
                let base = ((l * ctx + p0 + j) * kvn) * hd;
                unsafe { to_h(kk.as_ptr().add(j * kvn * hd), kc.at(base), kvn * hd); to_h(vv.as_ptr().add(j * kvn * hd), vc.at(base), kvn * hd); }
            }
            let t1 = std::time::Instant::now();
            let att = me.attention(l, &qq, r, p0, kc, vc);
            let t2 = std::time::Instant::now();
            let o = me.mvs(&[ly.o], &att, r).pop().unwrap();
            let t3 = std::time::Instant::now();
            for i in 0..x.len() { x[i] += o[i]; }
            let hx = me.rms(&x, &ly.fnw, ne);
            let f = if ly.router.is_some() { me.moe(l, ly, &hx, r) } else {
                let gu = me.mvs(&[ly.g.unwrap(), ly.u.unwrap()], &hx, r);
                let act: Vec<f32> = gu[0].iter().zip(gu[1].iter()).map(|(g, u)| g / (1.0 + (-g).exp()) * u).collect();
                me.mvs(&[ly.d.unwrap()], &act, r).pop().unwrap()
            };
            for i in 0..x.len() { x[i] += f[i]; }
            let t4 = std::time::Instant::now();
            let mut p = me.prof.get();
            p[0] += (t1 - t0).as_secs_f64(); p[1] += (t2 - t1).as_secs_f64(); p[2] += (t3 - t2).as_secs_f64(); p[3] += (t4 - t3).as_secs_f64();
            me.prof.set(p);
        }
        let th = std::time::Instant::now();
        let last = me.rms(&x[(r - 1) * ne..], &me.norm, ne);
        let logits = me.mvs(&[me.out], &last, 1).pop().unwrap();
        { let mut p = me.prof.get(); p[4] += th.elapsed().as_secs_f64(); me.prof.set(p); }
        self.pos += r; self.hist.extend_from_slice(toks);
        Ok(logits)
    }

    pub fn prompt(&self, msgs: &[(String, String)]) -> String {
        let mut s = String::new();
        if self.qwen_default_sys && msgs.first().map_or(true, |m| m.0 != "system") {
            s += "<|im_start|>system\nYou are Qwen, created by Alibaba Cloud. You are a helpful assistant.<|im_end|>\n";
        }
        for (role, content) in msgs {
            if role == "tool" { s += &format!("<|im_start|>user\n<tool_response>\n{content}\n</tool_response><|im_end|>\n"); }
            else { s += &format!("<|im_start|>{role}\n{content}<|im_end|>\n"); }
        }
        s += "<|im_start|>assistant\n";
        if self.think_tpl { s += "<think>\n\n</think>\n\n"; }
        s
    }
}

/// Picks the next token: greedy at temperature 0, else top-k / top-p sampling.
pub fn sample(logits: &[f32], temp: f32, top_k: usize, top_p: f32, rng: &mut u64) -> u32 {
    if temp <= 0.0 {
        let mut b = 0; for i in 1..logits.len() { if logits[i] > logits[b] { b = i; } } return b as u32;
    }
    let k = if top_k == 0 { 64 } else { top_k.min(logits.len()) };
    let mut idx: Vec<usize> = (0..logits.len()).collect();
    idx.select_nth_unstable_by(k - 1, |a, b| logits[*b].partial_cmp(&logits[*a]).unwrap_or(std::cmp::Ordering::Equal));
    idx.truncate(k);
    idx.sort_by(|a, b| logits[*b].partial_cmp(&logits[*a]).unwrap_or(std::cmp::Ordering::Equal));
    let mx = logits[idx[0]];
    let mut p: Vec<f32> = idx.iter().map(|&i| ((logits[i] - mx) / temp).exp()).collect();
    let s: f32 = p.iter().sum(); for v in p.iter_mut() { *v /= s; }
    let mut cum = 0f32; let mut cut = p.len();
    for (i, v) in p.iter().enumerate() { cum += v; if cum >= top_p { cut = i + 1; break; } }
    let tot: f32 = p[..cut].iter().sum();
    *rng ^= *rng << 13; *rng ^= *rng >> 7; *rng ^= *rng << 17;
    let mut u = (*rng >> 40) as f32 / (1u64 << 24) as f32 * tot;
    for i in 0..cut { u -= p[i]; if u <= 0.0 { return idx[i] as u32; } }
    idx[cut - 1] as u32
}
