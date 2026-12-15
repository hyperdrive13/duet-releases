// Duet control bridge: every model Duet runs (Claude, Gemini, ChatGPT, Grok through their CLIs, and the local model)
// can drive Duet itself by running `duetctl` in its terminal. A small HTTP server on 127.0.0.1 (random port, random
// token kept in the user's own AppData) takes { tool, args }; duetctl.cmd / duetctl.ps1 (no Node needed) call it.
// The models already run with full access to this PC, so this adds Duet's own controls, not new powers.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PS1 = String.raw`# duetctl: control Duet from any terminal (Claude, Gemini, ChatGPT, Grok, the local model, or you).
# Usage: duetctl <tool> [action] [--key value ...]   A value starting with @ is read from that file (e.g. --code @patch.css).
#        A value of @- is read from the pipe:  Get-Content patch.js -Raw | duetctl ui js --name x --code @-
#        duetctl help   lists every tool and its options.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$file = if ($env:DUET_CTL_FILE) { $env:DUET_CTL_FILE } else { Join-Path $env:APPDATA 'Duet Matrix\duet-ctl.json' }
if (-not (Test-Path $file)) { [Console]::Error.WriteLine('Duet is not running (no control file).'); exit 2 }
$c = Get-Content $file -Raw | ConvertFrom-Json
$a = @($args)
if ($a.Count -eq 0) { $a = @('help') }
$body = @{ tool = [string]$a[0]; args = @{} ; model = $(if ($env:DUET_MODEL) { $env:DUET_MODEL } else { 'user' }); chat = $env:DUET_CHAT; agent = $env:DUET_AGENT }
$i = 1
if ($a.Count -gt 1 -and -not ([string]$a[1]).StartsWith('--')) { $body.args.action = [string]$a[1]; $i = 2 }
while ($i -lt $a.Count) {
  $k = [string]$a[$i]
  if (-not $k.StartsWith('--')) { [Console]::Error.WriteLine("Unexpected '$k': options are --key value."); exit 2 }
  $k = $k.Substring(2); $v = $null
  if ($k.Contains('=')) { $v = $k.Substring($k.IndexOf('=') + 1); $k = $k.Substring(0, $k.IndexOf('=')); $i++ }
  elseif ($i + 1 -lt $a.Count -and -not ([string]$a[$i + 1]).StartsWith('--')) { $v = [string]$a[$i + 1]; $i += 2 }
  else { $v = 'true'; $i++ }
  # Piped text is read only when asked for with -, so a shell that leaves its input open never makes duetctl wait.
  # (@- rather than -: PowerShell rejects a bare - as an argument.)
  if ($v -eq '@-') { $v = ''; if ($MyInvocation.ExpectingInput) { $v = @($input) -join [Environment]::NewLine }; if (-not $v) { $v = [Console]::In.ReadToEnd() } }
  elseif ($v.StartsWith('@') -and (Test-Path -LiteralPath $v.Substring(1))) { $v = [IO.File]::ReadAllText((Resolve-Path -LiteralPath $v.Substring(1)).Path) }
  if ($k -eq 'json') { $o = $v | ConvertFrom-Json; foreach ($p in $o.PSObject.Properties) { $body.args[$p.Name] = $p.Value } } else { $body.args[$k] = $v }
}
$json = $body | ConvertTo-Json -Depth 20 -Compress
try {
  $r = Invoke-RestMethod -Uri "http://127.0.0.1:$($c.port)/tool" -Method Post -Headers @{ 'x-duet-token' = $c.token } -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($json)) -TimeoutSec 3600
} catch { [Console]::Error.WriteLine("Duet did not answer: $($_.Exception.Message)"); exit 2 }
[Console]::Out.WriteLine([string]$r.output)
if ($r.exitCode) { exit [int]$r.exitCode }
`;
const CMD = '@powershell.exe -NoProfile -NonInteractive -InputFormat None -ExecutionPolicy Bypass -File "%~dp0duetctl.ps1" %*\r\n';
// Git Bash (Claude Code's shell on Windows) runs extensionless scripts, not .cmd: a small sh shim. Path conversion is
// off so values like /* css */ reach Duet unchanged.
const SH = [
  '#!/bin/sh',
  'export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL="*"',
  'exec powershell.exe -NoProfile -NonInteractive -InputFormat None -ExecutionPolicy Bypass -File "$(cygpath -w "$(dirname "$0")")\\duetctl.ps1" "$@"',
  '',
].join('\n');

// Linux and macOS: the same duetctl in Python 3 (on every mainstream distro; no PowerShell there). Same arguments,
// @file and @- values, --json, and DUET_MODEL / DUET_CHAT / DUET_AGENT.
const PY = String.raw`#!/usr/bin/env python3
# duetctl: control Duet from any terminal (Claude, Gemini, ChatGPT, Grok, the local model, or you).
# Usage: duetctl <tool> [action] [--key value ...]   A value starting with @ is read from that file; @- from stdin.
#        duetctl help   lists every tool and its options.
import json, os, sys, urllib.request
cfg_home = os.environ.get('XDG_CONFIG_HOME') or os.path.join(os.path.expanduser('~'), '.config')
f = os.environ.get('DUET_CTL_FILE') or os.path.join(cfg_home, 'Duet Matrix', 'duet-ctl.json')
if not os.path.exists(f):
    sys.stderr.write('Duet is not running (no control file).\n'); sys.exit(2)
c = json.load(open(f, encoding='utf-8'))
a = sys.argv[1:] or ['help']
body = {'tool': a[0], 'args': {}, 'model': os.environ.get('DUET_MODEL') or 'user', 'chat': os.environ.get('DUET_CHAT'), 'agent': os.environ.get('DUET_AGENT')}
i = 1
if len(a) > 1 and not a[1].startswith('--'):
    body['args']['action'] = a[1]; i = 2
while i < len(a):
    k = a[i]
    if not k.startswith('--'):
        sys.stderr.write("Unexpected '%s': options are --key value.\n" % k); sys.exit(2)
    k = k[2:]
    if '=' in k:
        k, v = k.split('=', 1); i += 1
    elif i + 1 < len(a) and not a[i + 1].startswith('--'):
        v = a[i + 1]; i += 2
    else:
        v = 'true'; i += 1
    if v == '@-':
        v = sys.stdin.read()
    elif v.startswith('@') and os.path.isfile(v[1:]):
        v = open(v[1:], encoding='utf-8').read()
    if k == 'json':
        body['args'].update(json.loads(v))
    else:
        body['args'][k] = v
req = urllib.request.Request('http://127.0.0.1:%d/tool' % c['port'], data=json.dumps(body).encode('utf-8'), method='POST',
                             headers={'x-duet-token': c['token'], 'content-type': 'application/json; charset=utf-8'})
try:
    r = json.loads(urllib.request.urlopen(req, timeout=3600).read().decode('utf-8'))
except Exception as e:
    sys.stderr.write('Duet did not answer: %s\n' % e); sys.exit(2)
sys.stdout.write(str(r.get('output', '')) + '\n')
sys.exit(int(r.get('exitCode') or 0))
`;

class Ctl {
  constructor({ dataDir, tools, log = () => {}, platform = process.platform }) {
    Object.assign(this, { dataDir, tools, log, platform });
    this.file = path.join(dataDir, 'duet-ctl.json');
    this.binDir = path.join(dataDir, 'bin');
    this.token = crypto.randomBytes(24).toString('hex');
  }

  /** Writes duetctl into userData\bin and puts it on PATH for everything Duet starts (CLIs, terminals, commands). */
  install() {
    fs.mkdirSync(this.binDir, { recursive: true });
    const put = (f, text, mode) => {
      const p = path.join(this.binDir, f);
      try { if (fs.readFileSync(p, 'utf8') === text) { if (mode) fs.chmodSync(p, mode); return; } } catch { /* new */ }
      fs.writeFileSync(p, text, 'utf8');
      if (mode) fs.chmodSync(p, mode);
    };
    if (this.platform === 'win32') {
      put('duetctl.ps1', '﻿' + PS1.replace(/\n/g, '\r\n'));
      put('duetctl.cmd', CMD);
      put('duetctl', SH);
    } else {
      put('duetctl', PY, 0o755);
    }
    const key = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') || (this.platform === 'win32' ? 'Path' : 'PATH');
    const sep = this.platform === 'win32' ? ';' : ':';
    const has = String(process.env[key] || '').split(sep).some((d) => (this.platform === 'win32' ? d.toLowerCase() === this.binDir.toLowerCase() : d === this.binDir));
    if (!has) process.env[key] = `${this.binDir}${sep}${process.env[key] || ''}`;
    process.env.DUET_CTL_FILE = this.file;
  }

  start() {
    this.server = http.createServer((req, res) => this.handle(req, res));
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        this.port = this.server.address().port;
        fs.writeFileSync(this.file, JSON.stringify({ port: this.port, token: this.token, pid: process.pid }), { encoding: 'utf8', mode: 0o600 });
        resolve(this.port);
      });
    });
  }

  stop() { try { this.server?.close(); } catch { /* closed */ } try { const j = JSON.parse(fs.readFileSync(this.file, 'utf8')); if (j.pid === process.pid) fs.rmSync(this.file, { force: true }); } catch { /* gone */ } }

  send(res, code, obj) { const b = Buffer.from(JSON.stringify(obj)); res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': b.length }); res.end(b); }

  handle(req, res) {
    // Only this PC, only with the token, and no browser page (a page can't set the header without a CORS preflight, which is refused).
    const tok = req.headers['x-duet-token'];
    const ok = typeof tok === 'string' && tok.length === this.token.length && crypto.timingSafeEqual(Buffer.from(tok), Buffer.from(this.token));
    if (req.method !== 'POST' || req.url !== '/tool' || !ok) return this.send(res, req.method === 'OPTIONS' ? 405 : 403, { output: 'Forbidden', exitCode: 3 });
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (d) => { body += d; if (body.length > 8e6) req.destroy(); });
    req.on('end', async () => {
      let j;
      try { j = JSON.parse(body.replace(/^﻿/, '')); } catch { return this.send(res, 400, { output: 'Bad JSON.', exitCode: 2 }); }
      const r = await this.call(String(j.tool || 'help'), j.args || {}, { model: String(j.model || 'user'), chatId: j.chat || null, agent: j.agent ? String(j.agent).slice(0, 80) : null });
      this.send(res, 200, r);
    });
  }

  async call(tool, args, ctx) {
    if (tool === 'help' || tool === '--help' || tool === '-h') return { output: this.help() };
    const t = this.tools[tool];
    if (!t) return { output: `Unknown tool "${tool}". Run duetctl help.`, exitCode: 2 };
    try {
      const r = await t.run(args, ctx);
      this.log(`duetctl ${ctx.model}: ${tool} ${args.action || ''}`.trim());
      return typeof r === 'string' ? { output: r } : { output: String(r?.output ?? ''), exitCode: r?.exitCode || 0 };
    } catch (e) { return { output: `Error: ${e.message}`, exitCode: 1 }; }
  }

  help() {
    return ['duetctl: control Duet. Usage: duetctl <tool> [action] [--key value ...]; a value @file is read from that file, @- from a pipe.', '']
      .concat(Object.entries(this.tools).map(([n, t]) => `${n}  ${t.help}`)).join('\n');
  }
}

module.exports = { Ctl, PS1, PY };
