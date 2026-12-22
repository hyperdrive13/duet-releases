//! duet-cpu: Duet's CPU engine in Rust.
//!   duet-cpu <model.gguf> --serve     line-JSON on stdin/stdout (same protocol as cpu_engine.py):
//!       in : {"id", "messages":[{role,content}], "max_tokens", "temperature", "top_p", "top_k", "stream"}  |  {"cancel": id}
//!       out: {"ready":true,...} once, then {"id","piece"} lines (stream) and one {"id","text",...} per request
//!   duet-cpu <model.gguf> "prompt"    one answer with timings
//! Env: DUET_CPU_CTX, DUET_CPU_THREADS, DUET_CPU_PIN, DUET_CPU_LOWPRI, DUET_CPU_TOPK, DUET_CPU_EXP_MIN, DUET_CPU_PB,
//!      DUET_CPU_MAX, DUET_CPU_MARGIN (GB of RAM that must stay free), DUET_CPU_SPIN
mod drive;
mod gguf;
mod kernels;
mod model;
mod pool;
mod stream;
mod sys;
mod tok;

use serde_json::{json, Value};
use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{mpsc, Arc};
use std::time::Instant;

fn env<T: std::str::FromStr>(k: &str, d: T) -> T { std::env::var(k).ok().and_then(|v| v.parse().ok()).unwrap_or(d) }

fn emit(v: &Value) {
    let mut o = std::io::stdout().lock();
    let _ = writeln!(o, "{}", v); let _ = o.flush();
}

struct Req { id: Value, msgs: Vec<(String, String)>, max: usize, temp: f32, top_p: f32, top_k: usize, stream: bool, seed: u64 }

fn answer(m: &mut model::Model, q: &Req, cancel: &AtomicI64, on_piece: &mut dyn FnMut(&str)) -> Result<Value, String> {
    let text = m.prompt(&q.msgs);
    let ids = m.tok.encode(&text);
    let mut n = 0;
    while n < (ids.len().saturating_sub(1)).min(m.hist.len()) && m.hist[n] == ids[n] { n += 1; }
    m.pos = n; m.hist.truncate(n);
    if ids.len() + 1 >= m.ctx { return Err(format!("prompt of {} tokens does not fit the {}-token context", ids.len(), m.ctx)); }
    let t0 = Instant::now();
    let rest = &ids[n..];
    let mut logits = Vec::new();
    for c in rest.chunks(m.pb) { logits = m.forward(c)?; }
    let t1 = Instant::now();
    m.prof.set([0.0; 5]);
    let my = q.id.as_i64().unwrap_or(-1);
    let mut rng = q.seed | 1;
    let mut out: Vec<u32> = Vec::new(); let mut pend: Vec<u8> = Vec::new();
    for _ in 0..q.max {
        if cancel.load(Ordering::Relaxed) == my { break; }
        let t = model::sample(&logits, q.temp, q.top_k, q.top_p, &mut rng);
        if m.stops.contains(&t) { break; }
        out.push(t);
        if q.stream {
            pend.extend(m.tok.piece_bytes(t));
            match std::str::from_utf8(&pend) { Ok(s) => { on_piece(s); pend.clear(); } Err(e) if e.error_len().is_some() => { on_piece(&String::from_utf8_lossy(&pend)); pend.clear(); } _ => {} }
        }
        if m.pos + 1 >= m.ctx { break; }
        logits = m.forward(&[t])?;
    }
    let t2 = Instant::now();
    let bytes: Vec<u8> = out.iter().flat_map(|&t| m.tok.piece_bytes(t)).collect();
    let (pd, dd) = ((t1 - t0).as_secs_f64().max(1e-6), (t2 - t1).as_secs_f64().max(1e-6));
    let p = m.prof.get();
    let stream = m.stream.as_ref().map(|c| { let (h, mi) = (c.hits.load(Ordering::Relaxed), c.misses.load(Ordering::Relaxed)); json!({ "cache_gb": (c.gb() * 10.0).round() / 10.0, "slots": c.slots(), "hit_rate": if h + mi > 0 { ((h as f64 / (h + mi) as f64) * 1000.0).round() / 1000.0 } else { 0.0 }, "gb_read": ((c.bytes_read.load(Ordering::Relaxed) as f64 / (1u64 << 30) as f64) * 100.0).round() / 100.0 }) });
    let phases = json!({"qkv": (p[0] * 1000.0).round(), "attention": (p[1] * 1000.0).round(), "o": (p[2] * 1000.0).round(), "ffn": (p[3] * 1000.0).round(), "head": (p[4] * 1000.0).round()});
    Ok(json!({ "text": String::from_utf8_lossy(&bytes), "prompt_tokens": ids.len(), "read": rest.len(), "out_tokens": out.len(),
               "prompt_tps": (rest.len() as f64 / pd * 10.0).round() / 10.0, "decode_tps": (out.len() as f64 / dd * 10.0).round() / 10.0,
               "ms": ((t2 - t0).as_secs_f64() * 1000.0).round(), "decode_ms_by_phase": phases, "stream": stream }))
}

fn parse(v: &Value) -> Req {
    let msgs = v["messages"].as_array().map(|a| a.iter().map(|m| (m["role"].as_str().unwrap_or("user").to_string(), match &m["content"] { Value::String(s) => s.clone(), Value::Null => String::new(), o => o.to_string() })).collect()).unwrap_or_default();
    Req {
        id: v["id"].clone(), msgs, max: v["max_tokens"].as_u64().unwrap_or(256) as usize,
        temp: v["temperature"].as_f64().unwrap_or(0.0) as f32, top_p: v["top_p"].as_f64().unwrap_or(0.95) as f32,
        top_k: v["top_k"].as_u64().unwrap_or(40) as usize, stream: v["stream"].as_bool().unwrap_or(false),
        seed: v["seed"].as_u64().unwrap_or_else(|| std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos() as u64).unwrap_or(7)),
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 2 { eprintln!("usage: duet-cpu <model.gguf> --serve | \"prompt\""); std::process::exit(2); }
    if !(is_x86_feature_detected!("avx2") && is_x86_feature_detected!("fma") && is_x86_feature_detected!("f16c")) {
        emit(&json!({"error": "this CPU has no AVX2/FMA"})); std::process::exit(3);
    }
    let path = &args[1];
    let lowpri = env("DUET_CPU_LOWPRI", 1) != 0;
    if lowpri { sys::below_normal_process(); }
    let streaming = std::env::var("DUET_CPU_STREAM").map(|v| v == "1").unwrap_or(false);
    // streaming keeps only the always-used weights mapped (~1-2 GB) plus the expert cache in RAM
    let size_gb = if streaming { env("DUET_CPU_CACHE_GB", 4.0) + 2.0 } else { std::fs::metadata(path).map(|m| m.len() as f64 / (1u64 << 30) as f64).unwrap_or(0.0) };
    let margin: f64 = env("DUET_CPU_MARGIN", 6.0);
    if let Some(free) = sys::free_ram_gb() {
        if free - size_gb < margin {
            emit(&json!({"error": format!("not enough free RAM: {free:.1} GB free, the model needs {size_gb:.1} GB plus a {margin:.0} GB margin")}));
            std::process::exit(4);
        }
    }
    let ncpu = std::thread::available_parallelism().map(|v| v.get()).unwrap_or(8);
    let threads = match env("DUET_CPU_THREADS", 0usize) { 0 => (ncpu / 2).saturating_sub(1).clamp(2, 8), t => t.min(ncpu) };
    let t0 = Instant::now();
    let mut m = match model::Model::load(path, env("DUET_CPU_CTX", 4096usize), threads, lowpri, env("DUET_CPU_PIN", 0) != 0) {
        Ok(m) => m, Err(e) => { emit(&json!({"error": e})); std::process::exit(5); }
    };
    // bring the weights into RAM in big reads, in the background (first answers stay quick)
    if m.stream.is_none() && m.g.own.is_null() { let (p, n) = (m.g.mm.as_ptr() as usize, m.g.mm.len()); std::thread::spawn(move || sys::prefetch(p as *const u8, n)); }
    let load_s = (t0.elapsed().as_secs_f64() * 10.0).round() / 10.0;
    let name = std::path::Path::new(path).file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let cancel = Arc::new(AtomicI64::new(i64::MIN));

    if args.len() > 2 && args[2] != "--serve" {
        let q = Req { id: json!(0), msgs: vec![("user".into(), args[2].clone())], max: env("DUET_CPU_MAX", 120usize), temp: 0.0, top_p: 1.0, top_k: 0, stream: false, seed: 1 };
        match answer(&mut m, &q, &cancel, &mut |_| {}) {
            Ok(mut r) => { r["load_s"] = json!(load_s); r["threads"] = json!(m.threads()); r["engine"] = json!("rust"); emit(&r); }
            Err(e) => emit(&json!({"error": e})),
        }
        return;
    }
    emit(&json!({"ready": true, "model": name, "threads": m.threads(), "load_s": load_s, "engine": "rust", "experts": m.n_exp, "topk": m.topk}));
    let (tx, rx) = mpsc::channel::<Value>();
    let c2 = cancel.clone();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            let line = line.trim(); if line.is_empty() { continue; }
            match serde_json::from_str::<Value>(line) {
                Ok(v) if v.get("cancel").is_some() => { c2.store(v["cancel"].as_i64().unwrap_or(i64::MIN), Ordering::Relaxed); }
                Ok(v) => { if tx.send(v).is_err() { break; } }
                Err(e) => emit(&json!({"id": null, "error": e.to_string()})),
            }
        }
        std::process::exit(0);   // stdin closed: the server is gone
    });
    for v in rx {
        let q = parse(&v);
        let id = q.id.clone();
        let mut cb = |s: &str| emit(&json!({"id": id, "piece": s}));
        let r = answer(&mut m, &q, &cancel, &mut cb);
        match r { Ok(mut r) => { r["id"] = q.id.clone(); emit(&r); } Err(e) => emit(&json!({"id": q.id, "error": e})) }
    }
}
