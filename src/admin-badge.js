// The amber shield Duet puts on its taskbar button when it runs as Administrator (Windows overlay icon).
// Drawn in code (supersampled pixels, PNG via zlib) so no extra file has to ship.
const zlib = require('zlib');

const AMBER = [242, 178, 51], EDGE = [26, 20, 8];

// Inside the shield? u, v in 0..1; `inset` shrinks it (for the dark outline).
function inShield(u, v, inset = 0) {
  const half = 0.36 - inset, top = 0.08 + inset, shoulder = 0.5, tip = 0.95 - inset * 1.4;
  if (v < top || v > tip) return false;
  const dx = Math.abs(u - 0.5);
  if (v <= shoulder) return dx <= half;
  const t = (v - shoulder) / (tip - shoulder); // 0 at the shoulder, 1 at the tip
  return dx <= half * Math.sqrt(Math.max(0, 1 - t * t));
}

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function png(size, rgba) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** PNG bytes of the shield, `size` pixels square. */
function adminBadgePng(size = 32) {
  const ss = 4, px = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const acc = [0, 0, 0, 0];
    for (let sy = 0; sy < ss; sy++) for (let sx = 0; sx < ss; sx++) {
      const u = (x + (sx + 0.5) / ss) / size, v = (y + (sy + 0.5) / ss) / size;
      if (!inShield(u, v)) continue;
      const col = inShield(u, v, 0.075) ? AMBER : EDGE;
      acc[0] += col[0]; acc[1] += col[1]; acc[2] += col[2]; acc[3] += 1;
    }
    const i = (y * size + x) * 4;
    if (acc[3]) { px[i] = acc[0] / acc[3]; px[i + 1] = acc[1] / acc[3]; px[i + 2] = acc[2] / acc[3]; }
    px[i + 3] = Math.round((acc[3] / (ss * ss)) * 255);
  }
  return png(size, px);
}

module.exports = { adminBadgePng };
