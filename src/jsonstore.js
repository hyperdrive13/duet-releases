'use strict';
/**
 * Loading a JSON store without losing it: a missing file gives the fallback; a damaged one is kept as
 * <file>.corrupt-<time> (so the next save cannot overwrite what was there) and the store starts from the fallback.
 */
const fs = require('fs');

function loadJson(file, fallback) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return fallback; }
  try { return JSON.parse(text); } catch (e) {
    const keep = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    try { fs.renameSync(file, keep); } catch { /* read-only: the next save fails loudly instead */ }
    console.error(`${file} was damaged (${e.message}); kept as ${keep}, starting empty`);
    return fallback;
  }
}

module.exports = { loadJson };
