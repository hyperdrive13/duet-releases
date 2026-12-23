// Installs the helpers of server/checks.js (Semgrep, Pillow, mozjpeg) into a Python folder of their own: node tools/setup-checks.mjs [folder]
// About 400 MB. Nothing else on the PC changes; deleting the folder removes them.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dataDir } from '../server/platform.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url))), win = process.platform === 'win32';
const to = path.resolve(process.argv[2] || process.env.DUET_CHECK_DIR || path.join(dataDir(root), 'check-tools'));
const own = path.join(root, '.venv', win ? 'Scripts/python.exe' : 'bin/python');
const go = (c, a) => { const r = spawnSync(c, a, { stdio: 'inherit' }); if (r.status !== 0) { console.error(`stopped: ${c} ${a.join(' ')}`); process.exit(1); } };
const py = [process.env.DUET_PYTHON, own, win ? 'python' : 'python3'].find((p) => p && (!path.isAbsolute(p) || fs.existsSync(p)));
go(py, ['-m', 'venv', to]);
go(path.join(to, win ? 'Scripts/python.exe' : 'bin/python'), ['-m', 'pip', 'install', '-q', '--disable-pip-version-check', 'semgrep==1.190.0', 'pillow==13.0.0', 'mozjpeg-lossless-optimization==1.3.3']);
console.log(`ready: ${to}`);
