// Tool calls the model writes as text instead of a native call: the <tool_call> JSON form, and the function-call form
// name(key="value", n=42) that the local model sometimes writes (bare, after "call", in backticks or <tool_code>).
// Only tools the turn offers count, so ordinary prose is never taken for a call. Run: node test/texttoolstest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const { parseTextToolCalls, cleanModelText } = require(S + 'local.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const known = ['probe_tool', 'read_file', 'run_command', 'write_file'];
const one = (text) => { const c = parseTextToolCalls(text, known); return c.length === 1 ? c[0] : null; };

const j = one('<tool_call>{"name": "read_file", "arguments": {"path": "a.txt"}}</tool_call>');
ok(j && j.name === 'read_file' && j.args.path === 'a.txt', 'the <tool_call> JSON form still works');

let c = one('<tool_code>probe_tool(word="duet", number=42)</tool_code>');
ok(c && c.name === 'probe_tool' && c.args.word === 'duet' && c.args.number === 42, 'a call inside <tool_code>');
c = one('call probe_tool(word="duet", number=42)');
ok(c && c.args.word === 'duet' && c.args.number === 42, 'a call after the word "call"');
c = one('probe_tool(word="duet", number=42)`\nWait, let\'s make sure about the exact format');
ok(c && c.args.number === 42, 'a call followed by more text');
c = one("run_command(command='Get-ChildItem \"C:\\\\temp\"', timeout_sec=30)");
ok(c && c.args.command === 'Get-ChildItem "C:\\temp"' && c.args.timeout_sec === 30, 'single-quoted strings with escapes and inner quotes');
c = one('write_file(path="notes/a.txt", content="line one\\nline (two), done", append=True)');
ok(c && c.args.content === 'line one\nline (two), done' && c.args.append === true, 'commas, parentheses and \\n inside a string; Python True');
c = one('read_file(path: "a.txt")');
ok(c && c.args.path === 'a.txt', 'key: value is accepted too');
c = one('run_command(command="ls", cwd=None, verbose=false)');
ok(c && c.args.cwd === null && c.args.verbose === false, 'None, null and false');

ok(parseTextToolCalls('I could call delete_everything(path="C:\\\\") but I will not.', known).length === 0, 'a tool the turn does not offer is never a call');
ok(parseTextToolCalls('To read it, read_file is the right tool (it takes a path).', known).length === 0, 'mentioning a tool in prose is not a call');
ok(parseTextToolCalls('read_file(the config, please)', known).length === 0, 'arguments that are not key=value are not a call');
ok(parseTextToolCalls('probe_tool(word="duet", number=42)').length === 0, 'without the list of offered tools the function form is not read');
ok(parseTextToolCalls('read_file(path="a.txt") then read_file(path="b.txt")', known).length === 2, 'two calls in one reply');

ok(cleanModelText('Sure.\n<tool_code>probe_tool(word="duet")</tool_code>') === 'Sure.', 'the <tool_code> block is not shown to the user');

// Qwen's XML form and the name{json} form (both seen from the local model)
c = one('<function=probe_tool>\n<parameter=word>duet</parameter>\n<parameter=number>42</parameter>\n</function>');
ok(c && c.name === 'probe_tool' && c.args.word === 'duet' && c.args.number === 42, 'the <function=…><parameter=…> form, numbers as numbers');
c = one('<tool_call>\n<function=write_file>\n<parameter=path>a.txt</parameter>\n<parameter=content>\nline one\nline two\n</parameter>\n</function>\n</tool_call>');
ok(c && c.name === 'write_file' && c.args.content === 'line one\nline two', 'inside <tool_call>, multi-line values kept without the edge newlines');
ok(parseTextToolCalls('<function=format_disk><parameter=drive>C</parameter></function>', known).length === 0, 'an XML call to a tool not offered is ignored');
c = one('call:default_api:probe_tool{"word": "duet", "number": 42}');
ok(c && c.args.word === 'duet' && c.args.number === 42, 'call:default_api:name{json}');
c = one('read_file{"path": "a.txt"}');
ok(c && c.args.path === 'a.txt', 'name{json}');
ok(parseTextToolCalls('read_file{not json}', known).length === 0, 'name{…} that is not JSON is not a call');
ok(cleanModelText('Ok.\n<function=probe_tool><parameter=word>x</parameter></function>') === 'Ok.', 'the XML call is not shown to the user');

// bare JSON calls and loose objects (seen with thinking on)
c = one('{"name": "probe_tool", "arguments": {"word": "duet", "number": 42}}');
ok(c && c.args.word === 'duet' && c.args.number === 42, 'a bare JSON call');
c = one('[\n  {"name": "probe_tool", "arguments": {"word": "duet", "number": 42}}\n]');
ok(c && c.args.number === 42, 'a JSON array with one call');
c = one('{"call": "probe_tool", "args": {"word": "duet", "number": 42}}');
ok(c && c.args.word === 'duet', 'call / args keys');
c = one('```json\n{"name": "read_file", "parameters": {"path": "a.txt"}}\n```');
ok(c && c.args.path === 'a.txt', 'parameters key, in a code fence');
c = one('call: default:probe_tool{word: "duet", number: 42}');
ok(c && c.args.word === 'duet' && c.args.number === 42, 'call: default:name{key: value} with unquoted keys');
ok(parseTextToolCalls('{"name": "format_disk", "arguments": {"drive": "C"}}', known).length === 0, 'a bare JSON call to a tool not offered is ignored');
ok(parseTextToolCalls('The config is {"name": "duet", "port": 8080}.', known).length === 0, 'ordinary JSON with a name field is not a call');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
