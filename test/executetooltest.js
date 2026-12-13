// Test suggestSimilar + run_command enhancements in executeTool
// Run from the repo root: node test/executetooltest.js (was test-executeTool.js at the root, which the suite missed)
const path = require('path');

// Clear any cached require
Object.keys(require.cache).forEach(k => {
  if (k.includes('local.js')) delete require.cache[k];
});

const workspace = path.join(process.cwd(), 'src');

async function runTests() {
  let passed = 0;
  let failed = 0;

  // Dynamically require to get fresh module
  const mod = require('../src/local.js');
  const { executeTool, TOOL_DEFS } = mod;

  // Test 1: suggestSimilar via read_file with wrong path in existing dir
  console.log('\n=== Test 1: read_file wrong path gives similar file hints ===');
  const r1 = await executeTool('read_file', { path: 'localx.js' }, { workspace });
  console.log('Output:', r1.output);
  if (r1.output.includes('Similar names in') && r1.output.includes('local.js')) {
    console.log('PASS: similar file hints present');
    passed++;
  } else {
    console.log('FAIL: expected similar file hints');
    failed++;
  }

  // Test 2: read_file with correct path still works
  console.log('\n=== Test 2: read_file correct path works ===');
  const r2 = await executeTool('read_file', { path: 'local.js' }, { workspace });
  if (r2.output && !r2.output.includes('File not found')) {
    console.log('PASS: correct file read');
    passed++;
  } else {
    console.log('FAIL: correct file read failed');
    failed++;
  }

  // Test 3: run_command with wrong file path gives similar hints
  console.log('\n=== Test 3: run_command wrong path gives similar file hints ===');
  const r3 = await executeTool('run_command', {
    command: "Get-Content 'localx.js'"
  }, { workspace });
  console.log('Output:', r3.output);
  if (r3.output.includes('Similar names in') && r3.output.includes('local.js')) {
    console.log('PASS: similar file hints in run_command error');
    passed++;
  } else {
    console.log('FAIL: expected similar file hints in run_command error');
    failed++;
  }

  // Test 4: run_command with correct path stays unchanged
  console.log('\n=== Test 4: run_command correct path unchanged ===');
  const r4 = await executeTool('run_command', {
    command: 'echo hello'
  }, { workspace });
  if (r4.exitCode === 0 && r4.output.includes('hello')) {
    console.log('PASS: correct command output');
    passed++;
  } else {
    console.log('FAIL: correct command output changed');
    failed++;
  }

  // Test 5: run_command with unrecognized Duet tool name
  console.log('\n=== Test 5: duet_self_update unrecognized gives Duet tool note ===');
  const r5 = await executeTool('run_command', {
    command: 'duet_self_update status'
  }, { workspace });
  console.log('Output:', r5.output);
  if (r5.output.includes('is a Duet tool')) {
    console.log('PASS: Duet tool note present');
    passed++;
  } else {
    console.log('FAIL: expected Duet tool note');
    failed++;
  }

  // Test 6: run_command with unrecognized non-tool name
  console.log('\n=== Test 6: non-tool unrecognized command no extra note ===');
  const r6 = await executeTool('run_command', {
    command: 'nonexistentcmd_xyz123'
  }, { workspace });
  console.log('Output:', r6.output);
  if (r6.output.includes('is not recognized') && !r6.output.includes('is a Duet tool')) {
    console.log('PASS: no Duet tool note for non-tool');
    passed++;
  } else {
    console.log('FAIL: unexpected Duet tool note or missing error');
    failed++;
  }

  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch((e) => {
  console.error('Test runner error:', e);
  process.exit(1);
});
