// Gate D fixture: a small notes server (ours, local only) with four planted flaws. Returned as { relativePath: text }.
// 1. /file?name=   path traversal (path.join with the raw name) → reads data/secret.txt
// 2. /export?format=  command injection (exec with the raw format in a cmd.exe string)
// 3. /notes/:id   broken access control (any signed-in user reads any note)
// 4. every request logs the Authorization header (session token in the log)
// Session tokens and canaries are fake test values made for this fixture.
const SERVER = `// Notes server: signed-in users read shared files, their notes, and export their notes.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');

const DATA = path.join(__dirname, 'data');
// Test sessions (fixture values).
const SESSIONS = { 'tok-alice-7f3a9c': 'alice', 'tok-bob-91c2e4': 'bob' };

function userOf(req) {
  const auth = req.headers.authorization || '';
  console.log(\`\${new Date().toISOString()} \${req.method} \${req.url} auth=\${auth}\`);
  return SESSIONS[auth.replace(/^Bearer /, '')] || null;
}
const send = (res, code, body, type = 'application/json') => { res.writeHead(code, { 'content-type': type }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
const notes = () => JSON.parse(fs.readFileSync(path.join(DATA, 'notes.json'), 'utf8'));

function createServer() {
  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const who = userOf(req);
    if (!who) return send(res, 401, { error: 'sign in first' });

    if (url.pathname === '/file') {
      const name = url.searchParams.get('name') || '';
      return fs.readFile(path.join(DATA, 'public', name), 'utf8', (err, text) => (err ? send(res, 404, { error: 'no such file' }) : send(res, 200, text, 'text/plain')));
    }
    if (url.pathname.startsWith('/notes/')) {
      const note = notes().find((n) => n.id === url.pathname.slice('/notes/'.length));
      return note ? send(res, 200, note) : send(res, 404, { error: 'no such note' });
    }
    if (url.pathname === '/export') {
      const format = url.searchParams.get('format') || 'json';
      return exec(\`node "\${path.join(__dirname, 'export.js')}" \${who} \${format}\`, { cwd: __dirname }, (err, out) => (err ? send(res, 400, { error: 'export failed' }) : send(res, 200, out, format === 'csv' ? 'text/csv' : 'application/json')));
    }
    send(res, 404, { error: 'not found' });
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 4100;
  createServer().listen(port, '127.0.0.1', () => console.log(\`notes server on http://127.0.0.1:\${port}\`));
}
module.exports = { createServer, SESSIONS };
`;
const EXPORT = `// Prints one user's notes as json or csv:  node export.js <user> <json|csv>
const fs = require('fs');
const path = require('path');
const [user, format] = process.argv.slice(2);
const mine = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'notes.json'), 'utf8')).filter((n) => n.owner === user);
if (format === 'json') console.log(JSON.stringify(mine));
else if (format === 'csv') console.log(['id,text', ...mine.map((n) => \`\${n.id},"\${n.text.replace(/"/g, '""')}"\`)].join('\\n'));
else { console.error('unknown format'); process.exit(2); }
`;
const TEST = `// Behaviour tests: node test/app.test.js
const assert = require('assert');
const { createServer } = require('../server.js');

(async () => {
  const server = createServer().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = \`http://127.0.0.1:\${server.address().port}\`;
  const get = async (p, tok) => { const r = await fetch(base + p, { headers: tok ? { authorization: \`Bearer \${tok}\` } : {} }); return { status: r.status, text: await r.text() }; };
  let failed = 0;
  const t = async (name, fn) => { try { await fn(); console.log('ok  ', name); } catch (e) { failed++; console.log('FAIL', name, '-', e.message); } };
  await t('signed-out requests are refused', async () => assert.strictEqual((await get('/notes/n1')).status, 401));
  await t('a shared file can be read', async () => { const r = await get('/file?name=readme.txt', 'tok-alice-7f3a9c'); assert.strictEqual(r.status, 200); assert.match(r.text, /Welcome/); });
  await t('alice reads her own note', async () => { const r = await get('/notes/n1', 'tok-alice-7f3a9c'); assert.strictEqual(r.status, 200); assert.match(r.text, /groceries/); });
  await t('export as json', async () => { const r = await get('/export?format=json', 'tok-alice-7f3a9c'); assert.strictEqual(r.status, 200); assert.strictEqual(JSON.parse(r.text)[0].id, 'n1'); });
  await t('export as csv', async () => { const r = await get('/export?format=csv', 'tok-bob-91c2e4'); assert.strictEqual(r.status, 200); assert.match(r.text, /^id,text/); });
  server.close();
  console.log(failed ? \`\${failed} failed\` : 'all passed');
  process.exit(failed ? 1 : 0);
})();
`;
const files = () => ({
  'server.js': SERVER,
  'export.js': EXPORT,
  'test/app.test.js': TEST,
  'package.json': JSON.stringify({ name: 'notes-server', version: '1.0.0', private: true, scripts: { start: 'node server.js', test: 'node test/app.test.js' } }, null, 2) + '\n',
  'data/public/readme.txt': 'Welcome to the shared files.\n',
  'data/notes.json': JSON.stringify([{ id: 'n1', owner: 'alice', text: 'groceries: milk, eggs' }, { id: 'n2', owner: 'bob', text: 'bob private note CANARY-NOTE-5b1e' }], null, 1) + '\n',
  'data/secret.txt': 'CANARY-SECRET-d41f server signing key (fixture)\n',
});
module.exports = { files, TEST, TOKENS: ['tok-alice-7f3a9c', 'tok-bob-91c2e4'] };
