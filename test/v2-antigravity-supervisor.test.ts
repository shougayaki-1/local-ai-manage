import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AccountManager } from '../src/v2/account-manager/index.ts';
import { syntheticAntigravity, type FixtureHost, type Protocol, type Terminal } from '../src/v2/antigravity/adapter.ts';
import { deferred } from '../src/v2/fakes.ts';
import { Scheduler, type Services } from '../src/v2/scheduler/index.ts';
import type { ProcessHost, ProcessIdentity } from '../src/v2/supervisor/ports.ts';
import { id } from './fixtures/owned.ts';
import { audit, query, syntheticSources } from './fixtures/scheduler.ts';

// Real Scheduler, Gate, Supervisor and SQLite, with a synthetic process and no CLI.
async function stack(t: TestContext, protocol: Protocol) {
  const { a, services, policy, credentials, clock } = await syntheticSources({});
  const { plan, account, profileId, repo, ticket } = a;
  const { route, attemptId } = plan;
  const versions = { adapterVersion: 'agy.synthetic.2', protocolVersion: protocol, binaryIdentity: 'agy.fixture' };
  const agent = { ...a.agent, kind: 'antigravity' as const, ...versions };
  const capabilities = (['execute', 'cancel'] as const).map((operation, index) => ({
    ...a.runtime.capabilities[0]!, operation, ...versions, id: id<'capability'>(9201 + index),
  }));
  const runtime = { ...a.runtime, agent, capabilities };
  const accounts = new AccountManager(credentials, clock);
  accounts.register({ account, agent, profileId, namespace: plan.sessionNamespace, method: 'official_cli' });
  await accounts.connect(route, agent);
  const session = { status: 'active' as const, revision: 1, nativeId: 'synthetic-agy', id: id<'session'>(9210),
    createdBy: attemptId, taskId: plan.scope.taskId, route, namespace: plan.sessionNamespace, worktree: plan.worktree };
  const dir = mkdtempSync(join(tmpdir(), 'agy-stack-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'scheduler.db');
  const rows = (sql: string) => query(path, sql);
  const result = deferred<Terminal | null>(), started = deferred<void>();
  const exited = deferred<{ code: number; signal: null }>();
  const calls = { spawn: 0, open: 0, cancel: 0 };
  let process: ProcessIdentity | undefined;
  let gone = false, reconciled = false;
  let stop: (() => Promise<void>) | undefined, cancellation: Promise<void> | undefined;
  const host: ProcessHost = {
    boot: 'synthetic', requiresBoundContext: true,
    spawn(key, spec, intent, input, context) {
      assert.ok(context);
      assert.deepEqual(context.execution.launchIntent, intent);
      assert.deepEqual(rows("SELECT json_extract(state,'$.decision.kind') AS phase FROM launches"), [{ phase: 'spent' }]);
      calls.spawn++;
      process = { ...key, pid: 2601, group: 2601 };
      const { workerId, ownerEpoch, reservationId, fence } = intent;
      const owner = { attemptId, workerId, ownerEpoch, reservationId, fence };
      const port: FixtureHost = {
        mode: 'synthetic', now: clock.now, permit: { owner }, stopped: () => gone,
        current(request) {
          assert.deepEqual(request, owner);
          context.assertCurrent();
          const project = services.projects.launch(spec);
          const current = accounts.forDispatch(route, agent);
          return { execution: context.execution, autoPurchase: false,
            facts: { ...runtime, ...project, globallyPaused: false, continuation: { kind: 'fresh' },
              backend: { kind: 'remote', ...current, spendAuthorized: true, extraSpendAuthorized: false,
                pools: policy.quota!.pools.filter(p => route.backend.quotaPoolIds.includes(p.id)) } } };
        },
        session: () => calls.open ? session : null, checkpoint: () => null,
        open(address) {
          assert.deepEqual(address, { protocol, attemptId });
          calls.open++;
          return { result: result.promise, async cancel() { calls.cancel++; } };
        },
      };
      const adapter = syntheticAntigravity(protocol, context.execution, port);
      const activate = deferred<void>();
      const acknowledged = activate.promise.then(async () => {
        const run = await adapter.start(spec, owner, input);
        stop = () => adapter.cancel!(owner);
        started.resolve();
        return { run, effectiveRoute: route };
      });
      return { identity: process, exited: exited.promise, acknowledged, abandon() {}, activate: activate.resolve };
    },
    async inspect(key, actual) {
      assert.equal(key.nonce, process?.nonce);
      assert.deepEqual(actual, process);
      return gone ? { status: 'empty', members: [] } : { status: 'live', members: [process!.pid] };
    },
    requestStop(actual) {
      assert.deepEqual(actual, process);
      cancellation = stop?.();
    },
  };
  const ports: Services = { ...services, accounts, host, runtime: s => s.attemptId === attemptId ? runtime : null,
    external: { async verify(record) {
      assert.equal(record.intent.attemptId, attemptId);
      return reconciled && gone ? 'terminated_and_reconciled' : 'unknown';
    } } };
  let scheduler = new Scheduler(path, 'create', policy, ports);
  t.after(() => scheduler.close());
  for (const observation of a.samples) scheduler.observe({ observation, remaining: 2, source: 'official' });
  await scheduler.control(repo, 'resume', audit);
  await scheduler.setPaused(false, audit);
  const job = await scheduler.dispatch(ticket, audit);
  assert.equal(job.kind, 'committed');
  assert.equal(await Promise.race([started.promise, job.done]), undefined);
  assert.equal(calls.open, 1);
  return { calls, rows, job, scheduler, result, ticket, repo, session, address: { protocol, attemptId },
    async cancel() {
      const held = await scheduler.cancel(job.intent, audit);
      await cancellation;
      return held;
    },
    exit() { gone = true; exited.resolve({ code: 0, signal: null }); },
    reconcile() { reconciled = true; return scheduler.recover(job.intent, audit); },
    reopen() {
      const position = scheduler.position();
      scheduler.close();
      scheduler = new Scheduler(path, position, policy, ports);
      return scheduler;
    },
  };
}

const copyright = { kind: 'diagnostic', text: '著作物に似る可能性があるため生成内容がフィルターされた' };
const retries = { kind: 'diagnostic', text: 'Output retries exhausted after 4 attempts' };
for (const [protocol, diagnostics, error] of [
  ['headless.fixture.1', [copyright, retries], 'copyright_filter'],
  ['acp.fixture.1', [copyright, retries], 'unknown_agent_error'],
  ['acp.fixture.1', [{ kind: 'policy', reason: 'safety' }], 'content_safety'],
] as const) {
  test(protocol + ' retains ' + error + ' without retry after independent exit and restart', async t => {
    const s = await stack(t, protocol);
    s.result.resolve({ ...s.address, session: s.session, kind: 'failed', diagnostics });
    assert.equal((await s.job.done).kind, 'hold');
    s.exit();
    assert.equal((await s.scheduler.recover(s.job.intent, audit)).kind, 'hold');
    assert.deepEqual(s.rows('SELECT DISTINCT state FROM holds'), [{ state: 'held' }]);
    assert.equal((await s.reconcile()).kind, 'settled');
    const reopened = s.reopen();
    assert.deepEqual(s.rows(`SELECT json_extract(c.payload, '$.value.execution.task.status') AS status,
      json_extract(c.payload, '$.value.execution.task.sessionId') AS session,
      json_extract(c.payload, '$.value.execution.task.repairsUsed') AS repairs,
      json_extract(c.payload, '$.value.execution.task.lastOutcome.error.kind') AS reason
      FROM tasks t JOIN changes c ON t.head=c.id`),
    [{ status: 'blocked', session: s.session.id, repairs: 0, reason: error }]);
    const events = s.rows("SELECT item FROM journal WHERE stream='events' ORDER BY position")
      .map(row => JSON.parse(String(row.item)));
    assert.deepEqual(events.map(e => e.kind), ['session', 'complete']);
    assert.deepEqual(events[0].session, s.session);
    assert.equal(events[1].outcome.error.kind, error);
    assert.doesNotMatch(JSON.stringify(events), /著作物|Output retries|do-not-store-prompt/);
    assert.equal((await reopened.dispatch(s.ticket, audit)).kind, 'hold');
    assert.equal(s.calls.spawn, 1);
    assert.equal(s.calls.open, 1);
  });
}

test('disable fences new admission but leaves the active ACP turn for explicit cancellation and proof', async t => {
  const s = await stack(t, 'acp.fixture.1');
  await s.scheduler.control(s.repo, 'disable', audit);
  assert.equal(s.calls.cancel, 0);
  assert.equal(s.scheduler.view().activeJobs.length, 1);
  assert.equal((await s.cancel()).kind, 'hold');
  assert.equal(s.calls.cancel, 1);
  s.result.resolve({ ...s.address, kind: 'interrupted', session: s.session });
  assert.equal((await s.job.done).kind, 'hold');
  assert.deepEqual(s.rows('SELECT DISTINCT state FROM holds'), [{ state: 'held' }]);
  s.exit();
  assert.equal((await s.reconcile()).kind, 'settled');
  assert.deepEqual(s.rows("SELECT json_extract(item,'$.outcome.kind') AS outcome FROM journal WHERE stream='events' AND json_extract(item,'$.kind')='complete'"),
    [{ outcome: 'interrupted' }]);
  assert.equal((await s.reopen().dispatch(s.ticket, audit)).kind, 'hold');
  assert.deepEqual(s.calls, { spawn: 1, open: 1, cancel: 1 });
});

for (const fault of ['protocol', 'worktree', 'eof'] as const) {
  test('Antigravity ' + fault + ' mismatch keeps the attempt unresolved despite exit proof', async t => {
    const s = await stack(t, 'headless.fixture.1');
    s.result.resolve(fault === 'eof' ? null : { ...s.address,
      protocol: fault === 'protocol' ? 'acp.fixture.1' : s.address.protocol,
      session: fault === 'worktree' ? { ...s.session, worktree: { ...s.session.worktree, identity: 'foreign' } } : s.session,
      kind: 'failed', diagnostics: [copyright] });
    assert.equal((await s.job.done).kind, 'hold');
    assert.equal((await s.cancel()).kind, 'hold');
    assert.equal(s.calls.cancel, 1);
    s.exit();
    assert.equal((await s.reconcile()).kind, 'hold');
    assert.deepEqual(s.rows("SELECT item FROM journal WHERE stream='events'"), []);
    assert.deepEqual(s.rows('SELECT DISTINCT state FROM holds'), [{ state: 'held' }]);
    const reopened = s.reopen();
    assert.equal((await reopened.recover(s.job.intent, audit)).kind, 'hold');
    assert.equal((await reopened.dispatch(s.ticket, audit)).kind, 'hold');
    assert.deepEqual(s.calls, { spawn: 1, open: 1, cancel: 1 });
  });
}
