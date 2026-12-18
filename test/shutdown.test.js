/**
 * The service stops on SIGTERM instead of waiting to be killed.
 * Run with `npm test` (builds first).
 */
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');

test('SIGTERM ends an idle server promptly with exit code 0', async () => {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'dist', 'server.js')], {
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => /listening/.test(String(d)) && resolve());
    child.on('exit', () => reject(new Error('server exited before listening')));
  });
  const started = Date.now();
  const exit = new Promise((resolve) =>
    child.removeAllListeners('exit').on('exit', (code, signal) => resolve({ code, signal }))
  );
  child.kill('SIGTERM');
  const { code, signal } = await exit;
  assert.strictEqual(signal, null, 'exited by itself, not by the signal default');
  assert.strictEqual(code, 0);
  assert.ok(Date.now() - started < 3000, 'did not wait for the grace period');
});
