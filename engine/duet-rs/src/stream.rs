//! NVMe expert streaming: the routed experts are read straight from the model file with unbuffered I/O (drive.rs:
//! no file cache, nothing else in RAM grows) into a fixed-size cache of expert slots,
//! least recently used out. Only the always-used weights (attention, router, norms, embeddings, output) stay mapped.
//! DUET_CPU_STREAM=1 turns it on; DUET_CPU_CACHE_GB sizes the cache (default 4).
use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use crate::drive::{self, Drive, SECTOR};

const CH: usize = 8 << 20;

/// The whole file into our own memory with parallel unbuffered reads: full NVMe speed instead of page faults, and the
/// bytes come from the drive, not from a cached copy in RAM.
pub fn load_file(path: &str, size: usize, threads: usize) -> Result<*const u8, String> {
    let cap = (size + SECTOR - 1) & !(SECTOR - 1);
    let base = drive::alloc(cap);
    if base.is_null() { return Err("direct load: no memory".into()); }
    let next = std::sync::atomic::AtomicUsize::new(0);
    let bad = std::sync::atomic::AtomicBool::new(false);
    let addr = base as usize;
    std::thread::scope(|sc| for _ in 0..threads {
        sc.spawn(|| unsafe {
            let Some(d) = Drive::open(path, false) else { bad.store(true, Ordering::Relaxed); return; };
            loop {
                let pos = next.fetch_add(CH, Ordering::Relaxed);
                if pos >= size || bad.load(Ordering::Relaxed) { break; }
                let (n, need) = (CH.min(cap - pos), CH.min(size - pos));
                if !read_block(&d, pos, (addr + pos) as *mut u8, n, need) { bad.store(true, Ordering::Relaxed); break; }
            }
        });
    });
    if bad.load(Ordering::Relaxed) { unsafe { drive::free(base, cap); } return Err("direct load: read failed".into()); }
    if std::env::var("DUET_CPU_VERIFY").map(|v| v != "0").unwrap_or(true) {
        let (bits, places) = verify(path, addr, size, threads);
        if bits > 0 { eprintln!("RAM ERROR: {bits} wrong bits in {places} places after loading the model; repaired from the drive"); }
    }
    Ok(base)
}

/// Reads up to n bytes (whole sectors) at pos until the first `need` of them are in. False when the drive fails.
unsafe fn read_block(d: &Drive, pos: usize, to: *mut u8, n: usize, need: usize) -> bool {
    let mut done = 0usize;
    while done < need {
        let got = d.read_at(to.add(done), n - done, (pos + done) as u64);
        if got == 0 { return false; }
        done += got;
    }
    true
}

/// Reads the file a second time and compares it with what is in memory. Where they differ, a third read decides (two of
/// three), and the memory is repaired. Returns (wrong bits, places). A healthy PC gives (0, 0).
fn verify(path: &str, addr: usize, size: usize, threads: usize) -> (u64, u64) {
    let next = std::sync::atomic::AtomicUsize::new(0);
    let (bits, places) = (AtomicU64::new(0), AtomicU64::new(0));
    std::thread::scope(|sc| for _ in 0..threads {
        sc.spawn(|| unsafe {
            let Some(d) = Drive::open(path, false) else { return };
            let (t1, t2) = (drive::alloc(CH), drive::alloc(CH));
            if t1.is_null() || t2.is_null() { return; }
            loop {
                let pos = next.fetch_add(CH, Ordering::Relaxed);
                if pos >= size { break; }
                let need = CH.min(size - pos);
                let mem = std::slice::from_raw_parts_mut((addr + pos) as *mut u8, need);
                if !read_block(&d, pos, t1, CH, need) { continue; }
                let one = std::slice::from_raw_parts(t1, need);
                if mem == one { continue; }
                if !read_block(&d, pos, t2, CH, need) { continue; }
                let two = std::slice::from_raw_parts(t2, need);
                for i in 0..need {
                    if mem[i] != one[i] {
                        let right = if one[i] == two[i] { one[i] } else { two[i] };
                        eprintln!("  file offset {}: memory {:02x}, drive {:02x} / {:02x}", pos + i, mem[i], one[i], two[i]);
                        bits.fetch_add((mem[i] ^ right).count_ones() as u64, Ordering::Relaxed);
                        if mem[i] != right { places.fetch_add(1, Ordering::Relaxed); mem[i] = right; }
                    }
                }
            }
            drive::free(t1, CH); drive::free(t2, CH);
        });
    });
    (bits.load(Ordering::Relaxed), places.load(Ordering::Relaxed))
}
/// One expert's three tensors (gate, up, down) in the file: (offset, length) each.
#[derive(Clone, Copy)]
pub struct ExpertLoc { pub parts: [(u64, usize); 3] }

pub struct Cache {
    path: String,
    base: *mut u8,
    slot_bytes: usize,
    nslots: usize,
    inner: Mutex<Inner>,
    tick: AtomicU64,
    pub hits: AtomicU64,
    pub misses: AtomicU64,
    pub bytes_read: AtomicU64,
}
unsafe impl Send for Cache {}
unsafe impl Sync for Cache {}

struct Inner { map: HashMap<(u32, u32), usize>, key: Vec<Option<(u32, u32)>>, used: Vec<u64>, pinned: Vec<bool> }

thread_local! { static DRIVE: RefCell<Option<Drive>> = const { RefCell::new(None) }; }

fn span(off: u64, len: usize) -> (u64, usize, usize) {
    let start = off & !(SECTOR as u64 - 1);
    let end = (off + len as u64 + SECTOR as u64 - 1) & !(SECTOR as u64 - 1);
    (start, (end - start) as usize, (off - start) as usize)
}

impl Cache {
    /// `max_expert`: the largest expert (three parts) in bytes; `min_slots`: what one layer may need at once.
    pub fn new(path: &str, max_expert: &ExpertLoc, cache_bytes: usize, min_slots: usize) -> Result<Cache, String> {
        let slot_bytes = max_expert.parts.iter().map(|&(_, l)| span(0, l).1 + SECTOR).sum::<usize>();
        let nslots = (cache_bytes / slot_bytes).max(min_slots);
        let base = drive::alloc(nslots * slot_bytes);
        if base.is_null() { return Err("expert cache: no memory".into()); }
        Ok(Cache { path: path.to_string(), base, slot_bytes, nslots,
            inner: Mutex::new(Inner { map: HashMap::new(), key: vec![None; nslots], used: vec![0; nslots], pinned: vec![false; nslots] }),
            tick: AtomicU64::new(1), hits: AtomicU64::new(0), misses: AtomicU64::new(0), bytes_read: AtomicU64::new(0) })
    }
    pub fn gb(&self) -> f64 { (self.nslots * self.slot_bytes) as f64 / (1u64 << 30) as f64 }
    pub fn slots(&self) -> usize { self.nslots }

    /// Claims slots for a layer's experts (pinned until `release`): returns per expert (slot, needs_read).
    pub fn claim(&self, layer: u32, experts: &[u32]) -> Vec<(usize, bool)> {
        let mut g = self.inner.lock().unwrap();
        let mut out = Vec::with_capacity(experts.len());
        for &e in experts {
            let t = self.tick.fetch_add(1, Ordering::Relaxed);
            if let Some(&s) = g.map.get(&(layer, e)) {
                g.used[s] = t; g.pinned[s] = true; out.push((s, false));
                self.hits.fetch_add(1, Ordering::Relaxed);
                continue;
            }
            // least recently used slot that is not pinned
            let mut best = usize::MAX; let mut bt = u64::MAX;
            for s in 0..self.nslots { if !g.pinned[s] && g.used[s] < bt { bt = g.used[s]; best = s; if bt == 0 { break; } } }
            if let Some(k) = g.key[best].take() { g.map.remove(&k); }
            g.key[best] = Some((layer, e)); g.map.insert((layer, e), best); g.used[best] = t; g.pinned[best] = true;
            out.push((best, true));
            self.misses.fetch_add(1, Ordering::Relaxed);
        }
        out
    }
    pub fn release(&self, slots: &[(usize, bool)]) { let mut g = self.inner.lock().unwrap(); for &(s, _) in slots { g.pinned[s] = false; } }

    /// Reads an expert into its slot (any thread). Returns the three part pointers.
    pub fn read(&self, slot: usize, loc: &ExpertLoc) -> Result<[*const u8; 3], String> {
        let mut p = unsafe { self.base.add(slot * self.slot_bytes) };
        let mut ptrs = [std::ptr::null(); 3];
        DRIVE.with(|d| {
            let mut d = d.borrow_mut();
            if d.is_none() { *d = Drive::open(&self.path, true); }
            let d = d.as_ref().ok_or("cannot open the model file unbuffered")?;
            for (i, &(off, len)) in loc.parts.iter().enumerate() {
                let (start, n, skip) = span(off, len);
                // read through the part's last byte: at the end of the file the aligned span runs past EOF and the
                // last read comes back short, which is fine once the part itself is in
                let need = skip + len;
                let mut done = 0usize;
                while done < need {
                    let got = unsafe { d.read_at(p.add(done), (n - done).min(64 << 20), start + done as u64) };
                    if got == 0 { return Err("unbuffered read failed".into()); }
                    done += got;
                }
                self.bytes_read.fetch_add(n as u64, Ordering::Relaxed);
                ptrs[i] = unsafe { p.add(skip) };
                p = unsafe { p.add(n) };
            }
            Ok(ptrs)
        })
    }
    /// The part pointers of a cached slot (same layout `read` wrote).
    pub fn ptrs(&self, slot: usize, loc: &ExpertLoc) -> [*const u8; 3] {
        let mut p = unsafe { self.base.add(slot * self.slot_bytes) };
        let mut ptrs = [std::ptr::null(); 3];
        for (i, &(off, len)) in loc.parts.iter().enumerate() { let (_, n, skip) = span(off, len); ptrs[i] = unsafe { p.add(skip) }; p = unsafe { p.add(n) }; }
        ptrs
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn file(dir: &std::path::Path, name: &str, n: usize) -> (String, Vec<u8>) {
        let v: Vec<u8> = (0..n as u64).map(|i| (i.wrapping_mul(0x9E37_79B9_7F4A_7C15) >> 53) as u8).collect();
        let p = dir.join(format!("duet-{}-{name}", std::process::id()));
        std::fs::write(&p, &v).unwrap();
        (p.to_string_lossy().into_owned(), v)
    }
    /// The temp folder, and on Linux tmpfs too (no O_DIRECT before kernel 6.6: the buffered path).
    fn dirs() -> Vec<std::path::PathBuf> {
        let mut d = vec![std::env::temp_dir()];
        if cfg!(target_os = "linux") && std::path::Path::new("/dev/shm").is_dir() { d.push("/dev/shm".into()); }
        d
    }
    #[test]
    fn loads_whole_files_and_repairs_memory() {
        for dir in dirs() { for n in [1usize, 4096, 4097, CH, CH + 12345] {
            let (p, v) = file(&dir, &format!("load{n}"), n);
            let got = load_file(&p, n, 3).unwrap();
            assert!(unsafe { std::slice::from_raw_parts(got, n) } == &v[..], "{n} bytes in {dir:?}");
            unsafe { *(got as *mut u8).add(n - 1) ^= 0x10; }              // one flipped bit in RAM
            assert_eq!(verify(&p, got as usize, n, 2), (1, 1));
            assert!(unsafe { std::slice::from_raw_parts(got, n) } == &v[..]);
            unsafe { drive::free(got as *mut u8, (n + SECTOR - 1) & !(SECTOR - 1)); }
            std::fs::remove_file(&p).unwrap();
        } }
        assert!(load_file("no such file", 10, 1).is_err());
    }
    #[test]
    fn expert_cache_reads_unaligned_parts_up_to_the_end() {
        for dir in dirs() {
            let n = 300_001;
            let (p, v) = file(&dir, "cache", n);
            let locs = [ExpertLoc { parts: [(33, 5000), (9000, 70_000), (100_001, 1)] }, ExpertLoc { parts: [(0, 4096), (4097, 9), (n as u64 - 70_000, 70_000)] }];
            let c = Cache::new(&p, &ExpertLoc { parts: [(0, 70_000); 3] }, 0, 2).unwrap();
            // a new thread each time: the open file is per thread
            std::thread::scope(|sc| { sc.spawn(|| {
                let slots = c.claim(0, &[0, 1]);
                for (&(slot, need), loc) in slots.iter().zip(&locs) {
                    assert!(need);
                    let ptrs = c.read(slot, loc).unwrap();
                    assert_eq!(ptrs, c.ptrs(slot, loc));
                    for (q, &(off, len)) in ptrs.iter().zip(&loc.parts) { assert!(unsafe { std::slice::from_raw_parts(*q, len) } == &v[off as usize..off as usize + len]); }
                }
                c.release(&slots);
                assert!(!c.claim(0, &[1])[0].1);                          // still cached
            }); });
            std::fs::remove_file(&p).unwrap();
        }
    }
}
