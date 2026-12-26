import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { discoverOllamaModel } from '../src/v2/local-llm/discovery.ts';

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
      default: return res.end('invalid private data');
    }
  });
  server.listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  for (const status of ['matched', 'missing', 'unavailable', 'invalid_catalog', 'invalid_catalog']) {
    assert.equal((await discoverOllamaModel(pin, address.port)).status, status);
  }
  assert.deepEqual(calls, Array(5).fill('GET /api/tags'));
});
