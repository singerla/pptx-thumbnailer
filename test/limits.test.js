/**
 * THUMB-1 follow-up: the service bounds what it holds in memory.
 * Run with `npm test` (builds first).
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('../dist/server');

const pptxLike = Buffer.from('PK\u0003\u0004 not really a deck');

async function listen(t, opts, env = {}) {
  const saved = { ...process.env };
  Object.assign(process.env, { SOFFICE_BIN: 'false' }, env);
  const server = createServer({ concurrency: 1, ...opts });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    process.env = saved;
  });
  return `http://127.0.0.1:${server.address().port}/thumbnails`;
}

test('an oversized upload is answered 413, not a reset', async (t) => {
  const url = await listen(t, { maxUploadMb: 1 });
  const big = Buffer.alloc(3 * 1024 * 1024, 1);

  // Declared size: refused before anything is read.
  const declared = await fetch(url, { method: 'POST', body: big });
  assert.strictEqual(declared.status, 413);
  assert.match((await declared.json()).error, /exceeds/);

  // No declared size (chunked): refused while streaming.
  const chunks = (async function* () {
    for (let i = 0; i < 3; i++) yield Buffer.alloc(1024 * 1024, 1);
  })();
  const streamed = await fetch(url, {
    method: 'POST',
    body: ReadableStream.from(chunks),
    duplex: 'half',
  });
  assert.strictEqual(streamed.status, 413);
});

test('the waiting queue is bounded', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumb-queue-'));
  const bin = path.join(dir, 'slow-soffice.sh');
  fs.writeFileSync(bin, '#!/bin/sh\nsleep 1\nexit 1\n', { mode: 0o755 });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const url = await listen(t, { maxQueue: 1 }, { SOFFICE_BIN: bin });
  const post = () => fetch(url, { method: 'POST', body: pptxLike });

  // One runs, one waits, the third is turned away at once.
  const results = await Promise.all([post(), post(), post()]);
  const statuses = results.map((r) => r.status).sort();
  assert.deepStrictEqual(statuses, [422, 422, 503]);
  const refused = results.find((r) => r.status === 503);
  assert.strictEqual(refused.headers.get('retry-after'), '5');

  // The slots are free again afterwards.
  assert.strictEqual((await post()).status, 422);
});
