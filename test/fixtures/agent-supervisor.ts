// Isolated real Scheduler / Gate / WAL / Supervisor. Only the process and ACP
// service are simulated; no process launch, credentials or network connection.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectRegistry } from '../../src/v2/project-registry/index.ts';
import type { RecoveryFeed } from '../../src/v2/session-recovery/index.ts';
import { Scheduler } from '../../src/v2/scheduler/index.ts';
import { deferred } from '../../src/v2/fakes.ts';
import { OpenCodeAdapter, type Observation, type Result, type SyntheticPort } from '../../src/v2/opencode/adapter.ts';
import type { ProcessHost, ProcessIdentity, WorkerHandle } from '../../src/v2/supervisor/ports.ts';
import { id } from './owned.ts';
import { audit, query, syntheticSources } from './scheduler.ts';

export async function agentSupervisor(t: { after(fn: () => void): void }, loseAck = false) {
  const source = await syntheticSources({ canary: true });
  const projects = new ProjectRegistry(source.entries.map(item => item.profile), {
    read: id => source.entries.find(item => item.task.projectId === id)?.observation ?? null,
  }, source.clock);
  for (const row of source.entries) projects.register(row.project);
  const dir = mkdtempSync(join(tmpdir(), 'synthetic-agent-'));
  const path = join(dir, 'scheduler.db');
  const f = { ...source, path, rows: (sql: string) => query(path, sql) };
  const schedulers = new Set<Scheduler>();
  t.after(() => {
    for (const instance of schedulers) instance.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { b, services } = f;
  const { agent, plan, account, runtime } = b;
  const { adapterVersion, protocolVersion, binaryIdentity } = agent;
  const { route } = plan;
  assert.equal(agent.kind, 'opencode');
  const scope = { server: randomUUID(), database: randomUUID(), version: 'fixture', binaryIdentity, protocolVersion };
  const identity = { status: 'verified' as const, providerId: account.providerId,
    subject: account.subject, billingScope: account.billingScope };
  const proofs = [...runtime.capabilities, { ...runtime.capabilities[0]!,
    id: id<'capability'>(9301), operation: 'cancel' as const }];
  const profile = { ...scope, identity, route, proofs, adapterVersion };
  const observation: Observation = { ...scope, active: identity, effectiveRoute: route, idle: true,
    billing: 'included_only', autoPurchase: false, credentialSource: 'managed', managed: true, loadSession: false, cancel: true };
  const calls = { spawn: 0, activate: 0, prompt: 0, cancel: 0 };
  const preparing = deferred<void>(), resume = deferred<void>(), started = deferred<void>();
  const result = deferred<Result | null>(), quiescent = deferred<boolean>();
  const exited = deferred<{ code: number; signal: null }>();
  let process: ProcessIdentity | undefined;
  let stopped = false, gone = false, reconciled = false;
  let stop: (() => Promise<void>) | undefined;
  let cancellation: Promise<void> | undefined;
  const host: ProcessHost = {
    boot: 'synthetic', requiresBoundContext: true,
    spawn(key, spec, intent, input, context) {
      assert.ok(context);
      assert.deepEqual(context.execution.launchIntent, intent);
      assert.equal(context.execution.attempt.status, 'launching');
      assert.deepEqual(query(f.path, "SELECT json_extract(state,'$.decision.kind') AS phase FROM launches"), [{ phase: 'spent' }]);
      calls.spawn++;
      process = { ...key, pid: 2501, group: 2501 };
      const port: SyntheticPort = {
        mode: 'synthetic', now: f.clock.now,
        async switchIdle() { assert.fail('implicit switch'); },
        async inspect() { return observation; },
        assertCurrent(owner) {
          assert.deepEqual(owner, intent);
          assert.ok(!stopped);
          // Recheck real controls, approval, quota hold and durable ownership
          // via the Scheduler. The projections below alone cannot grant start.
          context.assertCurrent();
          const project = projects.launch(spec);
          const current = services.accounts.forDispatch(route, agent);
          return { current: true, execution: context.execution,
            facts: { ...runtime, ...project, capabilities: proofs, globallyPaused: false,
              continuation: { kind: 'fresh' }, backend: { kind: 'remote', ...current,
                spendAuthorized: true, extraSpendAuthorized: false, pools: f.policy.quota!.pools.filter(
                  p => route.backend.quotaPoolIds.includes(p.id)) } } };
        },
        async prepare(expected, requested) {
          assert.deepEqual(expected, observation);
          assert.deepEqual(requested, spec);
          preparing.resolve();
          await resume.promise;
          return { origin: 'created', previouslyKnown: false, scope: spec.scope,
            session: { status: 'active', revision: 0, nativeId: 'synthetic-acp', id: id(9302),
              createdBy: spec.attemptId, taskId: spec.scope.taskId, route,
              namespace: spec.sessionNamespace, worktree: spec.worktree } };
        },
        async prompt(expected, requested, owner, prepared, value) {
          assert.deepEqual(expected, observation);
          assert.deepEqual(requested, spec);
          assert.deepEqual(owner, intent);
          assert.deepEqual(value, input);
          assert.equal(calls.activate, 1);
          calls.prompt++;
          return { nativeId: prepared.session.nativeId, progress: ['planning'], result: result.promise,
            quiescent: quiescent.promise, async cancel() { calls.cancel++; } };
        },
      };
      const adapter = new OpenCodeAdapter(profile, port, context.execution);
      let reject!: (error: unknown) => void;
      let accept!: (run: Awaited<WorkerHandle['acknowledged']>) => void;
      const acknowledged: WorkerHandle['acknowledged'] = new Promise((resolve, fail) => { accept = resolve; reject = fail; });
      return {
        identity: process, exited: exited.promise, acknowledged,
        abandon() { stopped = true; },
        activate() {
          calls.activate++;
          assert.equal(calls.prompt, 0);
          assert.deepEqual(query(f.path, "SELECT json_extract(state,'$.decision.process.nonce') AS nonce FROM launches"),
            [{ nonce: key.nonce }]);
          void adapter.start(spec, intent, input).then(run => {
            stop = () => adapter.cancel(intent);
            if (loseAck) throw new Error('synthetic_lost_ack');
            accept({ run, effectiveRoute: structuredClone(observation.effectiveRoute) });
            started.resolve();
          }).catch(reject);
        },
      };
    },
    async inspect(key, actual) {
      assert.equal(key.nonce, process?.nonce);
      assert.deepEqual(actual, process);
      return gone ? { status: 'empty', members: [] } : { status: 'live', members: [process!.pid] };
    },
    requestStop(actual) {
      assert.deepEqual(actual, process);
      stopped = true;
      cancellation = stop?.();
    },
  };
  const ports = { ...services, projects, host, runtime: spec => spec.attemptId === plan.attemptId ? { ...runtime, capabilities: proofs } : null,
    external: { async verify(record) {
      assert.equal(record.intent.attemptId, plan.attemptId);
      return reconciled && gone ? 'terminated_and_reconciled' : 'unknown';
    } } } satisfies typeof services;
  const scheduler = new Scheduler(path, 'create', f.policy, ports);
  schedulers.add(scheduler);
  for (const observation of b.samples) scheduler.observe({ observation, remaining: 2, source: 'official' });
  await scheduler.control(b.repo, 'resume', audit);
  await scheduler.setPaused(false, audit);
  function reopen(feed?: RecoveryFeed) {
    const position = scheduler.position();
    scheduler.close();
    schedulers.delete(scheduler);
    const next = new Scheduler(path, position, f.policy, { ...ports, feed });
    schedulers.add(next);
    return next;
  }
  const job = await scheduler.dispatch(b.ticket, audit);
  assert.equal(job.kind, 'committed', JSON.stringify(job));
  assert.equal(await Promise.race([preparing.promise, job.done]), undefined);
  return { f, scheduler, reopen, job, calls, resume, result, quiescent, observation,
    async start() {
      resume.resolve();
      assert.equal(await Promise.race([started.promise, job.done]), undefined);
    },
    async cancel() {
      const held = await scheduler.cancel(job.intent, audit);
      await cancellation;
      return held;
    },
    exit() { gone = true; exited.resolve({ code: 0, signal: null }); },
    reconcile() { reconciled = true; },
  };
}
