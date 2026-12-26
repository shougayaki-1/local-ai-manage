import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkLocalContext } from '../src/v2/local-llm/context.ts';

test('local context includes requested output and never emits a quota signal', () => {
  assert.deepEqual(checkLocalContext(1024, 768, 256), { status: 'fits', remaining: 0 });
  assert.deepEqual(checkLocalContext(1024, 769, 256),
    { status: 'blocked', signal: { kind: 'context_limited', evidence: 'structured' } });
  assert.equal(checkLocalContext(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, 1).status, 'blocked');
});

test('missing or invalid counts cannot establish a context fit', () => {
  for (const invalid of [null, -1, 0.1, Infinity, NaN, 2 ** 53]) {
    assert.equal(checkLocalContext(invalid, 8, 1).status, 'unknown');
    assert.equal(checkLocalContext(16, invalid, 1).status, 'unknown');
    assert.equal(checkLocalContext(16, 8, invalid).status, 'unknown');
  }
  assert.equal(checkLocalContext(16, 8, 0).status, 'unknown');
});
