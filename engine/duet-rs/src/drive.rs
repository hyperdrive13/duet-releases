//! Reads from the drive itself, past the OS file cache, and page-aligned memory to read into. One implementation per
//! OS; the load, check and cache logic (stream.rs) is shared.
//!   Windows: FILE_FLAG_NO_BUFFERING + VirtualAlloc.
//!   Linux:   O_DIRECT + anonymous mmap with huge pages. A filesystem without O_DIRECT (tmpfs, some FUSE and network
//!            mounts) is read through the page cache instead; the cached pages are dropped before each read, so a
//!            second read of the same block still comes from the drive.
//! Offsets, lengths and addresses handed to read_at start as multiples of SECTOR.
pub const SECTOR: usize = 4096;

pub use os::{alloc, free, Drive};

#[cfg(windows)]
mod os {
    #[repr(C)]
    struct Overlapped { internal: usize, internal_high: usize, offset: u32, offset_high: u32, event: isize }
    #[link(name = "kernel32")]
    extern "system" {
        fn CreateFileW(name: *const u16, access: u32, share: u32, sa: *const u8, disp: u32, flags: u32, tmpl: isize) -> isize;
        fn ReadFile(h: isize, buf: *mut u8, n: u32, read: *mut u32, ov: *mut Overlapped) -> i32;
        fn VirtualAlloc(p: *mut u8, n: usize, t: u32, prot: u32) -> *mut u8;
        fn VirtualFree(p: *mut u8, n: usize, t: u32) -> i32;
        fn CloseHandle(h: isize) -> i32;
    }
    pub struct Drive(isize);
    impl Drive {
        pub fn open(path: &str, random: bool) -> Option<Drive> {
            let name: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();
            // GENERIC_READ, share read, OPEN_EXISTING, NO_BUFFERING (| RANDOM_ACCESS)
            let flags = 0x2000_0000 | if random { 0x1000_0000 } else { 0 };
            let h = unsafe { CreateFileW(name.as_ptr(), 0x8000_0000, 1, std::ptr::null(), 3, flags, 0) };
            if h == -1 || h == 0 { None } else { Some(Drive(h)) }
        }
        /// Up to n bytes at pos; the count read, 0 on an error or at the end of the file.
        /// # Safety: `to` must have room for n bytes.
        pub unsafe fn read_at(&self, to: *mut u8, n: usize, pos: u64) -> usize {
            let mut ov = Overlapped { internal: 0, internal_high: 0, offset: pos as u32, offset_high: (pos >> 32) as u32, event: 0 };
            let mut got = 0u32;
            if ReadFile(self.0, to, n as u32, &mut got, &mut ov) == 0 { 0 } else { got as usize }
        }
    }
    impl Drop for Drive { fn drop(&mut self) { unsafe { CloseHandle(self.0); } } }
    /// n bytes of zeroed, page-aligned memory (null when there is none).
    pub fn alloc(n: usize) -> *mut u8 { unsafe { VirtualAlloc(std::ptr::null_mut(), n, 0x3000, 0x04) } }   // commit|reserve, read/write
    /// # Safety: p came from alloc(n).
    pub unsafe fn free(p: *mut u8, _n: usize) { if !p.is_null() { VirtualFree(p, 0, 0x8000); } }
}

// `--cfg duet_check_linux` type-checks this module on a PC without the Linux target (nothing in it needs std::os::unix)
#[cfg(any(target_os = "linux", duet_check_linux))]
#[cfg_attr(duet_check_linux, allow(dead_code))]
pub mod linux {
    use std::cell::Cell;
    use std::ffi::{c_char, c_int, c_void, CString};
    use std::sync::atomic::{AtomicBool, Ordering};
    extern "C" {
        fn open64(path: *const c_char, flags: c_int, ...) -> c_int;
        fn pread64(fd: c_int, buf: *mut c_void, n: usize, off: i64) -> isize;
        fn close(fd: c_int) -> c_int;
        fn fcntl(fd: c_int, cmd: c_int, ...) -> c_int;
        fn posix_fadvise64(fd: c_int, off: i64, len: i64, advice: c_int) -> c_int;
        fn mmap64(p: *mut c_void, n: usize, prot: c_int, flags: c_int, fd: c_int, off: i64) -> *mut c_void;
        fn munmap(p: *mut c_void, n: usize) -> c_int;
        fn madvise(p: *mut c_void, n: usize, advice: c_int) -> c_int;
        fn __errno_location() -> *mut c_int;
    }
    const O_CLOEXEC: c_int = 0o2000000;
    const O_DIRECT: c_int = 0o40000;        // x86-64 (the engine needs AVX2)
    const F_GETFL: c_int = 3;
    const F_SETFL: c_int = 4;
    const EINTR: c_int = 4;
    const EFAULT: c_int = 14;
    const EINVAL: c_int = 22;
    const EOPNOTSUPP: c_int = 95;
    static TOLD: AtomicBool = AtomicBool::new(false);

    pub struct Drive { fd: c_int, direct: Cell<bool> }
    impl Drive {
        pub fn open(path: &str, _random: bool) -> Option<Drive> {
            let name = CString::new(path).ok()?;
            unsafe {
                let mut fd = open64(name.as_ptr(), O_CLOEXEC | O_DIRECT);
                let direct = fd >= 0;
                if fd < 0 && *__errno_location() == EINVAL { fd = open64(name.as_ptr(), O_CLOEXEC); }   // no O_DIRECT here
                if fd < 0 { return None; }
                let d = Drive { fd, direct: Cell::new(direct) };
                if !direct { d.buffered(); }
                Some(d)
            }
        }
        fn buffered(&self) {
            if self.direct.replace(false) { unsafe { let fl = fcntl(self.fd, F_GETFL); fcntl(self.fd, F_SETFL, fl & !O_DIRECT); } }
            if !TOLD.swap(true, Ordering::Relaxed) { eprintln!("this filesystem has no O_DIRECT: reading through the page cache"); }
        }
        /// Up to n bytes at pos; the count read, 0 on an error or at the end of the file.
        /// # Safety: `to` must have room for n bytes.
        pub unsafe fn read_at(&self, to: *mut u8, n: usize, pos: u64) -> usize {
            loop {
                if !self.direct.get() { posix_fadvise64(self.fd, pos as i64, n as i64, 4); }   // DONTNEED: not from a cached copy
                let r = pread64(self.fd, to as *mut c_void, n, pos as i64);
                if r >= 0 { return r as usize; }
                match *__errno_location() {
                    EINTR => {}
                    EINVAL | EFAULT | EOPNOTSUPP if self.direct.get() => self.buffered(),   // alignment or memory it cannot use
                    _ => return 0,
                }
            }
        }
    }
    impl Drop for Drive { fn drop(&mut self) { unsafe { close(self.fd); } } }
    /// n bytes of zeroed, page-aligned memory (null when there is none), on huge pages where the kernel allows it.
    pub fn alloc(n: usize) -> *mut u8 {
        unsafe {
            let p = mmap64(std::ptr::null_mut(), n, 3, 0x22, -1, 0);       // read|write, private|anonymous
            if p as isize == -1 { return std::ptr::null_mut(); }
            madvise(p, n, 14);                                             // MADV_HUGEPAGE
            p as *mut u8
        }
    }
    /// # Safety: p came from alloc(n).
    pub unsafe fn free(p: *mut u8, n: usize) { if !p.is_null() { munmap(p as *mut c_void, n); } }
}
#[cfg(target_os = "linux")]
use linux as os;

#[cfg(not(any(windows, target_os = "linux")))]
mod os {
    pub struct Drive;
    impl Drive {
        pub fn open(_path: &str, _random: bool) -> Option<Drive> { None }
        /// # Safety: never called (open gives no Drive).
        pub unsafe fn read_at(&self, _to: *mut u8, _n: usize, _pos: u64) -> usize { 0 }
    }
    pub fn alloc(_n: usize) -> *mut u8 { std::ptr::null_mut() }
    /// # Safety: nothing to free.
    pub unsafe fn free(_p: *mut u8, _n: usize) {}
}