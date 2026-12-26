import assert from 'node:assert/strict';
import test from 'node:test';
import { bindLocalRuntime, localRuntime, type LocalSnapshot, type LocalTarget } from '../src/v2/local-llm/capacity.ts';
import type { RunRoute } from '../src/v2/model.ts';
import { ProjectRegistry } from '../src/v2/project-registry/index.ts';
import { Scheduler, type Runtime, type Services } from '../src/v2/scheduler/index.ts';
import { capability, id, spec } from './fixtures/owned.ts';
import { audit, query, setup } from './fixtures/scheduler.ts';

const source = { machineId: id<'machine'>(699), generation: 3,
  capacityId: id<'machineCapacity'>(955), instanceId: id<'ollamaInstance'>(956) };
const pin = { name: 'fixture:1', digest: 'a'.repeat(64) };
const row = { ...pin, model: pin.name, size: 512 };
const target: LocalTarget = { source, pin };
const sample = <T>(value: T) => ({ source, observedAt: 91, validUntil: 140, value });
const snapshot: LocalSnapshot = {
  listener: sample({ host: '127.0.0.1', loopbackOnly: true }),
  cloudDisabled: { ...sample(true), validUntil: 125 },
  capacity: sample({ status: 'available', availableSlots: 2 } as const),
  tags: sample({ models: [row] }),
  runners: { ...sample({ models: [{ ...row, context_length: 8192 }] }), observedAt: 95 },
};
const backend = { kind: 'local' as const, capacityId: source.capacityId, modelDigest: pin.digest, effectiveContextTokens: 8192 };
const route = { ...spec.route, model: pin.name, backend };
const base: Runtime = { machineId: source.machineId, workerId: id<'worker'>(901), ownerEpoch: 'test',
  agent: { id: route.agentId, kind: 'opencode', availability: 'available', revision: 1,
    adapterVersion: '1', protocolVersion: '1', binaryIdentity: 'binary' },
  provider: { id: route.providerId, enabled: true, kind: 'local', revision: 1 },
  approvals: [], capabilities: [{ ...capability, route }], observedAt: 80, validUntil: 150 };

function project(observation: LocalSnapshot | null, now = 100, requested: RunRoute = route, runtime = base) {
  return localRuntime(requested, runtime, target, observation, now);
}

test('the common observation window binds every input; reusing a projected runtime is forbidden', () => {
  const result = project(snapshot);
  assert.ok(result);
  assert.equal(result.observedAt, 95);
  assert.equal(result.validUntil, 125);
  assert.deepEqual(result.local?.machine, { id: source.capacityId, revision: 3, machineId: source.machineId,
    status: 'available', localInferenceSlots: 2 });
  assert.deepEqual(result.capabilities, base.capabilities);
  assert.notEqual(result.capabilities, base.capabilities);
  assert.doesNotMatch(JSON.stringify(result), /context_length|loopbackOnly|availableSlots/);
  assert.equal(project(snapshot, 100, route, result), null);
  assert.equal(project(snapshot, 100, route, { ...base, validUntil: 100 }), null);
  assert.equal(project(snapshot, 100, route, { ...base, validUntil: 102 })?.validUntil, 102);
  for (const now of [94, 125, 100.1, Infinity]) assert.equal(project(snapshot, now), null);
  for (const key of Object.keys(snapshot) as (keyof LocalSnapshot)[]) {
    for (const patch of [{ machineId: id(991) }, { generation: 2 }, { instanceId: id(992) }, { capacityId: id(993) }])
      assert.equal(project({ ...snapshot, [key]: { ...snapshot[key], source: { ...source, ...patch } } }), null);
    for (const patch of [{ observedAt: 101 }, { validUntil: 100 }, { observedAt: -1 }, { validUntil: 2 ** 53 }])
      assert.equal(project({ ...snapshot, [key]: { ...snapshot[key], ...patch } }), null);
  }
});

test('tags and ps alone cannot verify the listener, cloud policy, machine, model or available slots', () => {
  assert.equal(project(null), null);
  for (const bad of [
    { tags: snapshot.tags, runners: snapshot.runners },
    { ...snapshot, listener: sample({ host: '0.0.0.0', loopbackOnly: true }) },
    { ...snapshot, listener: sample({ host: '127.0.0.1', loopbackOnly: false }) },
    { ...snapshot, cloudDisabled: sample(null) }, { ...snapshot, cloudDisabled: sample('true') },
    { ...snapshot, tags: sample({ models: [{ ...row, remote_host: 'hidden' }] }) },
    { ...snapshot, runners: sample({ models: [{ ...row, context_length: 8192, digest: 'b'.repeat(64) }] }) },
    { ...snapshot, runners: sample({ models: [{ ...row, context_length: 1024 }] }) },
    { ...snapshot, runners: sample({ models: [] }) },
    ...[0, -1, 0.5, 2 ** 53].map(availableSlots => ({ ...snapshot, capacity: sample({ status: 'available', availableSlots }) })),
    { ...snapshot, capacity: sample({ status: 'unknown', availableSlots: 1 }) },
    { ...snapshot, capacity: sample({ status: 'overloaded', availableSlots: 1 }) },
  ]) assert.equal(project(bad as LocalSnapshot), null);
  assert.equal(project(snapshot, 100, route, { ...base, machineId: id(994) }), null);
  for (const requested of [spec.route, { ...route, model: 'unapproved:1' },
    { ...route, backend: { ...backend, modelDigest: 'b'.repeat(64) } },
    { ...route, backend: { ...backend, capacityId: id<'machineCapacity'>(995) } }])
    assert.equal(project(snapshot, 100, requested), null);
  let reads = 0;
  const impure = { ...snapshot, get cloudDisabled() { reads++; return sample(true); } };
  assert.equal(project(impure), null);
  assert.equal(reads, 0);
});

test('a controller binding pins the serving instance across complete refreshes and refuses a rolled-back clock', () => {
  const approved = structuredClone(target);
  const incoming = structuredClone(snapshot);
  let now = 100;
  const rt = bindLocalRuntime(approved, () => ({ runtime: base, snapshot: incoming }), { now: () => now });
  const request = { ...spec, route };
  assert.ok(rt(request));
  // Model data and policy still match, but the serving process was replaced.
  const replacement = id<'ollamaInstance'>(998);
  Object.assign(approved.source, { instanceId: replacement });
  for (const s of Object.values(incoming)) Object.assign(s.source, { instanceId: replacement });
  assert.equal(rt(request), null);
  const refreshed = bindLocalRuntime(approved, () => ({ runtime: base, snapshot: incoming }), { now: () => now });
  assert.ok(refreshed(request));
  now = 125;
  assert.equal(refreshed(request), null);
  now = 110;
  assert.equal(refreshed(request), null);
  const unavailable = bindLocalRuntime(target, () => { throw Error('private'); }, { now: () => now });
  assert.equal(unavailable(request), null);
});

test('Scheduler refuses revoked or exhausted observations and owns the sole local slot across projects', async t => {
  const f = await setup(t);
  const entries = f.entries.map(entry => {
    const local = { ...entry.plan.route, model: pin.name, backend };
    const runtime: Runtime = { ...entry.runtime, provider: { ...entry.runtime.provider, kind: 'local' },
      capabilities: entry.runtime.capabilities.map(c => ({ ...c, route: local })) };
    return { ...entry, runtime, profile: { ...entry.profile, routes: [{ id: 'primary', route: local }] },
      ticket: { ...entry.ticket, spec: { ...entry.plan, route: local } } };
  });
  const projects = new ProjectRegistry(entries.map(e => e.profile), {
    read: key => entries.find(e => e.project.id === key)?.observation ?? null,
  }, f.clock);
  for (const entry of entries) projects.register(entry.project);
  let observed = snapshot;
  let time = 90;
  function refresh(patch: Partial<LocalSnapshot> = {}) {
    time++;
    observed = Object.fromEntries(Object.entries({ ...snapshot, ...patch }).map(([key, value]) =>
      [key, { ...value, observedAt: time }])) as LocalSnapshot;
  }
  let revokeAfterRead = false;
  const services: Services = { ...f.services, projects, accounts: { forDispatch() { throw Error('no remote account'); } },
    runtime: bindLocalRuntime(target, request => {
      const current = entries.find(e => e.project.id === request.scope.projectId);
      const result = current ? { runtime: current.runtime, snapshot: observed } : null;
      if (revokeAfterRead) refresh({ cloudDisabled: sample(false) });
      return result;
    }, f.clock) };
  const path = f.path + '.local';
  const scheduler = new Scheduler(path, 'create', { ...f.policy, quota: null }, services);
  try {
    const a = entries[0]!.ticket, b = entries[1]!.ticket;
    for (const e of entries) await scheduler.control(e.repo, 'resume', audit);
    await scheduler.setPaused(false, audit);
    for (const load of [{ status: 'unknown', availableSlots: null }, { status: 'overloaded', availableSlots: 0 }] as const) {
      refresh({ capacity: sample(load) });
      const machine = services.runtime(a.spec)?.local?.machine;
      assert.equal(machine?.localInferenceSlots, 0);
      assert.equal(machine?.status, load.status === 'unknown' ? 'unknown' : 'unavailable');
      assert.deepEqual(await scheduler.dispatch(a, audit), { kind: 'hold', reason: 'machine_capacity' });
    }
    refresh({ cloudDisabled: sample(false) });
    assert.equal((await scheduler.dispatch(a, audit)).kind, 'hold');
    refresh({ runners: { ...snapshot.runners, validUntil: 100 } });
    assert.equal((await scheduler.dispatch(a, audit)).kind, 'hold');
    refresh();
    revokeAfterRead = true;
    assert.equal((await scheduler.dispatch(a, audit)).kind, 'hold');
    revokeAfterRead = false;
    assert.equal(f.controls.spawn, 0);
    refresh();
    for (const ticket of [a, b]) {
      const run = await scheduler.dispatch(ticket, audit);
      assert.equal(run.kind, 'committed', JSON.stringify(run));
      assert.equal(await Promise.race([f.waitForLaunch(ticket.spec.attemptId).promise, run.done]), undefined);
      if (ticket === a) assert.deepEqual(await scheduler.dispatch(b, audit), { kind: 'hold', reason: 'machine_capacity' });
      f.finish(ticket.spec);
      assert.equal((await run.done).kind, 'settled');
    }
    assert.equal(f.controls.activate, 2);
    assert.deepEqual(query(path, 'SELECT * FROM holds'), []);
  } finally { scheduler.close(); }
});

test('the selected runner expiry shortens but cannot extend controller freshness', () => {
  const other = { ...row, model: 'other:2', name: 'other:2', expires_at: '1970-01-01T00:00:00Z' };
  const withExpiry = (expires_at: unknown) => ({ ...snapshot, runners: sample({
    models: [other, { ...row, context_length: 8192, expires_at }],
  }) });
  const short = withExpiry('1970-01-01T01:00:00.110999999+01:00');
  assert.equal(project(short)?.validUntil, 110);
  assert.equal(project(short, 110), null);
  assert.equal(project(withExpiry('2026-12-20T10:00:00Z'))?.validUntil, 125);
  for (const value of [null, 111, '', '2026-02-29T00:00:00Z', '2026-12-20T10:00:00',
    '1970-01-01T00:00:00.100Z']) assert.equal(project(withExpiry(value)), null);
});

test('a newer overloaded reading fences an older positive even if another probe is fresher', () => {
  let incoming: LocalSnapshot = { ...snapshot, capacity: {
    ...snapshot.capacity, observedAt: 98, value: { status: 'overloaded', availableSlots: 0 },
  } };
  const rt = bindLocalRuntime(target, () => ({ runtime: base, snapshot: incoming }), { now: () => 100 });
  const request = { ...spec, route };
  assert.equal(rt(request)?.local?.machine.status, 'unavailable');
  incoming = { ...snapshot, tags: { ...snapshot.tags, observedAt: 99 } };
  assert.equal(rt(request), null);
  incoming = { ...incoming, capacity: { ...snapshot.capacity, observedAt: 100 } };
  assert.equal(rt(request)?.local?.machine.status, 'available');
});

test('a contradictory observation is held until a strictly newer sample, including across clock regression', () => {
  let now = 100, incoming = snapshot;
  const rt = bindLocalRuntime(target, () => ({ runtime: base, snapshot: incoming }), { now: () => now });
  const request = { ...spec, route };
  assert.ok(rt(request));
  incoming = { ...snapshot, capacity: { ...snapshot.capacity, value: { availableSlots: 2, status: 'available' } } };
  assert.ok(rt(request));
  now = 98;
  incoming = { ...snapshot, cloudDisabled: { ...snapshot.cloudDisabled, value: false } };
  assert.equal(rt(request), null);
  now = 100;
  incoming = snapshot;
  assert.equal(rt(request), null);
  incoming = { ...snapshot, cloudDisabled: { ...snapshot.cloudDisabled, observedAt: 92 } };
  assert.ok(rt(request));
});
