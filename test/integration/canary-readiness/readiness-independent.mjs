// Independent gates; run from the product checkout using Node 24.
// The only optional argument names a source file in this local checkout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const file = process.argv[2] || 'src/v2/service-prep/readiness.ts';
const { exerciseReadiness } = await import(pathToFileURL(resolve(file)).href);
const hidden = 'synthetic-sentinel-must-not-appear';
const epoch = '4a8a7049-3221-4482-a1a5-334f52a6cfd6';
const target = () => ({
  exerciseId: 'fixture:camp', repoId: '17', worktreeId: 'a-1', ownerEpoch: epoch,
  accountId: 'acct-p', authGeneration: 11, model: 'modelA', effort: 'normal', inputStamp: 'B1',
});
const sample = () => ({
  value: 'fixture', scope: 'fixture:camp', window: { at: 7, until: 19 },
  codex: { status: 'verified', officialProtocol: 'exec', accountId: 'acct-p', authGeneration: 11,
    model: 'modelA', effort: 'normal' },
  worker: { synthetic: true, launchLocked: true, descendants: 'none', outflow: 'bounded' },
  custody: { repoId: '17', worktreeId: 'a-1', ownerEpoch: epoch, v1Excluded: true,
    sessionBinding: 'fresh', inputStamp: 'B1' },
  remote: { synthetic: true, repoId: '17', scope: 'same', receipt: 'none' },
  storage: { synthetic: true, inputStamp: 'B1', coordinatedBackup: 'same-generation', restored: 'exact' },
});
const port = (inspect = async () => sample()) => ({ kind: 'disposable-exercise', inspect });
const explode = () => { throw Error(hidden); };
const now = () => 10;
async function check(reason, input = target(), probe = port(), clock = now) {
  const v = await exerciseReadiness(input, probe, clock);
  assert.deepEqual(Object.keys(v).sort(), ['blockers', 'grantsExecution', 'liveActivation', 'state']);
  assert.equal(v.state, reason ? 'blocked' : 'fixture-ready');
  assert.equal(v.grantsExecution, false);
  assert.equal(v.liveActivation, 'not-permitted');
  assert.ok(Object.isFrozen(v) && Object.isFrozen(v.blockers));
  assert.equal(JSON.stringify(v).includes(hidden), false);
  if (reason) assert.ok(v.blockers.includes(reason), 'unexpected rejection: ' + v.blockers);
  else assert.deepEqual(v.blockers, []);
}
async function variants(section, reason, modifications) {
  for (const changes of modifications) {
    const value = sample();
    Object.assign(section ? value[section] : value, changes);
    await check(reason, target(), port(async () => value));
  }
}
test('01: ready is frozen and confers no live rights, with either protocol', async () => {
  await check(null);
  await variants('codex', null, [{ officialProtocol: 'app-server' }]);
  await variants('remote', null, [{ receipt: 'verified', note: hidden }]);
});
test('02: non-fixture routes never run an inspector', async () => {
  let count = 0;
  for (const kind of ['production', 'live', undefined, 1, true]) {
    await check('not-a-fixture', target(), { kind, async inspect() { count++; return sample(); } });
  }
  assert.equal(count, 0);
});
test('03: mixed observations are not fixtures even with a valid outer type', async () => {
  await variants(null, 'not-a-fixture', [{ value: 'live' }, { value: 'unknown' }, { scope: 'fixture:river' }]);
  for (const section of ['worker', 'remote', 'storage'])
    await variants(section, 'not-a-fixture', [{ synthetic: 1 }, { synthetic: 'true' }, { synthetic: false }]);
});
test('04: invalid target has no outbound observation', async () => {
  let count = 0;
  for (const change of [{ ownerEpoch: -1 }, { authGeneration: 0.01 }, { ownerEpoch: 2 ** 54 },
    { ownerEpoch: 4 }, { ownerEpoch: '' }, { authGeneration: 0 }, { repoId: '0' }, { repoId: '017' },
    { repoId: 'name/project' }, { repoId: 17 }, { effort: '' }, { repoId: 'bad id' },
    { model: 'x'.repeat(181) }, { inputStamp: undefined }])
    await check('invalid-target', { ...target(), ...change }, port(async () => { count++; return sample(); }));
  assert.equal(count, 0);
});
test('05: only nine expected fields may cross the outbound probe boundary', async () => {
  let observed;
  await check(null, { ...target(), debugMetadata: hidden }, port(async value => {
    observed = value;
    return sample();
  }));
  assert.ok(Object.isFrozen(observed));
  assert.deepEqual(Reflect.ownKeys(observed).sort(), Object.keys(target()).sort());
});
test('06: throwing kind/input accessors are converted to redacted diagnostics', async () => {
  await check('unavailable', target(), { get kind() { return explode(); } });
  await check('unavailable', { ...target(), get accountId() { return explode(); } });
});
test('07: reader, clock, and invalid clone errors are not disclosed', async () => {
  await check('unavailable', target(), port(async () => explode()));
  await check('unavailable', target(), port(), explode);
  await check('unavailable', target(), port(async () => ({ ...sample(), marker: explode })));
});
test('08: read target once and hold its identity after async mutation', async () => {
  let reads = 0;
  const task = { ...target(), get model() { return ++reads === 1 ? 'modelA' : 'modelB'; } };
  await check(null, task, port(async () => { await Promise.resolve(); task.ownerEpoch = 'replaced'; return sample(); }));
  assert.equal(reads, 1);
});
test('09: post-inspect clock controls freshness; invalid intervals always block', async () => {
  let tick = 8;
  await check('stale-observation', target(), port(async () => {
    await Promise.resolve(); tick = 19; return sample();
  }), () => tick);
  await variants('window', 'stale-observation', [{ at: 11 }, { until: 10 }, { at: -1 }, { at: 9.5 }, { until: NaN }]);
});
test('10: login mode alone or silent model/account changes cannot qualify', async () => {
  await variants('codex', 'auth-unverified', [{ status: 'login-status-only' }, { status: 'expired' },
    { status: true }, { officialProtocol: 'other' }]);
  await variants('codex', 'account-or-route-drift', [{ authGeneration: 10 }, { accountId: 'acct-q' },
    { model: 'modelB' }, { effort: 'other' }]);
});
test('11: lingering or unknown descendants, absent lock and pressure block', async () => {
  await variants('worker', 'worker-unreconciled', [{ descendants: 'unknown' },
    { descendants: 'still-running' }, { launchLocked: 'true' }]);
  await variants('worker', 'legacy-pressure-unverified', [{ outflow: 'unknown' }, { outflow: 'overloaded' }]);
});
test('12: v1 overlap, migrated worktree, stamp and unresolved session cannot pass', async () => {
  await variants('custody', 'ownership-unverified', [{ v1Excluded: 'true' }, { ownerEpoch: 4 },
    { ownerEpoch: epoch.slice(0, -1) + '7' }, { repoId: '18' }, { worktreeId: 'a-2' }, { inputStamp: 'B0' }]);
  await variants('custody', 'session-unverified', [{ sessionBinding: 'unverified' }, { sessionBinding: true }]);
});
test('13: foreign remote, missing authority and uncertain publication require reconciliation', async () => {
  await variants('remote', 'external-unreconciled', [{ repoId: '18' }, { scope: 'unknown' },
    { scope: 'revoked' }, { receipt: 'unreconciled' }, { receipt: true }]);
});
test('14: matching source does not excuse older restored storage or missing restore', async () => {
  await variants('storage', 'restore-unverified', [{ inputStamp: 'B0' }, { coordinatedBackup: 'unknown' },
    { coordinatedBackup: 'mismatch' }, { restored: 'untested' }, { restored: 'failed' }]);
});
test('15: independent faults stay visible together without provider details', async () => {
  const value = sample();
  value.storage.restored = 'failed';
  value.worker.outflow = 'unknown';
  value.remote.receipt = 'unreconciled';
  value.remote.extra = hidden;
  const result = await exerciseReadiness(target(), port(async () => value), now);
  assert.deepEqual([...result.blockers].sort(), ['external-unreconciled', 'legacy-pressure-unverified', 'restore-unverified']);
  assert.equal(result.grantsExecution, false);
  assert.equal(result.liveActivation, 'not-permitted');
  assert.equal(JSON.stringify(result).includes(hidden), false);
});
