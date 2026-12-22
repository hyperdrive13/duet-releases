//! The few OS calls the engine needs (Windows and Linux; no-ops elsewhere).
#[cfg(windows)]
mod w {
    #[repr(C)]
    pub struct MemStat { pub len: u32, pub load: u32, pub total: u64, pub avail: u64, pub tpf: u64, pub apf: u64, pub tv: u64, pub av: u64, pub ae: u64 }
    #[repr(C)]
    pub struct Range { pub p: *const u8, pub n: usize }
    #[link(name = "kernel32")]
    extern "system" {
        pub fn GetCurrentThread() -> isize;
        pub fn GetCurrentProcess() -> isize;
        pub fn SetThreadPriority(h: isize, p: i32) -> i32;
        pub fn SetPriorityClass(h: isize, c: u32) -> i32;
        pub fn SetThreadAffinityMask(h: isize, m: usize) -> usize;
        pub fn GlobalMemoryStatusEx(m: *mut MemStat) -> i32;
        pub fn PrefetchVirtualMemory(h: isize, n: usize, r: *const Range, f: u32) -> i32;
    }
}

#[cfg(any(target_os = "linux", duet_check_linux))]
#[cfg_attr(duet_check_linux, allow(dead_code))]
mod l {
    use std::ffi::{c_int, c_void};
    use std::sync::OnceLock;
    extern "C" {
        fn getpriority(which: c_int, who: u32) -> c_int;
        fn setpriority(which: c_int, who: u32, prio: c_int) -> c_int;
        fn sched_getaffinity(pid: c_int, n: usize, mask: *mut u64) -> c_int;
        fn sched_setaffinity(pid: c_int, n: usize, mask: *const u64) -> c_int;
        fn madvise(p: *mut c_void, n: usize, advice: c_int) -> c_int;
    }
    /// Nice value of the calling thread (on Linux each thread has its own; new threads inherit it). Only ever raised.
    pub fn nice_at_least(v: c_int) { unsafe { if getpriority(0, 0) < v { setpriority(0, 0, v); } } }

    const WORDS: usize = 16;                    // 1024 CPUs, glibc's cpu_set_t
    static ORDER: OnceLock<Vec<usize>> = OnceLock::new();
    pub fn pin(t: usize) {
        // worked out once, before the first pin: later threads inherit the pinned mask
        let order = ORDER.get_or_init(|| {
            let mut m = [0u64; WORDS];
            if unsafe { sched_getaffinity(0, WORDS * 8, m.as_mut_ptr()) } != 0 { return Vec::new(); }
            let cpus: Vec<(usize, usize)> = (0..WORDS * 64).filter(|c| m[c / 64] >> (c % 64) & 1 == 1).map(|c| {
                let s = std::fs::read_to_string(format!("/sys/devices/system/cpu/cpu{c}/topology/thread_siblings_list")).unwrap_or_default();
                (c, super::first_cpu(&s).unwrap_or(c))
            }).collect();
            super::core_order(&cpus)
        });
        if order.is_empty() { return; }
        let c = order[t % order.len()];
        let mut m = [0u64; WORDS];
        m[c / 64] = 1 << (c % 64);
        unsafe { sched_setaffinity(0, WORDS * 8, m.as_ptr()); }
    }
    pub fn free_ram_gb() -> Option<f64> { super::mem_available_gb(&std::fs::read_to_string("/proc/meminfo").ok()?) }
    pub fn prefetch(p: *const u8, n: usize) {
        let a = p as usize & !4095;
        unsafe { madvise(a as *mut c_void, n + (p as usize - a), 3); }      // MADV_WILLNEED
    }
}

/// First CPU number of a sysfs list ("0,16" or "4-5").
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn first_cpu(list: &str) -> Option<usize> { list.trim().split([',', '-']).next()?.parse().ok() }
/// (cpu, its core) -> the order to pin threads in: one CPU of every physical core first, then the SMT siblings.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn core_order(cpus: &[(usize, usize)]) -> Vec<usize> {
    let mut seen = std::collections::HashSet::new();
    let (first, rest): (Vec<_>, Vec<_>) = cpus.iter().partition(|(_, core)| seen.insert(*core));
    first.into_iter().chain(rest).map(|(c, _)| c).collect()
}
/// MemAvailable of /proc/meminfo in GB (free memory plus the file cache the kernel would give back).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn mem_available_gb(meminfo: &str) -> Option<f64> {
    let kb: f64 = meminfo.lines().find_map(|l| l.strip_prefix("MemAvailable:"))?.split_whitespace().next()?.parse().ok()?;
    Some(kb / (1u64 << 20) as f64)
}

pub fn below_normal_thread() {
    #[cfg(windows)] unsafe { w::SetThreadPriority(w::GetCurrentThread(), -1); }
    #[cfg(target_os = "linux")] l::nice_at_least(11);
}
pub fn below_normal_process() {
    #[cfg(windows)] unsafe { w::SetPriorityClass(w::GetCurrentProcess(), 0x4000); }
    #[cfg(target_os = "linux")] l::nice_at_least(10);     // called before any thread starts: they all inherit it
}
/// Pins thread t to the first logical CPU of physical core t (Windows numbers SMT siblings next to each other; Linux
/// lists them in sysfs).
pub fn pin_thread(t: usize) {
    #[cfg(windows)] unsafe {
        let n = std::thread::available_parallelism().map(|v| v.get()).unwrap_or(1);
        let cpu = (2 * t) % n.max(1);
        if cpu < usize::BITS as usize { w::SetThreadAffinityMask(w::GetCurrentThread(), 1usize << cpu); }
    }
    #[cfg(target_os = "linux")] l::pin(t);
    #[cfg(not(any(windows, target_os = "linux")))] { let _ = t; }
}
/// Available physical memory in GB.
pub fn free_ram_gb() -> Option<f64> {
    #[cfg(windows)] unsafe {
        let mut m: w::MemStat = std::mem::zeroed();
        m.len = std::mem::size_of::<w::MemStat>() as u32;
        if w::GlobalMemoryStatusEx(&mut m) != 0 { return Some(m.avail as f64 / (1u64 << 30) as f64); }
    }
    #[cfg(target_os = "linux")] { return l::free_ram_gb(); }
    #[cfg(not(target_os = "linux"))] None
}
/// Asks the OS to bring a mapped range into RAM in big reads (instead of page faults on the first tokens).
pub fn prefetch(p: *const u8, n: usize) {
    #[cfg(windows)] unsafe { let r = w::Range { p, n }; w::PrefetchVirtualMemory(w::GetCurrentProcess(), 1, &r, 0); }
    #[cfg(target_os = "linux")] l::prefetch(p, n);
    #[cfg(not(any(windows, target_os = "linux")))] { let _ = (p, n); }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pins_physical_cores_first() {
        // Linux numbering (siblings far apart), Windows-like numbering (side by side), no SMT
        assert_eq!(core_order(&[(0, 0), (1, 1), (2, 0), (3, 1)]), [0, 1, 2, 3]);
        assert_eq!(core_order(&[(0, 0), (1, 0), (2, 2), (3, 2)]), [0, 2, 1, 3]);
        assert_eq!(core_order(&[(4, 4), (5, 5)]), [4, 5]);
        assert_eq!((first_cpu("0,16\n"), first_cpu("4-5\n"), first_cpu("")), (Some(0), Some(4), None));
    }
    #[test]
    fn reads_meminfo() {
        assert_eq!(mem_available_gb("MemTotal: 65408 kB\nMemFree: 1 kB\nMemAvailable:   33554432 kB\n"), Some(32.0));
        assert_eq!(mem_available_gb("MemTotal: 1 kB\n"), None);
    }
    #[test]
    fn os_calls_work_here() {
        if cfg!(any(windows, target_os = "linux")) { assert!(free_ram_gb().unwrap() > 0.01); }
        let v = vec![1u8; 100_000];
        prefetch(v[5..].as_ptr(), 90_000);
        std::thread::spawn(|| { below_normal_thread(); pin_thread(0); }).join().unwrap();
        std::thread::spawn(|| pin_thread(3)).join().unwrap();
        assert!(v.iter().all(|&b| b == 1));
    }
}