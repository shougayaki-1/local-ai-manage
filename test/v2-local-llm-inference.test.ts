import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rehearseLocalInference, type SyntheticChatPort } from '../src/v2/local-llm/inference.ts';

const pin = { name: 'fixture:1', digest: 'a'.repeat(64) };
const row = { ...pin, model: pin.name, size: 512 };
const fixture = {
  pin, catalog: { models: [row] }, runners: { models: [{ ...row, context_length: 24 }] },
  renderedTokens: 16, outputTokens: 8,
};
const message = { role: 'assistant', content: 'OK' };
const reply = { model: pin.name, message, done: true, done_reason: 'stop' };
const response = (status: number, body: unknown): SyntheticChatPort => async () => ({ kind: 'response', status, body });
const unknown = { status: 'failed', signals: [] };
const failed = (kind: string) => ({ status: 'failed', signals: [{ kind, evidence: 'structured' }] });

test('one synthetic chat only, no tools, model installation or output disclosure', async () => {
  const requests: unknown[] = [];
  const outcome = await rehearseLocalInference(fixture, async request => {
    requests.push(request);
    return { kind: 'response', status: 200, body: reply };
  });
  assert.deepEqual(outcome, { status: 'completed' });
  assert.deepEqual(requests, [{ method: 'POST', path: '/api/chat', body: {
    model: pin.name, messages: [{ role: 'user', content: 'Reply with OK.' }], stream: false, options: { num_predict: 8 },
  } }]);
});

test('unverified identity, unknown limits and excess context stop before the exchange', async () => {
  let calls = 0;
  const port: SyntheticChatPort = async () => { calls++; return { kind: 'disconnected' }; };
  for (const patch of [
    { pin: { ...pin, name: 'fixture:cloud' } }, { catalog: { models: [] } }, { runners: { models: [row] } },
    { runners: { models: [{ ...row, digest: 'b'.repeat(64), context_length: 24 }] } }, { outputTokens: 0 },
  ]) assert.deepEqual(await rehearseLocalInference({ ...fixture, ...patch }, port), { status: 'unverified' });
  assert.deepEqual(await rehearseLocalInference({ ...fixture, outputTokens: 9 }, port), failed('context_limited'));
  assert.equal(calls, 0);
});

test('chat overload and disconnect are distinct, ambiguous errors produce no quota or retry', async () => {
  assert.deepEqual(await rehearseLocalInference(fixture, response(503, {})), failed('machine_overloaded'));
  assert.deepEqual(await rehearseLocalInference(fixture, async () => ({ kind: 'disconnected' })), failed('network_error'));
  assert.deepEqual(await rehearseLocalInference(fixture, async () => { throw Error('private'); }), unknown);
  for (const status of [301, 400, 401, 402, 404, 429, 500]) {
    let calls = 0;
    const result = await rehearseLocalInference(fixture, async () => {
      calls++;
      return { kind: 'response', status, body: { error: 'quota context overload private' } };
    });
    assert.deepEqual(result, unknown);
    assert.equal(calls, 1);
  }
});

test('truncation, invalid terminal frames and tool calls cannot count as completion', async () => {
  const run = (body: unknown) => rehearseLocalInference(fixture, response(200, body));
  assert.deepEqual(await run({ ...reply, done_reason: 'length' }), { status: 'truncated' });
  for (const patch of [
    { message: { ...message, content: 'private synthetic output' } }, { done: false }, { done_reason: 'load' }, { model: 'other:1' }, { remote_host: 'hidden' }, { error: 'private' },
    { message: { ...message, role: 'user' } }, { message: { ...message, tool_calls: [{}] } }, { message: null },
  ]) assert.deepEqual(await run({ ...reply, ...patch }), unknown);
});

test('explicit runner expiry requires a trusted clock and a fresh observation before exchange', async () => {
  const timed = { ...fixture, runners: { models: [
    { ...row, context_length: 24, expires_at: '1970-01-01T00:00:00.110Z' },
  ] } };
  let calls = 0;
  const port: SyntheticChatPort = async () => {
    calls++;
    return { kind: 'response', status: 200, body: reply };
  };
  for (const clock of [undefined, { now: () => 110 }, { now: () => NaN }, { now() { throw Error('private'); } }])
    assert.equal((await rehearseLocalInference(timed, port, clock)).status, 'unverified');
  assert.equal(calls, 0);
  assert.equal((await rehearseLocalInference(timed, port, { now: () => 109 })).status, 'completed');
  assert.equal(calls, 1);
});
