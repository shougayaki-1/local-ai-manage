import { isDeepStrictEqual as equal } from 'node:util';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { catalogView, type CatalogEntry } from '../runtime-status/catalog.ts';
import type { OperatorAdmission } from '../runtime-status/fixture-ledger.ts';
import { RuntimeStatus } from '../runtime-status/store.ts';
import type { DatabaseSync } from 'node:sqlite';
import { isTimestamp, launchBlock, sameRoute } from '../authority.ts';
import type { LaunchDependencies } from '../execution-ownership/coordinator.ts';
import { assertStartInput, OwnershipGate, type RepositoryAdmission } from '../execution-ownership/gate.ts';
import type { LaunchIntent } from '../launch-intent.ts';
import { reserveTask, type Completion, type Execution } from '../lifecycle.ts';
import { parseId, type Checkpoint, type QuotaObservation, type RunSpec } from '../model.ts';
import { snapshotStartInput } from '../observations.ts';
import type { AuditEvent } from '../ports.ts';
import { copyData } from '../project-registry/policy.ts';
import { issue61OneShot, QuotaManager, type Issue61Admission, type QuotaSample } from '../quota-manager/index.ts';
import { reconcileSession } from '../session-recovery/index.ts';
import { confirmed, readBound } from '../session-recovery/evidence.ts';
import { admissionFor, SchedulerDatabase, transaction } from '../sqlite/database.ts';
import { SQLiteExecutionStore } from '../sqlite/store.ts';
import { supervisorChecks } from '../supervisor/delivery.ts';
import type { ProcessHost, Report, SupervisorJournal } from '../supervisor/ports.ts';
import { SQLiteSupervisorJournal } from '../supervisor/sqlite-journal.ts';
import { LaunchDeliveryError, nonReentrant, WorkerSupervisor } from '../supervisor/supervisor.ts';
import { currentControls, ensure, Held, installed, order, project, record, slots, validAudit, validatePolicy } from './allocation.ts';
import { compose, evaluate, preparation, prepare, projectObservations, received, repository, type Context } from './authority.ts';
import { position, type Position } from './checkpoint.ts';
import type { Control, Dispatch, Hold, Policy, Recovered, Services, Ticket } from './ports.ts';
import { plan, recheck, source, type Basis } from './requeue.ts';
import { save, verifySet } from './restore.ts';

export type { Control, Dispatch, Hold, Policy, Recovered, RecoveryDecision, Runtime, Services, Ticket } from './ports.ts';
export type { Position } from './checkpoint.ts';
import { glossaryIssue61 } from '../self-host/scope.ts';
export { restoreBackup, type Backup } from './restore.ts';

type Operations = false | ((journal: SupervisorJournal) => SupervisorJournal);
const synthetic = Symbol('disposable-preview');

type Grant = { intent: LaunchIntent; basis?: Basis; execution: Execution };

function denied(error: unknown): Hold {
  if (error instanceof Held) return error.result;
  if ((error as { errcode?: number })?.errcode === 5) return { kind: 'hold', reason: 'contention' };
  const code = error instanceof Error ? error.message : '';
  return { kind: 'hold', reason: ['account_binding', 'permission_changed', 'stale_observation', 'project_denied',
    'launch_denied', 'stale_policy', 'domain_denied', 'route_denied', 'unknown_profile', 'quota_clock'].includes(code)
    ? code : 'unavailable' };
}

function admission(path: string, policy: Policy) {
  const raw = admissionFor(path);
  const repos = policy.repositories.map(item => item.id).sort();
  // Global controls take every lane in the same order, but never the SQLite
  // writer while waiting. Ignore no stop merely because it took over a second.
  const all: RepositoryAdmission = async (_id, action) => {
    const take = (index: number): ReturnType<typeof action> => index === repos.length ? action()
      : raw(repos[index]!, () => take(index + 1));
    return take(0);
  };
  return { one: nonReentrant(raw), immediate: nonReentrant(admissionFor(path, true)), all: nonReentrant(all) };
}

function auditCopy(audit: AuditEvent) {
  const copy = copyData(audit);
  validAudit(copy);
  return copy;
}

function snapshot(ticket: Ticket) {
  const input = snapshotStartInput(ticket.input);
  ensure(input && Number.isSafeInteger(ticket.priority), 'ticket');
  const { spec, priority } = ticket;
  const payload = { spec: copyData(spec), priority, input };
  if (!ticket.previous) return { ...payload, task: copyData(ticket.task) };
  ensure(!ticket.task, 'ticket');
  return { ...payload, previous: copyData(ticket.previous),
    ...(ticket.sessionOrigin && { sessionOrigin: copyData(ticket.sessionOrigin) }),
    ...(ticket.checkpointOrigin && { checkpointOrigin: copyData(ticket.checkpointOrigin) }) };
}

/** #36. Controller-only entry point. No production provider, daemon, worker,
 * GUI or configuration bootstrap is installed by this module. */
export class Scheduler {
  readonly #ctx: Context;
  readonly #reader: DatabaseSync;
  readonly #journal: SQLiteSupervisorJournal;
  readonly #store: SQLiteExecutionStore;
  readonly #deps: LaunchDependencies;
  readonly #all: RepositoryAdmission;
  readonly #immediate: RepositoryAdmission;
  readonly #supervisor: WorkerSupervisor;
  // Not a scheduler state cache. Ephemeral permission is available ONLY to
  // the call that received the successful booking commit, never after reopen.
  readonly #launches = new Map<string, Grant>();

  /** Isolated synthetic harness only. No path, database or restore argument. */
  static synthetic(policy: Policy, services: Services, entries: readonly CatalogEntry[] = []) {
    const { scheduler, display, close } = Scheduler.#fixture(policy, services, entries, false);
    return { scheduler, display, close };
  }

  /** Explicitly opt into a distinct, disposable fake-only command ledger. */
  static async controlFixture(policy: Policy, services: Services, entries: readonly CatalogEntry[], admit: OperatorAdmission) {
    const { FixtureLedger, commandJournal } = await import('../runtime-status/fixture-ledger.ts');
    const { scheduler, display, dir, close } = Scheduler.#fixture(policy, services, entries, journal => commandJournal(journal, admit));
    try {
      const ledger = new FixtureLedger(scheduler.#ctx, scheduler.#store, scheduler.#deps, scheduler.#journal, dir);
      const control = (repo: string, command: Control, audit: AuditEvent, permit: () => void) =>
        scheduler.#control(repo, command, audit, permit);
      return { scheduler, display, ledger, control, close() { try { ledger.close(); } finally { close(); } } };
    } catch (error) { close(); throw error; }
  }

  static #fixture(policy: Policy, services: Services, entries: readonly CatalogEntry[], operations: Operations) {
    const dir = mkdtempSync(join(tmpdir(), 'lam-synthetic-status-'));
    try {
      const input = structuredClone(entries);
      for (const { spec } of input) {
        ensure(sameRoute(services.projects.routeFor(spec.scope, spec.stage), spec.route), 'fixture_route');
      }
      const scheduler = new Scheduler(join(dir, 'demo.sqlite'), 'create', policy, services, { id: synthetic, input, operations });
      const { system, policy: installed } = scheduler.#ctx;
      let display: RuntimeStatus;
      try { display = new RuntimeStatus(scheduler.#reader, system.generation, installed, services.clock); }
      catch (error) { scheduler.close(); throw error; }
      let closed = false;
      return { scheduler, display, dir, close() {
        if (closed) return;
        closed = true;
        try { scheduler.close(); }
        finally { rmSync(dir, { recursive: true, force: true }); }
      } };
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }

  constructor(path: string, mode: 'create' | Position, input: Policy, services: Services,
    profile?: { id: typeof synthetic; input: readonly CatalogEntry[]; operations: Operations },
    issue61?: Issue61Admission) {
    const policy = copyData(input);
    validatePolicy(policy);
    const localAttempt = policy.quota?.routes.some(route => route.capacityMode === issue61OneShot) ?? false;
    ensure(localAttempt === Boolean(issue61) && (!localAttempt || !profile && policy.slots === 1
      && policy.repositories.length === 1 && policy.repositories[0]?.id === glossaryIssue61.repositoryId
      && policy.providers.length === 1 && policy.providers[0]?.slots === 1),
    'quota_local_pilot_policy');
    const system = new SchedulerDatabase(path, mode, profile?.id === synthetic && (profile.operations ? 'operations' : true));
    const db = system.db;
    try {
      const quota = new QuotaManager(system, services.clock, issue61);
      this.#ctx = { system, policy, quota, services };
      const store = this.#store = new SQLiteExecutionStore(system);
      const journal = this.#journal = new SQLiteSupervisorJournal(system, 'open', (intent, item) => received(this.#ctx, intent, item));
      const gate = new OwnershipGate(store.ledger, supervisorChecks(services.checks, journal));
      if (mode === 'create') {
        system.write(() => {
          const now = services.clock.now();
          ensure(isTimestamp(now), 'clock');
          db.prepare('INSERT INTO scheduler VALUES(1,?,1,?)').run(JSON.stringify(policy), now);
          if (policy.quota) quota.configure(policy.quota);
          if (profile?.id === synthetic && profile.input.length) {
            const metadata = catalogView(profile.input, policy, now);
            db.prepare('INSERT INTO display_catalog VALUES(1,?,?)').run(JSON.stringify(metadata), now);
          }
          for (const repo of policy.repositories) {
            ensure(services.projects.repositoryIdFor(repo.projectId) === repo.id, 'repository');
            store.ledger.initialize(repo.id, { engine: 'v2', epoch: repo.ownerEpoch });
            db.prepare("INSERT INTO repositories VALUES(?,'paused')").run(repo.id);
          }
        });
      }
      verifySet(db, policy, store, journal);
      const locks = admission(path, policy);
      this.#all = locks.all;
      this.#immediate = locks.immediate;
      this.#deps = { gate, store, inbox: store, withAdmission: locks.one,
        repositoryIdFor: id => services.projects.repositoryIdFor(id), dispatchFacts: intent => this.#authorization(intent) };
      const delivery = profile?.id === synthetic && profile.operations ? profile.operations(journal) : journal;
      this.#supervisor = new WorkerSupervisor({ deps: this.#deps, journal: delivery, clock: services.clock,
        host: this.#protectedHost(services.host), external: services.external });
      this.#reader = system.reader(path);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  close() {
    try { this.#reader.close(); }
    finally { this.#ctx.system.db.close(); }
  }

  position() { return this.#ctx.system.position(); }
  backup(path: string) {
    ensure(!this.#ctx.system.isSynthetic, 'preview_create_only');
    return save(this.#ctx.system, path, this.#ctx.policy);
  }

  /** A single committed WAL snapshot, even when called during a writer callback. */
  view() { return transaction(this.#reader, () => project(this.#reader), true); }

  /** Controller-only committed observation for the one-shot self-host pilot.
   * No lease, private provider Session, transcript, or mutable writer is returned. */
  inspectPilot(spec: RunSpec) {
    const expected = copyData(spec);
    return transaction(this.#reader, () => {
      const stamp = position(this.#reader, this.#ctx.system.generation);
      const state = project(this.#reader);
      const repo = repository(this.#ctx.policy, expected);
      const row = this.#reader.prepare(`SELECT d.intent,d.active,a.confirmed,c.payload
        FROM dispatches d JOIN attempts a ON a.id=d.attempt JOIN changes c ON c.id=a.head
        WHERE d.attempt=? AND a.task=?`).get(expected.attemptId, expected.scope.taskId);
      const flags = state.repositories.find(x => x.id === repo.id);
      ensure(flags, 'pilot_repository');
      if (!row) return { stamp, paused: state.paused, repository: flags, attempt: null };
      const execution = (JSON.parse(String(row.payload)) as { value: { execution: Execution } }).value.execution;
      ensure(equal(execution.attempt.spec, expected), 'pilot_execution_binding');
      const intent = JSON.parse(String(row.intent)) as LaunchIntent;
      ensure(intent.attemptId === expected.attemptId && intent.taskId === expected.scope.taskId
        && intent.repositoryId === repo.id && intent.reservationId === expected.reservationId, 'pilot_intent_binding');
      return { stamp, paused: state.paused, repository: flags, attempt: {
        intent, taskStatus: execution.task.status, attemptStatus: execution.attempt.status,
        reservationStatus: execution.reservation.status, sessionId: execution.attempt.sessionId,
        checkpointId: execution.task.checkpointId, conflicted: !!execution.evidenceConflict,
        confirmed: !!row.confirmed, active: !!row.active,
      } };
    }, true);
  }

  /** Select only already journaled candidate content after the independent
   * Supervisor's durable positive exit. No receipt is obtained from the Agent. */
  pilotCompletion(spec: RunSpec) {
    const view = this.inspectPilot(spec);
    const attempt = view.attempt;
    if (!attempt || attempt.conflicted || view.repository.review) return null;
    const saved = this.#journal.read(attempt.intent);
    if (saved?.terminal?.kind !== 'exit_confirmed' || saved.decision?.kind !== 'spent') return null;
    const record = {intent: saved.intent, decision: saved.decision};
    const reports = this.#journal.history(attempt.intent).filter(entry => entry.report.kind === 'complete');
    const completion = reports[0]?.report;
    if (completion?.kind !== 'complete' || completion.outcome.kind !== 'candidate'
      || completion.attemptId !== spec.attemptId
      || reports.some(entry => !equal(entry.report, completion))) return null;
    return {intent: attempt.intent, record, completion: completion as Completion & {outcome: typeof completion.outcome},
      stamp: view.stamp, sealed: attempt.checkpointId,
      settled: attempt.confirmed && !attempt.active && attempt.reservationStatus === 'released'};
  }

  /** This is the detached immutable verification input after Gate confirmation,
   * not a new outcome or approval. Conflict and snapshots are rechecked by caller. */
  async pilotSeal(spec: RunSpec): Promise<Checkpoint | null> {
    const attempt = this.pilotCompletion(spec);
    if (!attempt?.settled || !attempt.sealed) return null;
    const archive = await this.#store.readAttempt(attempt.intent);
    const receipt = archive?.execution.journal?.commands.find(x => x.kind === 'settle' && x.checkpoint?.id === attempt.sealed);
    if (receipt?.kind !== 'settle' || !receipt.checkpoint || archive?.gateRelease !== 'confirmed'
      || !equal(this.pilotCompletion(spec), attempt)) return null;
    return receipt.checkpoint;
  }

  /** No new authority: the trusted local pilot fence is checked under repository admission. */
  controlPilot(repo: string, command: Control, audit: AuditEvent, permit: () => void) {
    return this.#control(repo, command, audit, permit);
  }

  routeFor(scope: RunSpec['scope'], stage: RunSpec['stage']) {
    return this.#ctx.services.projects.routeFor(scope, stage);
  }

  observe(sample: QuotaSample) { return this.#ctx.quota.observe(sample); }

  async setPaused(paused: boolean, audit: AuditEvent, permit?: () => void) {
    audit = auditCopy(audit);
    ensure(typeof paused === 'boolean', 'control');
    const { system } = this.#ctx;
    return this.#all('all', async () => system.write(() => {
      permit?.();
      system.db.prepare('UPDATE scheduler SET paused=?').run(Number(paused));
      this.#audit(null, paused ? 'pause' : 'resume', audit);
    }));
  }

  #audit(repo: string | null, command: string, audit: AuditEvent) {
    this.#ctx.system.db.prepare('INSERT INTO scheduler_controls(repo,command,audit) VALUES(?,?,?)')
      .run(repo, command, JSON.stringify(audit));
  }

  control(repo: string, command: Control, audit: AuditEvent) {
    return this.#control(repo, command, audit);
  }

  async #control(repo: string, command: Control, audit: AuditEvent, permit?: () => void) {
    audit = auditCopy(audit);
    const { system, policy } = this.#ctx;
    const known = policy.repositories.find(item => item.id === repo);
    ensure(known && ['pause', 'disable', 'resume', 'enable'].includes(command), 'control');
    const owner = { engine: 'v2' as const, epoch: known.ownerEpoch };
    return this.#deps.withAdmission(repo, async () => system.write(() => {
      permit?.(); // Scoped controller authorization, rechecked under admission.
      const current = system.db.prepare('SELECT status FROM repositories WHERE repo=?').get(repo)?.status;
      ensure(current && (current !== 'disabled' || command !== 'resume'), 'disabled');
      const stop = command === 'pause' || command === 'disable';
      const next = stop ? (current === 'disabled' || command === 'disable' ? 'disabled' : 'paused') : 'enabled';
      const changed = stop ? this.#deps.gate.pause(repo, owner) : this.#deps.gate.resume(repo, owner);
      ensure(changed.ok, changed.ok ? '' : changed.reason);
      system.db.prepare('UPDATE repositories SET status=? WHERE repo=?').run(next, repo);
      this.#audit(repo, command, audit);
    }));
  }

  /** Selected order is deterministic. A blocked candidate does not consume a
   * turn, an independent pool or a process slot. Never wait here for a child. */
  async step(input: readonly Ticket[], audit: AuditEvent): Promise<Dispatch[]> {
    const tickets = input.map(snapshot);
    audit = auditCopy(audit);
    const sorted = order(this.#reader, tickets, spec => repository(this.#ctx.policy, spec).id);
    const results: Dispatch[] = [];
    // Refresh concurrently. Serialize *only* ready proposals in order; a
    // longer recovery proof cannot lose its turn to a cheaper fresh task.
    // A busy repository is skipped rather than stalling the rest of a wave.
    let turn = Promise.resolve();
    await Promise.all(sorted.map(async ({ index, ticket }) => {
      try { await this.#ctx.services.preflight?.(structuredClone(ticket.spec)); }
      catch (error) { results[index] = denied(error); return; }
      turn = turn.then(async () => { results[index] = await this.#dispatch(ticket, audit, true); });
      await turn;
    }));
    return results;
  }

  dispatch(input: Ticket, audit: AuditEvent) { return this.#dispatch(input, audit, false); }

  async #dispatch(input: Ticket, audit: AuditEvent, wave: boolean): Promise<Dispatch> {
    let ticket: Ticket;
    let grant: Grant;
    let attempt: RunSpec | undefined;
    try {
      ticket = snapshot(input);
      audit = auditCopy(audit);
      const { spec } = ticket;
      attempt = spec;
      const ctx = this.#ctx;
      const repo = repository(ctx.policy, spec);
      ensure(!ticket.previous || ticket.previous.repositoryId === repo.id, 'repository');
      if (!wave) await ctx.services.preflight?.(structuredClone(spec));
      projectObservations(ctx, spec);
      const history = this.#history();
      if (wave) history.deps = { ...history.deps, withAdmission: this.#immediate };
      const proposal = await plan(ctx, history, ticket);
      grant = await history.deps.withAdmission(repo.id, async () => {
        const selected = await source(ctx, history, ticket, proposal);
        return evaluate(ctx, 'scheduler', inside => this.#book(inside, ticket, selected, audit));
      });
    } catch (error) {
      // Never recover a right to launch from a reread. A retry with the same
      // IDs can only discover an already committed, exact binding.
      if (attempt) {
        try {
          const row = transaction(this.#reader, () => this.#reader.prepare(`
            SELECT d.intent,c.payload,d.active FROM dispatches d JOIN attempts a ON a.id=d.attempt
            JOIN changes c ON c.id=a.head WHERE d.attempt=? OR d.reservation=?`)
            .get(attempt!.attemptId, attempt!.reservationId), true);
          if (row) {
            if (!equal(JSON.parse(String(row.payload)).value.execution.attempt.spec, attempt)) {
              return { kind: 'hold', reason: 'dispatch_binding' };
            }
            return { kind: 'hold', reason: row.active ? 'pending' : 'settled', intent: JSON.parse(String(row.intent)) };
          }
        } catch { return { kind: 'hold', reason: 'commit_unknown' }; }
      }
      return denied(error);
    }
    this.#launches.set(grant.intent.attemptId, grant);
    return { kind: 'committed', intent: structuredClone(grant.intent), done: this.#run(grant.intent, ticket, audit) };
  }

  #book(ctx: Context, ticket: Ticket, selected: Awaited<ReturnType<typeof source>>, audit: AuditEvent): Grant {
    const { system, policy } = ctx;
    const { db } = system;
    const { task, expected, basis } = selected;
    const { spec } = ticket;
    const state = preparation(ctx, spec);
    const { repo, rt } = state;
    const { ownerEpoch, workerId } = rt;
    const { attemptId, reservationId, fence, worktree, route, expiresAt } = spec;
    parseId(attemptId);
    parseId(reservationId);
    currentControls(db, repo.id);
    // A second Task UUID for the same Issue is not recovery authority.
    ensure(!db.prepare('SELECT 1 FROM dispatches d JOIN attempts a ON a.id=d.attempt WHERE d.issue=? AND a.task<>?')
      .get(spec.scope.issueId, task.id), 'issue_history');
    slots(db, policy, spec, repo.id, workerId);
    ensure(!this.#journal.unresolved(repo.id).length, 'journal_pending');
    prepare(ctx, state);
    const gate = this.#deps.gate.reserve(repo.id, { engine: 'v2', epoch: ownerEpoch });
    if (!gate.ok) throw new Held(gate.reason);
    const intent: LaunchIntent = { repositoryId: repo.id, engine: 'v2', gateRunId: gate.value,
      ownerEpoch, workerId, attemptId, reservationId, fence, worktree, taskId: task.id };
    const facts = compose(ctx, spec, { phase: 'bind', intent }, basis?.continuation ?? { kind: 'fresh' }, state);
    recheck(ctx, basis, facts.now);
    const decision = basis?.decision;
    const execution = reserveTask(task, {
      id: attemptId, number: task.attemptCount + 1, revision: 0, spec, status: 'reserved',
      sessionId: null, lastSequence: 0, effectiveRoute: null, completion: null,
    }, { id: reservationId, taskId: task.id, attemptId, workerId, ownerEpoch, fence,
      expiresAt, status: 'reserved', route, worktree, revision: 0 }, facts,
    decision?.reason.kind === 'repair' ? decision.reason.verification : undefined);
    const block = launchBlock(execution.task, execution.attempt, execution.reservation, facts);
    if (block) throw new Held(block);
    assertStartInput(spec, ticket.input, facts);
    this.#store.reserveBound(system, intent, expected, execution, audit);
    record(db, intent, spec, decision?.reason.kind ?? 'initial', decision?.evidenceRef ?? null);
    return { intent, execution, basis };
  }

  #authorization(intent: LaunchIntent) {
    const grant = this.#launches.get(intent.attemptId);
    ensure(grant && equal(grant.intent, intent), 'launch_binding');
    const { basis, execution } = grant;
    const { task, attempt, reservation } = execution;
    return evaluate(this.#ctx, 'authorization', inside => {
      const facts = compose(inside, attempt.spec, { phase: 'launch', intent }, basis?.continuation ?? { kind: 'fresh' });
      recheck(this.#ctx, basis, facts.now);
      const block = launchBlock(task, attempt, reservation, facts);
      if (block) throw new Held(block);
      return facts;
    });
  }

  // The writer may have waited or its fsync may have crossed an expiry.
  // A post-commit check can only veto the existing one-shot permit.
  // Neither the read-only resource snapshot nor its rejection can re-spawn.
  #edge(intent: LaunchIntent) {
    const grant = this.#launches.get(intent.attemptId);
    ensure(grant && equal(grant.intent, intent), 'launch_binding');
    const { task, attempt, reservation } = grant.execution;
    const ctx = this.#ctx;
    const { db } = ctx.system;
    ensure(!db.isTransaction, 'edge_transaction');
    const learned: QuotaObservation[] = [];
    try {
      recheck(ctx, grant.basis, ctx.services.clock.now());
      const facts = compose({ ...ctx, learned }, attempt.spec, { phase: 'edge', intent },
        grant.basis?.continuation ?? { kind: 'fresh' });
      ensure(!grant.basis || facts.now < grant.basis.decision.validUntil, 'recovery_changed');
      const block = launchBlock(task, attempt, reservation, facts);
      if (block) throw new Held(block);
      return facts;
    } catch (error) {
      if (learned.length) ctx.system.write(() => { for (const reading of learned) ctx.quota.report(reading); });
      throw error;
    }
  }

  #protectedHost(host: ProcessHost): ProcessHost {
    return {
      get boot() { return host.boot; },
      inspect: (key, process) => host.inspect(key, process),
      requestStop: identity => host.requestStop(identity),
      spawn: (key, spec, intent, input) => {
        // Gate and journal commits can each wait behind another writer. Recheck
        // authority after both, outside the writer, and again before activation.
        const check = () => {
          ensure(equal(spec, this.#launches.get(intent.attemptId)?.execution.attempt.spec), 'launch_binding');
          this.#authorization(intent);
          assertStartInput(spec, input, this.#edge(intent));
        };
        const args = [key, structuredClone(spec), structuredClone(intent), structuredClone(input)] as const;
        check();
        // Provide an exact committed 'launching' record only to a host that
        // opts in. Passing a detached copy does not create a new launch grant.
        const context = host.requiresBoundContext ? (() => {
          const execution = this.#store.readClaimedExecution(intent);
          ensure(execution && equal(execution.attempt.spec, spec), 'launch_binding');
          return Object.freeze({ execution: structuredClone(execution), assertCurrent: check });
        })() : undefined;
        const handle = context ? host.spawn(...args, context) : host.spawn(...args);
        return { identity: handle.identity, acknowledged: handle.acknowledged, exited: handle.exited,
          activate() { check(); handle.activate(); }, abandon: () => handle.abandon() };
      },
    };
  }

  async #run(intent: LaunchIntent, ticket: Ticket, audit: AuditEvent): Promise<Recovered> {
    try {
      const run = await this.#supervisor.start(intent, ticket.input, audit);
      this.#launches.delete(intent.attemptId);
      await this.#supervisor.consume(intent, run, audit);
      return await this.recover(intent, audit);
    } catch (error) {
      if (error instanceof LaunchDeliveryError) {
        try {
          await error.recovery;
          return await this.recover(intent, audit);
        } catch { /* Same committed reservation; no inferred completion. */ }
      }
      return { ...denied(error), intent: structuredClone(intent) };
    } finally {
      this.#launches.delete(intent.attemptId);
    }
  }

  #history() { return { deps: this.#deps, journal: this.#journal, supervisor: this.#supervisor }; }

  /** No new attempt or launch is ever inferred from an existing reservation. */
  async recover(intent: LaunchIntent, audit: AuditEvent): Promise<Recovered> {
    try {
      intent = copyData(intent);
      audit = auditCopy(audit);
      installed(this.#reader, intent, false);
      if (!this.#journal.read(intent)) return { kind: 'hold', reason: 'decision_unknown', intent };
      const result = await reconcileSession(this.#history(), intent, audit, this.#ctx.services.feed);
      if (result.kind === 'hold') return { ...result, intent };
      return await this.#deps.withAdmission(intent.repositoryId, async () => {
        const prior = await readBound(this.#history(), intent);
        ensure(prior && prior.revision === result.attemptRevision && !await this.#store.launchBlocked(intent), 'unsettled');
        const { system, quota } = this.#ctx;
        system.write(() => {
          ensure(confirmed(this.#history(), prior), 'unsettled');
          if (!installed(system.db, intent, false)) return;
          const spec = prior.execution.attempt.spec;
          if (spec.route.backend.kind === 'remote') {
            const held = system.db.prepare("SELECT binding FROM holds WHERE reservation=? AND state='held'").get(intent.reservationId);
            ensure(held, 'missing_hold');
            quota.settle({ intent, spec, billingScope: JSON.parse(String(held.binding)).billingScope }, prior);
          }
          system.db.prepare('UPDATE dispatches SET active=0 WHERE attempt=?').run(intent.attemptId);
        });
        return { kind: 'settled', intent } as const;
      });
    } catch (error) { return { ...denied(error), intent }; }
  }

  /** Trusted recovery archive only. This is not an Agent, HTTP or GUI API. */
  async ingest(intent: LaunchIntent, reports: readonly Report[], audit: AuditEvent, checkpoint?: Checkpoint) {
    intent = copyData(intent);
    audit = auditCopy(audit);
    installed(this.#reader, intent, false);
    await this.#supervisor.ingest(intent, reports, audit, checkpoint);
    return this.recover(intent, audit);
  }

  async cancel(intent: LaunchIntent, audit: AuditEvent) {
    intent = copyData(intent);
    audit = auditCopy(audit);
    installed(this.#reader, intent);
    await this.#supervisor.cancel(intent, audit);
    return this.recover(intent, audit);
  }

  /** One bounded pass; callers can provide missing evidence and poll again.
   * A Pause/Disable is not permission to kill or abandon a live worker. */
  async sweep(audit: AuditEvent, repo?: string) {
    audit = auditCopy(audit);
    const candidates = new Map<string, LaunchIntent>();
    for (const { intent } of this.view().activeJobs) candidates.set(intent.attemptId, intent);
    for (const item of this.#ctx.policy.repositories) {
      if (!repo || item.id === repo) {
        for (const intent of this.#journal.unresolved(item.id)) candidates.set(intent.attemptId, intent);
      }
    }
    return Promise.all(Array.from(candidates.values()).filter(intent => !repo || intent.repositoryId === repo)
      .map(intent => this.recover(intent, audit)));
  }

  async drain(repo: string, audit: AuditEvent) {
    audit = auditCopy(audit);
    await this.control(repo, 'pause', audit);
    return this.sweep(audit, repo);
  }
}
