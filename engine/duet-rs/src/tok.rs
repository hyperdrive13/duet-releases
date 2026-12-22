//! Byte-level BPE (tokenizer.ggml.model = gpt2), the same rules as Duet Core's Python tokenizer: special tokens
//! matched first, then the pre-tokenizer regex, then merges by rank.
use crate::gguf::Gguf;
use fancy_regex::Regex;
use std::collections::HashMap;

const PRE_QWEN: &str = r"(?i:'s|'t|'re|'ve|'m|'ll|'d)|[^\r\n\p{L}\p{N}]?[\p{L}\p{M}]+|\p{N}| ?[^\s\p{L}\p{M}\p{N}]+[\r\n]*|\s*[\r\n]+|\s+(?!\S)|\s+";
const PRE_GPT2: &str = r"'s|'t|'re|'ve|'m|'ll|'d| ?\p{L}+| ?\p{N}+| ?[^\s\p{L}\p{N}]+|\s+(?!\S)|\s+";

pub struct Bpe {
    pub tokens: Vec<String>,
    types: Vec<i64>,
    ids: HashMap<String, u32>,
    merges: HashMap<(u32, u32), (u32, u32)>,   // pair -> (rank, merged id)
    pat: Regex,
    bmap: [char; 256],
    unmap: HashMap<char, u8>,
    pub special: Vec<(String, u32)>,          // longest first
    cache: HashMap<String, Vec<u32>>,
}

fn byte_map() -> [char; 256] {
    let mut bs: Vec<u32> = (b'!' as u32..=b'~' as u32).chain(0xA1..=0xAC).chain(0xAE..=0xFF).collect();
    let mut cs = bs.clone();
    let mut n = 0;
    for b in 0..256u32 { if !bs.contains(&b) { bs.push(b); cs.push(256 + n); n += 1; } }
    let mut m = [' '; 256];
    for (b, c) in bs.iter().zip(cs.iter()) { m[*b as usize] = char::from_u32(*c).unwrap(); }
    m
}

impl Bpe {
    pub fn new(g: &Gguf) -> Result<Bpe, String> {
        if g.s("tokenizer.ggml.model") != Some("gpt2") { return Err("only byte-level BPE (gpt2) tokenizers".into()); }
        let tokens: Vec<String> = g.kv.get("tokenizer.ggml.tokens").and_then(|v| v.as_arr()).ok_or("no tokens")?
            .iter().map(|v| v.as_str().unwrap_or("").to_string()).collect();
        let types: Vec<i64> = g.kv.get("tokenizer.ggml.token_type").and_then(|v| v.as_arr())
            .map(|a| a.iter().map(|v| v.as_u64().unwrap_or(1) as i64).collect()).unwrap_or_else(|| vec![1; tokens.len()]);
        let ids: HashMap<String, u32> = tokens.iter().enumerate().map(|(i, t)| (t.clone(), i as u32)).collect();
        let mut merges = HashMap::new();
        if let Some(a) = g.kv.get("tokenizer.ggml.merges").and_then(|v| v.as_arr()) {
            for (r, m) in a.iter().enumerate() {
                let s = m.as_str().unwrap_or("");
                if let Some((x, y)) = s.split_once(' ') {
                    if let (Some(&a), Some(&b), Some(&c)) = (ids.get(x), ids.get(y), ids.get(&format!("{x}{y}"))) {
                        merges.entry((a, b)).or_insert((r as u32, c));
                    }
                }
            }
        }
        let pre = g.s("tokenizer.ggml.pre").unwrap_or("");
        let pat = Regex::new(if pre.is_empty() || pre.starts_with("qwen") { PRE_QWEN } else { PRE_GPT2 }).map_err(|e| e.to_string())?;
        let bmap = byte_map();
        let unmap = bmap.iter().enumerate().map(|(b, c)| (*c, b as u8)).collect();
        let mut special: Vec<(String, u32)> = tokens.iter().enumerate().filter(|(i, t)| (types[*i] == 3 || types[*i] == 4) && !t.is_empty()).map(|(i, t)| (t.clone(), i as u32)).collect();
        special.sort_by(|a, b| b.0.len().cmp(&a.0.len()));
        Ok(Bpe { tokens, types, ids, merges, pat, bmap, unmap, special, cache: HashMap::new() })
    }

    pub fn special_id(&self, s: &str) -> Option<u32> { self.special.iter().find(|(t, _)| t == s).map(|x| x.1) }

    fn bpe(&mut self, word: &str) -> Vec<u32> {
        if let Some(h) = self.cache.get(word) { return h.clone(); }
        let mut parts: Vec<u32> = Vec::with_capacity(word.len());
        for c in word.chars() {
            let mut b = [0u8; 4];
            if let Some(&i) = self.ids.get(&*c.encode_utf8(&mut b)) { parts.push(i); }
        }
        while parts.len() > 1 {
            let mut best: Option<(u32, usize, u32)> = None;
            for i in 0..parts.len() - 1 {
                if let Some(&(r, c)) = self.merges.get(&(parts[i], parts[i + 1])) {
                    if best.map_or(true, |b| r < b.0) { best = Some((r, i, c)); }
                }
            }
            match best { Some((_, i, c)) => { parts[i] = c; parts.remove(i + 1); } None => break }
        }
        if self.cache.len() < 200_000 { self.cache.insert(word.to_string(), parts.clone()); }
        parts
    }

    pub fn encode(&mut self, text: &str) -> Vec<u32> {
        let mut out = Vec::new();
        let bytes = text.as_bytes();
        let mut start = 0; let mut i = 0;
        while i < bytes.len() {
            let hit = if bytes[i] == b'<' || bytes[i] == b'[' { self.special.iter().find(|(s, _)| text[i..].starts_with(s.as_str())).cloned() } else { None };
            if let Some((s, id)) = hit {
                if start < i { self.encode_plain(&text[start..i], &mut out); }
                out.push(id); i += s.len(); start = i;
            } else { i += 1; }
        }
        if start < bytes.len() { self.encode_plain(&text[start..], &mut out); }
        out
    }

    fn encode_plain(&mut self, text: &str, out: &mut Vec<u32>) {
        let pieces: Vec<String> = self.pat.find_iter(text).filter_map(|m| m.ok()).map(|m| m.as_str().to_string()).collect();
        for p in pieces {
            let w: String = p.bytes().map(|b| self.bmap[b as usize]).collect();
            let ids = self.bpe(&w);
            out.extend(ids);
        }
    }

    pub fn piece_bytes(&self, id: u32) -> Vec<u8> {
        let t = &self.tokens[id as usize];
        if matches!(self.types.get(id as usize), Some(3) | Some(4)) { return t.as_bytes().to_vec(); }
        t.chars().map(|c| *self.unmap.get(&c).unwrap_or(&32)).collect()
    }
}
