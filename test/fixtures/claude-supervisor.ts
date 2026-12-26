import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { AccountManager } from '../../src/v2/account-manager/index.ts';
import { SyntheticClaudeAdapter, type ClaudeFrame, type ClaudeRequest, type SyntheticConnection } from '../../src/v2/claude/adapter.ts';
import { deferred } from '../../src/v2/fakes.ts';
import type { Session } from '../../src/v2/model.ts';
import { ProjectRegistry } from '../../src/v2/project-registry/index.ts';
import { Scheduler, type Services, type Ticket } from '../../src/v2/scheduler/index.ts';
import type { ProcessHost, ProcessIdentity, WorkerHandle } from '../../src/v2/supervisor/ports.ts';
import { FakeCredentials } from './account-manager.ts';
import { capability, id } from './owned.ts';
import { audit, query, syntheticSources } from './scheduler.ts';

// One synthetic worker at a time. No OS process, credential store or SDK is opened.
export async function claudeStack(t: TestContext, remaining = 3) {
  const f = await syntheticSources({});
  const { a, clock } = f;
  const agent = { ...a.agent, kind: 'claude_code' as const };
  const route = { ...a.plan.route, effort: null };
  const spec = { ...a.plan, route };
  const ticket = { ...a.ticket, spec };
  const identity = { status: 'verified' as const, subject: a.account.subject,
    providerId: a.account.providerId, billingScope: a.account.billingScope };
  const proofs = (['execute', 'native_resume', 'cancel'] as const).map((operation, i) => ({
    ...capability, route, operation, id: id<'capability'>(9400 + i),
  }));
  const runtime = { ...a.runtime, agent, capabilities: proofs };
  const projects = new ProjectRegistry([{ ...a.profile, routes: [{ id: 'primary', route }] }],
    { read: () => a.observation }, clock);
  projects.register(a.project);
  const credentials = new FakeCredentials();
  const accounts = new AccountManager(credentials, clock);
  accounts.register({ agent, account: a.account, profileId: a.profileId,
    namespace: spec.sessionNamespace, method: 'official_cli' });
  credentials.responses.set(a.profileId, probe => ({ probe, isolated: true, authorization: 'authorized',
    model: 'available', effort: 'provider_default', observations: a.samples, identity,
    observedAt: clock.now(), validUntil: 200 }));
  await accounts.connect(route, agent);
  const quota = f.policy.quota!;
  const policy = { ...f.policy, repositories: f.policy.repositories.filter(r => r.id === a.repo), quota: { ...quota, routes: quota.routes.map(entry =>
    entry.route.agentId === agent.id ? { ...entry, route } : entry) } };
  const dir = mkdtempSync(join(tmpdir(), 'claude-stack-'));
  const path = join(dir, 'scheduler.db');
  const instances = new Set<Scheduler>();
  t.after(() => {
    for (const instance of instances) instance.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const rows = (sql: string) => query(path, sql);
  const requests: ClaudeRequest[] = [];
  const nativeId = id<'native'>(9405);
  let session: Session | undefined;
  const connection: Pick<SyntheticConnection, 'method' | 'billing' | 'autoPurchase' | 'identity' | 'savedSession'> = {
    method: 'claude_ai', billing: 'included_only', autoPurchase: false, identity, savedSession: null,
  };
  const calls = { spawn: 0, interrupt: 0 };
  const cycle = () => ({
    inspecting: deferred<void>(), proceed: deferred<void>(), queried: deferred<void>(),
    finish: deferred<'eof' | 'credits' | 'interrupted'>(), exited: deferred<{ code: number; signal: null }>(),
    terminated: false, reconciled: false, stopped: false,
  });
  let active = cycle();
  let process: ProcessIdentity | undefined;
  let interrupt: (() => Promise<void>) | undefined;
  let stopping: Promise<void> | undefined;
  const host: ProcessHost = {
    boot: 'synthetic', requiresBoundContext: true,
    spawn(key, plan, intent, input, context) {
      assert.ok(context);
      assert.deepEqual(context.execution.launchIntent, intent);
      const c = active;
      const pid = 2600 + ++calls.spawn;
      process = { ...key, pid, group: pid };
      interrupt = undefined;
      const adapter = new SyntheticClaudeAdapter({
        mode: 'synthetic', now: clock.now,
        current(owner) {
          assert.deepEqual(owner, intent);
          assert.ok(!c.stopped);
          // This Scheduler fence checks the live launch, controls and quota holds.
          context.assertCurrent();
          return { ...runtime, ...projects.launch(plan), globallyPaused: false,
            continuation: session ? { kind: 'native_resume', session } : { kind: 'fresh' },
            backend: { kind: 'remote', ...accounts.forDispatch(route, agent), spendAuthorized: true,
              extraSpendAuthorized: false, pools: quota.pools.filter(pool => route.backend.quotaPoolIds.includes(pool.id)) } };
        },
        async inspect(actual) {
          c.inspecting.resolve();
          await c.proceed.promise;
          return { actual, ...connection, models: [route.model],
            async interrupt() { calls.interrupt++; },
            query(request) {
              requests.push(request);
              c.queried.resolve();
              return (async function* (): AsyncGenerator<ClaudeFrame> {
                const session_id = nativeId;
                yield { type: 'system', subtype: 'init', model: route.model, session_id };
                yield { type: 'assistant', session_id };
                const outcome = await c.finish.promise;
                if (outcome === 'eof') return;
                if (outcome === 'credits') yield { type: 'rate_limit_event', errorCode: 'credits_required', session_id };
                yield { type: 'result', subtype: outcome === 'credits' ? 'error' : 'interrupted', is_error: true, session_id };
              })();
            },
          };
        },
      }, { transport: 'sdk', route, agent, identity, proofs },
      { execution: context.execution, checkpointId: id<'checkpoint'>(9406) });
      const activation = deferred<void>();
      const acknowledged: WorkerHandle['acknowledged'] = activation.promise.then(async () => {
        const run = await adapter.start(plan, intent, input);
        interrupt = () => adapter.cancel(intent);
        return { run, effectiveRoute: route };
      });
      return { identity: process, acknowledged, exited: c.exited.promise,
        activate() { activation.resolve(); }, abandon() { c.stopped = true; } };
    },
    async inspect(key, actual) {
      assert.equal(key.nonce, process?.nonce);
      assert.deepEqual(actual, process);
      return active.terminated ? { status: 'empty', members: [] } : { status: 'live', members: [process!.pid] };
    },
    requestStop(actual) {
      assert.deepEqual(actual, process);
      active.stopped = true;
      stopping = interrupt?.();
    },
  };
  const services: Services = { ...f.services, projects, accounts, host,
    runtime: target => target.scope.projectId === a.project.id ? runtime : null,
    external: { async verify(record) {
      return record.decision?.kind === 'spent' && record.decision.process?.nonce === process?.nonce
        && active.terminated && active.reconciled ? 'terminated_and_reconciled' : 'unknown';
    } },
    recovery: binding => ({ binding, session, observedAt: clock.now(), validUntil: 150,
      currentPolicyRevision: spec.scope.policyRevision, evidenceRef: 'fixture/recovery',
      reason: { kind: 'human_recovery', actorId: 'operator' } }),
  };
  const scheduler = new Scheduler(path, 'create', policy, services);
  instances.add(scheduler);
  for (const observation of a.samples) scheduler.observe({ observation, remaining, source: 'official' });
  await scheduler.control(a.repo, 'resume', audit);
  await scheduler.setPaused(false, audit);
  async function dispatch(next: Ticket = ticket) {
    const c = active = cycle();
    const job = await scheduler.dispatch(next, audit);
    assert.equal(job.kind, 'committed', JSON.stringify(job));
    assert.equal(await Promise.race([c.inspecting.promise, job.done]), undefined);
    return { job, c,
      async start() {
        c.proceed.resolve();
        assert.equal(await Promise.race([c.queried.promise, job.done]), undefined);
      },
      async cancel() {
        const held = await scheduler.cancel(job.intent, audit);
        await stopping;
        return held;
      },
      async recover(reconciled: boolean) {
        c.terminated = true;
        c.exited.resolve({ code: 0, signal: null });
        c.reconciled = reconciled;
        return scheduler.recover(job.intent, audit);
      },
    };
  }
  return { f, scheduler, accounts, ticket, requests, calls, connection, rows, dispatch, nativeId,
    save(value: Session) { session = value; connection.savedSession = structuredClone(value); } };
}
