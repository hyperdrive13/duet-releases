// Stand-in for Strata's command line (strata.cmd) in tests. State lives in FAKE_STRATA_DIR:
//   presets.json  the saved presets (written by the test)
//   state.json    what serves now: { slug, port, pid }
//   calls.log     every command, one JSON line each; chat requests are logged as { chat: body }
// `launch --preset NAME --no-tui` starts a tiny OpenAI-style server (this file with "serve") on FAKE_STRATA_PORT.
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const dir = process.env.FAKE_STRATA_DIR;
const statePath = path.join(dir, 'state.json');
const log = (o) => fs.appendFileSync(path.join(dir, 'calls.log'), JSON.stringify(o) + '\n');
// Strata's own rule (settings.slug): a name that starts with a digit gets an "l" in front; cut at 48 characters.
const slug = (n) => { let t = String(n).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/-{2,}/g, '-').replace(/^[-_]+|[-_]+$/g, '') || 'launch'; if (!/^[a-z]/.test(t)) t = 'l' + t; return t.slice(0, 48); };
// key in FAKE_STRATA_DIR: the server wants it as a Bearer token (a preset with an API key).
const wantKey = () => { try { return fs.readFileSync(path.join(dir, 'key'), 'utf8').trim(); } catch { return ''; } };
const readState = () => { try { return JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { return null; } };
const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f) => args[args.indexOf(f) + 1];

if (args[0] === 'serve') {
  const port = Number(args[1]), name = args[2];
  http.createServer((req, res) => {
    const key = wantKey();
    if (key && req.headers.authorization !== `Bearer ${key}`) {
      log({ refused: req.url });
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'invalid api key' } }));
    }
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: `served-${name}` }] }));
    }
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const j = JSON.parse(body || '{}');
      log({ chat: j });
      // maxchars in FAKE_STRATA_DIR: refuse a prompt longer than this, the way a server refuses one over its context size.
      let max = 0;
      try { max = Number(fs.readFileSync(path.join(dir, 'maxchars'), 'utf8')) || 0; } catch { /* no limit */ }
      if (max && JSON.stringify(j.messages || []).length > max) {
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { code: 400, message: 'request (99999 tokens) exceeds the available context size (65536 tokens)', type: 'exceed_context_size_error' } }));
      }
      const text = `Strata ${name} says hi`;
      if (!j.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: text } }], usage: { prompt_tokens: 12, completion_tokens: 40 } }));
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      send({ choices: [{ delta: { reasoning_content: 'thinking…' } }] });
      for (const w of text.split(/(?<= )/)) send({ choices: [{ delta: { content: w } }] });
      send({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 5 } });
      res.end('data: [DONE]\n\n');
    });
  }).listen(port, '127.0.0.1');
  return;
}

log({ args });
if (args[0] === 'launch' && has('--list-presets')) {
  const presets = JSON.parse(fs.readFileSync(path.join(dir, 'presets.json'), 'utf8'));
  console.log(JSON.stringify({ schema_version: 1, ok: true, presets }));
} else if (args[0] === 'launch' && has('--status')) {
  const st = readState();
  // st.starting: say "starting" that many more times (another start is loading it), then "ready".
  let state = 'ready';
  if (st?.starting > 0) { state = 'starting'; fs.writeFileSync(statePath, JSON.stringify({ ...st, starting: st.starting - 1 })); }
  const running = st ? [{ name: st.slug, profile: `launch-${st.slug}`, state, port: st.port, url: `http://127.0.0.1:${st.port}`, host: '127.0.0.1' }] : [];
  console.log(JSON.stringify({ schema_version: 1, ok: true, running }));
  for (const r of running) console.log(`${r.name}: ready at ${r.url}`);
} else if (args[0] === 'launch' && has('--stop')) {
  const st = readState();
  if (st) { try { process.kill(st.pid); } catch { /* gone */ } fs.rmSync(statePath, { force: true }); console.log(`Stopped ${st.slug}.`); }
} else if (args[0] === 'launch' && (has('--preset') || has('--save-preset'))) {
  // --family/--model --save-preset NAME: download a model from the list and save it as a preset (the setup Duet runs).
  const name = has('--preset') ? val('--preset') : val('--save-preset');
  if (has('--save-preset')) {
    const file = path.join(dir, 'presets.json');
    const list = JSON.parse(fs.readFileSync(file, 'utf8')).filter((p) => p.name !== name);
    list.push({ name, family: val('--family'), model: val('--model'), context: has('--context') ? Number(val('--context')) : null, custom_label: null, model_path: null, vision: 'off', tuned_at: null });
    fs.writeFileSync(file, JSON.stringify(list));
    console.log(`Downloading ${val('--family')} ${val('--model')}... done`);
  }
  if (process.env.FAKE_STRATA_FAIL) { console.error('strata: the engine stopped while loading'); process.exit(3); }
  const st = readState();
  if (st && st.slug !== slug(name)) {
    if (!has('--restart')) { console.error('strata: another model is serving'); process.exit(2); }
    try { process.kill(st.pid); } catch { /* gone */ }
  }
  const port = Number(process.env.FAKE_STRATA_PORT);
  const child = spawn(process.execPath, [__filename, 'serve', String(port), slug(name)], { detached: true, stdio: 'ignore', env: process.env });
  child.unref();
  fs.writeFileSync(statePath, JSON.stringify({ slug: slug(name), port, pid: child.pid }));
  // The real launch returns once the server answers.
  const wait = () => http.get(`http://127.0.0.1:${port}/v1/models`, { headers: wantKey() ? { authorization: `Bearer ${wantKey()}` } : {} }, (r) => { r.resume(); console.log(`${slug(name)}: ready at http://127.0.0.1:${port}`); }).on('error', () => setTimeout(wait, 100));
  wait();
} else if (args[0] === 'monitor') {
  console.log('fake monitor');
} else {
  console.error(`fake strata: unknown command ${args.join(' ')}`);
  process.exit(9);
}
