/* The code check and the picture helper. Without the helpers installed only the messages are tested. */
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { spawnSync } from 'node:child_process';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-checks-')); process.env.DUET_DATA ||= path.join(dir, 'data'); fs.mkdirSync(process.env.DUET_DATA, { recursive: true });
let pass = 0, fail = 0; const ok = (n, v, x = '') => { v ? pass++ : fail++; console.log(`${v ? 'ok' : 'FAIL'} ${n}${v ? '' : ` · ${x}`}`); };
const K = await import('../server/checks.js'), T = await import('../server/tools.js'), W = await import('../server/workcare.js');
ok('both tools are known', T.TOOL_DEFS.check_code && T.TOOL_DEFS.shrink_images);
const work = path.join(dir, 'work'); fs.mkdirSync(work); const w = (f, t) => { fs.writeFileSync(path.join(work, f), t); return path.join(work, f); };
if (!K.checksReady()) { ok('says how to install them', !(await K.checkCode(work)).ok); console.log(`\n${pass} passed, ${fail} failed · helpers not installed, the rest is skipped`); process.exit(fail ? 1 : 0); }
// every rule: one bad line, one good line
const JS = [['js-eval', 'eval(userText);', 'eval("1+1");'], ['js-shell-from-text', 'execSync(`convert ${name} out.png`);', 'execSync("git status"); db.exec(`CREATE TABLE a (b)`);'],
  ['js-sql-from-text', 'db.query(`SELECT * FROM users WHERE id = ${id}`);', 'db.query("SELECT * FROM users WHERE id = ?", [id]);'],
  ['js-sql-from-text', 'db.query("SELECT * FROM users WHERE name = \'" + name + "\'");', 'log.all("total from " + name);'],
  ['js-sql-from-text', 'db.prepare(`UPDATE t SET a = 1 WHERE name = \'${name}\'`).run();', 'db.prepare(`SELECT * FROM t WHERE ${live} AND id IN (${ids.map(() => "?").join(",")})`).all(...ids);'],
  ['js-html-from-input', 'box.innerHTML = field.value;', 'box.textContent = field.value;'], ['js-assign-in-condition', 'if (state = "ready") { go(); }', 'if (state === "ready") { go(); } let m; if ((m = text.match(/a/))) { go(m); }'],
  ['js-compare-nan', 'if (x === NaN) go();', 'if (Number.isNaN(x)) go();'], ['js-async-foreach', 'list.forEach(async (x) => { await save(x); });', 'list.forEach((x) => { show(x); });'],
  ['js-weak-random-secret', 'const sessionToken = Math.random().toString(36);', 'const angle = Math.random() * 6;'], ['tls-check-off', 'const o = { rejectUnauthorized: false };', 'const o2 = { rejectUnauthorized: true };']];
const PY = [['py-eval', 'eval(text)', 'eval("1+1")'], ['py-shell-from-text', 'subprocess.run(f"ls {name}", shell=True)', 'subprocess.run(["ls", name])'], ['py-sql-from-text', 'cur.execute(f"DELETE FROM t WHERE id={x}")', 'cur.execute("DELETE FROM t WHERE id=?", (x,))'],
  ['py-unsafe-load', 'yaml.load(text)', 'yaml.safe_load(text)'], ['py-mutable-default', 'def add(x, items=[]):\n    items.append(x)', 'def add2(x, items=None):\n    pass'], ['py-bare-except-pass', 'try:\n    go()\nexcept:\n    pass', 'try:\n    go()\nexcept ValueError:\n    pass'],
  ['py-is-literal', 'a = name is "x"', 'a = name is None'], ['py-no-timeout', 'requests.get(url)', 'requests.get(url, timeout=5)'], ['tls-check-off', 'requests.get(url, timeout=5, verify=False)', 'requests.get(url, timeout=5, verify=True)']];
JS.forEach(([, bad, good], i) => { w(`bad${i}.js`, `${bad}\n`); w(`good${i}.js`, `${good}\n`); }); PY.forEach(([, bad, good], i) => { w(`bad${i}.py`, `${bad}\n`); w(`good${i}.py`, `${good}\n`); });
const key = 'sk-' + 'a1B2c3D4'.repeat(4); w('key.js', `const k = "${key}";\n`); w('two.js', 'const a = 1;\nconst b = 2;\nif (a === NaN) go(b);\n');
const t0 = Date.now(), r = await K.checkCode(work), secs = (Date.now() - t0) / 1000, at = (f) => r.findings.filter((x) => path.basename(x.file) === f).map((x) => x.rule);
ok('it runs', r.ok, r.why);
JS.forEach(([rule], i) => { ok(`${rule} finds the bad line (js ${i})`, at(`bad${i}.js`).includes(rule), at(`bad${i}.js`).join()); ok(`and leaves the good one (js ${i})`, !at(`good${i}.js`).length, at(`good${i}.js`).join()); });
PY.forEach(([rule], i) => { ok(`${rule} finds the bad line (py ${i})`, at(`bad${i}.py`).includes(rule), at(`bad${i}.py`).join()); ok(`and leaves the good one (py ${i})`, !at(`good${i}.py`).length, at(`good${i}.py`).join()); });
ok('a key in a file is found and never repeated', at('key.js').includes('secret-in-code') && !K.findingsText(r).includes(key));
ok('line and quote are right', r.findings.some((x) => x.file.endsWith('two.js') && x.line === 3 && x.quote === 'if (a === NaN) go(b);'));
console.log(`   ${r.files} files in ${secs.toFixed(1)} s`);
const one = await T.runTool('check_code', { path: path.join(work, 'good0.js') }, { actor: 'test' }); ok('as a tool, nothing found is said plainly', !one.isError && /nothing found in 1 files/.test(one.content), one.content);
// pictures
const py = path.join(K.TOOLS_DIR, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'), pics = path.join(dir, 'pics'); fs.mkdirSync(pics);
const made = spawnSync(py, ['-c', `
import sys,random
from PIL import Image
d=sys.argv[1]; random.seed(1)
im=Image.new('RGBA',(400,300)); im.putdata([(x%256,y%256,(x*y)%256,255 if x>50 else 90) for y in range(300) for x in range(400)]); im.save(d+'/a.png',compress_level=0)
Image.effect_noise((2600,900),40).convert('RGB').save(d+'/b.jpg',quality=95); open(d+'/broken.png','wb').write(b'not a picture')`, pics], { encoding: 'utf8' });
ok('test pictures', made.status === 0, made.stderr);
const px = (f) => spawnSync(py, ['-c', 'import sys,hashlib;from PIL import Image;i=Image.open(sys.argv[1]);print(i.size[0],i.mode,hashlib.sha256(i.tobytes()).hexdigest())', f], { encoding: 'utf8' }).stdout.trim();
const a = path.join(pics, 'a.png'), b = path.join(pics, 'b.jpg'), was = [a, b].map((f) => [px(f), fs.statSync(f).size]);
const s = await T.runTool('shrink_images', { path: pics }, { actor: 'test', task: { id: 'pics' } });
ok('smaller, with the same pixels', [a, b].every((f, i) => px(f) === was[i][0] && fs.statSync(f).size < was[i][1]), s.content);
ok('a broken file is left alone and named', fs.readFileSync(path.join(pics, 'broken.png'), 'utf8') === 'not a picture' && /broken\.png: left as it is/.test(s.content), s.content);
const done = await W.undoFiles({ task: 'pics', actor: 'test' }); ok('undo puts the originals back', done.length === 2 && [a, b].every((f, i) => fs.statSync(f).size === was[i][1]));
await T.runTool('shrink_images', { path: b, mode: 'web' }, { actor: 'test' }); ok('web mode: at most 1920 wide', px(b).startsWith('1920 '), px(b));
fs.rmSync(dir, { recursive: true, force: true }); console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
