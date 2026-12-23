//! GGUF reader: metadata and tensor table, the file memory-mapped (weights are read in place).
use memmap2::Mmap;
use std::collections::HashMap;
use std::fs::File;

#[derive(Debug, Clone)]
pub enum Val { U(u64), I(i64), F(f64), B, S(String), A(Vec<Val>) }

impl Val {
    pub fn as_u64(&self) -> Option<u64> { match self { Val::U(v) => Some(*v), Val::I(v) => Some(*v as u64), Val::F(v) => Some(*v as u64), _ => None } }
    pub fn as_f64(&self) -> Option<f64> { match self { Val::U(v) => Some(*v as f64), Val::I(v) => Some(*v as f64), Val::F(v) => Some(*v), _ => None } }
    pub fn as_str(&self) -> Option<&str> { if let Val::S(s) = self { Some(s) } else { None } }
    pub fn as_arr(&self) -> Option<&Vec<Val>> { if let Val::A(a) = self { Some(a) } else { None } }
}

#[derive(Debug, Clone)]
pub struct Tensor { pub name: String, pub ne: Vec<u64>, pub ty: u32, pub off: usize }

/// (elements per block, bytes per block)
pub fn block(ty: u32) -> Option<(usize, usize)> {
    Some(match ty {
        0 => (1, 4), 1 => (1, 2), 30 => (1, 2),
        2 => (32, 18), 3 => (32, 20), 6 => (32, 22), 7 => (32, 24), 8 => (32, 34),
        10 => (256, 84), 11 => (256, 110), 12 => (256, 144), 13 => (256, 176), 14 => (256, 210), 23 => (256, 136),
        _ => return None,
    })
}

impl Tensor {
    pub fn n(&self) -> usize { self.ne[0] as usize }
    pub fn rows(&self) -> usize { self.ne[1..].iter().product::<u64>().max(1) as usize }
    pub fn rb(&self) -> usize { let (e, b) = block(self.ty).expect("tensor type"); self.n() / e * b }
}

pub struct Gguf { pub mm: Mmap, /* the file read into our own memory (direct load); null = use the map */ pub own: *const u8, pub kv: HashMap<String, Val>, pub t: HashMap<String, Tensor> }

struct Cur<'a> { b: &'a [u8], p: usize }
impl<'a> Cur<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        if self.p + n > self.b.len() { return Err("gguf: truncated".into()); }
        let s = &self.b[self.p..self.p + n]; self.p += n; Ok(s)
    }
    fn u32(&mut self) -> Result<u32, String> { Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap())) }
    fn u64(&mut self) -> Result<u64, String> { Ok(u64::from_le_bytes(self.take(8)?.try_into().unwrap())) }
    fn str(&mut self) -> Result<String, String> { let n = self.u64()? as usize; Ok(String::from_utf8_lossy(self.take(n)?).into_owned()) }
    fn val(&mut self, ty: u32) -> Result<Val, String> {
        Ok(match ty {
            0 => Val::U(self.take(1)?[0] as u64),
            1 => Val::I(self.take(1)?[0] as i8 as i64),
            2 => Val::U(u16::from_le_bytes(self.take(2)?.try_into().unwrap()) as u64),
            3 => Val::I(i16::from_le_bytes(self.take(2)?.try_into().unwrap()) as i64),
            4 => Val::U(self.u32()? as u64),
            5 => Val::I(self.u32()? as i32 as i64),
            6 => Val::F(f32::from_le_bytes(self.take(4)?.try_into().unwrap()) as f64),
            7 => { self.take(1)?; Val::B }      // nobody asks for one
            8 => Val::S(self.str()?),
            9 => {
                let et = self.u32()?; let n = self.u64()? as usize;
                let mut v = Vec::with_capacity(n.min(1 << 20));
                for _ in 0..n { v.push(self.val(et)?); }
                Val::A(v)
            }
            10 => Val::U(self.u64()?),
            11 => Val::I(self.u64()? as i64),
            12 => Val::F(f64::from_le_bytes(self.take(8)?.try_into().unwrap())),
            _ => return Err(format!("gguf: value type {ty}")),
        })
    }
}

impl Gguf {
    pub fn open(path: &str) -> Result<Gguf, String> {
        let f = File::open(path).map_err(|e| format!("{path}: {e}"))?;
        let mm = unsafe { Mmap::map(&f) }.map_err(|e| e.to_string())?;
        let (kv, t) = {
            let mut c = Cur { b: &mm[..], p: 0 };
            if c.take(4)? != b"GGUF" { return Err("not a GGUF file".into()); }
            let ver = c.u32()?;
            if ver < 2 { return Err(format!("GGUF v{ver} is too old")); }
            let nt = c.u64()? as usize; let nkv = c.u64()? as usize;
            let mut kv = HashMap::new();
            for _ in 0..nkv { let k = c.str()?; let ty = c.u32()?; kv.insert(k, c.val(ty)?); }
            let mut infos = Vec::with_capacity(nt);
            for _ in 0..nt {
                let name = c.str()?; let nd = c.u32()? as usize;
                let mut ne = Vec::with_capacity(nd);
                for _ in 0..nd { ne.push(c.u64()?); }
                let ty = c.u32()?; let off = c.u64()? as usize;
                infos.push(Tensor { name, ne, ty, off });
            }
            let al = kv.get("general.alignment").and_then(|v| v.as_u64()).unwrap_or(32) as usize;
            let start = (c.p + al - 1) / al * al;
            let mut t = HashMap::new();
            for mut i in infos { i.off += start; t.insert(i.name.clone(), i); }
            (kv, t)
        };
        Ok(Gguf { mm, own: std::ptr::null(), kv, t })
    }
    pub fn base(&self) -> *const u8 { if self.own.is_null() { self.mm.as_ptr() } else { self.own } }
    pub fn u(&self, k: &str) -> Option<u64> { self.kv.get(k).and_then(|v| v.as_u64()) }
    pub fn f(&self, k: &str) -> Option<f64> { self.kv.get(k).and_then(|v| v.as_f64()) }
    pub fn s(&self, k: &str) -> Option<&str> { self.kv.get(k).and_then(|v| v.as_str()) }
}
