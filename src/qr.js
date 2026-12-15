'use strict';
// A small QR code encoder (byte mode, error correction level M, versions 1-10), used to show a pairing link as a
// QR code in Settings -> Phone. No dependencies. Output: a square matrix of booleans (true = dark).

// Level M: [ec codewords per block, [[block count, data codewords per block], ...]]
const EC_M = {
  1: [10, [[1, 16]]], 2: [16, [[1, 28]]], 3: [26, [[1, 44]]], 4: [18, [[2, 32]]], 5: [24, [[2, 43]]],
  6: [16, [[4, 27]]], 7: [18, [[4, 31]]], 8: [22, [[2, 38], [2, 39]]], 9: [22, [[3, 36], [2, 37]]], 10: [26, [[4, 43], [1, 44]]],
};
const ALIGN = { 1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50] };

// GF(256) with primitive polynomial 0x11d
const EXP = new Uint8Array(512), LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11d; }
for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

function rsGenerator(n) {
  let g = [1];
  for (let i = 0; i < n; i++) {
    const next = new Array(g.length + 1).fill(0);
    for (let j = 0; j < g.length; j++) { next[j] ^= g[j]; next[j + 1] ^= mul(g[j], EXP[i]); }
    g = next;
  }
  return g;
}
function rsRemainder(data, n) {
  const g = rsGenerator(n);
  const res = new Array(n).fill(0);
  for (const d of data) {
    const f = d ^ res.shift();
    res.push(0);
    for (let i = 0; i < n; i++) res[i] ^= mul(g[i + 1], f);
  }
  return res;
}

function dataCodewords(bytes, version) {
  const [ecLen, groups] = EC_M[version];
  const totalData = groups.reduce((s, [c, d]) => s + c * d, 0);
  const bits = [];
  const put = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1); };
  put(0b0100, 4);
  put(bytes.length, version < 10 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  const cap = totalData * 8;
  if (bits.length > cap) return null;
  put(0, Math.min(4, cap - bits.length));
  while (bits.length % 8) bits.push(0);
  const out = [];
  for (let i = 0; i < bits.length; i += 8) out.push(bits.slice(i, i + 8).reduce((v, b) => (v << 1) | b, 0));
  for (let p = 0xec; out.length < totalData; p ^= 0xec ^ 0x11) out.push(p);
  // split into blocks, compute EC, interleave
  const dBlocks = [], eBlocks = [];
  let k = 0;
  for (const [count, len] of groups) for (let c = 0; c < count; c++) { const blk = out.slice(k, k + len); k += len; dBlocks.push(blk); eBlocks.push(rsRemainder(blk, ecLen)); }
  const res = [];
  const maxD = Math.max(...dBlocks.map((b) => b.length));
  for (let i = 0; i < maxD; i++) for (const b of dBlocks) if (i < b.length) res.push(b[i]);
  for (let i = 0; i < ecLen; i++) for (const b of eBlocks) res.push(b[i]);
  return res;
}

function bchFormat(data) { // 5 bits -> 15 bits
  let d = data << 10;
  for (let i = 14; i >= 10; i--) if ((d >> i) & 1) d ^= 0x537 << (i - 10);
  return ((data << 10) | d) ^ 0x5412;
}
function bchVersion(v) {
  let d = v << 12;
  for (let i = 17; i >= 12; i--) if ((d >> i) & 1) d ^= 0x1f25 << (i - 12);
  return (v << 12) | d;
}

const MASKS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function buildMatrix(version, codewords, mask) {
  const size = version * 4 + 17;
  const m = Array.from({ length: size }, () => new Array(size).fill(false));
  const fn = Array.from({ length: size }, () => new Array(size).fill(false)); // function modules (not masked, no data)
  const set = (r, c, v) => { m[r][c] = v; fn[r][c] = true; };
  const finder = (r0, c0) => {
    for (let r = -1; r <= 7; r++) for (let c = -1; c <= 7; c++) {
      const rr = r0 + r, cc = c0 + c;
      if (rr < 0 || cc < 0 || rr >= size || cc >= size) continue;
      const inF = r >= 0 && r <= 6 && c >= 0 && c <= 6;
      const dark = inF && (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4));
      set(rr, cc, dark);
    }
  };
  finder(0, 0); finder(0, size - 7); finder(size - 7, 0);
  for (let i = 8; i < size - 8; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  const al = ALIGN[version];
  for (const r of al) for (const c of al) {
    if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue;
    for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) set(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
  }
  // reserve format areas
  for (let i = 0; i < 9; i++) { if (!fn[8][i]) set(8, i, false); if (!fn[i][8]) set(i, 8, false); }
  for (let i = 0; i < 8; i++) { set(8, size - 1 - i, false); set(size - 1 - i, 8, false); }
  set(size - 8, 8, true); // dark module
  if (version >= 7) {
    const v = bchVersion(version);
    for (let i = 0; i < 18; i++) { const bit = !!((v >> i) & 1); const a = size - 11 + (i % 3), b = Math.floor(i / 3); set(b, a, bit); set(a, b, bit); }
  }
  // data placement
  const bits = [];
  for (const cw of codewords) for (let i = 7; i >= 0; i--) bits.push((cw >> i) & 1);
  let bi = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        const upward = ((right + 1) & 2) === 0;
        const r = upward ? size - 1 - vert : vert;
        if (!fn[r][c]) {
          let bit = bi < bits.length ? bits[bi] === 1 : false;
          bi++;
          if (MASKS[mask](r, c)) bit = !bit;
          m[r][c] = bit;
        }
      }
    }
  }
  // format info: EC level M = 0b00
  const f = bchFormat((0b00 << 3) | mask);
  for (let i = 0; i < 15; i++) {
    const bit = !!((f >> i) & 1);
    if (i < 6) m[i][8] = bit; else if (i < 8) m[i + 1][8] = bit; else if (i === 8) m[8][7] = bit; else m[8][14 - i] = bit;
    if (i < 8) m[8][size - 1 - i] = bit; else m[size - 15 + i][8] = bit;
  }
  m[size - 8][8] = true;
  return m;
}

function penalty(m) {
  const n = m.length;
  let p = 0;
  const lines = [];
  for (let i = 0; i < n; i++) { lines.push(m[i]); lines.push(m.map((row) => row[i])); }
  for (const line of lines) {
    let run = 1;
    for (let i = 1; i <= n; i++) {
      if (i < n && line[i] === line[i - 1]) run++;
      else { if (run >= 5) p += 3 + (run - 5); run = 1; }
    }
    const s = line.map((b) => (b ? '1' : '0')).join('');
    for (const pat of ['10111010000', '00001011101']) { let idx = s.indexOf(pat); while (idx >= 0) { p += 40; idx = s.indexOf(pat, idx + 1); } }
  }
  for (let r = 0; r < n - 1; r++) for (let c = 0; c < n - 1; c++) {
    const v = m[r][c];
    if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) p += 3;
  }
  let dark = 0;
  for (const row of m) for (const v of row) if (v) dark++;
  const pct = (dark * 100) / (n * n);
  p += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return p;
}

/** QR matrix for text (UTF-8). Throws if it does not fit in version 10-M (213 bytes). */
function qrMatrix(text) {
  const bytes = [...Buffer.from(String(text), 'utf8')];
  for (let version = 1; version <= 10; version++) {
    const cw = dataCodewords(bytes, version);
    if (!cw) continue;
    let best = null, bestP = Infinity;
    for (let mask = 0; mask < 8; mask++) { const m = buildMatrix(version, cw, mask); const p = penalty(m); if (p < bestP) { bestP = p; best = m; } }
    return best;
  }
  throw new Error('Text too long for a QR code');
}

/** SVG of the QR code with a 4-module quiet zone. */
function qrSvg(text, px = 220) {
  const m = qrMatrix(text);
  const n = m.length, q = 4, side = n + 2 * q;
  let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (m[r][c]) d += 'M' + (c + q) + ' ' + (r + q) + 'h1v1h-1z';
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + side + ' ' + side + '" width="' + px + '" height="' + px + '" shape-rendering="crispEdges" role="img" aria-label="Pairing QR code"><rect width="' + side + '" height="' + side + '" fill="#fff"/><path d="' + d + '" fill="#000"/></svg>';
}

module.exports = { qrMatrix, qrSvg };
