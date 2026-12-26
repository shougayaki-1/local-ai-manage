import assert from 'node:assert/strict';
import test from 'node:test';
import { agentSupervisor } from './fixtures/agent-supervisor.ts';
import { checkpoint } from './fixtures/owned.ts';
import { audit } from './fixtures/scheduler.ts';

test('OpenCode cancellation requests do not free a reservation without independent proof', async t => {
  const s = await agentSupervisor(t);
  await s.start();
  assert.equal((await s.cancel()).kind, 'hold');
  assert.deepEqual(s.calls, { spawn: 1, activate: 1, prompt: 1, cancel: 1 });
  s.result.resolve({ kind: 'cancelled' });
  assert.equal((await s.job.done).kind, 'hold');
  assert.deepEqual(s.f.rows('SELECT state FROM holds'), [{ state: 'held' }]);
  s.quiescent.resolve(true);
  s.exit();
  assert.equal((await s.scheduler.recover(s.job.intent, audit)).kind, 'hold');
  s.reconcile();
  assert.equal((await s.scheduler.recover(s.job.intent, audit)).kind, 'settled');
  assert.deepEqual(s.f.rows('SELECT state FROM holds'), [{ state: 'used' }]);
  assert.deepEqual(s.f.rows('SELECT 1 FROM deliveries WHERE NOT ack'), []);
  assert.equal(s.scheduler.view().status, 'idle');
});

for (const effect of ['pause', 'disable', 'revoke', 'expire', 'cancel', 'globalPause', 'purchase', 'environment'] as const) {
  test('OpenCode: ' + effect + ' during metadata preparation prevents prompt delivery', async t => {
    const s = await agentSupervisor(t);
    const { f, scheduler, job } = s;
    if (effect === 'revoke') f.accounts.invalidate(f.b.profileId, 1);
    else if (effect === 'expire') f.setNow(150);
    else if (effect === 'globalPause') await scheduler.setPaused(true, audit);
    else if (effect === 'purchase') s.observation.autoPurchase = true;
    else if (effect === 'environment') s.observation.credentialSource = 'environment';
    else if (effect === 'cancel') assert.equal((await s.cancel()).kind, 'hold');
    else await scheduler.control(f.b.repo, effect, audit);
    s.resume.resolve();
    assert.equal((await job.done).kind, 'hold');
    assert.deepEqual(s.calls, { spawn: 1, activate: 1, prompt: 0, cancel: 0 });
    assert.deepEqual(f.rows('SELECT state FROM holds'), [{ state: 'held' }]);
    assert.equal(scheduler.view().activeJobs.length, 1);
  });
}

test('a lost OpenCode acknowledgement across reopen never recreates a launch permit', async t => {
  const s = await agentSupervisor(t, true);
  s.resume.resolve();
  assert.equal((await s.job.done).kind, 'hold');
  assert.equal(s.calls.prompt, 1);
  const reopened = s.reopen();
  assert.equal((await reopened.dispatch(s.f.b.ticket, audit)).kind, 'hold');
  assert.equal((await reopened.recover(s.job.intent, audit)).kind, 'hold');
  assert.equal(s.calls.spawn, 1);
  assert.equal(s.calls.prompt, 1);
  assert.deepEqual(s.f.rows('SELECT state FROM holds'), [{ state: 'held' }]);
  s.result.resolve(null);
  s.quiescent.resolve(true);
});

test('an early ACP completion preserves ordered journal events and the originating pool', async t => {
  const s = await agentSupervisor(t);
  const poolId = s.f.b.plan.route.backend.quotaPoolIds[0]!;
  s.result.resolve({ kind: 'provider', code: 'quota', poolId, resetsAt: null });
  await s.start();
  assert.equal((await s.job.done).kind, 'hold');
  s.quiescent.resolve(true);
  s.exit();
  s.reconcile();
  assert.equal((await s.scheduler.recover(s.job.intent, audit)).kind, 'settled');
  assert.deepEqual(s.f.rows(`SELECT json_extract(payload,'$.report.sequence') AS seq
    FROM deliveries WHERE seq IS NOT NULL ORDER BY position`), [{ seq: 3 }, { seq: 1 }, { seq: 2 }]);
  assert.deepEqual(s.f.rows(`SELECT json_extract(item,'$.kind') AS kind,
    json_extract(item,'$.sequence') AS seq FROM journal WHERE stream='events' ORDER BY position`),
  [{ kind: 'session', seq: 1 }, { kind: 'progress', seq: 2 }, { kind: 'complete', seq: 3 }]);
  assert.deepEqual(s.f.rows(`SELECT t.id, json_extract(c.payload,'$.value.execution.task.status') AS status
    FROM tasks t JOIN changes c ON c.id=t.head`), [{ id: s.f.b.task.id, status: 'quota_wait' }]);
  assert.deepEqual(s.f.rows("SELECT json_extract(payload,'$.report.outcome.error.poolId') AS pool FROM deliveries WHERE pool IS NOT NULL"),
    [{ pool: poolId }]);
  assert.deepEqual(s.f.rows('SELECT 1 FROM deliveries WHERE NOT ack'), []);
  assert.deepEqual(s.f.rows('SELECT state FROM holds'), [{ state: 'used' }]);
});

test('the ACP candidate ID cannot replace a separately retained seal', async t => {
  const s = await agentSupervisor(t);
  const { attemptId, scope, worktree } = s.f.b.plan;
  const seal = { ...checkpoint, attemptId, scope, worktree };
  await s.start();
  s.result.resolve({ kind: 'end_turn', checkpoint: structuredClone(seal) });
  s.quiescent.resolve(true);
  s.exit();
  s.reconcile();
  assert.equal((await s.job.done).kind, 'hold');
  assert.deepEqual(s.f.rows('SELECT state FROM holds'), [{ state: 'held' }]);
  const reopened = s.reopen({ async seal(channel, id) {
    assert.deepEqual(channel.intent, s.job.intent);
    assert.equal(id, seal.id);
    return { ...channel, checkpoint: seal };
  } });
  assert.equal((await reopened.recover(s.job.intent, audit)).kind, 'settled');
  assert.equal(s.calls.spawn, 1);
  assert.equal(reopened.view().status, 'idle');
});
