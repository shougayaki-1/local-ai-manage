import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exerciseReadiness, type ExerciseTarget, type ServiceObservation } from '../src/v2/service-prep/readiness.ts';

const target = {
  exerciseId: 'fixture-run-1', repoId: '192', worktreeId: 'worktree-1',
  ownerEpoch: '00000000-0000-4000-8000-000000000007',
  accountId: 'fake-account-1', authGeneration: 2, model: 'fake-model', effort: 'exact',
  inputStamp: 'fixture-bundle-3',
} as const satisfies ExerciseTarget;
const prepared = {
  value: 'fixture', scope: target.exerciseId, window: { at: 10, until: 20 },
  codex: { officialProtocol: 'app-server', status: 'verified',
    accountId: target.accountId, authGeneration: 2, model: target.model, effort: target.effort },
  worker: { synthetic: true, launchLocked: true, descendants: 'none', outflow: 'bounded' },
  custody: { repoId: target.repoId, worktreeId: target.worktreeId, ownerEpoch: target.ownerEpoch, v1Excluded: true,
    sessionBinding: 'matched', inputStamp: target.inputStamp },
  remote: { repoId: target.repoId, synthetic: true, scope: 'same', receipt: 'verified' },
  storage: { synthetic: true, inputStamp: target.inputStamp, coordinatedBackup: 'same-generation', restored: 'exact' },
} as const satisfies ServiceObservation;
const plan = (pending: ServiceObservation, time = 15) => exerciseReadiness(target, {
  kind: 'disposable-exercise', async inspect() { return pending; },
}, () => time);

test('an entirely matched fixture is a diagnostic, not execution authorization', async () => {
  const result = await plan(prepared);
  assert.deepEqual(result, { state: 'fixture-ready', blockers: [], grantsExecution: false, liveActivation: 'not-permitted' });
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.blockers));
  assert.equal((await plan({ ...prepared, codex: { ...prepared.codex, officialProtocol: 'exec' } })).state, 'fixture-ready');
});

test('production, mismatched fixture scope, unknown and stringly typed approval cannot qualify', async () => {
  assert.deepEqual((await plan({ value: 'live' })).blockers, ['not-a-fixture']);
  assert.deepEqual((await plan({ value: 'unknown' })).blockers, ['not-a-fixture']);
  assert.deepEqual((await plan({ ...prepared, scope: 'foreign-run' })).blockers, ['not-a-fixture']);
  assert.deepEqual((await plan({ ...prepared, remote: { ...prepared.remote, synthetic: false } })).blockers,
    ['not-a-fixture']);
  assert.deepEqual((await plan({ ...prepared, storage: { ...prepared.storage, synthetic: 'true' as unknown as boolean } })).blockers,
    ['not-a-fixture']);
});

test('login status alone cannot stand in for versioned, observed account and route', async () => {
  const a = await plan({ ...prepared, codex: { ...prepared.codex, status: 'login-status-only' } });
  assert.deepEqual(a.blockers, ['auth-unverified']);
  const b = await plan({ ...prepared,
    codex: { ...prepared.codex, status: 'expired', authGeneration: 1, accountId: 'another-fake' } });
  assert.deepEqual(b.blockers, ['auth-unverified', 'account-or-route-drift']);
  assert.equal((await plan({ ...prepared, codex: { ...prepared.codex, effort: 'alternate' } })).state, 'blocked');
});

test('unknown or running children and unbounded producer pressure both stop the plan', async () => {
  const a = await plan({ ...prepared, worker: { ...prepared.worker, descendants: 'unknown', outflow: 'overloaded' } });
  assert.deepEqual(a.blockers, ['worker-unreconciled', 'legacy-pressure-unverified']);
  assert.equal(a.grantsExecution, false);
});

test('a prior ownership epoch, v1 access and an unverified session are not interchangeable', async () => {
  const a = await plan({ ...prepared,
    custody: { ...prepared.custody, ownerEpoch: '00000000-0000-4000-8000-000000000006',
      v1Excluded: false, sessionBinding: 'unverified' } });
  assert.deepEqual(a.blockers, ['ownership-unverified', 'session-unverified']);
});

test('unknown remote outcome and a cross-generation backup do not become completed evidence', async () => {
  const a = await plan({ ...prepared, remote: { ...prepared.remote, receipt: 'unreconciled' },
    storage: { ...prepared.storage, coordinatedBackup: 'mismatch', restored: 'exact' } });
  assert.deepEqual(a.blockers, ['external-unreconciled', 'restore-unverified']);
});

test('time is sampled after async inspection; expiry and future observations both block', async () => {
  assert.deepEqual((await plan(prepared, 20)).blockers, ['stale-observation']);
  assert.deepEqual((await plan(prepared, 9)).blockers, ['stale-observation']);
  let now = 10;
  const a = await exerciseReadiness(target, {
    kind: 'disposable-exercise', async inspect(expected) {
      assert.ok(Object.isFrozen(expected));
      now = 21;
      return prepared;
    },
  }, () => now);
  assert.deepEqual(a.blockers, ['stale-observation']);
});

test('invalid target does not call the port; transport errors are not returned', async () => {
  let probes = 0;
  const probe = { kind: 'disposable-exercise' as const, async inspect(): Promise<ServiceObservation> {
    probes++;
    throw Error('sample token that must never appear in a readiness report');
  } };
  const a = await exerciseReadiness({ ...target, repoId: '' }, probe, () => 15);
  assert.deepEqual(a.blockers, ['invalid-target']);
  assert.equal(probes, 0);
  const b = await exerciseReadiness(target, probe, () => 15);
  assert.equal(probes, 1);
  assert.deepEqual(b.blockers, ['unavailable']);
  assert.doesNotMatch(JSON.stringify(b), /sample token/);
});

test('the observation sees only declared identifiers and never unrelated fields', async () => {
  const mixed = { ...target, secret: 'not-for-observation', resumePayload: ['not-for-observation'] };
  const result = await exerciseReadiness(mixed, { kind: 'disposable-exercise', async inspect(seen) {
    assert.deepEqual(Object.keys(seen).sort(), Object.keys(target).sort());
    assert.deepEqual(seen, target);
    return prepared;
  } }, () => 15);
  assert.equal(result.state, 'fixture-ready');
});

test('input and probe metadata read faults return only the safe unavailable reason', async () => {
  const probe = {
    get kind(): 'disposable-exercise' { throw Error('not for display'); },
    async inspect() { return prepared; },
  };
  const answer = await exerciseReadiness(target, probe, () => 15);
  assert.deepEqual(answer.blockers, ['unavailable']);
  assert.doesNotMatch(JSON.stringify(answer), /not for display/);
  const malformed = { ...target, get exerciseId(): string { throw Error('not for display'); } };
  const response = await exerciseReadiness(malformed, { kind: 'disposable-exercise', async inspect() { return prepared; } }, () => 15);
  assert.deepEqual(response.blockers, ['unavailable']);
});

test('use opaque Gate epochs and canonical repository IDs rather than converting old identities', async () => {
  const probe = { kind: 'disposable-exercise' as const, async inspect() { return prepared; } };
  for (const a of [
    { ...target, ownerEpoch: 7 as unknown as string },
    { ...target, repoId: 'owner/repository' },
    { ...target, authGeneration: 0 },
  ]) assert.deepEqual((await exerciseReadiness(a, probe, () => 15)).blockers, ['invalid-target']);
});
