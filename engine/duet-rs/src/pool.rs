//! Thread pool: items claimed dynamically from one ticket (run << 32 | next item). Workers spin between runs (a
//! layer comes every few hundred microseconds), park after a short idle, and run below normal priority so the
//! desktop and the GPU engine keep their cores.
use std::cell::UnsafeCell;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering::*};
use std::sync::{Arc, Mutex};
use std::thread::{self, Thread};

type Job = (usize, *const (dyn Fn(usize) + Sync));

struct Inner {
    ticket: AtomicU64,
    done: AtomicUsize,
    jobs: [UnsafeCell<Job>; 2],
    sleeping: AtomicUsize,
    threads: Mutex<Vec<Thread>>,
    spin: u64,
}
unsafe impl Sync for Inner {}
unsafe impl Send for Inner {}

fn noop(_: usize) {}
static NOOP: fn(usize) = noop;

pub struct Pool { nt: usize, inner: Arc<Inner> }

impl Inner {
    fn work(&self) -> usize {
        let mut ran = 0;
        loop {
            let t = self.ticket.load(Acquire);
            let g = (t >> 32) as usize; let i = (t & 0xffff_ffff) as usize;
            let (n, f) = unsafe { std::ptr::read_volatile(self.jobs[g & 1].get()) };
            if i >= n { return ran; }
            if self.ticket.compare_exchange_weak(t, t + 1, AcqRel, Acquire).is_err() { continue; }
            unsafe { (*f)(i) };
            self.done.fetch_add(1, Release);
            ran += 1;
        }
    }
}

impl Pool {
    pub fn new(nt: usize, lowpri: bool, pin: bool) -> Pool {
        let spin: u64 = std::env::var("DUET_CPU_SPIN").ok().and_then(|v| v.parse().ok()).unwrap_or(if lowpri { 1 << 16 } else { 1 << 21 });
        let nf: &'static (dyn Fn(usize) + Sync) = &NOOP;
        let inner = Arc::new(Inner {
            ticket: AtomicU64::new(0), done: AtomicUsize::new(0),
            jobs: [UnsafeCell::new((0, nf as *const _)), UnsafeCell::new((0, nf as *const _))],
            sleeping: AtomicUsize::new(0), threads: Mutex::new(Vec::new()), spin,
        });
        if pin { crate::sys::pin_thread(0); }
        for t in 1..nt.max(1) {
            let p = inner.clone();
            let h = thread::Builder::new().name(format!("duet-cpu-{t}")).spawn(move || {
                if lowpri { crate::sys::below_normal_thread(); }
                if pin { crate::sys::pin_thread(t); }
                let mut idle: u64 = 0;
                loop {
                    if p.work() > 0 { idle = 0; continue; }
                    std::hint::spin_loop();
                    idle += 1;
                    if idle > p.spin {
                        p.sleeping.fetch_add(1, SeqCst);
                        let t = p.ticket.load(SeqCst);
                        let n = unsafe { std::ptr::read_volatile(p.jobs[((t >> 32) & 1) as usize].get()) }.0;
                        if ((t & 0xffff_ffff) as usize) >= n { thread::park_timeout(std::time::Duration::from_millis(50)); }
                        p.sleeping.fetch_sub(1, SeqCst);
                        idle = 0;
                    }
                }
            }).expect("thread");
            inner.threads.lock().unwrap().push(h.thread().clone());
        }
        Pool { nt: nt.max(1), inner }
    }
    pub fn threads(&self) -> usize { self.nt }

    /// Runs f(0..n) on all threads and waits.
    pub fn run<F: Fn(usize) + Sync>(&self, n: usize, f: &F) {
        if self.nt <= 1 || n <= 1 { for i in 0..n { f(i); } return; }
        let p = &self.inner;
        let g = (p.ticket.load(SeqCst) >> 32) + 1;
        let fp: *const (dyn Fn(usize) + Sync + '_) = f as &(dyn Fn(usize) + Sync);
        let fp: *const (dyn Fn(usize) + Sync) = unsafe { std::mem::transmute(fp) };
        unsafe { *p.jobs[(g & 1) as usize].get() = (n, fp); }
        p.done.store(0, Relaxed);
        p.ticket.store(g << 32, SeqCst);
        if p.sleeping.load(SeqCst) > 0 { for t in p.threads.lock().unwrap().iter() { t.unpark(); } }
        p.work();
        while p.done.load(Acquire) < n { std::hint::spin_loop(); }
    }
}

/// A raw pointer that may cross threads (the pool's items write disjoint parts of one buffer).
#[derive(Clone, Copy)]
pub struct Ptr<T>(pub *mut T);
unsafe impl<T> Send for Ptr<T> {}
unsafe impl<T> Sync for Ptr<T> {}
impl<T> Ptr<T> {
    #[inline] pub fn get(self) -> *mut T { self.0 }
    #[inline] pub fn at(self, i: usize) -> *mut T { unsafe { self.0.add(i) } }
}
