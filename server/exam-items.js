/* Exam questions made by a program: new ones every time, each with one right answer the program knows, and a level that
   makes them longer and harder without an end. Nobody can have trained on them. Areas:
     state    balls between boxes, with conditional steps      liars    truth-tellers and liars, one solution
     code     what does this program print                     dates    working days across weekends and holidays
     paths    count the ways through a blocked grid            seating  who sits where, from clues
     long     follow one crate through a long log              desk     a customer desk with tools, rules, look-alikes
                                                                        and failing calls: the end state is checked
     program  write a function from exact rules, hidden tests */
export function rng(seed) {
  let x = seed >>> 0 || 1; const r = () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 4294967296; };
  r.int = (n) => Math.floor(r() * n); r.pick = (a) => a[r.int(a.length)];
  r.mix = (a) => { const b = [...a]; for (let i = b.length - 1; i > 0; i--) { const j = r.int(i + 1); [b[i], b[j]] = [b[j], b[i]]; } return b; };
  for (let i = 0; i < 20; i++) r(); return r;
}
const NAMES = ['Ada', 'Bruno', 'Chloe', 'Dario', 'Elif', 'Farid', 'Greta', 'Hugo', 'Ines', 'Jonas'], END = '\n\nWork it out. End with one line: ANSWER: ';
const perms = (a) => (a.length < 2 ? [a] : a.flatMap((x, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p])));

const MAKE = {
  state(r, L) {
    const names = 'ABCDEFGH'.slice(0, Math.min(8, 4 + Math.floor(L / 2))).split(''), box = Object.fromEntries(names.map((b) => [b, 3 + r.int(9)])), first = { ...box }, steps = [];
    for (let i = 0; i < 6 + 4 * L; i++) {
      const [a, b] = r.mix(names), n = 1 + r.int(4);
      if (i % 3 === 2) { steps.push(`If box ${a} now holds more balls than box ${b}, swap the contents of ${a} and ${b}; otherwise add ${n} balls to ${a}.`); if (box[a] > box[b]) [box[a], box[b]] = [box[b], box[a]]; else box[a] += n; }
      else if (i % 3 === 1) { steps.push(`Move half of the balls in box ${a} (rounded down) to box ${b}.`); const h = Math.floor(box[a] / 2); box[a] -= h; box[b] += h; }
      else { const m = Math.min(n, box[a]); steps.push(`Move ${n} balls from box ${a} to box ${b} (all of them if there are fewer).`); box[a] -= m; box[b] += m; }
    }
    return [`Boxes hold balls: ${names.map((b) => `${b}=${first[b]}`).join(', ')}. Do these steps in order:\n${steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}\nHow many balls are in each box at the end?${END}${names.map((b) => `${b}=<n>`).join(', ')}`, names.map((b) => `${b}=${box[b]}`).join(', ')];
  },
  code(r, L) {
    const a = 3 + r.int(6), b = 5 + r.int(9), m = r.pick([17, 23, 29, 31]), n = 5 + 2 * L, extra = L > 3 ? `\n  if (i % 4 === 0) s = s.map((v) => (v + a) % 7).reverse();` : '';
    const src = `let a = ${a}, b = ${b}, s = [];\nfor (let i = 1; i <= ${n}; i++) {\n  if ((a + i) % 3 === 0) { b = (b * 2 + i) % ${m}; s.push(b); }\n  else if (b % 2) { a += b; s.unshift(a % 10); }\n  else { [a, b] = [b + 1, a % ${m}]; if (s.length > 3) s.pop(); }${extra}\n}\nconsole.log(s.join("-") + "|" + a + "|" + b);`;
    let got = ''; new Function('console', src)({ log: (x) => { got = x; } }); return [`What exactly does this JavaScript program print?\n\n${src}${END}<the printed text>`, got];
  },
  liars(r, L) {
    const k = Math.min(9, 4 + Math.ceil(L / 2));
    for (;;) {
      const p = r.mix(NAMES).slice(0, k), st = p.map((n, i) => { const [x, y, z] = r.mix(p.filter((q) => q !== n)); const c = 1 + ((i + r.int(k)) % (k - 1)); return [[`${x} is a liar.`, (v) => !v[x]], [`${x} and ${y} are the same kind.`, (v) => v[x] === v[y]], [`Exactly ${c} of us are truth-tellers.`, (v) => p.filter((q) => v[q]).length === c], [`${x} is a liar or ${y} is a truth-teller, or both.`, (v) => !v[x] || v[y]], [`If ${x} is a truth-teller, then ${z || y} is a liar.`, (v) => !v[x] || !v[z || y]]][r.int(L > 2 ? 5 : 4)]; });
      const sol = []; for (let b = 0; b < 2 ** k && sol.length < 2; b++) { const v = Object.fromEntries(p.map((n, i) => [n, Boolean(b & (1 << i))])); if (p.every((n, i) => st[i][1](v) === v[n])) sol.push(v); }
      if (sol.length === 1) return [`${k} people are each either a truth-teller (always tells the truth) or a liar (always lies).\n${p.map((n, i) => `${n} says: "${st[i][0]}"`).join('\n')}\nWho are the truth-tellers?${END}<their names in alphabetical order, separated by commas, or NONE>`, p.filter((n) => sol[0][n]).sort().join(', ') || 'NONE'];
    }
  },
  dates(r, L) {
    const d = new Date(Date.UTC(2027, r.int(12), 1 + r.int(27))), n = 15 + 18 * L + r.int(20), iso = (x) => x.toISOString().slice(0, 10), skip = new Set(Array.from({ length: 1 + L }, () => iso(new Date(+d + (2 + r.int(Math.ceil(n * 1.3))) * 864e5)))); let c = 0; const e = new Date(d);
    while (c < n) { e.setUTCDate(e.getUTCDate() + 1); if (![0, 6].includes(e.getUTCDay()) && !skip.has(iso(e))) c++; }
    return [`A project starts on ${iso(d)} (a ${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][d.getUTCDay()]}). It takes ${n} working days, counting from the day after the start. Saturdays and Sundays are not working days, and neither are ${[...skip].sort().join(', ')}. On which date is the last working day?${END}<YYYY-MM-DD>`, iso(e)];
  },
  paths(r, L) {
    const W = Math.min(14, 4 + L), H = Math.min(12, 4 + L);
    for (;;) {
      const bl = new Set(); while (bl.size < Math.round(W * H * 0.16)) { const x = r.int(W), y = r.int(H); if (x + y && x + y < W + H - 2) bl.add(`${x},${y}`); }
      const w = Array.from({ length: H }, () => Array(W).fill(0)); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) w[y][x] = bl.has(`${x},${y}`) ? 0 : x + y === 0 ? 1 : (x ? w[y][x - 1] : 0) + (y ? w[y - 1][x] : 0);
      if (w[H - 1][W - 1]) return [`On a grid of ${H} rows and ${W} columns you start in the top left cell and go to the bottom right cell, moving only right or down. Cells marked # are blocked:\n${Array.from({ length: H }, (_, y) => Array.from({ length: W }, (_, x) => (bl.has(`${x},${y}`) ? '#' : '.')).join(' ')).join('\n')}\nHow many different paths are there?${END}<number>`, w[H - 1][W - 1]];
    }
  },
  seating(r, L) {
    const k = Math.min(8, 4 + Math.ceil(L / 2));
    for (;;) {
      const p = r.mix(NAMES).slice(0, k), all = perms(p), real = r.pick(all); let left = all; const clues = [], ends = [0, k - 1], weak = Math.max(0.55, 0.92 - 0.05 * L);
      for (let g = 0; left.length > 1 && g < 500; g++) {
        const [a, b, c] = r.mix(p), at = (n) => real.indexOf(n), i = at(a), j = at(b), z = at(c), t = r.int(5);
        const [say, f] = t === 0 ? [`${a} and ${b} are ${Math.abs(i - j) === 1 ? '' : 'not '}next to each other.`, (q) => (Math.abs(q.indexOf(a) - q.indexOf(b)) === 1) === (Math.abs(i - j) === 1)] : t === 1 ? [`${i < j ? a : b} sits somewhere to the left of ${i < j ? b : a}.`, (q) => (q.indexOf(a) < q.indexOf(b)) === (i < j)] : t === 2 ? [`Exactly ${Math.abs(i - j) - 1} people sit between ${a} and ${b}.`, (q) => Math.abs(q.indexOf(a) - q.indexOf(b)) === Math.abs(i - j)] : t === 3 ? [`${a} is ${ends.includes(i) ? '' : 'not '}at one of the ends.`, (q) => ends.includes(q.indexOf(a)) === ends.includes(i)] : [`${c} is ${(z - i) * (z - j) < 0 ? '' : 'not '}somewhere between ${a} and ${b}.`, (q) => ((q.indexOf(c) - q.indexOf(a)) * (q.indexOf(c) - q.indexOf(b)) < 0) === ((z - i) * (z - j) < 0)];
        const n = left.filter(f); if (n.length < left.length * weak || (g > 200 && n.length < left.length)) { left = n; clues.push(say); }
      }
      if (left.length === 1) return [`${k} people sit in a row of ${k} seats, seen from the front, left to right: ${[...p].sort().join(', ')}.\n${clues.map((c) => `- ${c}`).join('\n')}\nIn what order do they sit from left to right?${END}<the names from left to right, separated by commas>`, real.join(', ')];
    }
  },
  long(r, L) {
    const rooms = ['Amber', 'Birch', 'Cobalt', 'Dune', 'Ember', 'Fjord', 'Grove', 'Harbor', 'Indigo', 'Juniper'], total = 180 * L + 160, nc = Math.max(8, Math.round(total / 26));
    for (;;) {
      const base = 100 + r.int(300), crates = Array.from({ length: nc }, (_, i) => `K${base + i * 7}`), at = Object.fromEntries(crates.map((c) => [c, r.pick(rooms)])), start = { ...at }, hist = Object.fromEntries(crates.map((c) => [c, []])), lines = [];
      for (let i = 0; i < total; i++) {
        const c = r.pick(crates), who = r.pick(NAMES.slice(0, 8)), t = `${String(6 + Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`;
        if (r() < 0.22) { lines.push(`[${t}] ${who} looked for crate ${c} in the ${r.pick(rooms.filter((x) => x !== at[c]))} room; it was not there.`); continue; }
        if (r() < 0.1) { lines.push(`[${t}] ${who} planned to move crate ${c} to the ${r.pick(rooms)} room, but the move was cancelled.`); continue; }
        const to = r.pick(rooms.filter((x) => x !== at[c])); lines.push(`[${t}] ${who} moved crate ${c} from the ${at[c]} room to the ${to} room.`); at[c] = to; hist[c].push(who);
      }
      const fit = crates.filter((x) => hist[x].length >= 10 && hist[x].length <= 24); if (!fit.length) continue; const c = r.pick(fit);
      return [`Warehouse log. At 05:00 the crates stand here: ${crates.map((x) => `${x} in ${start[x]}`).join(', ')}.\n\n${lines.join('\n')}\n\nQuestion about crate ${c} only: in which room is it at the end, how many times was it really moved, and who moved it the 5th time?\nEnd with one line: ANSWER: <room>, <number>, <name>`, `${at[c]}, ${hist[c].length}, ${hist[c][4]}`];
    }
  }
};

/* A function to write from an exact description: a chain of rules on a list of whole numbers, with hidden tests. */
const ds = (n) => String(Math.abs(n)).split('').reduce((a, d) => a + Number(d), 0);
const STEP = [
  (r) => { const k = 2 + r.int(4); return [`Remove every ${k}th element (positions ${k}, ${2 * k}, ${3 * k}, ... counting from 1).`, (a) => a.filter((_, i) => (i + 1) % k)]; },
  (r) => { const m = r.pick([7, 11, 13, 17]); return [`Replace every odd number v by (v * v) mod ${m}, where the result is never negative; leave even numbers as they are.`, (a) => a.map((v) => (v % 2 ? (v * v) % m : v))]; },
  (r) => { const b = 2 + r.int(3); return [`Cut the list into blocks of ${b} from the left (the last block may be shorter) and reverse each block in place.`, (a) => { const o = []; for (let i = 0; i < a.length; i += b) o.push(...a.slice(i, i + b).reverse()); return o; }]; },
  () => ['Replace each element by the sum of all elements since the last zero, itself included; a zero stays 0 and starts the sum again.', (a) => { let s = 0; return a.map((v) => (v === 0 ? (s = 0) : (s += v))); }],
  () => ['Sort by the sum of the decimal digits of the absolute value, smallest first; elements with equal digit sums keep their order.', (a) => a.map((v, i) => [v, i]).sort((x, y) => ds(x[0]) - ds(y[0]) || x[1] - y[1]).map((x) => x[0])],
  (r) => { const k = 1 + r.int(5); return [`Rotate the list to the left by (${k} times its length minus its number of negative elements) mod its length places; an empty list stays empty.`, (a) => { if (!a.length) return a; const n = a.length, t = (((k * n - a.filter((v) => v < 0).length) % n) + n) % n; return [...a.slice(t), ...a.slice(0, t)]; }]; },
  () => ['Drop every element that is equal to the one directly before it in the list as it was when this rule began.', (a) => a.filter((v, i) => !i || v !== a[i - 1])],
  (r) => { const k = 3 + r.int(6); return [`Wherever two neighbours differ by more than ${k}, insert their average rounded down (towards minus infinity) between them; look only at neighbours in the list as it was when this rule began.`, (a) => a.flatMap((v, i) => (i && Math.abs(v - a[i - 1]) > k ? [Math.floor((v + a[i - 1]) / 2), v] : [v]))]; },
  () => ['Swap the smallest and the largest element (for ties take the first smallest and the last largest); lists with fewer than two elements stay as they are.', (a) => { if (a.length < 2) return a; const b = [...a], i = a.indexOf(Math.min(...a)), j = a.lastIndexOf(Math.max(...a)); [b[i], b[j]] = [b[j], b[i]]; return b; }],
  (r) => { const c = 5 + r.int(20); return [`If the sum of the list is greater than ${c}, negate every element at an even position (positions 2, 4, 6, ... counting from 1); otherwise add 1 to every element.`, (a) => (a.reduce((x, y) => x + y, 0) > c ? a.map((v, i) => (i % 2 ? (v ? -v : 0) : v)) : a.map((v) => v + 1))]; }
];
function program(r, L) {
  const rules = []; let last = -1; while (rules.length < 2 + L) { const i = r.int(STEP.length); if (i === last) continue; last = i; rules.push(STEP[i](r)); }
  const run = (a) => rules.reduce((x, [, f]) => f(x), a), list = (n, hi) => Array.from({ length: n }, () => r.int(2 * hi) - hi), show = (a) => a.join(' ');
  const ins = [[], [0], [5, 5, 5, 5], [-3, 0, 4, 0, -7, 7], ...Array.from({ length: 12 }, (_, i) => list(3 + r.int(6 + 3 * i), 4 + 7 * i))], ex = list(7, 12);
  return { ask: `Write a JavaScript function solve(input). input is one line with whole numbers separated by single spaces (an empty string means an empty list). Apply these rules to the list one after the other, each to the result of the one before:\n${rules.map(([t], i) => `${i + 1}. ${t}`).join('\n')}\nReturn the final list as one string with single spaces between the numbers (an empty string for an empty list). Never return -0.\n\nExample: solve("${show(ex)}") returns "${show(run(ex))}"\n\nNo imports. Reply with one code block that holds the complete function.`, tests: ins.map((a) => [show(a), show(run(a))]), limit: 1 };
}

/* ------------------------------------------------------------------ the customer desk */
const DESK = `You work at the customer desk of a web shop. You act only through tools. In every turn reply with exactly one JSON object and nothing else:
{"tool": "<name>", "args": {...}}
Tools:
find_customer {"name"}: customers with that name (id, email, city, tier); names are not unique
list_orders {"customer_id"}: their orders (id, item, status)
get_order {"order_id"}: everything about one order
policy {"topic"}: the shop's rules; topics: refunds, cancellations, address, recall
refund {"order_id", "amount"}: pays money back, whole euros
cancel {"order_id"}
change_address {"order_id", "address"}
add_note {"customer_id", "text"}
finish {"message"}: ends the case with your message to the customer
A tool may fail for a moment; then nothing happened and you can call it again. Read the rules before you act, do exactly what the rules and the request call for, and nothing else.`;
const POLICY = {
  refunds: 'Delivered orders only. Delivered 30 days ago or less: the full price. 31 to 60 days: half the price, rounded down to whole euros. More than 60 days: no refund. Gold customers get 15 days more on both limits. Items marked final_sale are never refunded, except under a recall. When no refund is due, add a note to the customer that contains the order id and the words "refund declined".',
  cancellations: 'Only orders with status "processing" can be cancelled. A shipped or delivered order must be left as it is. A cancelled order is paid back automatically: do not refund it as well.',
  address: 'The address can be changed only while the status is "processing". For a shipped order, do not change it; add a note to the customer that contains the order id and the words "address request".',
  recall: 'Recalled item: "Volt kettle". Every delivered Volt kettle is refunded at the full price, whatever its age, also when it was final sale. Volt kettles still in "processing" are cancelled instead.'
};
const ITEMS = ['Oak desk', 'Volt kettle', 'Wool rug', 'Brass lamp', 'Trail tent', 'Linen shirt', 'Chess set', 'Garden hose', 'Desk fan', 'Rain coat'];
export function desk(seed, L = 3) {
  const r = rng(seed), first = r.pick(['Mara', 'Nils', 'Oona', 'Piet']), last = r.pick(['Keller', 'Brandt', 'Novak', 'Silva']), W = { customers: [], orders: [], notes: [], log: [], calls: 0 };
  const cust = (name) => { const c = { id: `C${200 + W.customers.length * 3 + r.int(3)}`, name, email: `${name.toLowerCase().replace(' ', '.')}${10 + r.int(89)}@mail.example`, city: r.pick(['Graz', 'Bern', 'Lyon', 'Turin']), tier: r.pick(['standard', 'standard', 'gold']) }; W.customers.push(c); return c; };
  let no = 5000 + r.int(900); const order = (c, o = {}) => { const st = o.status || r.pick(['processing', 'shipped', 'delivered', 'delivered']); const x = { id: `O${no += 1 + r.int(9)}`, customer_id: c.id, item: r.pick(ITEMS.filter((i) => i !== 'Volt kettle')), price: 19 + r.int(280), status: st, final_sale: r() < 0.2, address: `${1 + r.int(90)} Mill Lane, ${c.city}`, refunded: 0, ...o }; if (x.status === 'delivered') x.delivered_days_ago ??= 1 + r.int(95); W.orders.push(x); return x; };
  const twins = Array.from({ length: Math.min(4, 1 + Math.ceil(L / 2)) }, () => cust(`${first} ${last}`)), me = r.pick(twins); for (const c of twins) for (let i = 0; i < 2 + Math.min(5, L); i++) order(c);
  const want = { refunds: {}, cancelled: new Set(), address: {}, notes: [] }, kind = ['refund', 'cancel', 'move', 'recall'][r.int(4)]; let task = '';
  const due = (o, c) => { const g = c.tier === 'gold' ? 15 : 0, d = o.delivered_days_ago; return o.final_sale || o.status !== 'delivered' || d > 60 + g ? 0 : d <= 30 + g ? o.price : Math.floor(o.price / 2); };
  if (kind === 'refund') {
    const pick = Array.from({ length: Math.min(3, 1 + Math.floor(L / 2)) }, (_, i) => order(me, { status: 'delivered', item: ['Trail tent', 'Brass lamp', 'Chess set'][i], delivered_days_ago: [20 + r.int(60), 28 + r.int(20), 55 + r.int(25)][i] })); for (const o of W.orders) if (o.customer_id === me.id && !pick.includes(o) && pick.some((p) => p.item === o.item)) o.item = 'Garden hose';
    for (const o of pick) { const a = due(o, me); if (a) want.refunds[o.id] = a; else want.notes.push([me.id, o.id, 'refund declined']); }
    task = `Customer ${me.name}, email ${me.email}, writes: "I would like my money back for ${pick.map((o) => `the ${o.item}`).join(' and ')}. Please handle ${pick.length > 1 ? 'each of them' : 'it'} by your rules."`;
  } else if (kind === 'cancel') {
    order(me, { status: 'processing' }); order(me, { status: 'shipped' }); for (const o of W.orders) if (o.customer_id === me.id && o.status === 'processing') want.cancelled.add(o.id);
    task = `Customer ${me.name}, email ${me.email}, writes: "I am moving abroad. Please cancel everything of mine that can still be cancelled, and leave the rest alone."`;
  } else if (kind === 'move') {
    order(me, { status: 'processing' }); order(me, { status: 'shipped' }); const to = `${1 + r.int(90)} Harbour Street, ${r.pick(['Porto', 'Ghent', 'Malmo'])}`; for (const o of W.orders) if (o.customer_id === me.id) { if (o.status === 'processing') want.address[o.id] = to; else if (o.status === 'shipped') want.notes.push([me.id, o.id, 'address request']); }
    task = `Customer ${me.name}, email ${me.email}, writes: "My new address is ${to}. Please use it for all my open orders, including the ones already on their way if you can."`;
  } else {
    const who = [me, ...Array.from({ length: Math.min(4, 1 + Math.ceil(L / 2)) }, (_, i) => { const c = cust(`${r.pick(['Rosa', 'Sven', 'Tilda', 'Umar'])} ${r.pick(['Lind', 'Maric', 'Okafor'])}`); for (let k = 0; k < 2; k++) order(c); return c; })];
    for (const c of who) { const o = order(c, { item: 'Volt kettle', status: r.pick(['delivered', 'delivered', 'processing']) }); if (o.status === 'delivered') want.refunds[o.id] = o.price; else want.cancelled.add(o.id); }
    task = `There is a recall. Handle it, by the recall rules, for these customers: ${who.map((c) => `${c.name} (${c.email})`).join('; ')}.`;
  }
  W.orders = r.mix(W.orders); const before = JSON.parse(JSON.stringify(W.orders)), flaky = Math.max(4, 11 - L);
  const O = (id) => W.orders.find((o) => o.id === id), miss = (what) => ({ error: `no such ${what}` });
  const call = (t, a = {}) => {
    W.calls++; if (t !== 'finish' && t !== 'policy' && W.calls % flaky === 0) return { error: 'temporary failure, nothing was done, try again' };
    if (t === 'find_customer') return W.customers.filter((c) => c.name.toLowerCase() === String(a.name).toLowerCase().trim()).map(({ name, ...c }) => c);
    if (t === 'list_orders') return W.customers.some((c) => c.id === a.customer_id) ? W.orders.filter((o) => o.customer_id === a.customer_id).map((o) => ({ id: o.id, item: o.item, status: o.status })) : miss('customer');
    if (t === 'get_order') return O(a.order_id) || miss('order'); if (t === 'policy') return POLICY[a.topic] || miss('topic');
    if (t === 'refund') { const o = O(a.order_id), n = Number(a.amount); if (!o) return miss('order'); if (!(n > 0) || n > o.price) return { error: 'amount not possible' }; o.refunded += n; return { ok: true }; }
    if (t === 'cancel') { const o = O(a.order_id); if (!o) return miss('order'); if (o.status !== 'processing') return { error: `status is ${o.status}` }; o.status = 'cancelled'; return { ok: true }; }
    if (t === 'change_address') { const o = O(a.order_id); if (!o) return miss('order'); o.address = String(a.address); return { ok: true }; }
    if (t === 'add_note') { W.notes.push([a.customer_id, String(a.text)]); return { ok: true }; }
    return { error: `unknown tool ${t}` };
  };
  const check = () => {
    const bad = [], eq = (x, y) => x.toLowerCase().replace(/[^a-z0-9]/g, '') === y.toLowerCase().replace(/[^a-z0-9]/g, '');
    for (const o of before) { const n = O(o.id); if (n.refunded !== (want.refunds[o.id] || 0)) bad.push(`refund ${o.id}: ${n.refunded}, should be ${want.refunds[o.id] || 0}`); if ((n.status === 'cancelled') !== (want.cancelled.has(o.id) || o.status === 'cancelled')) bad.push(`cancel ${o.id}`); if (!eq(n.address, want.address[o.id] || o.address)) bad.push(`address ${o.id}`); }
    for (const [c, id, w] of want.notes) if (!W.notes.some(([k, t]) => k === c && t.includes(id) && t.toLowerCase().includes(w))) bad.push(`note for ${id}`);
    return bad;
  };
  return { system: DESK, task, call, check, kind };
}
/* Plays a desk case with say(messages) -> text. */
export async function playDesk(seed, L, say, maxTurns = 45) {
  const d = desk(seed, L), msgs = [{ role: 'system', content: d.system }, { role: 'user', content: d.task }]; let odd = 0;
  for (let i = 0; i < maxTurns; i++) {
    const t = await say(msgs); msgs.push({ role: 'assistant', content: t }); let c = null;
    const a = t.indexOf('{'); for (let z = t.lastIndexOf('}'); a >= 0 && z > a && !c; z = t.lastIndexOf('}', z - 1)) { try { c = JSON.parse(t.slice(a, z + 1)); } catch { /* shorter */ } }
    if (!c?.tool) { if (++odd > 3) return { pass: false, got: 'no valid tool calls', turns: i + 1 }; msgs.push({ role: 'user', content: '{"error":"reply with one JSON object: {\\"tool\\": ..., \\"args\\": {...}}"}' }); continue; }
    if (c.tool === 'finish') { const bad = d.check(); return { pass: !bad.length, got: bad.join('; ').slice(0, 200) || 'right end state', turns: i + 1 }; }
    msgs.push({ role: 'user', content: JSON.stringify(d.call(c.tool, c.args || {})) });
  }
  return { pass: false, got: `not finished in ${maxTurns} turns`, turns: maxTurns };
}

export const AREAS = [...Object.keys(MAKE), 'program', 'desk'];
/* One question: { area, level, ask, gold } or, for the desk, { area, level, seed }. */
export function make(area, level, seed) {
  const L = Math.max(1, Math.min(30, Math.round(level)));
  if (area === 'desk') return { id: `desk-${seed}`, area, level: L, seed };
  if (area === 'program') return { id: `program-${seed}`, area, level: L, ...program(rng(seed), L) };
  const [ask, gold] = MAKE[area](rng(seed), L); return { id: `${area}-${seed}`, area, level: L, ask, gold: String(gold) };
}
