/* The registry and sparring inside Settings → Partner links (server: registry.js, spar.js). Everything a partner wrote
   goes through esc(); the yes to an item is only offered next to its content and the reasons of every check. */
import { $, $$, esc, icon, toast, modal, relTime, every } from '../lib.js';

const small = (t) => `<div class="mono-sm" style="font-size:7px">${t}</div>`;
const head = (t) => `<div class="mono-sm" style="color:var(--pink);margin-top:10px">// ${t}</div>`;
const PILL = { active: 'green', checked: 'yellow', draft: 'cyan', retired: '', rejected: 'magenta' };
const WORD = { active: 'IN USE', checked: 'WAITS FOR YOU', draft: 'CHECKING', retired: 'RETIRED', rejected: 'TURNED DOWN' };
const GATE = { static: 'check by code', tests: 'its own tests', review: 'review by the model', owner: 'your answer' };
const SAYS = { pass: 'passed', unknown: 'not sure', fail: 'failed' };
const err = (title) => (e) => toast(e.message, { title, err: true });

export const registryHtml = `
  ${head('REGISTRY · ARTIFACTS, SKILLS AND TOOLS WITH VERSIONS')}
  <div class="muted" style="font-size:11.5px;margin-top:4px">What your partner sends is checked by code, tested in a closed box, read by your model and then waits for your yes. Skills and tools of yours leave this PC only when you share them here.</div>
  <div class="grid-2" style="margin-top:6px">
    <label class="check"><input type="checkbox" data-rgshare="skill" /><span><b>Share my skills</b><small>and faults found in theirs</small></span></label>
    <label class="check"><input type="checkbox" data-rgshare="tool" /><span><b>Share my tools</b><small>and faults found in theirs</small></span></label>
    <label class="check"><input type="checkbox" data-rgshare="artifact" /><span><b>Share artifact versions</b><small>for partners you share artifacts with</small></span></label>
    <label class="check"><input type="checkbox" id="rgTake" /><span><b>Take from partners</b><small id="rgKey">key</small></span></label>
  </div>
  ${head('WAITING FOR YOU')}<div id="rgWait" style="margin-top:4px"></div>
  ${head('ITEMS AND VERSIONS')}<div id="rgItems" style="margin-top:4px;max-height:260px;overflow:auto"></div>
  ${head('SPARRING WITH THE PARTNER\'S AGENT')}
  <label class="check" style="margin-top:4px"><input type="checkbox" id="spOn" /><span><b>Sparring on</b><small id="spInfo">both sides must turn it on</small></span></label>
  <div style="display:flex;gap:6px;margin-top:6px;flex-wrap:wrap"><select class="input" id="spLink" style="flex:0 1 130px"></select><input class="input" id="spQ" maxlength="600" placeholder="one question for both agents" style="flex:1 1 200px" />
    <button class="btn sm cyan" id="spGo">START</button><button class="btn sm ghost" id="spStop">STOP</button></div>
  <div id="spList" style="margin-top:6px"></div>`;

const gates = (v) => Object.entries(v.gates).filter(([k]) => GATE[k]).map(([k, g]) => `${GATE[k]}: ${SAYS[g.result] || esc(g.result)}${g.total ? ` (${Number(g.passed)}/${Number(g.total)})` : ''}`).join(' · ');
const reasons = (v) => Object.entries(v.gates).filter(([k, g]) => GATE[k] && g.reasons?.length).map(([k, g]) => `<div class="mono-sm" style="font-size:8px;color:var(--yellow)">${GATE[k]}: ${g.reasons.map(esc).join('; ')}</div>`).join('');
const pill = (s) => `<span class="pill ${PILL[s] || ''}">${WORD[s] || esc(s)}</span>`;

export function mountRegistry(ctx, el) {
  const act = async (vid, what, why) => { try { await ctx.api.post(`/api/registry/${vid}`, { do: what, why }); load(); return true; } catch (e) { err('REGISTRY')(e); return false; } };
  const read = async (vid) => {
    let v; try { v = await ctx.api.get(`/api/registry/${vid}`); } catch (e) { return err('REGISTRY')(e); }
    const can = [v.state === 'checked' && ['approve', 'APPROVE', 'cyan'], ['checked', 'draft'].includes(v.state) && v.by !== 'this Duet' && ['reject', 'TURN DOWN', 'ghost'], v.state === 'checked' && v.by === 'this Duet' && ['reject', 'TURN DOWN', 'ghost'],
      v.state === 'active' && ['retire', 'RETIRE', 'ghost'], v.state === 'retired' && ['activate', 'USE THIS VERSION', 'cyan'], v.state === 'rejected' && v.by !== 'this Duet' && ['again', 'CHECK AGAIN', 'ghost'], v.state === 'draft' && !v.wanted && ['want', 'FETCH AND CHECK', 'cyan']].filter(Boolean);
    modal(`<div class="kicker">// REGISTRY · ${esc(v.kind.toUpperCase())}</div><h2 style="margin-top:4px">${esc(v.name)} v${v.n}</h2>
      ${small(`by ${esc(v.agent)} on ${esc(v.by)} · ${esc(relTime(v.created))} · ${v.size} bytes · sha256 ${esc(v.sha.slice(0, 16))} · ${WORD[v.state] || ''}`)}
      ${v.description ? `<p style="margin:6px 0">${esc(v.description)}</p>` : ''}${v.change ? `<p style="margin:6px 0"><b>Changed:</b> ${esc(v.change)}${v.why ? ` <b>Because:</b> ${esc(v.why)}` : ''}</p>` : ''}
      ${small(gates(v) || 'not checked yet')}${reasons(v)}
      <pre class="mono-sm" style="font-size:10px;text-transform:none;letter-spacing:0;color:var(--ink);white-space:pre-wrap;word-break:break-word;max-height:38vh;overflow:auto;margin-top:8px">${v.here ? esc(v.text || '(not text: open it in the Artifacts gallery after your yes)') : 'the content has not been fetched'}</pre>${v.long ? small('only the first 200,000 characters are shown') : ''}
      <div class="m-actions"><button class="btn ghost" data-close>Close</button>${can.map(([k, t, c]) => `<button class="btn ${c}" data-do="${k}">${t}</button>`).join('')}</div>`, {
      onMount(card, close) { $('[data-close]', card).onclick = close; $$('[data-do]', card).forEach((b) => b.onclick = async () => { b.disabled = true; if (await act(v.vid, b.dataset.do)) { close(); toast(b.dataset.do === 'approve' ? `${v.name} v${v.n} is in use` : 'done', { title: 'REGISTRY' }); } else b.disabled = false; }); }
    });
  };
  const row = (v, more = '') => `<div class="roster-row"><div style="flex:1;min-width:0"><div class="pname" style="font-family:var(--mono);font-size:9px">${esc(v.kind)} · ${esc(v.name)} v${v.n}</div>${small(`from ${esc(v.by)} · ${gates(v)}`)}${more}</div>${pill(v.state)}<button class="btn sm ghost" data-rgread="${esc(v.vid)}">READ</button></div>`;
  const opened = new Set();
  const paint = (s) => {
    const w = $('#rgWait', el); if (!w) return;
    $$('[data-rgshare]', el).forEach((c) => { c.checked = s.share[c.dataset.rgshare]; }); $('#rgTake', el).checked = s.take; $('#rgKey', el).textContent = `your key ${s.key}`;
    w.innerHTML = (s.waiting.map((v) => row(v, reasons(v))).join('') || small('nothing')) + (s.checking.length ? small(`${s.checking.length} being checked${s.reviewer ? '' : ' · the review waits until a model is loaded'}`) : '');
    $('#rgItems', el).innerHTML = s.items.map((i) => {
      const top = i.versions.find((v) => v.state === 'active') || i.versions[0];
      return `<details data-item="${esc(i.item)}" ${opened.has(i.item) ? 'open' : ''}><summary style="cursor:pointer;font-family:var(--mono);font-size:9px;padding:3px 0">${esc(i.kind)} · ${esc(i.name)} · v${top.n} from ${esc(top.by)} ${pill(top.state)}</summary>
        ${i.versions.map((v) => { const p = i.versions.find((x) => x.vid === v.parent); return row(v, small(`${v.change ? esc(v.change) : v.n === 1 ? 'first version' : 'changed'}${p ? ` · made from v${p.n} of ${esc(p.by)}` : v.parent ? ' · its parent is not here' : ''}`)); }).join('')}
        ${i.findings.map((f) => small(`fault reported by ${esc(f.by)}: ${esc(f.wrong)}${f.screen === 'pass' ? '' : ' (hidden from agents: did not pass the check)'}`)).join('')}</details>`;
    }).join('') || small('nothing yet: your skills and artifacts appear here by themselves');
    $$('details[data-item]', el).forEach((d) => d.ontoggle = () => (d.open ? opened.add(d.dataset.item) : opened.delete(d.dataset.item)));
    $$('[data-rgread]', el).forEach((b) => b.onclick = () => read(b.dataset.rgread));
  };
  const paintSpar = (s, links) => {
    if (!$('#spOn', el)) return;
    $('#spOn', el).checked = s.on; $('#spInfo', el).textContent = `both sides must turn it on · ${s.turns} turns, ${s.seconds} s · ${s.used} of ${s.daily} today${s.ready ? '' : ' · no model loaded'}`;
    const sel = $('#spLink', el), was = sel.value; sel.innerHTML = links.filter((l) => l.reachable).map((l) => `<option value="${esc(l.id)}">${esc(l.name)}</option>`).join('') || '<option value="">no partner</option>'; if (was) sel.value = was;
    $('#spList', el).innerHTML = s.sessions.slice(0, 5).map((x) => `<div class="roster-row"><div style="flex:1;min-width:0"><div class="pname" style="font-family:var(--mono);font-size:9px">${esc(x.question)}</div>
      ${small(`with ${esc(x.with)} · ${esc(relTime(x.at))} · ${x.turns.length} turns · ${x.state === 'running' ? 'running' : esc(x.end)}`)}${x.agreed ? `<div style="font-size:11px">Agreed: ${esc(x.agreed)}${x.lesson ? ' <small>(waits as a lesson to be tried)</small>' : ''}</div>` : x.open.map((o) => `<div style="font-size:11px">${o.me ? 'Yours' : 'Theirs'}: ${esc(o.claim)}</div>`).join('')}
      ${x.now ? small(esc(x.now.slice(-160))) : ''}</div><span class="pill ${x.state === 'running' ? 'cyan' : x.agreed ? 'green' : 'yellow'}">${x.state === 'running' ? 'RUNNING' : x.agreed ? 'AGREED' : 'OPEN'}</span></div>`).join('') || small('no exchanges yet');
  };
  const load = async () => { try { const [r, s, l] = await Promise.all([ctx.api.get('/api/registry'), ctx.api.get('/api/spar'), ctx.api.get('/api/links')]); paint(r); paintSpar(s, l.links); } catch { /* busy */ } };
  $$('[data-rgshare]', el).forEach((c) => c.onchange = () => ctx.api.post('/api/registry/settings', { share: { [c.dataset.rgshare]: c.checked } }).then(load).catch((e) => { c.checked = !c.checked; err('REGISTRY')(e); }));
  $('#rgTake', el).onchange = (e) => ctx.api.post('/api/registry/settings', { take: e.target.checked }).then(load).catch(err('REGISTRY'));
  $('#spOn', el).onchange = (e) => ctx.api.post('/api/spar/settings', { on: e.target.checked }).then(load).catch(err('SPARRING'));
  $('#spGo', el).onclick = () => ctx.api.post('/api/spar/start', { link: $('#spLink', el).value, question: $('#spQ', el).value }).then(() => { $('#spQ', el).value = ''; load(); }).catch(err('SPARRING'));
  $('#spStop', el).onclick = () => ctx.api.post('/api/spar/stop', {}).then(load).catch(err('SPARRING'));
  load();
  ctx.state.cleanup.push(every(8000, load));
}
