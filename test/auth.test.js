/**
 * THUMB-1: the service can be given a shared secret.
 *
 * Off by default (a deployment that never set THUMBNAILER_TOKEN keeps
 * working); when set, a conversion needs the bearer token and /healthz stays
 * open for the container healthcheck. Run with `npm test` (builds first).
 */
const test = require('node:test');
const assert = require('node:assert');
const { createServer } = require('../dist/server');
const { ThumbnailerClient } = require('../dist/client');

const pptxLike = Buffer.from('PK\u0003\u0004 not really a deck');

async function listen(t, opts) {
  const saved = { ...process.env };
  // A tool that fails at once: the request gets past auth and ends as 422.
  process.env.SOFFICE_BIN = 'false';
  const server = createServer({ concurrency: 1, ...opts });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.close();
    process.env = saved;
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test('without a token the service answers as before', async (t) => {
  const base = await listen(t, {});
  const res = await fetch(`${base}/thumbnails`, { method: 'POST', body: pptxLike });
  assert.strictEqual(res.status, 422);
});

test('with a token, a conversion needs it and healthz does not', async (t) => {
  const base = await listen(t, { token: 's3cret-value' });
  const post = (headers) =>
    fetch(`${base}/thumbnails`, { method: 'POST', body: pptxLike, headers });

  assert.strictEqual((await post({})).status, 401);
  assert.strictEqual((await post({ Authorization: 'Bearer wrong' })).status, 401);
  assert.strictEqual((await post({ Authorization: 's3cret-value' })).status, 401);
  assert.strictEqual((await post({ Authorization: 'Bearer s3cret-value' })).status, 422);

  const health = await fetch(`${base}/healthz`);
  assert.notStrictEqual(health.status, 401);
});

test('the client sends its token', async (t) => {
  const base = await listen(t, { token: 's3cret-value' });
  await assert.rejects(new ThumbnailerClient(base).thumbnails(pptxLike), /\(401\)/);
  await assert.rejects(
    new ThumbnailerClient(base, { token: 's3cret-value' }).thumbnails(pptxLike),
    /\(422\)/
  );
});
