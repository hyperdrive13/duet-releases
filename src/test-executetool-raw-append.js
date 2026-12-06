// Test suite for executeTool _raw validation and write_file append
const path = require('path');
const fs = require('fs');
const os = require('os');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localjs-test-'));

// We need to mock the dependencies that local.js imports
// Instead, let's extract and test the key functions in isolation

// --- Copy the relevant code from local.js ---

const TOOL_DEFS = [
  {
    name: 'write_file',
    description: 'Create or overwrite a text file anywhere on the PC (parent folders are created).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
        append: { type: 'boolean', description: 'If true, append content to the end of the file instead of overwriting (creates parent folders if needed).' },
      },
      required: ['path', 'content'],
    },
  },
];

function safeJson(s) { try { return JSON.parse(s || '{}'); } catch { return { _raw: s }; } }

// Simulate the _raw check + write_file branch
function testWriteFile(name, args, workspace) {
  const abs = (p) => (p ? path.resolve(workspace, String(p).replace(/^~(?=$|[\\/])/, os.homedir())) : workspace);
  
  // _raw validation (new code)
  if (typeof args._raw === 'string') {
    return { exitCode: 1, output: `Your arguments for ${name} were not valid JSON (received ${args._raw.length} chars, probably cut off because the content was too long). Nothing was done. Resend with smaller content, splitting large files into parts or using append.` };
  }

  if (name === 'write_file') {
    const p = abs(args.path);
    try {
      const st = fs.statSync(p);
      if (st.isDirectory()) return { output: `Note: ${p} is a directory, not a file.`, exitCode: 1 };
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const content = String(args.content ?? '');
    if (args.append) {
      fs.appendFileSync(p, content, 'utf8');
      return { output: `Appended ${Buffer.byteLength(content)} bytes to ${p}` };
    }
    fs.writeFileSync(p, content, 'utf8');
    return { output: `Wrote ${Buffer.byteLength(content)} bytes to ${p}` };
  }
  return { output: 'unknown tool' };
}

// --- Tests ---
let passed = 0, failed = 0;
function assert(cond, msg) {
  if (cond) { passed++; console.log(`  PASS: ${msg}`); }
  else { failed++; console.log(`  FAIL: ${msg}`); }
}

// Test 1: Truncated JSON returns error message, creates no file
console.log('\nTest 1: Truncated JSON returns error');
const test1Dir = path.join(tmpDir, 'test1');
fs.mkdirSync(test1Dir, { recursive: true });
const result1 = testWriteFile('write_file', { _raw: '{"path":"x' }, test1Dir);
assert(result1.exitCode === 1, 'exitCode is 1');
assert(result1.output.includes('were not valid JSON'), 'output mentions not valid JSON');
assert(result1.output.includes('chars'), 'output includes char count');
assert(result1.output.includes('append'), 'output mentions append');
// Verify no file was created
const leakedFile = path.join(test1Dir, 'x');
assert(!fs.existsSync(leakedFile), 'no file leaked into workspace');

// Test 2: Two-chunk append produces concatenated content
console.log('\nTest 2: Two-chunk append');
const test2Dir = path.join(tmpDir, 'test2');
fs.mkdirSync(test2Dir, { recursive: true });
const r2a = testWriteFile('write_file', { path: 'chunk.txt', content: 'Hello ' }, test2Dir);
assert(r2a.output.includes('Wrote'), 'first chunk wrote');
const r2b = testWriteFile('write_file', { path: 'chunk.txt', content: 'World!', append: true }, test2Dir);
assert(r2b.output.includes('Appended'), 'second chunk appended');
const content2 = fs.readFileSync(path.join(test2Dir, 'chunk.txt'), 'utf8');
assert(content2 === 'Hello World!', 'concatenated content is correct');

// Test 3: Normal write_file still works
console.log('\nTest 3: Normal write_file');
const test3Dir = path.join(tmpDir, 'test3');
fs.mkdirSync(test3Dir, { recursive: true });
const r3 = testWriteFile('write_file', { path: 'normal.txt', content: 'test content 123' }, test3Dir);
assert(r3.output.includes('Wrote'), 'normal write reports Wrote');
const content3 = fs.readFileSync(path.join(test3Dir, 'normal.txt'), 'utf8');
assert(content3 === 'test content 123', 'content matches exactly');

// Test 4: Normal write_file with args that are a real object (no _raw)
console.log('\nTest 4: Normal write with real object args');
const test4Dir = path.join(tmpDir, 'test4');
fs.mkdirSync(test4Dir, { recursive: true });
const parsed = safeJson('{"path":"normal.txt","content":"real object test"}');
assert(parsed._raw === undefined, 'safeJson of valid JSON has no _raw');
const r4 = testWriteFile('write_file', parsed, test4Dir);
assert(r4.output.includes('Wrote'), 'real object write works');
const content4 = fs.readFileSync(path.join(test4Dir, 'normal.txt'), 'utf8');
assert(content4 === 'real object test', 'real object content matches');

// Test 5: safeJson of truncated JSON sets _raw
console.log('\nTest 5: safeJson behavior');
const broken = safeJson('{"path":"x');
assert(typeof broken._raw === 'string', 'broken JSON sets _raw as string');
assert(broken._raw === '{"path":"x', '_raw matches input');

// Cleanup
fs.rmSync(tmpDir, { recursive: true, force: true });

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
