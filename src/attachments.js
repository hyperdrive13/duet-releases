// Attachments: files and screenshots you add to a message. They are saved under the workspace
// (workspace/attachments/<chatId>/) so Claude and Gemini can open them with their own tools, and the local model gets
// images directly (it has vision) plus the paths of other files. Shown in the chat from duet-attach://<chatId>/<file>.
const fs = require('fs');
const path = require('path');

const SCHEME = 'duet-attach';
const MAX_BYTES = 50 * 2 ** 20; // 50 MB per file
const IMAGE_EXT = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp' };
const TYPES = { ...IMAGE_EXT, '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown', '.json': 'application/json', '.csv': 'text/csv', '.svg': 'image/svg+xml' };

const safeName = (n) => String(n || 'file').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^\.+/, '').slice(-120) || 'file';
const mimeOf = (name) => TYPES[path.extname(name).toLowerCase()] || 'application/octet-stream';
const isImage = (name) => !!IMAGE_EXT[path.extname(name).toLowerCase()];
const human = (b) => (b < 1024 ? `${b} B` : b < 2 ** 20 ? `${(b / 1024).toFixed(0)} KB` : `${(b / 2 ** 20).toFixed(1)} MB`);

class Attachments {
  constructor(workspace) { this.root = path.join(workspace, 'attachments'); }
  dir(chatId) {
    if (!/^[\w-]{1,64}$/.test(chatId)) throw new Error('bad chat id');
    return path.join(this.root, chatId);
  }
  info(chatId, file) {
    const p = path.join(this.dir(chatId), file);
    const st = fs.statSync(p);
    return { chatId, file, name: file.replace(/^\d+-/, ''), path: p, size: st.size, mime: mimeOf(file), image: isImage(file) };
  }
  /** A file name not yet used in the chat's folder: <time>-<name>, the time bumped if two saves share a millisecond. */
  freshFile(chatId, name) {
    const safe = safeName(name);
    let t = Date.now();
    while (fs.existsSync(path.join(this.dir(chatId), `${t}-${safe}`))) t++;
    return `${t}-${safe}`;
  }
  /** Saves bytes (a dropped file or a pasted screenshot). */
  saveBytes(chatId, name, bytes) {
    const buf = Buffer.from(bytes);
    if (!buf.length) throw new Error('That file is empty.');
    if (buf.length > MAX_BYTES) throw new Error(`${name} is over 50 MB.`);
    fs.mkdirSync(this.dir(chatId), { recursive: true });
    const file = this.freshFile(chatId, name);
    fs.writeFileSync(path.join(this.dir(chatId), file), buf);
    return this.info(chatId, file);
  }
  /** Copies a file from disk (the paperclip's file picker). */
  saveFile(chatId, src) {
    const st = fs.statSync(src);
    if (st.size > MAX_BYTES) throw new Error(`${path.basename(src)} is over 50 MB.`);
    fs.mkdirSync(this.dir(chatId), { recursive: true });
    const file = this.freshFile(chatId, path.basename(src));
    fs.copyFileSync(src, path.join(this.dir(chatId), file));
    return this.info(chatId, file);
  }
  remove(chatId, file) { fs.rmSync(path.join(this.dir(chatId), path.basename(file)), { force: true }); }
  removeChat(chatId) { try { fs.rmSync(this.dir(chatId), { recursive: true, force: true }); } catch { /* none */ } }
  /** Path for the duet-attach:// protocol, or null if it isn't an attachment. */
  resolve(chatId, file) {
    try {
      const p = path.join(this.dir(chatId), path.basename(decodeURIComponent(file)));
      return p.startsWith(this.root + path.sep) && fs.existsSync(p) ? p : null;
    } catch { return null; }
  }
}

/** The note added to the prompt so every model knows about the files. */
function attachmentNote(list, { imagesInline = false } = {}) {
  if (!list?.length) return '';
  const lines = list.map((a) => `- ${a.path} (${a.image ? 'image' : a.mime}, ${human(a.size)})`);
  const how = imagesInline
    ? 'Images are included with this message so you can see them; read other files with read_file.'
    : 'Open them with your file tools (you can view images).';
  return `\n\n[The user attached ${list.length === 1 ? 'a file' : `${list.length} files`}, saved on this PC:]\n${lines.join('\n')}\n${how}`;
}

module.exports = { Attachments, attachmentNote, SCHEME, human, isImage, mimeOf };
