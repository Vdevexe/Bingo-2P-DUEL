const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');

const PORT = process.env.PORT || 3210;
const dataFile = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'bingo-test-')),
  'rooms.json'
);
const env = { ...process.env, PORT: String(PORT), BINGO_DATA_FILE: dataFile };

const TESTS = [
  'test_game.js',
  'test_readiness.js',
  'test_reconnect_isolated.js',
  'test_security.js',
  'test_core.js',
  'test_sample_logic.js',
];

function waitForHealth(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      http.get(`http://localhost:${PORT}/health`, (res) => {
        res.resume();
        if (res.statusCode === 200) return resolve();
        retry();
      }).on('error', retry);
    };
    const retry = () => {
      if (Date.now() > deadline) return reject(new Error('Server did not become healthy'));
      setTimeout(attempt, 150);
    };
    attempt();
  });
}

function runTest(file) {
  return new Promise((resolve) => {
    const proc = spawn('node', [path.join(__dirname, file)], {
      stdio: 'inherit',
      env,
    });
    proc.on('exit', (code) => resolve(code ?? 1));
    proc.on('error', () => resolve(1));
  });
}

async function main() {
  const serverProc = spawn('node', [path.join(__dirname, '..', 'server', 'src', 'server.js')], {
    stdio: 'inherit',
    env,
  });
  const cleanup = () => {
    try { serverProc.kill(); } catch { /* already gone */ }
    try { fs.rmSync(path.dirname(dataFile), { recursive: true, force: true }); } catch { /* ignore */ }
  };
  process.on('SIGINT', () => { cleanup(); process.exit(130); });

  try {
    await waitForHealth();
    const results = [];
    for (const file of TESTS) {
      console.log(`\n===== ${file} =====`);
      const code = await runTest(file);
      results.push({ file, code });
    }
    console.log('\n===== TEST SUMMARY =====');
    for (const { file, code } of results) {
      console.log(`${code === 0 ? '✓ PASS' : '✗ FAIL'}  ${file}`);
    }
    const failures = results.filter((r) => r.code !== 0).length;
    console.log(failures === 0
      ? `ALL ${results.length} TEST SUITES PASSED`
      : `${failures} of ${results.length} TEST SUITES FAILED`);
    cleanup();
    process.exit(failures === 0 ? 0 : 1);
  } catch (err) {
    console.error('Test runner error:', err);
    cleanup();
    process.exit(1);
  }
}

main();
