import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { codexAppServerArguments } from '../src/v2/codex/adapter.ts';
import { deferred, fakeRun } from '../src/v2/fakes.ts';
import type { LaunchIntent } from '../src/v2/launch-intent.ts';
import type { Execution } from '../src/v2/lifecycle.ts';
import { ProjectRegistry } from '../src/v2/project-registry/index.ts';
import { Scheduler } from '../src/v2/scheduler/index.ts';
import { pinPilot } from '../src/v2/self-host/plan.ts';
import { glossaryBaseBranch, glossaryRepository } from '../src/v2/self-host/scope.ts';
import { inspectGlossary } from '../src/v2/self-host/worker-checkout.ts';
import { bindGlossaryWorker, glossaryReconciler, type WorkerMachine, type WorkerPlan,
  type WorkerPorts, type WorkerProof } from '../src/v2/self-host/worker-host.ts';
import type { Death, RecordState } from '../src/v2/supervisor/ports.ts';
import { id } from './fixtures/owned.ts';
import { audit, query, syntheticSources } from './fixtures/scheduler.ts';
import { workerSite } from './fixtures/worker-site.ts';

// Fake pipes and an unused inert file. No native Worker, provider, login,
// service GitHub, existing worktree or operational database is ever contacted.
async function fixture(t: TestContext) {
  const workspace = workerSite(t);
  const { site } = workspace;
  const clean = inspectGlossary(site, 'clean');
  const source = await syntheticSources({ canary: true });
  const { a, policy, clock } = source;
  const { agent, runtime, account, task } = a;
  const spec = { ...a.plan, worktree: clean.worktree, diff: clean.diff, maxInputBytes: 8192 };
  const { ownerEpoch, workerId } = runtime;
  const profiles = join(site.root, 'profiles');
  const home = join(profiles, a.profileId, '1');
  mkdirSync(home, { mode: 0o700, recursive: true });
  const tools = mkdtempSync(join(realpathSync(tmpdir()), 'unused-pinned-file-'));
  t.after(() => rmSync(tools, { recursive: true }));
  const binary = join(tools, 'never-executed');
  const marker = 'synthetic verification marker; not a real binary';
  writeFileSync(binary, marker);
  chmodSync(binary, 0o500);
  const binaryIdentity = 'sha256:' + createHash('sha256').update(marker).digest('hex');
  const issue = { ...a.project.issues[0]!, base: site.base, worktree: clean.worktree };
  const project = { ...a.project, repository: site.repository, clone: clean.clone, issues: [issue] };
  const projects = new ProjectRegistry([a.profile], {
    read: () => ({ ...a.observation, clone: clean.clone, repository: site.repository,
      worktree: clean.worktree, diff: clean.diff }),
  }, clock);
  projects.register(project);
  const pilot = pinPilot({
    version: 1, id: id(1501), repository: glossaryRepository, baseBranch: glossaryBaseBranch,
    actorId: 'fixture-operator', repositoryId: a.repo, issueNumber: issue.number, issueExternalId: issue.externalId,
    issueDigest: 'sha256:' + 'c'.repeat(64), task: { ...task, repairBudget: 0 }, spec,
  }, { ...policy, slots: 1, providers: [{ id: spec.route.providerId, slots: 1 }],
    repositories: [policy.repositories[0]!], quota: {
      pools: policy.quota!.pools.slice(0, 2).map(pool => ({ ...pool, accountIds: [account.id] })),
      routes: [policy.quota!.routes[0]!], budgets: [{ ...policy.quota!.budgets[0]!, accountIds: [account.id] }],
    } });
  const plan: WorkerPlan = { pilot, workerId, site, clean, binary, binaryIdentity, observer: 'independent-monitor' };
  const key = { boot: 'boot', supervisor: 'supervisor', nonce: 'nonce' };
  const intent: LaunchIntent = {
    repositoryId: a.repo, gateRunId: 'gate', engine: 'v2', taskId: task.id, ownerEpoch, workerId,
    attemptId: spec.attemptId, reservationId: spec.reservationId, fence: spec.fence, worktree: clean.worktree,
  };
  const execution: Execution = { launchClaimed: true, launchIntent: intent,
    attempt: { id: spec.attemptId, revision: 1, number: 1, spec, status: 'launching', lastSequence: 0,
      completion: null, sessionId: null, effectiveRoute: null },
    task: { ...pilot.plan.task, status: 'reserved', revision: 1, attemptCount: 1, attemptId: spec.attemptId },
    reservation: { id: spec.reservationId, taskId: task.id, attemptId: spec.attemptId, revision: 1, workerId,
      ownerEpoch, fence: spec.fence, route: spec.route, worktree: spec.worktree, status: 'launching', expiresAt: spec.expiresAt } };
  const record: RecordState = { intent, decision: { kind: 'spent', key,
    process: { ...key, pid: 27, group: 27 }, death: { code: 0, signal: null } } };
  const state = { parked: 0, opened: 0, abandoned: 0, called: 0, current: true,
    permitted: true, proof: null as WorkerProof | null, runHook() {}, beforeTurn() {} };
  const exit = deferred<Death>();
  const started = deferred<void>();
  const fake = fakeRun();
  const machine: WorkerMachine = {
    boot: key.boot,
    async inspect() { return { status: 'empty', members: [] }; },
    requestStop() { throw new Error('not attached'); },
    park(processKey, app) {
      assert.deepEqual(app, { binary, home, cwd: site.tree });
      state.parked++;
      return {
        identity: { ...processKey, pid: 27, group: 27 }, exited: exit.promise, ready: Promise.resolve(),
        abandon() { state.abandoned++; },
        open() {
          state.opened++;
          return { stdin: new PassThrough(), stdout: new PassThrough() };
        },
      };
    },
  };
  const witness = { observer: plan.observer, witnessId: 'proof-v1', observedAt: 95, validUntil: 150 };
  const ports: WorkerPorts = {
    clock, permit: binding => state.permitted ? { ...witness, binding,
      permission: 'single_approved_glossary', filesystem: 'dedicated_and_fenced', network: 'official_only',
      billing: 'included_only', descendants: 'contained', publication: 'disabled' } : null,
    evidence: () => state.proof,
    invocation: (s, owner) => ({ purpose: 'execute', route: s.route, spec: s, owner,
      env: { CODEX_HOME: home }, binaryIdentity, cwd: site.tree, version: agent.protocolVersion,
      argv: codexAppServerArguments(), isolation: { loginSessionId: 'fixture', subject: account.subject,
        billingScope: account.billingScope, includedOnly: true } }),
    async run(connect, s, owner, input, claimed, assertCurrent, beforeTurn) {
      state.called++;
      assert.equal(claimed.launchClaimed, true);
      assert.deepEqual(claimed.launchIntent, owner);
      assert.deepEqual(input, pilot.ticket.input);
      state.runHook();
      const expected = ports.invocation(s, owner);
      const channel = await connect(expected);
      assert.deepEqual(channel.actual, expected);
      await assert.rejects(connect(expected));
      state.beforeTurn();
      beforeTurn();
      assertCurrent();
      started.resolve();
      return fake.run;
    },
  };
  const proof: WorkerProof = { ...witness, pilotKey: pilot.key, record, output: clean,
    descendants: 'sealed_empty', effects: 'no_external_mutations', launcher: 'irrevocably_fenced', verdict: 'terminated' };
  const context = { execution, assertCurrent() { if (!state.current) throw new Error('revoked'); } };
  const bind = () => bindGlossaryWorker(plan, ports, machine);
  const start = () => bind().host.spawn(key, spec, intent, pilot.ticket.input, context);
  return { workspace, binary, home, source, projects, plan, spec, intent, key, context, state, ports,
    proof, record, bind, start, started, exit, fake };
}

test('Worker: no claimed current context, changed scope/epoch, altered profile, extra prompt or expired permit cannot park', async t => {
  const { bind, key, spec, intent, context, plan, state, ports, source, home } = await fixture(t);
  const { input } = plan.pilot.ticket;
  assert.throws(() => bind().host.spawn(key, spec, intent, input));
  assert.throws(() => bind().host.spawn(key, spec, { ...intent, ownerEpoch: 'old' }, input, context));
  assert.throws(() => bind().host.spawn(key, spec, intent, { kind: 'fresh', prompt: 'replace' }, context));
  assert.throws(() => bind().host.spawn(key, spec, intent, input, {
    ...context, execution: { ...context.execution, launchClaimed: undefined },
  }));
  assert.throws(() => bind().host.spawn(key, spec, intent, input, {
    ...context, execution: { ...context.execution, task: { ...context.execution.task, sessionId: id(42) } },
  }));
  state.permitted = false;
  assert.throws(() => bind().host.spawn(key, spec, intent, input, context));
  state.permitted = true;
  writeFileSync(join(home, 'config.toml'), '# fixture');
  assert.throws(() => bind().host.spawn(key, spec, intent, input, context));
  rmSync(join(home, 'config.toml'));
  source.setNow(150);
  assert.throws(() => bind().host.spawn(key, spec, intent, input, context));
  assert.equal(ports.clock.now(), 150);
  assert.equal(state.parked, 0);
});

test('Worker: sole permit stays parked until activation and is never recreated after abandonment or response loss', async t => {
  const { bind, key, spec, intent, context, plan, state } = await fixture(t);
  const { host } = bind();
  const start = () => host.spawn(key, spec, intent, plan.pilot.ticket.input, context);
  const parked = start();
  assert.equal(state.parked, 1);
  assert.equal(state.opened, 0);
  assert.throws(start);
  parked.abandon();
  await assert.rejects(parked.acknowledged, /worker_unconfirmed/);
  assert.throws(parked.activate);
  assert.throws(start);
  assert.equal(state.abandoned, 1);
  assert.equal(state.called, 0);
});

test('Worker: veto between bootstrap, activation, pipe grant or first turn does not recover a right to launch', async t => {
  const { start, state, workspace } = await fixture(t);
  const beforeActivation = start();
  state.current = false;
  assert.throws(beforeActivation.activate);
  beforeActivation.abandon();
  await assert.rejects(beforeActivation.acknowledged);
  state.current = true;
  state.runHook = () => { state.permitted = false; };
  const beforeGrant = start();
  beforeGrant.activate();
  await assert.rejects(beforeGrant.acknowledged);
  assert.equal(state.opened, 0);
  state.permitted = true;
  state.runHook = () => {};
  state.beforeTurn = () => workspace.write('# unexpected pre-existing file\n');
  const beforeTurn = start();
  beforeTurn.activate();
  await assert.rejects(beforeTurn.acknowledged);
  assert.equal(state.opened, 1);
  assert.equal(state.abandoned, 3);
});

test('Worker: PID absence, a missing wait, wrong subject, author witness, uncertain effects or a changed file cannot confirm exit', async t => {
  const { bind, proof, record, intent, state, source, workspace, plan, ports } = await fixture(t);
  const { external } = bind();
  assert.equal(await external.verify(record), 'unknown');
  assert.throws(() => glossaryReconciler({ ...plan, observer: intent.workerId }, ports));
  assert.equal(record.decision?.kind, 'spent');
  const decision = record.decision;
  for (const mismatch of [
    { ...record, decision: { kind: 'spent' as const, key: decision.key } },
    { ...record, decision: { ...decision, death: undefined } },
    { ...record, intent: { ...intent, ownerEpoch: 'old' } },
    { ...record, decision: { ...decision, process: { ...decision.process!, group: 64 } } },
  ]) {
    state.proof = { ...proof, record: mismatch };
    assert.equal(await external.verify(mismatch), 'unknown');
  }
  for (const mismatch of [{ observer: intent.workerId }, { effects: 'unknown' }, { descendants: 'orphan' },
    { pilotKey: 'different' }, { observedAt: 101 }, { validUntil: 100 }]) {
    state.proof = { ...proof, ...mismatch } as WorkerProof;
    assert.equal(await external.verify(record), 'unknown');
  }
  state.proof = proof;
  assert.equal(await external.verify(record), 'terminated_and_reconciled');
  workspace.write();
  assert.equal(await external.verify(record), 'unknown');
  state.proof = { ...proof, output: inspectGlossary(plan.site, 'candidate') };
  assert.equal(await external.verify(record), 'terminated_and_reconciled');
  workspace.write('# changed\n');
  assert.equal(await external.verify(record), 'unknown');
  source.setNow(150);
  assert.equal(await external.verify(record), 'unknown');
});

test('Worker: revoked before bind requires separate no-effects evidence against a clean workspace', async t => {
  const { bind, proof, intent, state, workspace } = await fixture(t);
  const { external } = bind();
  const record = { intent, decision: { kind: 'revoked' as const } };
  state.proof = proof;
  assert.equal(await external.verify(record), 'unknown');
  state.proof = { ...proof, record, verdict: 'never_started' };
  assert.equal(await external.verify(record), 'no_effects');
  workspace.write();
  assert.equal(await external.verify(record), 'unknown');
});

test('Worker: real isolated Scheduler/Gate/Journal → fake parked process; independent evidence required after DB reopen', async t => {
  const { source, workspace, bind, plan, fake, exit, proof, state, started, projects } = await fixture(t);
  const path = join(workspace.root, 'isolated.sqlite');
  const services = { ...source.services, ...bind(), projects };
  let scheduler = new Scheduler(path, 'create', plan.pilot.policy, services);
  t.after(() => scheduler.close());
  for (const observation of source.a.samples) scheduler.observe({ observation, remaining: 1, source: 'official' });
  await scheduler.control(source.a.repo, 'resume', audit);
  await scheduler.setPaused(false, audit);
  const dispatch = await scheduler.dispatch(plan.pilot.ticket, audit);
  assert.equal(dispatch.kind, 'committed');
  await Promise.race([started.promise, dispatch.done.then(status => assert.fail(JSON.stringify(status)))]);
  exit.resolve({ code: 0, signal: null });
  fake.complete({ kind: 'complete', version: 1, occurredAt: 100, attemptId: dispatch.intent.attemptId,
    sequence: 1, outcome: { kind: 'interrupted' } });
  assert.equal((await dispatch.done).kind, 'hold');
  const record: RecordState = JSON.parse(String(query(path, 'SELECT state FROM launches')[0]!.state));
  assert.equal(record.terminal, undefined);
  assert.equal(scheduler.view().activeJobs.length, 1);
  const position = scheduler.position();
  scheduler.close();
  scheduler = new Scheduler(path, position, plan.pilot.policy, { ...services, ...bind() });
  assert.equal((await scheduler.dispatch(plan.pilot.ticket, audit)).kind, 'hold');
  assert.equal((await scheduler.recover(dispatch.intent, audit)).kind, 'hold');
  state.proof = { ...proof, record };
  assert.equal((await scheduler.recover(dispatch.intent, audit)).kind, 'settled');
  assert.equal(scheduler.view().activeJobs.length, 0);
  assert.equal(state.parked, 1);
  assert.equal(state.opened, 1);
  assert.equal(state.called, 1);
  assert.equal(query(path, 'SELECT id FROM deliveries WHERE ack=0').length, 0);
});
