import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchOllamaPin } from '../src/v2/local-llm/catalog.ts';

const pin = { name: 'team/example:1.5b', digest: 'a'.repeat(64) };
const row = { ...pin, model: pin.name, size: 4_682_040_000 };
const match = (...models: unknown[]) => matchOllamaPin({ models }, pin);

test('tags matches only an exact approved model and digest and projects safe fields', () => {
  const other = { ...row, model: 'example:latest', name: 'example:latest', remote_host: 'hidden' };
  assert.deepEqual(match(other, { ...row, details: 'hidden' }), { status: 'matched', model: pin, sizeBytes: row.size });
  assert.deepEqual(match(other), { status: 'missing' });
  assert.deepEqual(match({ ...row, digest: 'b'.repeat(64) }), { status: 'digest_mismatch' });
  for (const name of ['example', 'https://host/name:tag', 'example:tag\n', '../example:tag'])
    assert.equal(matchOllamaPin({ models: [] }, { ...pin, name }).status, 'invalid_pin');
});

test('remote metadata and cloud names are never accepted even with pinned digests', () => {
  for (const metadata of [{ remote_host: 'hidden' }, { remote_model: 'x' }, { remote_host: null }])
    assert.deepEqual(match({ ...row, ...metadata }), { status: 'remote' });
  for (const name of ['example:cloud', 'example:8b-cloud', 'example-cloud:latest']) {
    const models = [{ ...row, name, model: name }];
    assert.deepEqual(matchOllamaPin({ models }, { ...pin, name }), { status: 'remote' });
  }
});

test('malformed or ambiguous catalogs cannot yield a match', () => {
  for (const payload of [null, {}, { models: {} }, { error: 'hidden', models: [row] }, { models: Array(4097) }])
    assert.deepEqual(matchOllamaPin(payload, pin), { status: 'invalid_catalog' });
  for (const value of [null, row, { ...row, model: 'other' }, { ...row, name: pin.name.toUpperCase(), model: pin.name.toUpperCase() }])
    assert.deepEqual(match(row, value), { status: 'invalid_catalog' });
  for (const invalid of [{ digest: 'x' }, { size: -1 }, { size: 1.5 }, { size: 2 ** 53 }])
    assert.deepEqual(match({ ...row, ...invalid }), { status: 'invalid_catalog' });
});
