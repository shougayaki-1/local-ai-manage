import assert from 'node:assert/strict';
import test from 'node:test';
import { claudeStack } from './fixtures/claude-supervisor.ts';
import type { Session } from '../src/v2/model.ts';
import { id } from './fixtures/owned.ts';
import { audit } from './fixtures/scheduler.ts';

test('Claude cancellation holds until independent proof', async t => {
  const s = await claudeStack(t);
  const run = await s.dispatch();
  await run.start();
  assert.equal((await run.cancel()).kind, 'hold');
  assert.equal(s.calls.interrupt, 1);
  run.c.finish.resolve('interrupted');
  assert.equal((await run.job.done).kind, 'hold');
  assert.equal((await run.recover(false)).kind, 'hold');
  assert.deepEqual(s.rows('SELECT state FROM holds'), [{ state: 'held' }]);
  assert.equal((await run.recover(true)).kind, 'settled');
  assert.deepEqual(s.rows('SELECT state FROM holds'), [{ state: 'used' }]);
});

test('Claude cannot launch with depleted pool', async t => {
  const s = await claudeStack(t, 0);
  assert.deepEqual(await s.scheduler.dispatch(s.ticket, audit), { kind: 'hold', reason: 'capacity', retryAt: null });
  assert.equal(s.calls.spawn, 0);
  assert.deepEqual(s.rows('SELECT state FROM holds'), []);
});

for (const effect of ['api_key', 'metered', 'purchase', 'pause', 'revoke', 'expire', 'drift'] as const) {
  test('Claude blocks ' + effect + ' between durable claim and query', async t => {
    const s = await claudeStack(t);
    const run = await s.dispatch();
    if (effect === 'api_key') s.connection.method = 'api_key';
    if (effect === 'metered') s.connection.billing = 'metered';
    if (effect === 'purchase') s.connection.autoPurchase = true;
    if (effect === 'pause') await s.scheduler.control(s.f.a.repo, 'pause', audit);
    if (effect === 'revoke') s.accounts.invalidate(s.f.a.profileId, 1);
    if (effect === 'expire') s.f.setNow(150);
    if (effect === 'drift') s.connection.identity = { status: 'verified', providerId: s.f.b.account.providerId,
      subject: s.f.b.account.subject, billingScope: s.f.b.account.billingScope };
    run.c.proceed.resolve();
    assert.equal((await run.job.done).kind, 'hold');
    assert.equal(s.requests.length, 0);
    assert.equal(s.calls.spawn, 1);
    assert.deepEqual(s.rows('SELECT state FROM holds'), [{ state: 'held' }]);
    assert.equal((await s.scheduler.dispatch(s.ticket, audit)).kind, 'hold');
    assert.equal(s.calls.spawn, 1);
  });
}

for (const outcome of ['eof', 'credits', 'interrupted'] as const) {
  test(({
    eof: 'Claude EOF cannot prove completion or authorize a replacement',
    credits: 'Claude credits persist as a billing block, never as quota recovery',
    interrupted: 'Claude resumes a journaled session only under a new, approved attempt',
  })[outcome], async t => {
    const s = await claudeStack(t);
    const run = await s.dispatch();
    await run.start();
    run.c.finish.resolve(outcome);
    assert.equal((await run.job.done).kind, 'hold');
    const recovered = await run.recover(true);
    const status = s.rows("SELECT json_extract(c.payload,'$.value.execution.task.status') AS status FROM tasks t JOIN changes c ON c.id=t.head");
    const events = s.rows("SELECT json_extract(item,'$.kind') AS kind FROM journal WHERE stream='events' ORDER BY position");
    if (outcome === 'eof') {
      assert.equal(recovered.kind, 'hold');
      assert.deepEqual(status, [{ status: 'reconcile_required' }]);
      assert.deepEqual(events, [{ kind: 'session' }, { kind: 'progress' }]);
      assert.equal((await s.scheduler.dispatch(s.ticket, audit)).kind, 'hold');
      assert.equal(s.calls.spawn, 1);
      return;
    }
    assert.equal(recovered.kind, 'settled');
    assert.deepEqual(events, [{ kind: 'session' }, { kind: 'progress' }, { kind: 'complete' }]);
    assert.deepEqual(status, [{ status: 'blocked' }]);
    assert.deepEqual(s.rows('SELECT 1 FROM deliveries WHERE NOT ack'), []);
    if (outcome === 'credits') {
      assert.deepEqual(s.rows(`SELECT json_extract(item,'$.outcome.error.kind') AS error FROM journal
        WHERE stream='events' AND json_extract(item,'$.kind')='complete'`), [{ error: 'billing_blocked' }]);
      assert.equal(s.requests.length, 1);
      return;
    }
    const row = s.rows("SELECT json_extract(item,'$.session') AS session FROM journal WHERE stream='events' ORDER BY position LIMIT 1")[0]!;
    const saved: Session = { ...JSON.parse(String(row.session)), status: 'resumable' };
    assert.equal(saved.nativeId, s.nativeId);
    assert.equal(saved.createdBy, run.job.intent.attemptId);
    s.save(saved);
    s.f.setNow(102);
    const retry = { previous: run.job.intent, priority: 1, spec: { ...s.ticket.spec,
      attemptId: id<'attempt'>(9490), reservationId: id<'reservation'>(9491), fence: 'retry-claude',
      intent: { kind: 'native_resume' as const, sessionId: saved.id } },
      input: { kind: 'native_resume' as const, nativeId: saved.nativeId, prompt: 'continue' } };
    assert.equal((await s.scheduler.dispatch({ ...retry, input: { ...retry.input, nativeId: id(9492) } }, audit)).kind, 'hold');
    assert.equal(s.calls.spawn, 1);
    const next = await s.dispatch(retry);
    await next.start();
    assert.deepEqual(s.requests.map(r => r.resume), [undefined, saved.nativeId]);
    assert.equal(s.requests[1]!.owner.attemptId, retry.spec.attemptId);
    assert.deepEqual(s.requests[1]!.worktree, saved.worktree);
    next.c.finish.resolve('interrupted');
    assert.equal((await next.job.done).kind, 'hold');
    assert.equal((await next.recover(true)).kind, 'settled');
    assert.deepEqual(s.rows('SELECT state FROM holds'), [{ state: 'used' }, { state: 'used' }]);
  });
}
