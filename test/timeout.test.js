/**
 * THUMB-1: a conversion timeout has to free the slot.
 *
 * LibreOffice's `soffice` is a launcher; the work happens in a child
 * (soffice.bin) that inherits the launcher's stdout/stderr. Killing only the
 * launcher left the child holding the pipes, so the conversion promise never
 * settled. The stand-in below has the same shape: a launcher that starts a
 * long-running child and waits for it. No LibreOffice needed.
 *
 * Run with `npm test` (builds first).
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { convertPptxToImages, ConversionError } = require('../dist/convert');
const { createServer } = require('../dist/server');

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeSoffice(dir) {
  const pidFile = path.join(dir, 'child.pid');
  const bin = path.join(dir, 'fake-soffice.sh');
  fs.writeFileSync(
    bin,
    `#!/bin/sh\nsleep 300 &\necho $! > '${pidFile}'\nwait\n`,
    { mode: 0o755 }
  );
  return { bin, pidFile };
}

const pptxLike = Buffer.from('PK\u0003\u0004 not really a deck');

test('a timed-out tool is killed together with its children', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumb-timeout-'));
  const { bin, pidFile } = fakeSoffice(dir);
  const started = Date.now();
  try {
    await assert.rejects(
      convertPptxToImages(pptxLike, { sofficeBin: bin, timeoutMs: 500 }),
      (err) => err instanceof ConversionError && /timed out/.test(err.message)
    );
    // Settles at the timeout, not when the orphan would have finished.
    assert.ok(Date.now() - started < 5000, 'rejected promptly');
    const childPid = parseInt(fs.readFileSync(pidFile, 'utf8'), 10);
    for (let i = 0; i < 20 && alive(childPid); i++) await sleep(50);
    assert.strictEqual(alive(childPid), false, 'child process is gone');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the single conversion slot is free again after a timeout', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumb-timeout-'));
  const { bin } = fakeSoffice(dir);
  const saved = { ...process.env };
  process.env.SOFFICE_BIN = bin;
  process.env.TIMEOUT_MS = '300';
  const server = createServer({ concurrency: 1 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.close();
    process.env = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}/thumbnails`;
  const post = () =>
    fetch(url, { method: 'POST', body: pptxLike, signal: AbortSignal.timeout(5000) });

  const first = await post();
  assert.strictEqual(first.status, 422);
  // Would hang behind the first request if its slot were still taken.
  const second = await post();
  assert.strictEqual(second.status, 422);
  assert.match((await second.json()).error, /timed out/);
});

test('width and dpi are bounded', async (t) => {
  const server = createServer({ concurrency: 1 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/thumbnails`;
  for (const query of ['width=100000', 'dpi=100000', 'width=0&dpi=5000']) {
    const res = await fetch(`${base}?${query}`, { method: 'POST', body: pptxLike });
    assert.strictEqual(res.status, 400, query);
  }
});
