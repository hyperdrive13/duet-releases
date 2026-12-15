'use strict';
/**
 * Loading a JSON store without losing it: a missing file gives the fallback; a damaged one is kept as
 * <file>.corrupt-<time> (so the next save cannot overwrite what was there) and the store starts from the fallback.
 * Every JSON store in Duet (chats and settings included) goes through here, so damaged files are handled one way.
 */
const fs = require('fs');

/** Moves a damaged file aside as <file>.corrupt-<time> and returns that name (null if it could not be moved). */
function keepDamaged(file, why) {
  const keep = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  try { fs.renameSync(file, keep); } catch {
    // Locked (antivirus, OneDrive, an editor): a rename fails but a copy usually works, and the next save must not
    // overwrite the only version. Without even a copy, say so.
    try { fs.copyFileSync(file, keep); } catch (e) { console.error(`${file} was damaged and could not be kept aside (${e.message})`); return null; }
  }
  console.error(`${file} was damaged${why ? ` (${why})` : ''}; kept as ${keep}, starting empty`);
  return keep;
}

function loadJson(file, fallback) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return fallback; }
  // A UTF-8 BOM (Notepad, Windows PowerShell 5.1) is not damage: without this the store was moved aside as corrupt.
  try { return JSON.parse(text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text); } catch (e) { keepDamaged(file, e.message); return fallback; }
}

module.exports = { loadJson, keepDamaged };
