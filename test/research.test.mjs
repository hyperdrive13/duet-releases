// Library and research (offline parts): `node test/research.test.mjs` (temporary data folder, no internet, no model).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.DUET_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-research-'));
const L = await import('../server/library.js');
const R = await import('../server/research.js');
const T = await import('../server/tools.js');
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log('ok ', name); } else { fail++; console.log('FAIL', name, extra); } };

// a million tokens (about 4 MB) with a few details hidden far apart
const topics = ['harbor schedules', 'orchard pruning', 'bridge inspections', 'choir rehearsals', 'kiln temperatures', 'ferry repairs', 'library catalogues', 'beekeeping notes'];
const para = (i) => `Entry ${i}. The report on ${topics[i % 8]} covers week ${i % 52} and mentions ${(i * 7919) % 9973} items, with no change to the plan of the team in sector ${i % 97}. Work goes on as agreed, and the next review follows in the usual way after the count is done.`;
const lines = Array.from({ length: 17000 }, (_, i) => para(i));
lines[31] = 'The vault code word chosen by Marguerite for the winter archive is PERIWINKLE-88.';
lines[8421] = 'During the flood the engineers agreed that the Halvorsen pump must never run above 41 bar.';
lines[16950] = 'The final delivery of the telescope mirror was moved to the second Tuesday of October.';
const big = lines.join('\n\n');
let t0 = performance.now();
const d = L.addDoc({ kind: 'paste', title: 'big log', conv: 'c1', text: big });
const wrote = performance.now() - t0;
ok(`a million tokens are stored (${(big.length / 3.8 / 1e6).toFixed(2)}M tokens, ${Math.round(wrote)} ms)`, big.length / 3.8 > 1e6 && d.parts > 1000);
for (const [q, want] of [['What was the code word Marguerite chose for the winter archive?', 'PERIWINKLE-88'], ['How high may the pressure of the Halvorsen pump be?', '41 bar'], ['When does the telescope mirror arrive?', 'second Tuesday of October']]) {
  t0 = performance.now(); const p = L.passages(q, { conv: 'c1', budget: 6000 }); const ms = performance.now() - t0;
  ok(`found word for word in ${ms.toFixed(0)} ms: ${want}`, p.text.includes(want) && ms < 1500);
}
ok('another conversation does not see it', L.searchLibrary('Marguerite winter archive', { conv: 'c2' }).length === 0);
ok('the same text is stored once', L.addDoc({ kind: 'paste', title: 'again', conv: 'c1', text: big }).known === true);
const r1 = L.readDoc(d.id, 0, 5);
ok('it can be read on in order', r1.text.startsWith('Entry 0.') && r1.next === 5 && L.readDoc(d.id, 5, 5).seq !== 0);
ok('nothing is lost when a text is cut in passages', (() => { const s = 'alpha beta. '.repeat(900) + 'OMEGA'; const p = L.split(s); return p[0].startsWith('alpha') && p.at(-1).endsWith('OMEGA') && p.every((x) => x.length <= 1400); })());
L.keepTurns('c3', [{ role: 'user', content: 'My project is called Bluefin and it ships in March.' }, { role: 'assistant', content: 'Noted: Bluefin ships in March.' }]);
ok('chat turns are kept word for word', L.searchLibrary('When does Bluefin ship?', { conv: 'c3' })[0]?.text.includes('March'));
ok('a text can be removed', L.removeDoc(d.id) && L.searchLibrary('Marguerite winter archive', { conv: 'c1' }).length === 0);

const html = `<div class="result"><h2><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fa&amp;rut=1">Example &amp; Co</a></h2><a class="result__snippet" href="x">The <b>first</b> snippet &#x27;text&#x27;</a></div>
<div class="result"><h2><a class="result__a" href="https://duckduckgo.com/y.js?ad=1">An advert</a></h2></div><div><a class="result__a" href="https://two.net/b">Second</a><a class="result__snippet">Other text</a></div>`;
const p = R.parseResults(html);
ok('search results carry their link and snippet, adverts are dropped', p.length === 2 && p[0].url === 'https://example.org/a' && p[0].title === 'Example & Co' && p[0].snippet === "The first snippet 'text'" && p[1].snippet === 'Other text', JSON.stringify(p));
const page = R.readable('<html><head><title>T &amp; U</title><meta property="article:published_time" content="2026-05-04T10:00"><script>var x="<p>no</p>"</script></head><body><nav>Menu Home</nav><main><h1>Head</h1><p>' + 'Real words here. '.repeat(50) + '</p><table><tr><td>A</td><td>1</td></tr></table></main><footer>foot</footer></body></html>');
ok('a page becomes its text, title and date', page.title === 'T & U' && page.date === '2026-05-04' && page.text.includes('Real words') && page.text.includes('A | 1') && !/Menu|foot|var x/.test(page.text), JSON.stringify(page).slice(0, 200));
ok('home network addresses are recognised', ['127.0.0.1', '10.1.2.3', '192.168.1.9', '172.20.0.1', '169.254.1.1', '100.100.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:192.168.0.1'].every(R.isPrivate) && !['8.8.8.8', '172.40.0.1', '2606:4700::1'].some(R.isPrivate));
let blocked = 0; for (const u of ['http://127.0.0.1:4173/api/mind', 'http://localhost:8091/health', 'file:///C:/x']) try { await R.openPage(u); } catch { blocked++; }
ok('research never opens this PC', blocked === 3);
const picks = R.pickPages([[{ url: 'https://a.com/1' }, { url: 'https://a.com/2' }, { url: 'https://a.com/3' }, { url: 'https://b.com/1' }], [{ url: 'https://b.com/1#x' }, { url: 'https://c.com/1' }]], 8).map((x) => x.url);
ok('agreeing searches first, two pages a site at most', picks[0] === 'https://b.com/1' && picks.filter((u) => u.includes('a.com')).length === 2, picks.join());
ok('citations of sources that do not exist are found', R.badCitations('x [1] y [7]', [{ n: 1 }, { n: 2 }]).join() === '7');
ok('the agent has the tools', ['research', 'library_search', 'library_read', 'library_add'].every((n) => T.TOOL_NAMES.includes(n)));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
