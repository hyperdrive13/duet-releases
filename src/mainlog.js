'use strict';
// Duet's main-process log: everything written with console.log / info / warn / error also goes to duet-main.log in
// Duet's folder, with the time and the process id, so what happened before a crash or a stuck turn can be read
// afterwards (Duet had no log of its own). Written synchronously, so the last lines before a crash are on disk.
// Over maxBytes the file moves to duet-main.1.log (one old copy kept).
const fs = require('fs');
const util = require('util');

function install(file, { maxBytes = 5 * 2 ** 20, target = console } = {}) {
  let size = 0;
  try { size = fs.statSync(file).size; } catch { /* new */ }
  const write = (level, args) => {
    try {
      const line = `${new Date().toISOString().slice(0, 23)} ${process.pid} ${level} ${util.format(...args).replace(/\r?\n/g, '\n    ')}\n`;
      const bytes = Buffer.byteLength(line);
      if (size + bytes > maxBytes) {
        try { fs.renameSync(file, file.replace(/\.log$/, '.1.log')); } catch { /* best effort */ }
        size = 0;
      }
      fs.appendFileSync(file, line);
      size += bytes;
    } catch { /* never let logging break Duet */ }
  };
  for (const level of ['log', 'info', 'warn', 'error']) {
    const orig = target[level].bind(target);
    target[level] = (...args) => { write(level, args); try { orig(...args); } catch { /* no console (EPIPE) */ } };
  }
  process.on('unhandledRejection', (e) => write('error', ['unhandled rejection:', e?.stack || e]));
  write('info', [`Duet started (${process.argv[0]})`]);
  return { file };
}

module.exports = { install };
