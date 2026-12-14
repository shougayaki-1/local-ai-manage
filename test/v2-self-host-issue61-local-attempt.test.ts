import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { QuotaManager, issue61OneShot, scopedIssue61Admission } from '../src/v2/quota-manager/index.ts';
import { SchedulerDatabase } from '../src/v2/sqlite/database.ts';
import { SelfHostController } from '../src/v2/self-host/controller.ts';
import { pinPilot } from '../src/v2/self-host/plan.ts';
import { glossaryIssue61 } from '../src/v2/self-host/scope.ts';
import { pilotFixture } from './fixtures/self-host-pilot.ts';
import { query } from './fixtures/scheduler.ts';

const checkout = fileURLToPath(new URL('../', import.meta.url));
function fixedProductPresent() {
  try {
    execFileSync('/usr/bin/git', ['-C', checkout, 'cat-file', '-e', glossaryIssue61.base + '^{commit}'],
      { stdio: 'ignore', env: { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1' } });
    return true;
  } catch { return false; }
}
const skip = !fixedProductPresent() ? 'Pinned product commit absent in shallow checkout' : false;
const input = (c: SelfHostController) => {
  const {generation, revision} = c.view();
  return {generation, revision, requestId: randomUUID()};
};
const holds = (path: string) => query(path, 'SELECT state,cost FROM holds');
const marker = (path: string) => query(join(path, '..', 'request.sqlite'), 'SELECT phase FROM pilot_request')[0]?.phase;
const wait = async (controller: SelfHostController, phase: string) => {
  for (let i = 0; i < 60 && controller.view().phase !== phase; i++) {
    await new Promise<void>(done => setTimeout(done, 3));
  }
  assert.equal(controller.view().phase, phase);
};
async function initiallyReady(test: TestContext) {
  const f = await pilotFixture(test, true);
  await f.controller.enable();
  await f.controller.observeCapacity();
  assert.equal(f.controller.view().phase, 'ready');
  return f;
}

test('Issue #61: provider statuses stay null-count; a single local claim at booking, spawn and reopen', { skip }, async t => {
  const f = await initiallyReady(t);
  assert( query(f.path, 'SELECT gate FROM windows').every(x => JSON.parse(String(x.gate)).sample === null));
  const first = input(f.controller), second = {...first, requestId: randomUUID()};
  const pending = f.controller.request(first, () => true);
  await assert.rejects(f.controller.request(second, () => true));
  await pending;
  await f.source.waitForLaunch(f.spec.attemptId).promise;
  assert.equal(f.controls.spawn, 1);
  assert.equal(f.controls.activate, 1);
  assert.equal(marker(f.path), 'dispatched');
  assert.deepEqual(holds(f.path), [{ state: 'held', cost: 0 }]);
  assert.equal(query(f.path, 'SELECT pool FROM units').length, 2);
  for (const row of query(f.path, 'SELECT gate FROM windows')) {
    const window = JSON.parse(String(row.gate));
    assert.equal(window.statusOnly, true);
    assert.equal(window.sample.remaining, null);
    assert.equal(window.sample.observation.status, 'available');
    assert.equal(window.sample.source, 'official');
  }
  await assert.rejects(f.controller.observeCapacity(), /pilot_claimed/);
  f.source.finish(f.spec, { kind: 'interrupted' });
  await wait(f.controller, 'finished');
  const position = f.controller.position();
  await f.controller.close();
  const reopened = new SelfHostController(f.connection, position);
  try {
    assert.equal(reopened.view().phase, 'finished');
    assert.deepEqual(holds(f.path), [{ state: 'used', cost: 0 }]);
    await assert.rejects(reopened.request(input(reopened), () => true));
    await assert.rejects(reopened.enable());
  } finally { await reopened.close(); }
  assert.equal(f.controls.spawn, 1);
});

test('Issue #61: provider and identity drift, unknown/limited windows, expiry and paid fallback block local gate', { skip }, async t => {
  const f = await initiallyReady(t);
  for (const denial of [
    null, {...f.denial, planKey: 'other pinned plan'}, {...f.denial, billingScope: 'other workspace'},
    {...f.denial, accountId: 'other account'}, {...f.denial, subject: 'other user'},
    {...f.denial, profile: {...f.denial.profile, generation: f.denial.profile.generation + 1}},
    {...f.denial, binaryIdentity: 'sha256:' + 'b'.repeat(64)},
    {...f.denial, validUntil: 99}, {...f.denial, observedAt: 101},
    {...f.denial, kind: 'operator_claimed_zero' as typeof f.denial.kind},
    {...f.denial, route: 'siwc' as typeof f.denial.route},
  ]) {
    f.spend(denial);
    assert.equal(f.controller.view().reason, 'observation_unknown');
    await assert.rejects(f.controller.observeCapacity(), /observation_unknown/);
    await assert.rejects(f.controller.request(input(f.controller), () => true));
    assert.equal(marker(f.path), 'empty');
  }
  f.spend(f.denial);
  for (const credits of [false, null]) {
    f.credits(credits);
    assert.equal(f.controller.view().reason, 'observation_unknown');
    await assert.rejects(f.controller.observeCapacity(), /observation_unknown/);
    await assert.rejects(f.controller.request(input(f.controller), () => true));
    assert.equal(marker(f.path), 'empty');
  }
  f.credits(true);

  const observations = f.selectedAccount().observations;
  for (const input of [
    [], observations.slice(0, 1), [observations[0]!, observations[0]!],
    observations.map(o => ({...o, status: 'unknown' as const})),
    observations.map(o => ({...o, status: 'limited' as const, resetsAt: 145})),
    observations.map(o => ({...o, topologyRevision: o.topologyRevision + 1})),
    observations.map(o => ({...o, validUntil: 99})),
  ]) {
    f.updateAccount({ observations: input });
    await assert.rejects(f.controller.observeCapacity(), /observation_unknown/);
    assert.equal(f.controller.view().requestAvailable, false);
  }
  f.updateAccount({ observations });
  const runtime = f.runtime();
  f.updateRuntime({agent: {...runtime.agent, kind: 'opencode'}});
  await assert.rejects(f.controller.observeCapacity(), /observation_unknown/);
  f.updateRuntime(runtime);
  await f.controller.observeCapacity();
  f.changeScope();
  assert.equal(f.controller.view().phase, 'locked');
  assert.equal(f.controls.spawn, 0);
  assert.deepEqual(holds(f.path), []);
});

test('Issue #61: spend proof revoked after durable claim keeps same slot held; a later refresh is no retry', { skip }, async t => {
  const f = await initiallyReady(t);
  f.controls.beforeActivate = () => f.spend(null);
  const response = await f.controller.request(input(f.controller), () => true);
  assert.equal(response.requestAvailable, false);
  await wait(f.controller, 'reconciling');
  f.spend(f.denial);
  await assert.rejects(f.controller.observeCapacity(), /pilot_claimed/);
  await assert.rejects(f.controller.request(input(f.controller), () => true));
  assert.equal(f.controls.spawn, 1); // fake standby only; no activated process/turn
  assert.equal(f.controls.activate, 0);
  const position = f.controller.position();
  await f.controller.close();
  const reopened = new SelfHostController(f.connection, position);
  try { await assert.rejects(reopened.request(input(reopened), () => true)); }
  finally { await reopened.close(); }
});

test('Issue #61: unknown local claim cannot be converted to launch authority by rereading it', { skip }, async t => {
  const f = await initiallyReady(t);
  const request = input(f.controller);
  const ready = f.controller.view();
  // A deterministic failure while writing the sidecar, without violating its
  // bound schema. The exact trigger blocks claim before booking/launch.
  const db = new DatabaseSync(join(f.connection.isolatedRoot, 'request.sqlite'));
  try {
    db.exec("CREATE TRIGGER fail_write BEFORE UPDATE ON pilot_request BEGIN SELECT RAISE(ABORT,'forced_ambiguous'); END");
    // Install only after request's ready reads so it hits the claim transaction.
    db.exec('DROP TRIGGER fail_write');
    let count = 0;
    await assert.rejects(f.controller.request(request, () => {
      if (++count === 1) db.exec("CREATE TRIGGER fail_write BEFORE UPDATE ON pilot_request BEGIN SELECT RAISE(ABORT,'forced_ambiguous'); END");
      return true;
    }));
    db.exec('DROP TRIGGER fail_write');
  } finally { db.close(); }
  assert.equal(ready.phase, 'ready');
  assert.equal(f.controller.view().reason, 'commit_unknown');
  assert.equal(f.controls.spawn, 0);
  await assert.rejects(f.controller.request(input(f.controller), () => true));
  await assert.rejects(f.controller.observeCapacity(), /pilot_claimed/);
});

test('only isolated fixed #61 policy can obtain an explicit opt-in; ordinary quota retains absolute counts', { skip }, async t => {
  const f = await initiallyReady(t);
  const { pinned } = f.connection;
  for (const changed of [{ issueNumber: 62 }, { repositoryId: '2' }, { issueExternalId: '999' },
    { issueDigest: 'sha256:' + 'b'.repeat(64) }]) {
    assert.throws(() => pinPilot({ ...pinned.plan, ...changed }, pinned.policy));
  }
  assert.throws(() => pinPilot({ ...pinned.plan, spec: { ...pinned.plan.spec,
    diff: { ...pinned.plan.spec.diff, head: 'b'.repeat(40), base: 'b'.repeat(40) } } }, pinned.policy), /pilot_local_attempt_scope/);
  assert.throws(() => new QuotaManager(':memory:', f.connection.services.clock, { kind: issue61OneShot }));
  const other = await initiallyReady(t);
  const cap = scopedIssue61Admission(f.path, f.spec, () => true);
  // Use a second *real* SchedulerDatabase connection with its actual path.
  const otherDatabase = new SchedulerDatabase(other.path, other.controller.position());
  try { assert.throws(() => new QuotaManager(otherDatabase, f.connection.services.clock, cap), /quota_local_pilot_policy/); }
  finally { otherDatabase.db.close(); }
  const ordinary = await pilotFixture(t);
  ordinary.unknown();
  await ordinary.controller.enable();
  await ordinary.controller.observeCapacity();
  assert.equal(ordinary.controller.view().requestAvailable, false);
  await assert.rejects(ordinary.controller.request(input(ordinary.controller), () => true));
  assert.equal(ordinary.controls.spawn, 0);
});
