import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runnerContext } from '../src/v2/local-llm/runner.ts';

const pin = { name: 'fixture:1', digest: 'a'.repeat(64) };
const runner = { ...pin, model: pin.name, size: 1024, context_length: 8192 };

test('running context belongs to the exact pinned model, regardless of list order', () => {
  const other = { ...runner, name: 'other:1', model: 'other:1', context_length: 32768 };
  assert.equal(runnerContext({ models: [other, runner] }, pin), 8192);
  for (const models of [[], [other], [runner, runner], [{ ...runner, digest: 'b'.repeat(64) }],
    [{ ...runner, remote_host: 'hidden' }]]) {
    assert.equal(runnerContext({ models }, pin), null);
  }
});

test('incomplete or invalid runner evidence cannot fall back to a design limit', () => {
  for (const context_length of [undefined, null, '8192', 0, -1, 1.5, Infinity, 2 ** 53]) {
    const row = { ...runner, context_length, details: { context_length: 65536 } };
    assert.equal(runnerContext({ models: [row] }, pin), null);
  }
  for (const payload of [null, {}, { models: [null] }, { error: 'hidden', models: [runner] }])
    assert.equal(runnerContext(payload, pin), null);
});
