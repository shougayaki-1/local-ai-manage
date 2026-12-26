import assert from 'node:assert/strict';
import test from 'node:test';
import { auditCapabilities } from '../src/v2/capability-audit.ts';
import type { Agent, Capability } from '../src/v2/model.ts';
import { capability, id, spec } from './fixtures/owned.ts';

const agent: Agent = { kind: 'codex', id: spec.route.agentId, availability: 'available',
  revision: 1, adapterVersion: '1', binaryIdentity: 'binary', protocolVersion: '1' };
const inspect = (row: Capability, now = 100) => auditCapabilities(spec, agent, [row], now)[0]!;
test('attempt audit distinguishes an explicit negative from unavailable and missing discovery', () => {
  const rows = auditCapabilities(spec, agent, [capability,
    { ...capability, id: id(61), operation: 'cancel', status: 'unsupported', evidence: 'handshake' },
    { ...capability, id: id(62), operation: 'steer', status: 'unknown', evidence: 'schema' }], 100);
  assert.deepEqual(rows.map(r => [r.operation, r.status]), [
    ['execute', 'supported'], ['native_resume', 'unknown'], ['cancel', 'unsupported'], ['steer', 'unknown'],
  ]);
  assert.equal(inspect(capability, 150).status, 'unknown');
  assert.equal(inspect(capability, 79).status, 'unknown');
  assert.equal(inspect({ ...capability, validUntil: 300 }, 200).status, 'unknown');
  assert.equal(inspect({ ...capability, evidence: 'schema' } as Capability).status, 'unknown');
  assert.equal(inspect({ ...capability, evidenceRef: ' ' }).status, 'unknown');
  assert.equal(auditCapabilities(spec, { ...agent, availability: 'unknown' }, [capability], 100)[0]!.status, 'unknown');
});

test('positive and negative evidence cannot migrate to another route, profile, generation, revision or binary', () => {
  const { route } = spec;
  assert.equal(route.backend.kind, 'remote');
  const { backend } = route;
  for (const change of [{ model: 'different' }, { effort: null }, { providerId: id<'provider'>(911) },
    { backend: { ...backend, profile: { ...backend.profile, generation: 2 } } },
    { backend: { ...backend, profile: { ...backend.profile, accountId: id<'account'>(912) } } },
    { backend: { ...backend, quotaPoolIds: [id<'quotaPool'>(913)] } }]) {
    const other = { ...capability, route: { ...route, ...change } };
    assert.equal(inspect(other).status, 'unknown');
    assert.equal(inspect({ ...other, status: 'unsupported' }).status, 'unknown');
  }
  for (const change of [{ revision: 1 }, { binaryIdentity: 'other' }, { protocolVersion: 'other' }, { adapterVersion: 'other' }])
    assert.equal(inspect({ ...capability, ...change }).status, 'unknown');
});

test('conflicts, invalid entries and getters cannot turn into support or expose evidence', () => {
  const other = { ...capability, status: 'unsupported' as const, id: id<'capability'>(911) };
  for (const rows of [[capability, other], [other, capability], [capability, capability]])
    assert.equal(auditCapabilities(spec, agent, rows, 100)[0]!.status, 'unknown');
  let read = false;
  const getter = Object.defineProperty({ ...capability }, 'status', { get() { read = true; return 'supported'; } });
  assert.equal(inspect(getter).status, 'unknown');
  assert.equal(read, false);
  assert.doesNotMatch(JSON.stringify(inspect({ ...capability, evidenceRef: 'private-secret' })), /private|secret|evidenceRef/);
});
