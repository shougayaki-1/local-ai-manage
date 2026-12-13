import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AccountManager } from '../../src/v2/account-manager/index.ts';
import { deferred, fakeRun } from '../../src/v2/fakes.ts';
import type { AgentEvent, Completion } from '../../src/v2/lifecycle.ts';
import type { ExecutionOutcome, Id, QuotaObservation, QuotaPool, RunSpec } from '../../src/v2/model.ts';
import { ProjectRegistry } from '../../src/v2/project-registry/index.ts';
import { Scheduler, type Policy, type Runtime, type Services, type Ticket, type Position } from '../../src/v2/scheduler/index.ts';
import type { ProcessHost, WorkerHandle } from '../../src/v2/supervisor/ports.ts';
import { FakeCredentials } from './account-manager.ts';
import { fixtureChecks } from './execution-ownership.ts';
import { capability, id, queued, spec } from './owned.ts';
import { projectFixture } from './project-registry.ts';

export const audit = { requestId: id<'request'>(600), actorId: 'test-controller', eventAt: 80,
  observedAt: 100, reason: 'synthetic' };
const machineId = id<'machine'>(699);
export const short = id<'quotaPool'>(700), week = id<'quotaPool'>(701), other = id<'quotaPool'>(702);

function fixture(n: number, epoch?: number, canary = false) {
  // Keep the historical eight fixture identities. Reserve a disjoint UUID
  // block per additional project so an Issue cannot alias another Task etc.
  const serial = n < 8 ? n : 1000 + (n - 8) * 100;
  const repo = String(n + 101);
  const accountId = id<'account'>(710 + serial);
  const agentId = id<'agent'>(720 + serial);
  const profileId = id<'authProfile'>(730 + serial);
  const namespace = 'profile-' + n;
  const task = { ...queued, id: id<'task'>(740 + serial), projectId: id<'project'>(750 + serial), issueId: id<'issue'>(760 + serial) };
  const provider = { id: spec.route.providerId, enabled: true, revision: 1, kind: 'remote' as const };
  const route = { ...spec.route, ...(n === 7 || canary ? { model: 'synthetic-pro', effort: 'high' } : {}), agentId, backend: { kind: 'remote' as const, spend: 'included_only' as const,
    profile: { accountId, profileId, generation: 1, namespace }, quotaPoolIds: n >= 2 ? [other] : [short, week] } };
  const kind = canary && (n === 1 || n === 18) ? 'opencode' as const : 'codex' as const;
  const codex = canary && kind === 'codex';
  const agent = { id: agentId, kind, adapterVersion: codex ? 'codex-v2.4' : '1',
    protocolVersion: codex ? '0.172.0' : '1', binaryIdentity: 'binary',
    availability: 'available' as const, revision: 1 };
  const plan = { ...spec, route, scope: { ...spec.scope, projectId: task.projectId, taskId: task.id, issueId: task.issueId },
    attemptId: id<'attempt'>(770 + serial), reservationId: id<'reservation'>(780 + serial), sessionNamespace: namespace,
    worktree: { identity: 'tree-' + n, gitCommonDirIdentity: 'common-' + n }, fence: 'fence-' + n };
  const ticket: Ticket = { spec: plan, priority: 1, task, input: { kind: 'fresh', prompt: 'do-not-store-prompt' } };
  const base = projectFixture(plan, repo);
  const repository = { ...base.project.repository, fullName: 'fixture/project-' + n };
  const clone = { ...base.project.clone, identity: 'clone-' + n, origin: 'https://github.com/' + repository.fullName + '.git' };
  const issue = { ...base.project.issues[0]!, ...(n >= 8 && { number: n + 93 }), externalId: String(n + 9000) };
  const project = { ...base.project, repository, clone, issues: [issue] };
  const observation = { ...base.observation, repository, clone, issueNumber: issue.number, issueExternalId: issue.externalId };
  const account = { id: accountId, providerId: provider.id, ownership: 'verified' as const, revision: 1,
    subject: 'user-' + n, billingScope: n >= 2 ? 'isolated' : 'shared' };
  const runtime: Runtime = { workerId: id<'worker'>(790 + serial), machineId, ownerEpoch: 'v2.' + n,
    agent, provider, approvals: [], observedAt: 90, validUntil: 190, capabilities: [
      { ...capability, route }, { ...capability, route, id: id<'capability'>(800 + serial), operation: 'native_resume' },
    ] };
  if (canary) Object.assign(runtime, { capabilities: [{ ...capability, route,
    adapterVersion: agent.adapterVersion, protocolVersion: agent.protocolVersion,
    evidenceRef: 'synthetic/' + (codex ? n === 7 ? 'exec' : 'app-server' : 'opencode') }] });
  const samples: QuotaObservation[] = route.backend.quotaPoolIds.map(poolId => ({
    poolId, topologyRevision: 1, sequence: 1, status: 'available', observedAt: 90, validUntil: 150 }));
  if (epoch !== undefined) {
    const validUntil = epoch + 3_600_000;
    plan.expiresAt = validUntil;
    for (const source of [observation, runtime, ...runtime.capabilities, ...samples]) {
      Object.assign(source, { observedAt: epoch, validUntil });
    }
  }
  return { account, agent, runtime, plan, project, profile: base.profile, observation,
    repo, task, ticket, profileId, samples };
}

type Options = {
  path?: string;
  position?: Position;
  capacity?: number;
  weekly?: number;
  slots?: number;
  providerSlots?: number;
  paused?: boolean;
  workbench?: boolean;
  canary?: boolean;
};

export function query(path: string, sql: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare(sql).all().map(row => ({ ...row })); }
  finally { db.close(); }
}

/** Same isolated ports for lifecycle tests and the read-only runtime preview. */
export async function syntheticSources(options: Options, previewClock?: () => number, interactive = false) {
  const epoch = previewClock?.();
  const load = (n: number) => fixture(n, epoch, options.canary);
  const a = load(0), b = load(1), c = load(2);
  const entries = [a, b, c];
  if (options.canary) entries.push(...[4, 7, 18].map(load));
  else if (previewClock) entries.push(...[3, 4, 5, 6].map(load));
  if (!options.canary && previewClock && interactive) {
    entries.push(load(7));
    if (options.workbench) for (let n = 8; n <= 18; ++n) entries.push(load(n));
  }
  const isolated = entries.slice(2).map(item => item.account.id);
  let now = 100;
  const clock = { now: previewClock ?? (() => now) };
  const checks = fixtureChecks();
  const credentials = new FakeCredentials();
  const accounts = new AccountManager(credentials, clock);
  const projects = new ProjectRegistry(entries.map(item => item.profile), {
    read: project => entries.find(item => item.task.projectId === project)?.observation ?? null,
  }, clock);
  for (const item of entries) {
    if (!options.canary) projects.register(item.project);
    const { account, agent, profileId, plan } = item;
    accounts.register({ account, agent, profileId, namespace: plan.sessionNamespace, method: 'official_cli' });
    credentials.responses.set(profileId, probe => ({ probe, observedAt: clock.now(),
      validUntil: epoch === undefined ? 200 : epoch + 3_600_000, isolated: true,
      model: 'available', effort: 'supported', authorization: item.repo === '105' ? 'expired' : 'authorized',
      observations: item.samples, identity: {
        status: 'verified', providerId: account.providerId, billingScope: account.billingScope, subject: account.subject,
      } }));
    await accounts.connect(plan.route, agent);
  }
  const providerId = spec.route.providerId;
  const pool = (key: Id<'quotaPool'>, externalPoolId: string): QuotaPool => ({
    id: key, providerId, externalPoolId, window: key === short ? 'short' : 'week',
    owner: key === other ? 'isolated' : 'shared', scope: 'all-models', status: 'verified', revision: 1,
    accountIds: key === other ? isolated : [a.account.id, b.account.id],
  });
  const policy: Policy = {
    machineId, slots: options.slots ?? 3, providers: [{ id: providerId, slots: options.providerSlots ?? 3 }],
    repositories: entries.map(item => ({ id: item.repo, ownerEpoch: item.runtime.ownerEpoch, projectId: item.project.id })),
    quota: {
      pools: [pool(short, 'short'), pool(week, 'week'), pool(other, 'other')],
      budgets: [
        { providerId, billingScope: 'shared', accountIds: [a.account.id, b.account.id], spentMicros: 0, capMicros: 0 },
        { providerId, billingScope: 'isolated', accountIds: isolated, spentMicros: 0, capMicros: 0 },
      ],
      routes: entries.map(item => ({ route: item.plan.route, maxCostMicros: 0 })),
    },
  };
  const controls = {
    spawn: 0, activate: 0, abandon: 0, lost: false, crash: false, proof: true, stopped: 0,
    progress: [] as Exclude<AgentEvent, Completion>[], onSpawn() {}, beforeActivate() {},
  };
  const live = new Map<string, { finish(outcome: ExecutionOutcome | null): void; nonce: string }>();
  const stopRequests = new Set<string>();
  const activated = deferred<void>();
  const launches = new Map<string, ReturnType<typeof deferred<void>>>();
  function waitForLaunch(key: string) {
    if (!launches.has(key)) launches.set(key, deferred<void>());
    return launches.get(key)!;
  }
  const host: ProcessHost = {
    boot: 'synthetic',
    spawn(key, runSpec): WorkerHandle {
      controls.spawn++;
      controls.onSpawn();
      if (controls.crash) throw new Error('spawn_unknown');
      const pid = 2000 + controls.spawn;
      const identity = { ...key, pid, group: pid };
      const exit = deferred<{ code: number; signal: null }>();
      const { run, complete } = fakeRun(controls.progress);
      const sequence = controls.progress.length + 1;
      live.set(runSpec.attemptId, {
        nonce: key.nonce,
        finish(outcome) {
          complete(outcome ? { kind: 'complete', version: 1, attemptId: runSpec.attemptId,
            occurredAt: clock.now(), sequence, outcome } : null);
          live.delete(runSpec.attemptId);
          exit.resolve({ code: 0, signal: null });
        },
      });
      controls.beforeActivate();
      return { identity, exited: exit.promise,
        acknowledged: controls.lost ? Promise.reject(new Error('lost_ack')) : Promise.resolve({ run, effectiveRoute: runSpec.route }),
        activate() { controls.activate++; activated.resolve(); waitForLaunch(runSpec.attemptId).resolve(); }, abandon() { controls.abandon++; } };
    },
    async inspect(key, process) {
      return process && Array.from(live.values()).some(value => value.nonce === key.nonce)
        ? { status: 'live', members: [process.pid] } : { status: 'empty', members: [] };
    },
    requestStop(identity) {
      controls.stopped++;
      if (interactive) stopRequests.add(identity.nonce);
    },
  };
  const services: Services = { checks: checks.checks, projects, accounts, clock, host,
    external: { async verify(record) {
      if (!controls.proof) return 'unknown';
      return record.decision?.kind === 'revoked' ? 'no_effects' : record.decision?.process ? 'terminated_and_reconciled' : 'unknown';
    } },
    runtime: target => entries.find(item => item.project.id === target.scope.projectId)?.runtime ?? null };
  function finish(plan: RunSpec, outcome: ExecutionOutcome | null = { kind: 'interrupted' }) {
    const active = live.get(plan.attemptId);
    assert.ok(active, 'attempt was not spawned');
    active.finish(outcome);
  }
  // The fake process acknowledges stop only after the Supervisor has recorded
  // the request. It cannot terminate a different process or supply exit proof.
  function acknowledgeStop(plan: RunSpec) {
    const active = live.get(plan.attemptId);
    assert.ok(active && stopRequests.delete(active.nonce));
    active.finish({ kind: 'interrupted' });
  }
  return { a, b, c, entries, policy, services, controls, accounts, credentials, checks, clock, activated, waitForLaunch, finish,
    acknowledgeStop,
    setNow(at: number) { now = at; } };
}

export async function setup(t: { after(fn: () => void): void }, options: Options = {}) {
  const dir = options.path ? null : mkdtempSync(join(tmpdir(), 'lam-scheduler-'));
  const path = options.path ?? join(dir!, 'scheduler.db');
  const f = await syntheticSources(options);
  const { a, c, entries, policy, services } = f;
  let scheduler = new Scheduler(path, options.position ?? 'create', policy, services);
  const schedulers = new Set([scheduler]);
  t.after(() => {
    for (const instance of schedulers) instance.close();
    if (dir) rmSync(dir, { force: true, recursive: true });
  });
  if (!options.position) {
    for (const observation of [...a.samples, ...c.samples]) scheduler.observe({ observation,
      remaining: observation.poolId === short ? options.capacity ?? 1 : observation.poolId === week ? options.weekly ?? 3 : 3,
      source: 'official' });
    if (!options.paused) {
      for (const item of entries) await scheduler.control(item.repo, 'resume', audit);
      await scheduler.setPaused(false, audit);
    }
  }
  function client(override: Partial<Services> = {}) {
    const second = new Scheduler(path, scheduler.position(), policy, { ...services, ...override });
    schedulers.add(second);
    return second;
  }
  function reopen(override: Partial<Services> = {}) {
    const pos = scheduler.position();
    scheduler.close();
    schedulers.delete(scheduler);
    scheduler = new Scheduler(path, pos, policy, { ...services, ...override });
    schedulers.add(scheduler);
    return scheduler;
  }
  return { ...f, path, get scheduler() { return scheduler; }, client, reopen,
    rows: (sql: string) => query(path, sql) };
}
