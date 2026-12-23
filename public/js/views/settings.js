import { $, $$, esc, icon, toast, modal, relTime, every } from '../lib.js';
import { qrSVG } from '../qr.js';
import { registryHtml, mountRegistry } from './registry.js';

const THEMES = [
  { id: 'a', name: 'A · SIGNAL', note: 'mono teal / sand', css: 'linear-gradient(135deg,#0e1116,#1a2029)', dots: ['#7ee7d0', '#f0a24a', '#9aa7bd'], h: [58, 34, 72] },
  { id: 'b', name: 'B · CYBERPUNK', note: 'approved spline board', css: 'linear-gradient(135deg,#1b1730,#2a1630)', dots: ['#46e8ff', '#ff2e9a', '#efe94a'], h: [44, 76, 30] },
  { id: 'c', name: 'C · SYNTH', note: 'violet / mint', css: 'linear-gradient(135deg,#11132a,#241a3f)', dots: ['#66f2cf', '#c46bff', '#ffd166'], h: [66, 40, 54] },
  // looks from the Spline board (css/looks.css)
  { id: 'sw', name: 'STAR WARS', note: 'spline · command deck', css: 'radial-gradient(circle at 60% 40%,#0d1726,#05080f 70%)', dots: ['#5fd7ff', '#ffb347', '#ff2a2a'], h: [70, 46, 30] },
  { id: 'csw', name: 'CYBERPUNK × STAR WARS', note: 'spline · twin beams', css: 'linear-gradient(135deg,#06060d,#101423)', dots: ['#3d7bff', '#ff2bd6', '#ff2a45'], h: [62, 78, 52] },
  { id: 'orbit', name: 'ORBITAL COMMAND', note: 'spline 3d · duet in orbit', css: 'radial-gradient(circle at 80% 85%, #6b5bd6 0 18%, transparent 19%), radial-gradient(ellipse at 50% 40%, #0c1440, #04050d)', dots: ['#2fe6ff', '#c38cff', '#ffc94d'], h: [62, 70, 44] },
  { id: 'otw', name: 'OUT OF THIS WORLD', note: 'spline · binary stars', css: 'url(/looks/nebula.png) center/cover', dots: ['#ff7a59', '#7b8cff', '#7fe3ff'], h: [58, 74, 40] },
  { id: 'aurora', name: 'AURORA PAPER', note: 'spline · your own · light', css: 'linear-gradient(135deg,#fff1e6,#efeaff)', dots: ['#ff6b57', '#5b4bff', '#3ecf9e'], h: [66, 50, 38] },
  { id: 'super', name: 'SUPER DUET MATRIX', note: 'spline · ultimate ui', css: 'url(/looks/night-city.png) center/cover', dots: ['#3df2ff', '#ff3b6b', '#39ff9c'], h: [72, 56, 44] }
];

const UI_DEFAULTS = { motion: true, sound: false, clock24: true, dense: true };
export function uiPrefs() {
  try { return { ...UI_DEFAULTS, ...JSON.parse(localStorage.getItem('duet.ui') || '{}') }; } catch { return { ...UI_DEFAULTS }; }
}
function applyUi(prefs) {
  localStorage.setItem('duet.ui', JSON.stringify(prefs));
  const root = document.documentElement;
  root.style.setProperty('--motion', prefs.motion ? '1' : '0');
  root.classList.toggle('no-motion', !prefs.motion);
  root.dataset.dense = prefs.dense ? 'on' : 'off';
  window.dispatchEvent(new CustomEvent('duet-ui', { detail: prefs }));
}
const fmtCode = (c) => (c ? String(c).replace(/(\d{2})(\d{2})(\d{2})/, '$1 $2 $3') : '—');

export function render(ctx) {
  const theme = document.documentElement.dataset.theme || 'b';
  const builds = ctx?.state?.builtModels || [];
  const latest = builds[0];
  const ui = uiPrefs();
  const c = ctx?.state?.config || {};
  const engineRow = c.provider === 'host' ? 'Duet engine host · DMX/1' : c.provider === 'sim' || !c.provider ? 'Simulated grid' : `Engine adapter · ${c.baseUrl || ''}`;
  const themeName = THEMES.find((t) => t.id === theme)?.name || 'B · CYBERPUNK';
  return `
  <div class="page-head">
    <div>
      <div class="kicker">// SETTINGS · SYSTEM</div>
      <h1>Theme ${esc(theme.toUpperCase())} is live.<br>The rest is plumbing.</h1>
      <div class="sub">Appearance, the phone bridge, updates, the data folder and the keyboard map. Everything here stays on this computer unless you switch the phone bridge on.</div>
    </div>
    <div class="head-actions">
      <button class="btn" id="sData">${icon('folder', 13)} DATA FOLDER</button>
      <button class="btn cyan" id="sCheck">${icon('refresh', 13)} CHECK UPDATES</button>
    </div>
  </div>

  <div style="display:grid;grid-template-columns:minmax(0,1.1fr) minmax(280px,.9fr);gap:14px;align-items:start">
    <div class="side-stack">
      <div class="panel glow-cyan">
        <div class="panel-head"><div class="ph-left"><h2>Appearance</h2></div><div class="ph-right">theme ${esc(themeName.toLowerCase())}</div></div>
        <div class="panel-body">
          <div class="theme-grid">
            ${THEMES.map((t) => `<button class="theme-card ${theme === t.id ? 'on' : ''}" data-theme-pick="${t.id}">
              <div class="sw" style="background:${t.css}">${t.dots.map((d, i) => `<i style="background:${d};height:${t.h[i]}%"></i>`).join('')}</div>
              <b>${esc(t.name)}</b><small>${esc(t.note)}</small>
            </button>`).join('')}
          </div>
          <div class="divider"></div>
          <div class="grid-2">
            <label class="check"><input type="checkbox" data-ui="motion" ${ui.motion ? 'checked' : ''} /><span><b>Ambient motion</b><small>hero rain · orbit spin</small></span></label>
            <label class="check"><input type="checkbox" data-ui="sound" ${ui.sound ? 'checked' : ''} /><span><b>Sound cues</b><small>soft clicks</small></span></label>
            <label class="check"><input type="checkbox" data-ui="clock24" ${ui.clock24 ? 'checked' : ''} /><span><b>24-hour clock</b><small>timestamps</small></span></label>
            <label class="check"><input type="checkbox" data-ui="dense" ${ui.dense ? 'checked' : ''} /><span><b>Dense telemetry</b><small>sparklines + counts</small></span></label>
          </div>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head"><div class="ph-left"><h2>Phone bridge</h2><span class="pill yellow" id="pbPill">OFF BY DEFAULT</span></div><div class="ph-right">Wi-Fi + optional internet</div></div>
        <div class="panel-body" style="display:flex;gap:18px;flex-wrap:wrap">
          <div style="display:flex;gap:12px;align-items:center">
            <div class="qr" id="pbQr" title="scan to pair"></div>
            <div>
              <div class="mono-sm" style="color:var(--cyan)">PAIR CODE</div>
              <div style="font-family:var(--display);font-size:26px;letter-spacing:.16em" id="pbCode">—</div>
              <div class="mono-sm" style="font-size:7px" id="pbUrl">bridge off · no code</div>
              <button class="btn sm ghost" id="pbNewCode" style="margin-top:6px">${icon('refresh', 10)} NEW CODE</button>
            </div>
          </div>
          <div style="flex:1;min-width:180px">
            <div class="muted" style="font-size:11.5px">Duet finds this PC on the same Wi-Fi. Away from home, <b style="color:var(--ink)">allow outside access</b> asks the router to forward its own port and locks out guessers.</div>
            <label class="check" style="margin-top:9px"><input type="checkbox" id="pbOn" /><span><b>Phone bridge on</b><small>pair phones and Duet peers on this Wi-Fi</small></span></label>
            <label class="check" style="margin-top:6px"><input type="checkbox" id="pbOutside" /><span><b>Allow access from outside</b><small>port forward + firewall rule</small></span></label>
            <div class="mono-sm" style="margin-top:6px;font-size:7px" id="pbOutsideState"></div>
            <div class="mono-sm" style="margin-top:8px">ANDROID · IOS WEB APP · TAILSCALE OPTIONAL</div>
          </div>
          <div style="flex-basis:100%">
            <div class="divider"></div>
            <div class="mono-sm" style="color:var(--pink)">// PAIRED DEVICES</div>
            <div id="pbDevices" style="margin-top:4px"><div class="mono-sm" style="font-size:7px">none</div></div>
            <div class="mono-sm" style="color:var(--pink);margin-top:10px">// DUET PEERS ON THIS NETWORK</div>
            <div id="pbPeers" style="margin-top:4px"><div class="mono-sm" style="font-size:7px">turn the bridge on to find other Duet installs</div></div>
          </div>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head"><div class="ph-left"><h2>Friends</h2><span class="pill yellow" id="frPill">OFF</span></div><div class="ph-right">your domain · Cloudflare Tunnel</div></div>
        <div class="panel-body">
          <div class="muted" style="font-size:11.5px">A separate chat-only site for people you invite: they sign in with a user name and password you give them and chat with the loaded model. They never reach this app, its agents, tools, files, memories or settings, and their chats are not stored here. It listens on this PC only; the Cloudflare Tunnel carries it to your domain over HTTPS (no router port, no firewall rule).</div>
          <div class="grid-2" style="margin-top:9px">
            <label class="check"><input type="checkbox" id="frOn" /><span><b>Friend site on</b><small id="frLocal">127.0.0.1:4176</small></span></label>
            <label class="check"><input type="checkbox" id="frAuto" /><span><b>Start the tunnel with Duet</b><small id="frTunState">tunnel stopped</small></span></label>
          </div>
          <div class="form-grid" style="margin-top:8px">
            <div class="field"><label>Address friends use</label><input class="input" id="frHost" placeholder="chat.yourdomain.com" /></div>
            <div class="field"><label>Tunnel token <span id="frTokState" class="mono-sm" style="font-size:7px"></span></label><input class="input" id="frToken" type="password" autocomplete="off" placeholder="paste from Cloudflare (stays on this PC)" /></div>
            <div class="field"><label>Replies at once</label><input class="input" id="frPar" type="number" min="1" max="8" /></div>
            <div class="field"><label>Messages per friend per hour</label><input class="input" id="frHour" type="number" min="1" max="10000" /></div>
            <div class="field"><label>Reply length (tokens)</label><input class="input" id="frMax" type="number" min="64" max="8192" /></div>
            <div class="field"><label>Temperature (lower = more precise)</label><input class="input" id="frTemp" type="number" min="0" max="1.5" step="0.05" /></div>
          </div>
          <div style="display:flex;gap:6px;margin-top:8px;flex-wrap:wrap">
            <button class="btn sm cyan" id="frSave">${icon('check', 10)} SAVE</button>
            <button class="btn sm magenta" id="frTun">START TUNNEL</button>
            <button class="btn sm ghost" id="frPriv">NEW PRIVATE ADDRESS</button>
            <button class="btn sm ghost" id="frReview">REVIEW MEMORIES NOW</button>
            <button class="btn sm ghost" id="frHelp">HOW TO SET UP</button>
          </div>
          <div class="mono-sm" id="frCf" style="margin-top:6px;font-size:7px"></div>
          <div class="divider"></div>
          <div class="mono-sm" style="color:var(--pink)">// FRIENDS</div>
          <div class="form-grid" style="margin-top:6px">
            <div class="field"><label>User name</label><input class="input" id="frUser" autocomplete="off" placeholder="sam" maxlength="32" /></div>
            <div class="field"><label>Password (10+ characters)</label><input class="input" id="frPass" type="text" autocomplete="off" maxlength="200" /></div>
          </div>
          <div style="display:flex;gap:6px;margin-top:6px"><button class="btn sm cyan" id="frAdd">${icon('plus', 10)} ADD FRIEND</button><button class="btn sm ghost" id="frGen">SUGGEST PASSWORD</button></div>
          <div id="frList" style="margin-top:8px"><div class="mono-sm" style="font-size:7px">no friends yet</div></div>
          <pre class="mono-sm" id="frLog" style="margin-top:8px;font-size:7px;white-space:pre-wrap;max-height:120px;overflow:auto" hidden></pre>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head"><div class="ph-left"><h2>Partner links</h2><span class="pill yellow" id="lkPill">OFF</span></div><div class="ph-right">your Duet ⇄ your partner's</div></div>
        <div class="panel-body">
          <div class="muted" style="font-size:11.5px">Connect your Duet with your partner's over the internet: artifacts copy both ways automatically, each model can ask the other one (it shows up as a model source and as the agents' <b style="color:var(--ink)">ask_partner</b> tool), and each side's house rules reach the other as lessons that are screened, then tried in an Evolution trial and kept only if answers score better. The link port answers nothing else: no app, tools, files, memories or model loading.</div>
          <div class="grid-2" style="margin-top:9px">
            <label class="check"><input type="checkbox" id="lkOn" /><span><b>Partner links on</b><small id="lkLocal">127.0.0.1:4179</small></span></label>
            <label class="check"><input type="checkbox" id="lkLearn" /><span><b>Learn from partners</b><small>measured trials, kept only if better</small></span></label>
          </div>
          <div class="form-grid" style="margin-top:8px">
            <div class="field"><label>This Duet's name</label><input class="input" id="lkName" maxlength="40" /></div>
            <div class="field"><label>Link address (through your tunnel)</label><input class="input" id="lkUrl" placeholder="https://link-....yourdomain.com" /></div>
            <div class="field"><label>Sync every (minutes)</label><input class="input" id="lkEvery" type="number" min="1" max="1440" /></div>
          </div>
          <div style="display:flex;gap:6px;margin-top:8px;flex-wrap:wrap">
            <button class="btn sm cyan" id="lkSave">${icon('check', 10)} SAVE</button>
            <button class="btn sm magenta" id="lkInvite">${icon('link', 10)} INVITE MY PARTNER</button>
            <button class="btn sm ghost" id="lkAccept">PASTE AN INVITE</button>
            <button class="btn sm ghost" id="lkSync">SYNC NOW</button>
            <button class="btn sm ghost" id="lkTry">TRY NEXT LESSON</button>
          </div>
          <div class="divider"></div>
          <div class="mono-sm" style="color:var(--pink)">// LINKED PARTNERS</div>
          <div id="lkList" style="margin-top:4px"><div class="mono-sm" style="font-size:7px">none yet</div></div>
          <div id="lkFiles" style="margin-top:4px"></div>
          <div class="mono-sm" style="color:var(--pink);margin-top:10px">// LESSONS FROM PARTNERS</div>
          <div id="lkLessons" style="margin-top:4px"><div class="mono-sm" style="font-size:7px">none yet</div></div>
          <div id="rgBox">${registryHtml}</div>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head"><div class="ph-left"><h2>Network guard</h2><span class="pill yellow" id="gdPill">OFF</span></div><div class="ph-right">small model on the CPU</div></div>
        <div class="panel-body">
          <div class="muted" style="font-size:11.5px">Watches every way in from outside (phone bridge, friend site, partner links). Evidence decides: wrong codes or passwords, bad tokens and probing for hidden files add points, and an address with 15 points in 10 minutes is blocked on all three (1 hour, 24 on a repeat). A small model on the CPU reviews the traffic every few minutes and may block an address early, but only one that already misbehaved, never your phone, a signed-in friend, your partner or a local address. It runs at low priority, off the reply path.</div>
          <label class="check" style="margin-top:9px"><input type="checkbox" id="gdOn" /><span><b>Guard on</b><small id="gdState">stopped</small></span></label>
          <div class="field" style="margin-top:8px"><label>Helper / guard model (small: Hugging Face folder · big: a .gguf file, also the "CPU model" source)</label><input class="input" id="gdModel" /></div>
          <div style="display:flex;gap:6px;margin-top:8px"><button class="btn sm cyan" id="gdSave">${icon('check', 10)} SAVE</button><button class="btn sm ghost" id="gdReview">REVIEW NOW</button></div>
          <div class="divider"></div>
          <div class="mono-sm" style="color:var(--pink)">// BLOCKED NOW</div>
          <div id="gdBlocks" style="margin-top:4px"><div class="mono-sm" style="font-size:7px">none</div></div>
          <div class="mono-sm" style="color:var(--pink);margin-top:10px">// LATEST REVIEWS</div>
          <div id="gdReviews" style="margin-top:4px"><div class="mono-sm" style="font-size:7px">none yet</div></div>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head"><div class="ph-left"><h2>Updates</h2></div><div class="ph-right" id="upHead">matrix</div></div>
        <div class="panel-body">
          <div class="roster-row"><div><div class="pname" style="font-family:var(--mono);font-size:9.5px" id="upCurrent">Duet Matrix</div><div class="mono-sm" style="font-size:7px">grid ui · ${esc(themeName.toLowerCase())} · win x64</div></div><span class="pill green" id="upPill">CURRENT</span></div>
          <div class="roster-row"><div><div class="pname" style="font-family:var(--mono);font-size:9.5px" id="upLatest">Latest release</div><div class="mono-sm" style="font-size:7px" id="upLatestNote">press CHECK UPDATES</div></div><button class="btn sm cyan" id="upOpen" hidden>${icon('download', 10)} OPEN</button></div>
          <div class="mono-sm" style="margin-top:8px">UPDATE SOURCE · hyperdrive13/duet-releases</div>
        </div>
      </div>
    </div>

    <div class="side-stack">
      <div class="panel">
        <div class="panel-head"><div class="ph-left"><h2>Auto build</h2><span class="pill ${latest ? 'green' : 'yellow'}">${latest ? (latest.simulated ? 'SIMULATED' : 'BUILT') : 'PENDING'}</span></div><div class="ph-right">first boot</div></div>
        <div class="panel-body">
          ${latest ? `<div class="pname" style="font-family:var(--mono);font-size:9.5px">${esc(latest.label)}</div>
            <div class="mono-sm" style="font-size:7px;margin-top:3px">${esc(latest.base)}</div>
            <div class="mono-sm" style="font-size:7px;margin-top:6px">REFUSALS ${latest.refusal_before == null ? '—' : Math.round(latest.refusal_before * 100) + '%'} → ${latest.refusal_after == null ? '—' : Math.round(latest.refusal_after * 100) + '%'}</div>`
            : `<div class="muted" style="font-size:11.5px">No core build yet. The first boot builds one automatically.</div>`}
          <div style="display:flex;gap:6px;margin-top:9px;flex-wrap:wrap">
            <button class="btn sm cyan" id="sRebuild">${icon('forge', 11)} REBUILD CORE</button>
            <button class="btn sm" id="sInstall">${icon('terminal', 11)} INSTALL FORGE</button>
          </div>
          <div class="mono-sm" style="font-size:7px;margin-top:8px">clear the marker, restart, the wizard runs again</div>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head"><div class="ph-left"><h2>This install</h2></div><div class="ph-right">local</div></div>
        <div class="panel-body">
          <div class="mono-sm" style="display:grid;grid-template-columns:auto 1fr;gap:6px 12px;font-size:8px">
            <span class="dim">APP</span><span id="sVersion">Duet Matrix</span>
            <span class="dim">SHELL</span><span>Electron · Node</span>
            <span class="dim">PROTOCOL</span><span>DMX/1 · Duet Matrix Exchange</span>
            <span class="dim">ENGINE</span><span id="sEngine">${esc(engineRow)}</span>
            <span class="dim">DATA</span><span id="sDataPath" style="word-break:break-all">%APPDATA%/Duet Matrix/data</span>
            <span class="dim">THEME</span><span>${esc(themeName)}</span>
          </div>
          <div class="divider"></div>
          <button class="btn sm ghost" id="sAbout">${icon('file', 11)} CREDITS & NOTES</button>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head"><div class="ph-left"><h2>Keyboard</h2></div><div class="ph-right">global</div></div>
        <div class="panel-body">
          ${[['⌘/Ctrl K', 'command palette'], ['Enter', 'send to lanes'], ['Shift Enter', 'newline'], ['Esc', 'stop stream'], ['1 – 9', 'jump to view'], ['⌥ ↑ / ↓', 'previous chat']].map(([k, v]) => `<div class="roster-row"><span class="kbd" style="min-width:auto;padding:0 6px">${esc(k)}</span><span class="mono-sm" style="font-size:8px">${esc(v)}</span></div>`).join('')}
        </div>
      </div>

      <div class="panel pad">
        <div class="mono-sm" style="color:var(--pink)">// OWNER</div>
        <div style="display:flex;align-items:center;gap:10px;margin-top:8px">
          <span class="avatar">NX</span>
          <div><div style="font-family:var(--display);font-size:15px">NX_0x7F</div><div class="mono-sm" style="font-size:7px">host · creator A</div></div>
        </div>
        <div class="muted" style="font-size:11px;margin-top:8px" id="sPinNote">No PIN set. Anyone at this PC can act as owner.</div>
      </div>
    </div>
  </div>`;
}

export function mount(el, ctx) {
  /* -------------------------------------------------------- install */
  ctx.api.get('/api/profile').then((p) => {
    if ($('#sDataPath') && p.dataDir) $('#sDataPath').textContent = p.dataDir;
    if ($('#sVersion') && p.version) $('#sVersion').textContent = `Duet Matrix ${p.version}`;
    if ($('#upCurrent') && p.version) $('#upCurrent').textContent = `Duet Matrix ${p.version}`;
    if ($('#upHead') && p.version) $('#upHead').textContent = `v${p.version} matrix`;
  }).catch(() => {});
  ctx.api.get('/api/governance').then((g) => {
    if (g.hasPin && $('#sPinNote')) $('#sPinNote').textContent = 'Owner PIN set · it guards approvals and outside pairing.';
  }).catch(() => {});

  /* ----------------------------------------------------- appearance */
  $$('[data-theme-pick]', el).forEach((b) => b.onclick = () => {
    const id = b.dataset.themePick;
    document.documentElement.dataset.theme = id;
    localStorage.setItem('duet.theme', id);
    $$('[data-theme-pick]', el).forEach((x) => x.classList.toggle('on', x === b));
    // keep the Matrix (server) in step so every window opens in the same look
    fetch('/api/mind', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ settings: { theme: id } }) }).catch(() => {});
    toast(`${THEMES.find((t) => t.id === id)?.name || id} applied`, { title: 'APPEARANCE' });
  });
  $$('[data-ui]', el).forEach((cb) => cb.onchange = () => {
    const prefs = { ...uiPrefs(), [cb.dataset.ui]: cb.checked };
    applyUi(prefs);
    toast(`${cb.closest('label').querySelector('b').textContent} ${cb.checked ? 'on' : 'off'}`, { title: 'APPEARANCE' });
  });

  /* -------------------------------------------------------- updates */
  $('#sCheck').onclick = async () => {
    $('#sCheck').disabled = true;
    try {
      const u = await ctx.api.get('/api/updates');
      $('#upCurrent').textContent = `Duet Matrix ${u.current}`;
      $('#upLatest').textContent = u.latest ? `Duet Matrix ${u.latest}` : 'No published release';
      $('#upLatestNote').textContent = u.latest ? `${u.name ? u.name + ' · ' : ''}${u.published ? relTime(u.published) : ''}` : (u.note || '');
      $('#upPill').textContent = u.newer ? 'UPDATE' : 'CURRENT';
      $('#upPill').className = `pill ${u.newer ? 'yellow' : 'green'}`;
      $('#upOpen').hidden = !(u.newer && u.url);
      $('#upOpen').onclick = () => window.open(u.url, '_blank');
      toast(u.newer ? `${u.latest} is available` : `${u.current} is the newest build`, { title: 'UPDATES' });
    } catch (err) { toast(err.message, { title: 'UPDATES', err: true }); }
    $('#sCheck').disabled = false;
  };

  $('#sData').onclick = async () => {
    try {
      const r = await ctx.api.post('/api/open-data');
      toast(`${r.path} · chats, matrix, memory`, { title: 'DATA' });
    } catch (err) { toast(err.message, { title: 'DATA', err: true }); }
  };
  $('#sAbout').onclick = () => toast('Duet by elevated1204 · Matrix by hyperdrive13', { title: 'CREDITS' });
  $('#sRebuild').onclick = async () => {
    await fetch('/api/firstrun/reset', { method: 'POST' }).catch(() => {});
    toast('first boot will run again', { title: 'AUTO BUILD' });
    setTimeout(() => location.reload(), 700);
  };
  $('#sInstall').onclick = async () => {
    try {
      const r = await ctx.api.post('/api/install-forge');
      toast(`opened a terminal running ${r.script.split(/[\\/]/).pop()}`, { title: 'FORGE', ms: 5000 });
    } catch (err) { toast(err.message, { title: 'FORGE', err: true }); }
  };

  /* --------------------------------------------------- friends (friend site + Cloudflare Tunnel) */
  let frFilled = false;
  const paintFriends = ({ settings: s, friends }) => {
    if (!$('#frOn')) return;
    $('#frOn').checked = s.enabled;
    $('#frAuto').checked = s.tunnel.autostart;
    $('#frLocal').textContent = `${s.listening ? 'listening' : 'stopped'} · 127.0.0.1:${s.port}${s.active || s.waiting ? ` · ${s.active} answering, ${s.waiting} waiting` : ''}`;
    $('#frPill').textContent = s.enabled ? (s.tunnel.running ? 'ON · TUNNEL' : 'ON · LOCAL') : 'OFF';
    $('#frPill').className = `pill ${s.enabled ? (s.tunnel.running ? 'green' : 'cyan') : 'yellow'}`;
    $('#frTunState').textContent = s.tunnel.running ? 'tunnel running' : (s.tunnel.found ? 'tunnel stopped' : 'cloudflared not installed');
    $('#frTokState').textContent = s.tunnel.config ? '· named tunnel (config file) in use' : s.tunnel.hasToken ? '· saved' : '· none';
    $('#frTun').textContent = s.tunnel.running ? 'STOP TUNNEL' : 'START TUNNEL';
    $('#frCf').textContent = s.hostname ? `friends open https://${s.hostname}` : 'set the address friends use';
    if (!frFilled) {
      frFilled = true;
      $('#frHost').value = s.hostname || ''; $('#frPar').value = s.max_parallel; $('#frHour').value = s.per_hour;
      $('#frMax').value = s.max_tokens; $('#frTemp').value = s.temperature;
    }
    const log = $('#frLog');
    log.hidden = !s.tunnel.log.length;
    log.textContent = s.tunnel.log.join('\n');
    $('#frList').innerHTML = friends.length ? friends.map((f) => `<div class="roster-row"><div><div class="pname" style="font-family:var(--mono);font-size:9px">${esc(f.username)}${f.disabled ? ' · off' : ''}</div><div class="mono-sm" style="font-size:7px">added ${esc(relTime(f.created))} · ${f.last ? `last in ${esc(relTime(f.last))}` : 'never signed in'} · ${f.total} messages${f.memory ? ` · ${f.memory.on ? `${f.memory.memories} memories${f.memory.last ? `, reviewed ${esc(f.memory.last)}` : '}${f.memory.pending ? `, ${f.memory.pending} to review` : '}` : 'memory off'}` : ''}</div></div><span style="display:flex;gap:4px"><button class="btn sm ghost" data-frpw="${esc(f.id)}" data-frname="${esc(f.username)}">NEW PASSWORD</button><button class="btn sm ghost" data-froff="${esc(f.id)}" data-frstate="${f.disabled ? '0' : '1'}">${f.disabled ? 'ENABLE' : 'DISABLE'}</button><button class="btn sm ghost" data-frdel="${esc(f.id)}" data-frname="${esc(f.username)}">REMOVE</button></span></div>`).join('')
      : '<div class="mono-sm" style="font-size:7px">no friends yet</div>';
    $$('[data-frdel]', el).forEach((b) => b.onclick = async () => {
      if (!confirm(`Remove ${b.dataset.frname}? They are signed out at once.`)) return;
      await ctx.api.del(`/api/friends/${encodeURIComponent(b.dataset.frdel)}`); loadFriends(); toast('friend removed', { title: 'FRIENDS' });
    });
    $$('[data-froff]', el).forEach((b) => b.onclick = async () => { await ctx.api.post(`/api/friends/${encodeURIComponent(b.dataset.froff)}/disabled`, { disabled: b.dataset.frstate === '1' }); loadFriends(); });
    $$('[data-frpw]', el).forEach((b) => b.onclick = async () => {
      const pw = genPw();
      try { await ctx.api.post(`/api/friends/${encodeURIComponent(b.dataset.frpw)}/password`, { password: pw }); showPw(b.dataset.frname, pw); loadFriends(); }
      catch (err) { toast(err.message, { title: 'FRIENDS', err: true }); }
    });
  };
  const genPw = () => {
    const a = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const r = crypto.getRandomValues(new Uint32Array(16));
    return [...r].map((x) => a[x % a.length]).join('').replace(/(.{4})(?!$)/g, '$1-');
  };
  const showPw = (name, pw) => modal(`
    <div class="kicker">// FRIENDS · SIGN-IN</div>
    <h2 style="margin-top:4px">Give this to ${esc(name)}</h2>
    <p>Send it privately (not in a group chat). The password is shown only now; Duet keeps a salted hash.</p>
    <pre class="mono-sm" style="font-size:10px;white-space:pre-wrap;user-select:all">${esc(`${frHostUrl()}\nuser name: ${name}\npassword: ${pw}`)}</pre>
    <div class="m-actions"><button class="btn cyan" data-close>DONE</button></div>`, { onMount(card, close) { $('[data-close]', card).onclick = close; } });
  const frHostUrl = () => ($('#frHost')?.value ? `https://${$('#frHost').value.replace(/^https?:\/\//, '')}` : '(your friend address)');
  const loadFriends = async () => { try { paintFriends(await ctx.api.get('/api/friends')); } catch { /* server busy */ } };
  loadFriends();
  ctx.state.cleanup.push(every(5000, loadFriends));
  const saveFriends = async (extra = {}) => {
    const body = { hostname: $('#frHost').value, max_parallel: Number($('#frPar').value), per_hour: Number($('#frHour').value),
      max_tokens: Number($('#frMax').value), temperature: Number($('#frTemp').value), ...extra };
    if ($('#frToken').value.trim()) body.tunnel_token = $('#frToken').value.trim();
    await ctx.api.post('/api/friends/settings', body);
    $('#frToken').value = '';
    await loadFriends();
  };
  $('#frSave').onclick = async () => { try { await saveFriends(); toast('saved', { title: 'FRIENDS' }); } catch (err) { toast(err.message, { title: 'FRIENDS', err: true }); } };
  $('#frOn').onchange = async (e) => { try { await saveFriends({ enabled: e.target.checked }); toast(e.target.checked ? 'friend site on (this PC only until the tunnel runs)' : 'friend site off · tunnel stopped', { title: 'FRIENDS' }); } catch (err) { e.target.checked = !e.target.checked; toast(err.message, { title: 'FRIENDS', err: true }); } };
  $('#frAuto').onchange = async (e) => { try { await saveFriends({ tunnel_autostart: e.target.checked }); } catch (err) { toast(err.message, { title: 'FRIENDS', err: true }); } };
  $('#frTun').onclick = async () => {
    const run = $('#frTun').textContent.startsWith('START');
    try { if (run) await saveFriends(); await ctx.api.post('/api/friends/tunnel', { run }); await loadFriends(); toast(run ? 'tunnel starting · its log is below' : 'tunnel stopped', { title: 'FRIENDS' }); }
    catch (err) { toast(err.message, { title: 'FRIENDS', err: true }); }
  };
  $('#frGen').onclick = () => { $('#frPass').value = genPw(); };
  // unlisted address: a random sub-domain nobody can guess, under the domain already typed
  $('#frPriv').onclick = () => {
    const cur = $('#frHost').value.trim().toLowerCase();
    const parts = cur.split('.');
    const domain = parts.length > 2 ? parts.slice(-2).join('.') : (cur || 'example.com');
    const r = crypto.getRandomValues(new Uint32Array(3));
    $('#frHost').value = `duet-${[...r].map((x) => x.toString(36)).join('').slice(0, 14)}.${domain}`;
    toast('new private address · SAVE, then point the tunnel hostname at it', { title: 'FRIENDS' });
  };
  $('#frReview').onclick = async () => {
    try { const r = await ctx.api.post('/api/friends/consolidate', { today: true }); toast(r.skipped ? r.skipped : r.busy ? 'already reviewing' : `reviewed ${r.done?.length || 0} day(s)${r.failed?.length ? ` · ${r.failed.length} failed` : ''}`, { title: 'FRIENDS', err: Boolean(r.skipped || r.failed?.length) }); loadFriends(); }
    catch (err) { toast(err.message, { title: 'FRIENDS', err: true }); }
  };
  $('#frAdd').onclick = async () => {
    const name = $('#frUser').value.trim(), pw = $('#frPass').value;
    try { await ctx.api.post('/api/friends', { username: name, password: pw }); showPw(name.toLowerCase(), pw); $('#frUser').value = ''; $('#frPass').value = ''; loadFriends(); }
    catch (err) { toast(err.message, { title: 'FRIENDS', err: true }); }
  };
  $('#frHelp').onclick = () => modal(`
    <div class="kicker">// FRIENDS · CLOUDFLARE TUNNEL</div>
    <h2 style="margin-top:4px">Put the friend site on your domain</h2>
    <ol style="font-size:12px;line-height:1.6;padding-left:18px">
      <li>Install <b>cloudflared</b> on this PC (from Cloudflare), or put the program in the data folder under <span class="mono-sm">bin</span>.</li>
      <li>Cloudflare dashboard → <b>Zero Trust → Networks → Tunnels → Create a tunnel</b> (type Cloudflared), name it e.g. <i>duet</i>.</li>
      <li>Copy the <b>token</b> from the install command it shows (the long string after <span class="mono-sm">--token</span>) and paste it here. You do not need to run that command.</li>
      <li>In the tunnel's <b>Public hostname</b> tab add e.g. <span class="mono-sm">chat.yourdomain.com</span> → service <b>HTTP</b>, URL <span class="mono-sm">localhost:4176</span>.</li>
      <li>Do <b>not</b> add a Cloudflare Access policy: friends sign in with the names and passwords you make here.</li>
      <li>Turn the friend site on, press <b>START TUNNEL</b>, add friends and send each their sign-in.</li>
    </ol>
    <p class="mono-sm" style="font-size:8px">Privacy: the site listens on this PC only; nothing is opened on your router or firewall and your home IP is not published. HTTPS ends at Cloudflare, which carries the traffic to this PC through the tunnel.</p>
    <div class="m-actions"><button class="btn cyan" data-close>OK</button></div>`, { onMount(card, close) { $('[data-close]', card).onclick = close; } });

  /* --------------------------------------------------- partner links (links.js) */
  let lkFilled = false;
  const readFile = async (id) => {      // what a partner sent stays closed to the agents until the yes
    let f; try { f = await ctx.api.get(`/api/links/files/${id}`); } catch (err) { return toast(err.message, { title: 'PARTNER LINKS', err: true }); }
    modal(`<div class="kicker">// FILE FROM ${esc(f.from)}</div><h2 style="margin-top:4px">${esc(f.name)}</h2>${f.reasons.length ? `<p class="mono-sm" style="color:var(--yellow)">${f.reasons.map(esc).join('; ')}</p>` : ''}
      <pre class="mono-sm" style="font-size:10px;text-transform:none;letter-spacing:0;color:var(--ink);white-space:pre-wrap;word-break:break-word;max-height:42vh;overflow:auto">${esc(f.text || '(not text)')}</pre>
      <div class="m-actions"><button class="btn ghost" data-close>Close</button><button class="btn ghost" data-pf="no">NO</button><button class="btn cyan" data-pf="yes">YES, INTO THE GALLERY</button></div>`, {
      onMount(card, close) { $('[data-close]', card).onclick = close; $$('[data-pf]', card).forEach((b) => b.onclick = async () => { try { paintLinks(await ctx.api.post(`/api/links/files/${id}`, { ok: b.dataset.pf === 'yes' })); close(); } catch (err) { toast(err.message, { title: 'PARTNER LINKS', err: true }); } }); }
    });
  };
  const paintLinks = (s) => {
    if (!$('#lkOn')) return;
    $('#lkOn').checked = s.enabled; $('#lkLearn').checked = s.learn;
    $('#lkLocal').textContent = `${s.listening ? 'listening' : 'stopped'} · 127.0.0.1:${s.port}`;
    $('#lkPill').textContent = s.enabled ? `ON · ${s.links.length} LINKED` : 'OFF';
    $('#lkPill').className = `pill ${s.enabled ? (s.links.length ? 'green' : 'cyan') : 'yellow'}`;
    if (!lkFilled) { lkFilled = true; $('#lkName').value = s.name || ''; $('#lkUrl').value = s.public_url || ''; $('#lkEvery').value = s.sync_every_min; }
    const opt = (l, k, label) => `<label class="check" style="display:inline-flex;margin-right:8px"><input type="checkbox" data-lkopt="${esc(l.id)}" data-k="${k}" ${l[k] ? 'checked' : ''} /><span><small>${label}</small></span></label>`;
    $('#lkList').innerHTML = s.links.length ? s.links.map((l) => `<div class="roster-row" style="flex-wrap:wrap"><div style="flex:1;min-width:200px"><div class="pname" style="font-family:var(--mono);font-size:9px">${esc(l.name)}</div><div class="mono-sm" style="font-size:7px">${l.reachable ? 'reachable' : 'syncs with you (not reachable from here)'} · ${l.received} received · ${l.sent} sent · ${l.lastSync ? `synced ${esc(relTime(l.lastSync))}` : 'not synced yet'}${l.lastError ? ` · ${esc(l.lastError)}` : ''}</div>
      <div style="margin-top:4px">${opt(l, 'share_artifacts', 'share my artifacts')}${opt(l, 'take_artifacts', 'take theirs')}${opt(l, 'allow_model', 'they may use my model')}${opt(l, 'share_lessons', 'share lessons')}${opt(l, 'take_lessons', 'take lessons')}</div></div>
      <button class="btn sm ghost" data-lkdel="${esc(l.id)}" data-lkname="${esc(l.name)}">UNLINK</button></div>`).join('') : '<div class="mono-sm" style="font-size:7px">none yet · INVITE MY PARTNER makes a one-time invite to send them</div>';
    $('#lkFiles').innerHTML = (s.files || []).map((f) => `<div class="roster-row"><div style="flex:1;min-width:0"><div class="pname" style="font-family:var(--mono);font-size:9px">${esc(f.name)}</div><div class="mono-sm" style="font-size:7px">file from ${esc(f.from)} · ${f.size} bytes · ${esc(relTime(f.at))}${f.reasons.length ? ` · ${f.reasons.map(esc).join('; ')}` : ''}</div></div><span class="pill yellow">WAITS FOR YOU</span><button class="btn sm ghost" data-pfread="${esc(f.id)}">READ</button></div>`).join('');
    $$('[data-pfread]', el).forEach((b) => b.onclick = () => readFile(b.dataset.pfread));
    const pill = { pending: 'cyan', testing: 'magenta', kept: 'green', reverted: '', rejected: 'yellow', failed: 'yellow' };
    $('#lkLessons').innerHTML = s.lessons.length ? s.lessons.slice(0, 20).map((l) => `<div class="roster-row"><div><div class="pname" style="font-family:var(--mono);font-size:9px">${esc(l.text)}</div><div class="mono-sm" style="font-size:7px">from ${esc(l.from)} · ${esc(relTime(l.at))}${l.before != null ? ` · score ${l.before} → ${l.after}` : ''}${l.note ? ` · ${esc(l.note)}` : ''}</div></div><span class="pill ${pill[l.status] || ''}">${esc(l.status.toUpperCase())}</span></div>`).join('') : '<div class="mono-sm" style="font-size:7px">none yet</div>';
    $$('[data-lkopt]', el).forEach((c) => c.onchange = async () => { try { await ctx.api.post(`/api/links/${encodeURIComponent(c.dataset.lkopt)}`, { [c.dataset.k]: c.checked }); } catch (err) { c.checked = !c.checked; toast(err.message, { title: 'PARTNER LINKS', err: true }); } });
    $$('[data-lkdel]', el).forEach((b) => b.onclick = async () => { if (!confirm(`Unlink ${b.dataset.lkname}? Their Duet can no longer reach yours.`)) return; await ctx.api.del(`/api/links/${encodeURIComponent(b.dataset.lkdel)}`); loadLinks(); toast('unlinked', { title: 'PARTNER LINKS' }); });
  };
  const loadLinks = async () => { try { paintLinks(await ctx.api.get('/api/links')); } catch { /* busy */ } };
  loadLinks();
  ctx.state.cleanup.push(every(6000, loadLinks));
  mountRegistry(ctx, $('#rgBox'));      // registry and sparring (registry.js)
  const saveLinks = async (extra = {}) => { await ctx.api.post('/api/links/settings', { name: $('#lkName').value, public_url: $('#lkUrl').value, sync_every_min: Number($('#lkEvery').value), ...extra }); await loadLinks(); };
  const lkErr = (err) => toast(err.message, { title: 'PARTNER LINKS', err: true });
  $('#lkSave').onclick = () => saveLinks().then(() => toast('saved', { title: 'PARTNER LINKS' })).catch(lkErr);
  $('#lkOn').onchange = (e) => saveLinks({ enabled: e.target.checked }).catch((err) => { e.target.checked = !e.target.checked; lkErr(err); });
  $('#lkLearn').onchange = (e) => saveLinks({ learn: e.target.checked }).catch(lkErr);
  $('#lkSync').onclick = async () => { try { const r = await ctx.api.post('/api/links/sync'); toast(r.length ? r.map((x) => `${x.link}: ${x.skipped || x.busy ? (x.skipped || 'busy') : `${x.pulled} in, ${x.pushed} out, ${x.lessonsIn} lessons`}`).join(' · ') : 'no partners linked', { title: 'PARTNER LINKS', ms: 6000 }); loadLinks(); } catch (err) { lkErr(err); } };
  $('#lkTry').onclick = async () => { toast('trying the next lesson (an Evolution trial, a minute or two)…', { title: 'PARTNER LINKS' }); try { const r = await ctx.api.post('/api/links/learn'); toast(r.none ? 'nothing to try (or no model loaded)' : `${r.status}: ${r.text}`, { title: 'PARTNER LINKS', ms: 7000 }); loadLinks(); } catch (err) { lkErr(err); } };
  $('#lkInvite').onclick = async () => {
    try {
      await saveLinks();
      const r = await ctx.api.post('/api/links/invite');
      modal(`<div class="kicker">// PARTNER LINKS · INVITE</div><h2 style="margin-top:4px">Send this to your partner</h2>
        <p>One use, valid 48 hours. In their Duet: Settings → Partner links → PASTE AN INVITE. Send it privately: whoever uses it first is linked.</p>
        <pre class="mono-sm" style="font-size:9px;white-space:pre-wrap;word-break:break-all;user-select:all">${esc(r.invite)}</pre>
        <div class="m-actions"><button class="btn cyan" data-close>DONE</button></div>`, { onMount(card, close) { $('[data-close]', card).onclick = close; } });
    } catch (err) { lkErr(err); }
  };
  $('#lkAccept').onclick = () => modal(`<div class="kicker">// PARTNER LINKS · ACCEPT</div><h2 style="margin-top:4px">Paste your partner's invite</h2>
      <div class="field" style="margin-top:8px"><textarea class="input" id="lkInv" rows="4" placeholder="duetlink1...."></textarea></div>
      <div class="m-actions"><button class="btn ghost" data-close>Cancel</button><button class="btn cyan" id="lkGo">${icon('link', 12)} LINK</button></div>`, {
    onMount(card, close) {
      $('[data-close]', card).onclick = close;
      $('#lkGo', card).onclick = async () => {
        $('#lkGo', card).disabled = true;
        try { const l = await ctx.api.post('/api/links/accept', { invite: $('#lkInv', card).value }); close(); toast(`linked with ${l.name} · first sync running`, { title: 'PARTNER LINKS' }); loadLinks(); }
        catch (err) { $('#lkGo', card).disabled = false; lkErr(err); }
      };
    }
  });

  /* --------------------------------------------------- network guard (guard.js) */
  let gdFilled = false;
  const paintGuard = (g) => {
    if (!$('#gdOn')) return;
    $('#gdOn').checked = g.enabled;
    $('#gdPill').textContent = g.enabled ? (g.running ? `ON · ${g.blocks.length} BLOCKED` : 'ON · STARTING') : 'OFF';
    $('#gdPill').className = `pill ${g.enabled ? (g.running ? 'green' : 'cyan') : 'yellow'}`;
    $('#gdState').textContent = g.enabled ? `${g.running ? 'model running' : 'model starting'} · ${g.stats.events} events · ${g.stats.reviews} reviews · watching ${g.watching}${g.error ? ` · ${g.error}` : ''}` : 'stopped';
    if (!gdFilled) { gdFilled = true; $('#gdModel').value = g.model || ''; }
    $('#gdBlocks').innerHTML = g.blocks.length ? g.blocks.map((b) => `<div class="roster-row"><div><div class="pname" style="font-family:var(--mono);font-size:9px">${esc(b.ip)}</div><div class="mono-sm" style="font-size:7px">${esc(b.by)} · ${esc(b.reason)} · until ${esc(new Date(b.until).toLocaleTimeString())}</div></div><button class="btn sm ghost" data-gdun="${esc(b.ip)}">UNBLOCK</button></div>`).join('') : '<div class="mono-sm" style="font-size:7px">none</div>';
    $('#gdReviews').innerHTML = g.reviews.length ? g.reviews.slice(0, 6).map((r) => `<div class="roster-row"><div><div class="pname" style="font-family:var(--mono);font-size:9px">${esc(r.summary)}</div><div class="mono-sm" style="font-size:7px">${esc(relTime(r.at))} · ${r.ms} ms · ${esc((r.verdicts || []).map((v) => `${v.ip} ${v.verdict}`).join(', '))}</div></div></div>`).join('') : '<div class="mono-sm" style="font-size:7px">none yet · reviews start when outside visitors do something</div>';
    $$('[data-gdun]', el).forEach((b) => b.onclick = async () => { paintGuard(await ctx.api.post('/api/guard/unblock', { ip: b.dataset.gdun })); toast('unblocked', { title: 'GUARD' }); });
  };
  const loadGuard = async () => { try { paintGuard(await ctx.api.get('/api/guard')); } catch { /* busy */ } };
  loadGuard();
  ctx.state.cleanup.push(every(6000, loadGuard));
  const gdErr = (err) => toast(err.message, { title: 'GUARD', err: true });
  $('#gdOn').onchange = (e) => ctx.api.post('/api/guard/settings', { enabled: e.target.checked }).then(paintGuard).catch((err) => { e.target.checked = !e.target.checked; gdErr(err); });
  $('#gdSave').onclick = () => ctx.api.post('/api/guard/settings', { model: $('#gdModel').value }).then((g) => { paintGuard(g); toast('saved', { title: 'GUARD' }); }).catch(gdErr);
  $('#gdReview').onclick = async () => { try { const r = await ctx.api.post('/api/guard/review'); toast(r.none ? 'nothing to review: no outside visitors misbehaving' : r.summary, { title: 'GUARD', ms: 6000 }); loadGuard(); } catch (err) { gdErr(err); } };

  /* --------------------------------------------------- phone bridge */
  let lastUrl = null;
  const paintNet = (n) => {
    if (!$('#pbCode')) return;
    const on = Boolean(n.lan?.enabled);
    $('#pbOn').checked = on;
    $('#pbOutside').checked = Boolean(n.outside?.enabled);
    $('#pbPill').textContent = on ? (n.outside?.enabled ? 'ON · OUTSIDE' : 'ON · WI-FI') : 'OFF BY DEFAULT';
    $('#pbPill').className = `pill ${on ? (n.outside?.enabled ? 'magenta' : 'green') : 'yellow'}`;
    $('#pbCode').textContent = on && n.code ? fmtCode(n.code) : '—';
    $('#pbUrl').textContent = on ? `${n.url}${n.pairingBlocked ? ' · pairing paused' : ''}` : 'bridge off · no code';
    $('#pbNewCode').disabled = !on;
    const qr = $('#pbQr');
    if (on && n.url !== lastUrl) {
      try { qr.innerHTML = qrSVG(n.url, { quiet: 2 }); qr.style.background = '#fff'; qr.style.padding = '0'; } catch { qr.innerHTML = ''; }
      lastUrl = n.url;
    } else if (!on && lastUrl !== null) { qr.innerHTML = ''; qr.style.background = ''; lastUrl = null; }
    const o = n.outside || {};
    $('#pbOutsideState').textContent = o.enabled
      ? `${o.mapped ? `router mapped · ${o.externalIp || 'external IP unknown'}:${n.lan.port}` : 'router not mapped'} · firewall ${o.firewall ? 'rule added' : 'rule missing'}${o.lastError ? ' · ' + o.lastError : ''}${n.pinRequired ? ' · PIN required' : ''}`
      : '';
    const devices = (n.sessions || []).filter((s) => s.kind === 'device');
    $('#pbDevices').innerHTML = devices.length ? devices.map((s) => `<div class="roster-row"><div><div class="pname" style="font-family:var(--mono);font-size:9px">${esc(s.name)}</div><div class="mono-sm" style="font-size:7px">${esc(s.ip || '')} · paired ${esc(relTime(s.at))} · seen ${esc(relTime(s.seen))}</div></div><button class="btn sm ghost" data-revoke="${esc(s.id)}">REVOKE</button></div>`).join('')
      : '<div class="mono-sm" style="font-size:7px">none</div>';
    const peerSessions = (n.sessions || []).filter((s) => s.kind === 'peer');
    const peers = [
      ...(n.peers || []).map((p) => `<div class="roster-row"><div><div class="pname" style="font-family:var(--mono);font-size:9px">${esc(p.name)}</div><div class="mono-sm" style="font-size:7px">${esc(p.host)}:${esc(p.port)} · paired · ${p.online ? 'online' : 'offline'}</div></div><span style="display:flex;gap:4px;align-items:center"><span class="pill ${p.online ? 'green' : ''}">${p.online ? 'ONLINE' : 'AWAY'}</span><button class="btn sm ghost" data-unpair="${esc(p.id)}">UNPAIR</button></span></div>`),
      ...(n.discovered || []).map((p) => `<div class="roster-row"><div><div class="pname" style="font-family:var(--mono);font-size:9px">${esc(p.name)}</div><div class="mono-sm" style="font-size:7px">${esc(p.host)}:${esc(p.port)} · found on this network</div></div><button class="btn sm cyan" data-pair="${esc(p.id)}" data-pair-name="${esc(p.name)}">PAIR</button></div>`),
      ...peerSessions.map((s) => `<div class="roster-row"><div><div class="pname" style="font-family:var(--mono);font-size:9px">${esc(s.name)}</div><div class="mono-sm" style="font-size:7px">uses this PC's engine · ${esc(s.ip || '')}</div></div><button class="btn sm ghost" data-revoke="${esc(s.id)}">REVOKE</button></div>`)
    ];
    $('#pbPeers').innerHTML = peers.length ? peers.join('') : `<div class="mono-sm" style="font-size:7px">${on ? 'no other Duet found yet · they appear when their bridge is on' : 'turn the bridge on to find other Duet installs'}</div>`;
    $$('[data-revoke]', el).forEach((b) => b.onclick = async () => { paintNet(await ctx.api.del(`/api/network/sessions/${encodeURIComponent(b.dataset.revoke)}`)); toast('access revoked', { title: 'PHONE BRIDGE' }); });
    $$('[data-unpair]', el).forEach((b) => b.onclick = async () => { paintNet(await ctx.api.del(`/api/peers/${encodeURIComponent(b.dataset.unpair)}`)); toast('peer unpaired', { title: 'NETWORK' }); });
    $$('[data-pair]', el).forEach((b) => b.onclick = () => pairPeer(b.dataset.pair, b.dataset.pairName));
  };
  const loadNet = async () => paintNet(await ctx.api.get('/api/network'));
  const stopNet = every(4000, loadNet);
  ctx.state.cleanup.push(stopNet);

  $('#pbOn').onchange = async (e) => {
    const on = e.target.checked;
    try {
      paintNet(await ctx.api.post('/api/network/lan', { enabled: on }));
      toast(on ? 'phone bridge on · scan the code from your phone' : 'phone bridge off', { title: 'PHONE BRIDGE' });
    } catch (err) { e.target.checked = !on; toast(err.message, { title: 'PHONE BRIDGE', err: true }); }
  };
  $('#pbNewCode').onclick = async () => { paintNet(await ctx.api.post('/api/network/code')); toast('new pair code · old code no longer works', { title: 'PHONE BRIDGE' }); };

  $('#pbOutside').onchange = (e) => {
    const want = e.target.checked;
    e.target.checked = !want; // only flips after the server confirms
    if (!want) {
      ctx.api.post('/api/network/outside', { enabled: false }).then((n) => { paintNet(n); toast('outside access off · router mapping removed', { title: 'PHONE BRIDGE' }); }).catch((err) => toast(err.message, { title: 'PHONE BRIDGE', err: true }));
      return;
    }
    modal(`
      <div class="kicker">// PHONE BRIDGE · OUTSIDE ACCESS</div>
      <h2 style="margin-top:4px">Open Duet to the internet?</h2>
      <p>Duet asks your router (UPnP) to forward its bridge port to this PC and adds a Windows firewall rule for it. Anyone on the internet can then reach the pair page.</p>
      <p>They still need the six-digit pair code — and the owner PIN, when you set one in Security. Five wrong codes lock an address out for 15 minutes; 30 in an hour rotate the code and pause pairing. A paired phone can do everything you can, including running agents.</p>
      <p class="mono-sm" style="font-size:8px">Adding the firewall rule needs administrator rights. If the router has UPnP off, forward the port by hand.</p>
      <div class="m-actions"><button class="btn ghost" data-close>Cancel</button><button class="btn magenta" id="pbConfirm">${icon('link', 12)} ALLOW OUTSIDE ACCESS</button></div>`, {
      onMount(card, close) {
        $('[data-close]', card).onclick = close;
        $('#pbConfirm', card).onclick = async () => {
          $('#pbConfirm', card).disabled = true;
          $('#pbConfirm', card).textContent = 'ASKING THE ROUTER…';
          try {
            const n = await ctx.api.post('/api/network/outside', { enabled: true });
            close();
            paintNet(n);
            const o = n.outside || {};
            toast(o.mapped ? `reachable at ${o.externalIp || 'your public IP'}:${n.lan.port}` : (o.lastError || 'outside access on, but the router did not map the port'), { title: 'PHONE BRIDGE', err: !o.mapped, ms: 7000 });
          } catch (err) { close(); toast(err.message, { title: 'PHONE BRIDGE', err: true }); }
        };
      }
    });
  };

  const pairPeer = (id, name) => modal(`
    <div class="kicker">// NETWORK · PAIR A DUET</div>
    <h2 style="margin-top:4px">Pair with ${esc(name)}</h2>
    <p>Type the pair code shown in Settings → Phone bridge on that PC. Its models then appear as a source for your lanes and crew, over DMX/1.</p>
    <div class="form-grid" style="margin-top:10px">
      <div class="field"><label>Their pair code</label><input class="input" id="ppCode" inputmode="numeric" maxlength="8" placeholder="000000" /></div>
      <div class="field"><label>Their owner PIN (if asked)</label><input class="input" id="ppPin" inputmode="numeric" type="password" maxlength="8" /></div>
    </div>
    <div class="m-actions"><button class="btn ghost" data-close>Cancel</button><button class="btn cyan" id="ppGo">${icon('link', 12)} PAIR</button></div>`, {
    onMount(card, close) {
      $('[data-close]', card).onclick = close;
      $('#ppCode', card).focus();
      $('#ppGo', card).onclick = async () => {
        try {
          const r = await ctx.api.post('/api/peers/pair', { id, code: $('#ppCode', card).value.trim(), pin: $('#ppPin', card).value.trim() || undefined });
          close();
          toast(`paired with ${r.peer.name}`, { title: 'NETWORK' });
          loadNet();
        } catch (err) { toast(err.message, { title: 'NETWORK', err: true }); }
      };
    }
  });
}
