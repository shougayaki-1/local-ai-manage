import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { discoverOllamaModel, inspectLocalContext } from '../src/v2/local-llm/discovery.ts';

test('loopback discovery only reads tags and never follows redirects or pulls missing models', async t => {
  const pin = { name: 'fixture:1', digest: 'a'.repeat(64) };
  const calls: string[] = [];
  const server = createServer((req, res) => {
    calls.push(req.method + ' ' + req.url);
    switch (calls.length) {
      case 1: return res.end(JSON.stringify({ models: [{ ...pin, model: pin.name, size: 52 }] }));
      case 2: return res.end('{"models":[]}');
      case 3: return res.writeHead(302, { Location: '/api/pull' }).end();
      case 4: return res.end(' '.repeat(1024 * 1024) + '{"models":[]}');
      case 5: return res.writeHead(503).end();
      case 6: return res.writeHead(429).end('quota');
      default: return res.end('invalid private data');
    }
  });
  server.listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  for (const name of ['invalid', 'fixture:cloud'])
    await discoverOllamaModel({ ...pin, name }, address.port);
  assert.equal(calls.length, 0);
  for (const status of ['matched', 'missing', 'unavailable', 'invalid_catalog', 'unavailable', 'unavailable', 'invalid_catalog']) {
    assert.equal((await discoverOllamaModel(pin, address.port)).status, status);
  }
  assert.deepEqual(calls, Array(7).fill('GET /api/tags'));
});

test('only the installed pin and same loaded runner can establish a context fit', async t => {
  const pin = { name: 'fixture:1', digest: 'a'.repeat(64) };
  const row = { ...pin, model: pin.name, size: 52 };
  const calls: string[] = [];
  let runner = { ...row, context_length: 512 };
  const server = createServer((req, res) => {
    calls.push(req.method + ' ' + req.url);
    res.end(JSON.stringify({ models: [req.url === '/api/tags' ? row : runner] }));
  });
  server.listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const inspect = (output: number) => inspectLocalContext(pin, 500, output, address.port);
  assert.deepEqual(await inspect(12), { status: 'fits', remaining: 0 });
  assert.equal((await inspect(13)).status, 'blocked');
  runner = { ...runner, digest: 'b'.repeat(64) };
  assert.equal((await inspect(12)).status, 'unknown');
  assert.equal((await inspectLocalContext(runner, 1, 1, address.port)).status, 'digest_mismatch');
  assert.deepEqual(calls, [...Array(3).fill(['GET /api/tags', 'GET /api/ps']).flat(), 'GET /api/tags']);
});
