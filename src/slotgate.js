// A first-come, first-served limit on how many background model requests run at once (acceptance test L).
// The engine answers a few requests in parallel (batch slots); when background jobs fill every slot, the next message
// a creator sends waits for one of them to finish (measured: first token 8.8 s instead of 0.12 s with two background
// streams on a two-slot engine). Background requests take a permit here, so a slot stays free for interactive turns.
//
//   const gate = new SlotGate({ limit: () => 1 });
//   const release = await gate.acquire(signal);   // waits while the limit is reached; rejects if signal aborts
//   try { ... } finally { release(); }
class SlotGate {
  constructor({ limit = () => 1 } = {}) {
    this.limit = limit;
    this.active = 0;
    this.queue = [];
  }

  max() { const n = Math.floor(Number(this.limit())); return Number.isFinite(n) && n > 0 ? n : Infinity; }

  acquire(signal) {
    if (signal?.aborted) return Promise.reject(Object.assign(new Error('Stopped.'), { hint: 'aborted' }));
    if (this.active < this.max() && !this.queue.length) { this.active++; return Promise.resolve(this.releaser()); }
    return new Promise((resolve, reject) => {
      const w = { resolve, reject, signal, onAbort: null };
      if (signal) {
        w.onAbort = () => { const i = this.queue.indexOf(w); if (i >= 0) this.queue.splice(i, 1); reject(Object.assign(new Error('Stopped.'), { hint: 'aborted' })); };
        signal.addEventListener('abort', w.onAbort, { once: true });
      }
      this.queue.push(w);
    });
  }

  releaser() {
    let done = false;
    return () => { if (done) return; done = true; this.active--; this.pump(); };
  }

  pump() {
    while (this.queue.length && this.active < this.max()) {
      const w = this.queue.shift();
      if (w.signal && w.onAbort) w.signal.removeEventListener('abort', w.onAbort);
      this.active++;
      w.resolve(this.releaser());
    }
  }

  status() { return { active: this.active, waiting: this.queue.length, limit: this.max() }; }
}

module.exports = { SlotGate };
