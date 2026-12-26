import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as equal } from 'node:util';
import { isTimestamp } from '../authority.ts';
import { assertExecutionUpdate } from '../execution-store-invariants.ts';
import { matchesExecution, sameLaunchIntent } from '../launch-intent.ts';
import type { LaunchIntent } from '../launch-intent.ts';
import { advanceTask, projectReservation, recordAgentEvent, requeueTask, settleExecution } from '../lifecycle.ts';
import type { Execution, TaskCommand } from '../lifecycle.ts';
import { parseId } from '../model.ts';
import type { Id, Session } from '../model.ts';
import { checkpointShape } from '../observations.ts';
import type { AttemptRelease, AuditEvent, ExecutionSnapshot, ExecutionStore } from '../ports.ts';
import type { Ownership } from '../execution-ownership/gate.ts';
import type { ReconciliationEvidence } from '../execution-ownership/coordinator.ts';
import { compareAndSwap, openDatabase, participate, SchedulerDatabase, tables, transaction, validDeliveryId } from './database.ts';
import { SQLiteLedger } from './ledger.ts';
import type { GateWrite } from './ledger.ts';

type Pending = { id: string; intent: LaunchIntent; evidence: ReconciliationEvidence };
type Write = { kind: 'commit' | 'attempt' | 'register' | 'task' | 'fixture'; expected: number;
  value: ExecutionSnapshot; confirmed: boolean; audit?: AuditEvent };
type Change = GateWrite | Write | { kind: 'receive'; item: Pending } | { kind: 'processed'; id: string }
  | { kind: 'delivered'; id: number };

function check(ok: unknown, reason = 'invalid_snapshot'): asserts ok {
  if (!ok) throw new Error(reason);
}

function encode(value: unknown) {
  const json = JSON.stringify(value);
  check(equal(value, JSON.parse(json)), 'lossy_encoding');
  return json;
}

function streams({ execution: e, taskCommands }: ExecutionSnapshot) {
  return { commands: e.journal?.commands, events: e.events, launchReports: e.launchReports,
    exitReports: e.exitReports, taskCommands };
}

type Stream = keyof ReturnType<typeof streams>;
type Append = { stream: Stream; position: number; item: unknown };

function compact(value: ExecutionSnapshot) {
  const { journal, events, launchReports, exitReports, ...body } = value.execution;
  return { revision: value.revision, execution: { ...body, ...(journal && { journal: { ...journal,
    commands: journal.commands.length } }), ...(events && { events: events.length }),
    ...(launchReports && { launchReports: launchReports.length }), ...(exitReports && { exitReports: exitReports.length }) },
    ...(value.taskCommands && { taskCommands: value.taskCommands.length }) };
}

type Packed = Omit<Write, 'value'> & { value: ReturnType<typeof compact> };
type Entry = { change: Exclude<Change, Write> | Packed; append: Append[] };
type Archive = { version: 1; entries: Entry[] };
type Prior = { head: number; snapshotRevision: number; revision: number; execution: Execution; confirmed: boolean };

function expand(value: Packed['value'], read: (key: Stream, count: number) => unknown[]): ExecutionSnapshot {
  const { journal, events, launchReports, exitReports, ...body } = value.execution;
  return { revision: value.revision, execution: { ...body, ...(journal && { journal: { ...journal,
    commands: read('commands', journal.commands) } }), ...(events !== undefined && { events: read('events', events) }),
    ...(launchReports !== undefined && { launchReports: read('launchReports', launchReports) }),
    ...(exitReports !== undefined && { exitReports: read('exitReports', exitReports) }) },
    ...(value.taskCommands !== undefined && { taskCommands: read('taskCommands', value.taskCommands) }) } as ExecutionSnapshot;
}

function auditValid(event: AuditEvent) {
  parseId(event.requestId);
  check(typeof event.actorId === 'string' && event.actorId && typeof event.reason === 'string' && event.reason
    && isTimestamp(event.eventAt) && isTimestamp(event.observedAt) && event.eventAt <= event.observedAt, 'invalid_audit');
}

// A settle command can record an unsuccessful seal attempt. Only a released
// candidate identifies the accepted ID. save() also binds each checkpoint ID
// to one immutable value, even across late reports and archive replay.
function acceptedCheckpoint(e: Execution, { checkpoint, completion }: ReconciliationEvidence) {
  if (checkpoint === undefined) return true;
  const outcome = e.attempt.completion?.outcome;
  return e.reservation.status === 'released' && outcome?.kind === 'candidate'
    && checkpointShape(checkpoint) && checkpoint.attemptId === e.attempt.id
    && checkpoint.id === outcome.checkpointId && checkpoint.id === e.task.checkpointId
    && (completion === null || completion.outcome.kind === 'candidate' && completion.outcome.checkpointId === checkpoint.id)
    && e.journal?.commands.some(cmd => cmd.kind === 'settle' && equal(cmd.checkpoint, checkpoint));
}

// Reuse Domain validation, including the observation clock, quota and the
// distinction between event and completion slots. Only an exact replay is a
// no-op. On disputed Attempts the reducer checks the full retained history.
function recordedEvents(e: Execution, evidence: ReconciliationEvidence) {
  const { events = [], completion, observedAt } = evidence;
  try {
    return isTimestamp(observedAt) && Array.isArray(events)
      && events.every(event => recordAgentEvent(e, event, observedAt) === e)
      && (completion === null || completion?.kind === 'complete'
        && settleExecution(e, completion, null, observedAt) === e)
      && acceptedCheckpoint(e, evidence);
  } catch {
    return false;
  }
}

export class SQLiteExecutionStore implements ExecutionStore {
  private readonly db: DatabaseSync;
  readonly ledger: SQLiteLedger;

  readonly #integrated: boolean;

  constructor(path: string | SchedulerDatabase) {
    this.#integrated = path instanceof SchedulerDatabase;
    this.db = path instanceof SchedulerDatabase ? path.db : openDatabase(path);
    this.ledger = new SQLiteLedger(this.db, (change, before) => this.recordGate(change, before));
  }

  private recordGate(change: GateWrite, before: Ownership | null) {
    const { state, repo, launchRevision } = change;
    const intent = state.run?.intent;
    const binding = intent && !before?.run?.intent;
    const admission = before && ((!before.run && state.run) || (before.paused && !state.paused)
      || change.receipt || (state.run?.phase === 'released' && before.run?.phase === 'reserved') || binding);
    if (admission) check(!this.blocked(repo, intent), 'launch_blocked');
    if (intent && (binding || launchRevision !== undefined)) {
      const prior = this.prior(intent.attemptId);
      const current = this.task(intent.taskId, prior);
      check(current && prior && !prior.confirmed && equal(prior.execution.launchIntent, intent)
        && matchesExecution(intent, current.execution) && matchesExecution(intent, prior.execution), 'launch_binding');
      const e = current.execution;
      if (binding) {
        check(e.reservation.status === 'reserved' && prior.execution.reservation.status === 'reserved', 'launch_binding');
      } else {
        check(current.revision === launchRevision && equal(prior.execution, e) && e.launchClaimed
          && e.journal?.commands[0]?.kind === 'claim' && e.attempt.status === 'launching'
          && e.reservation.status === 'launching' && !e.evidenceConflict, 'claim_not_committed');
      }
    }
    if (change.cleared) {
      const { intent, launchPermitted } = change.cleared;
      const prior = this.prior(intent.attemptId);
      const e = prior?.execution;
      check(e && !prior.confirmed && !e.evidenceConflict && e.reservation.status === 'released'
        && equal(e.launchIntent, intent) && equal(e.exitEvidence?.launchIntent, intent)
        && (launchPermitted || e.exitEvidence?.kind === 'never_started_confirmed'), 'receipt_binding');
      // The final exit itself may still be awaiting acknowledgement. Other
      // Attempts can drain independently during a repository-wide hold.
      for (const row of this.db.prepare('SELECT payload FROM inbox WHERE repo=? AND NOT processed').iterate(repo)) {
        const item: Pending = JSON.parse(String(row.payload));
        if (equal(item.intent, intent)) this.assertRecorded(item, false);
      }
    }
    if (change.state.reviewRequired) auditValid(change.state.reviewRequired.audit);
    this.record(change);
  }

  close() { this.db.close(); }

  private record(change: Entry['change']) {
    return Number(this.db.prepare('INSERT INTO changes(payload) VALUES (?)').run(encode(change)).lastInsertRowid);
  }

  private stream(attempt: string, key: Stream, count: number) {
    check(isTimestamp(count));
    const rows = this.db.prepare('SELECT item FROM journal WHERE attempt=? AND stream=? AND position<? ORDER BY position')
      .all(attempt, key, count);
    check(rows.length === count, 'journal_gap');
    return rows.map(row => JSON.parse(String(row.item)));
  }

  private load(head: number) {
    const change: Packed = JSON.parse(String(this.db.prepare('SELECT payload FROM changes WHERE id=?').get(head)?.payload));
    return expand(change.value, (key, n) => this.stream(change.value.execution.attempt.id, key, n));
  }

  private task(id: string, prior?: Prior | null) {
    const row = this.db.prepare('SELECT head,revision FROM tasks WHERE id=?').get(id);
    if (!row) return null;
    // Both heads normally point to the same immutable change. Registration and
    // late reports can diverge, so only share a decoded journal for an exact hit.
    const value = prior && prior.head === row.head
      ? { revision: prior.snapshotRevision, execution: prior.execution } : this.load(Number(row.head));
    check(value.execution.task.id === id && row.revision === value.revision);
    return value;
  }

  private prior(id: string): Prior | null {
    const row = this.db.prepare('SELECT * FROM attempts WHERE id=?').get(id);
    if (!row) return null;
    const { execution, revision: snapshotRevision } = this.load(Number(row.head));
    check(execution.attempt.id === id && execution.task.id === row.task);
    return { head: Number(row.head), snapshotRevision, execution, revision: Number(row.revision), confirmed: !!row.confirmed };
  }

  async read(taskId: Id<'task'>) {
    return transaction(this.db, () => this.task(taskId), true);
  }

  /** A current launch view for the trusted Scheduler, not a launch capability. */
  readClaimedExecution(intent: LaunchIntent): Execution | null {
    return transaction(this.db, () => {
      const prior = this.prior(intent.attemptId);
      const row = this.task(intent.taskId, prior);
      const e = row?.execution;
      if (!e || !prior || prior.confirmed || !equal(prior.execution, e)
        || !e.launchIntent || !sameLaunchIntent(e.launchIntent, intent) || !matchesExecution(intent, e)
        || e.launchClaimed !== true || e.attempt.status !== 'launching' || e.reservation.status !== 'launching'
        || e.journal?.commands[0]?.kind !== 'claim' || e.evidenceConflict) return null;
      return e;
    }, true);
  }

  async readAttempt(intent: LaunchIntent): Promise<AttemptRelease | null> {
    return transaction(this.db, () => {
      const prior = this.prior(intent.attemptId);
      const saved = prior?.execution.launchIntent;
      if (!prior || !saved || !sameLaunchIntent(saved, intent)) return null;
      const audit = this.db.prepare('SELECT revision,event FROM audit WHERE attempt=? AND revision IS NOT NULL ORDER BY revision')
        .all(intent.attemptId).map(row => ({ revision: Number(row.revision), event: JSON.parse(String(row.event)) }));
      return { intent: saved, revision: prior.revision, execution: prior.execution,
        gateRelease: prior.confirmed ? 'confirmed' : 'pending', audit };
    }, true);
  }

  async launchBlocked(intent: LaunchIntent) {
    return this.blocked(intent.repositoryId, intent);
  }

  private blocked(repo: string, intent?: LaunchIntent) {
    const rows = this.db.prepare(`SELECT blocked, payload FROM attempts JOIN changes ON changes.id=attempts.head
      WHERE repo=? AND (blocked OR NOT confirmed)
      UNION ALL SELECT 1, NULL FROM inbox WHERE repo=? AND NOT processed`).all(repo, repo);
    return rows.some(row => {
      if (row.blocked) return true;
      const stored: Packed = JSON.parse(String(row.payload));
      const binding = stored.value.execution.launchIntent;
      return !intent || !binding || !sameLaunchIntent(binding, intent);
    });
  }

  get events(): AuditEvent[] {
    return this.db.prepare('SELECT event FROM audit ORDER BY id').all().map(row => JSON.parse(String(row.event)));
  }

  outbox(): { id: number; attemptId: Id<'attempt'>; event: AuditEvent }[] {
    return this.db.prepare('SELECT id,attempt,event FROM outbox JOIN audit USING(id) WHERE NOT delivered ORDER BY id').all()
      .map(row => ({ id: Number(row.id), attemptId: parseId<'attempt'>(String(row.attempt)), event: JSON.parse(String(row.event)) }));
  }

  pending(): Pending[] {
    return this.db.prepare('SELECT payload FROM inbox WHERE NOT processed ORDER BY rowid').all()
      .map(row => JSON.parse(String(row.payload)));
  }

  receive(item: Pending) { participate(this.db, 'inbox', () => this.message({ kind: 'receive', item })); }
  processed(id: string) { transaction(this.db, () => this.message({ kind: 'processed', id })); }
  delivered(id: number) { transaction(this.db, () => this.message({ kind: 'delivered', id })); }

  private message(change: Exclude<Change, Write | GateWrite>) {
    if (change.kind === 'receive') {
      const { item } = change;
      check(validDeliveryId(item.id), 'invalid_message_id');
      const prior = this.prior(item.intent.attemptId);
      check(prior && equal(prior.execution.launchIntent, item.intent) && isTimestamp(item.evidence.observedAt));
      const old = this.db.prepare('SELECT payload FROM inbox WHERE id=?').get(item.id);
      if (old) {
        check(equal(JSON.parse(String(old.payload)), item), 'message_reuse');
        return;
      }
      this.db.prepare('INSERT INTO inbox(id,repo,payload) VALUES (?,?,?)').run(item.id, item.intent.repositoryId, encode(item));
    } else {
      if (change.kind === 'processed') {
        check(validDeliveryId(change.id), 'invalid_message_id');
        const row = this.db.prepare('SELECT payload FROM inbox WHERE id=? AND NOT processed').get(change.id);
        if (!row) return;
        this.assertRecorded(JSON.parse(String(row.payload)));
      } else check(Number.isSafeInteger(change.id) && change.id > 0);
      const result = change.kind === 'processed'
        ? this.db.prepare('UPDATE inbox SET processed=1 WHERE id=? AND NOT processed').run(change.id)
        : this.db.prepare('UPDATE outbox SET delivered=1 WHERE id=? AND NOT delivered').run(change.id);
      if (!result.changes) return;
    }
    this.record(change);
  }

  private assertRecorded({ intent, evidence }: Pending, requireConfirmation = true) {
    const prior = this.prior(intent.attemptId);
    const e = prior?.execution;
    const { launch, exit } = evidence;
    check(e && equal(e.launchIntent, intent)
      && (launch === null || equal(launch?.launchIntent, intent) && e.launchReports?.some(item => equal(item, launch)))
      && (exit === null || equal(exit?.launchIntent, intent) && e.exitReports?.some(item => equal(item, exit)))
      && recordedEvents(e, evidence),
    'unrecorded_evidence');
    if (requireConfirmation && e.reservation.status === 'released' && !e.evidenceConflict) {
      check(prior.confirmed, 'missing_gate_receipt');
    }
  }

  async registerLaunchIntent(intent: LaunchIntent, expected: number, audit: AuditEvent) {
    compareAndSwap(this.db, () => this.register(intent, expected, audit));
  }

  private register(intent: LaunchIntent, expected: number, audit: AuditEvent) {
    const snapshot = this.task(intent.taskId);
    check(snapshot?.revision === expected, 'revision_conflict');
    const prior = this.prior(intent.attemptId);
    check(prior && matchesExecution(intent, snapshot.execution), 'launch_binding');
    if (prior.execution.launchIntent) {
      check(equal(prior.execution.launchIntent, intent), 'launch_binding');
      return;
    }
    check(snapshot.execution.reservation.status === 'reserved', 'launch_binding');
    const execution = { ...snapshot.execution, launchIntent: intent };
    this.save({ kind: 'register', expected, audit, confirmed: false, value: { ...snapshot, execution } }, prior);
  }

  /** Internal synchronous participant. The caller must own the same scheduler writer. */
  reserveBound(connection: SchedulerDatabase, intent: LaunchIntent, expected: number, execution: Execution, audit: AuditEvent) {
    connection.assertBooking();
    check(this.db === connection.db && this.#integrated && execution.reservation.status === 'reserved'
      && !this.prior(intent.attemptId) && matchesExecution(intent, execution), 'scheduler_binding');
    this.commitSnapshot(expected, { revision: expected + 1, execution }, audit);
    this.register(intent, expected + 1, audit);
  }

  async commit(expected: number, value: ExecutionSnapshot, audit: AuditEvent) {
    compareAndSwap(this.db, () => this.commitSnapshot(expected, value, audit));
  }

  private commitSnapshot(expected: number, value: ExecutionSnapshot, audit: AuditEvent) {
    const { execution } = value;
    const prior = this.prior(execution.attempt.id);
    const current = this.task(execution.task.id, prior);
    check(equal(Object.keys(value).sort(), ['execution', 'revision']) && !value.taskCommands && (current?.revision ?? 0) === expected && value.revision === expected + 1,
      'revision_conflict');
    if (prior) {
      check(current?.execution.attempt.id === execution.attempt.id, 'attempt_reuse');
      if (equal(current.execution, execution)) return;
      check(prior.execution.reservation.status !== 'released', 'attempt_released');
    } else {
      check(execution.reservation.status === 'reserved', 'attempt_transition');
      if (current) {
        check(current.execution.reservation.status === 'released', 'attempt_reserved');
        const task = current.execution.task;
        const source = task.status === 'quota_wait' ? requeueTask(task, 'quota_recovered')
          : task.status === 'failed' || task.status === 'blocked' ? requeueTask(task, 'human_recovery') : task;
        check(equal(projectReservation(source, execution.attempt, execution.reservation, execution.repairVerification),
          execution), 'reservation_binding');
      } else check(execution.attempt.number === 1, 'missing_history');
    }
    this.save({ kind: 'commit', expected, value, audit, confirmed: false }, prior);
  }

  async commitTask(taskId: Id<'task'>, expected: number, command: TaskCommand, audit: AuditEvent) {
    compareAndSwap(this.db, () => this.decide(taskId, expected, command, audit));
  }

  private decide(taskId: Id<'task'>, expected: number, command: TaskCommand, audit: AuditEvent) {
    const current = this.task(taskId);
    check(current?.revision === expected, 'revision_conflict');
    const prior = this.prior(current.execution.attempt.id);
    check(prior && !prior.execution.evidenceConflict, 'task_not_settled');
    const task = advanceTask(current.execution, command);
    if (task === current.execution.task) return;
    const value = { revision: expected + 1, execution: { ...current.execution, task },
      taskCommands: [...current.taskCommands ?? [], command] };
    this.save({ kind: 'task', expected, value, audit, confirmed: prior.confirmed }, prior);
  }

  async commitReleasedAttempt(expected: number, execution: Execution, gate: AttemptRelease['gateRelease'], audit: AuditEvent) {
    check(gate === 'pending' || gate === 'confirmed');
    compareAndSwap(this.db, () => this.history(expected, execution, gate === 'confirmed', audit));
  }

  protected checkReceipt(intent: LaunchIntent) {
    check(equal(this.ledger.cleared(intent.repositoryId, intent.gateRunId)?.intent, intent), 'missing_gate_receipt');
  }

  private history(expected: number, execution: Execution, confirmed: boolean, audit: AuditEvent) {
    const prior = this.prior(execution.attempt.id);
    check(prior?.revision === expected, 'revision_conflict');
    const old = prior.execution;
    check(execution.launchIntent && old.launchIntent && old.reservation.status === 'released'
      && (!prior.confirmed || confirmed) && equal(old.task, execution.task) && equal(old.reservation, execution.reservation)
      && equal(execution.attempt, { ...old.attempt, revision: execution.attempt.revision }), 'attempt_release_transition');
    if (confirmed && !prior.confirmed) {
      check(!execution.evidenceConflict && equal(old, execution), 'attempt_release_transition');
      this.checkReceipt(execution.launchIntent);
    } else if (equal(old, execution)) return;
    this.save({ kind: 'attempt', expected, value: { revision: expected + 1, execution }, confirmed, audit }, prior);
  }

  private identity(kind: string, id: string, binding: unknown) {
    const old = this.db.prepare('SELECT binding FROM identities WHERE kind=? AND id=?').get(kind, id);
    if (old) check(equal(JSON.parse(String(old.binding)), binding), kind + '_binding');
    else this.db.prepare('INSERT INTO identities VALUES (?,?,?)').run(kind, id, encode(binding));
  }

  private session(session: Session) {
    const { taskId, nativeId, namespace, createdBy, route, worktree } = session;
    this.identity('session', session.id, { taskId, nativeId, namespace, createdBy, route, worktree });
  }

  // Synthetic conformance baselines have no audits. They cannot be restored as production archives.
  protected seedFixtures(values: readonly ExecutionSnapshot[]) {
    transaction(this.db, () => {
      for (const value of values) {
        check(!this.task(value.execution.task.id) && !this.prior(value.execution.attempt.id) && !value.taskCommands);
        this.save({ kind: 'fixture', expected: 0, value, confirmed: false }, null);
      }
    });
  }

  // Domain-only executions have no Gate authority. Once an intent is present,
  // every CAS must match the active reservation or its permanent receipt.
  protected checkGate(kind: Write['kind'], e: Execution, previous?: Execution) {
    const intent = e.launchIntent;
    if (!intent) return;
    check(kind === 'register' || equal(previous?.launchIntent, intent), 'intent_not_registered');
    const state = this.ledger.read(intent.repositoryId);
    const cleared = this.ledger.cleared(intent.repositoryId, intent.gateRunId);
    check(state, 'missing_gate');
    if (cleared) {
      check(equal(cleared.intent, intent) && e.reservation.status === 'released'
        && (!e.evidenceConflict || state.reviewRequired), 'review_required');
      return;
    }
    const { run, owner } = state;
    check(run && !run.gateOnly && run.id === intent.gateRunId && owner.engine === intent.engine
      && owner.epoch === intent.ownerEpoch && (!run.intent || equal(run.intent, intent)), 'launch_binding');
    if (e.launchClaimed && !previous?.launchClaimed) {
      check(run.intent && !state.paused && !this.blocked(intent.repositoryId, intent), 'launch_blocked');
    }
    if (run.phase === 'reserved' && !e.evidenceConflict) {
      check(!e.launchReports?.length && !e.events?.length && !e.exitReports?.some(r => r.kind !== 'never_started_confirmed'),
        'unpermitted_launch');
    }
  }

  private save(write: Write, prior: Prior | null) {
    const { kind, value, audit, confirmed } = write;
    const { execution: e } = value;
    const { task, attempt, reservation, launchIntent: intent } = e;
    check(isTimestamp(value.revision) && isTimestamp(attempt.revision) && isTimestamp(task.revision)
      && isTimestamp(reservation.revision));
    if (kind !== 'task') {
      assertExecutionUpdate(e, prior?.execution);
      this.checkGate(kind, e, prior?.execution);
    }
    if (audit) auditValid(audit);
    check(kind === 'fixture' || audit, 'missing_audit');
    const id = this.record({ ...write, value: compact(value) });
    const rev = audit ? (prior?.revision ?? 0) + 1 : 0;
    if (kind !== 'attempt' && kind !== 'register') {
      this.db.prepare(`INSERT INTO tasks VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET
        revision=excluded.revision,head=excluded.head`).run(task.id, value.revision, id);
    }
    if (kind !== 'task') {
      const blocked = Number(!!e.evidenceConflict || (!confirmed && reservation.status === 'released'));
      this.db.prepare(`INSERT INTO attempts VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
        revision=excluded.revision,head=excluded.head,confirmed=excluded.confirmed,blocked=excluded.blocked,
        repo=excluded.repo,run=excluded.run`)
        .run(attempt.id, task.id, rev, id, Number(confirmed), blocked, intent?.repositoryId ?? null, intent?.gateRunId ?? null);
      if (!prior) this.db.prepare('INSERT INTO reservations VALUES (?,?,?)').run(reservation.id, task.id, attempt.id);
      for (const cmd of e.journal?.commands.slice(prior?.execution.journal?.commands.length ?? 0) ?? []) {
        if (cmd.kind === 'claim' && cmd.resume) this.session(cmd.resume);
        if (cmd.kind === 'event' && cmd.event.kind === 'session') this.session(cmd.event.session);
        if (cmd.kind === 'settle' && cmd.checkpoint) this.identity('checkpoint', cmd.checkpoint.id, cmd.checkpoint);
      }
    }
    const lists = streams(value);
    const previous = prior && streams({ revision: prior.revision, execution: prior.execution });
    const insert = this.db.prepare('INSERT INTO journal VALUES (?,?,?,?,?)');
    for (const key of Object.keys(lists) as Stream[]) {
      const items = lists[key];
      if (!items || (kind === 'task') !== (key === 'taskCommands')) continue;
      const offset = kind === 'task' ? items.length - 1 : previous?.[key]?.length ?? 0;
      for (let i = offset; i < items.length; i++) insert.run(attempt.id, key, i, id, encode(items[i]));
    }
    if (audit) {
      this.db.prepare('INSERT INTO audit VALUES (?,?,?,?)').run(id, attempt.id, kind === 'task' ? null : rev, encode(audit));
      this.db.prepare('INSERT INTO outbox(id) VALUES (?)').run(id);
    }
  }

  private archive(): Archive {
    const entries: Entry[] = this.db.prepare('SELECT id,payload FROM changes ORDER BY id').all().map((row, i) => {
      check(row.id === i + 1);
      return { change: JSON.parse(String(row.payload)), append: [] };
    });
    for (const row of this.db.prepare('SELECT * FROM journal ORDER BY rowid').iterate()) {
      entries[Number(row.change_id) - 1]!.append.push({ stream: row.stream as Stream, position: Number(row.position),
        item: JSON.parse(String(row.item)) });
    }
    return { version: 1, entries };
  }

  snapshot() {
    return transaction(this.db, () => {
      const archive = this.archive();
      return { archive, observedAt: Date.now() };
    }, true);
  }

  private replay({ change, append }: Entry) {
    switch (change.kind) {
      case 'gate':
        this.ledger.append(change);
        return;
      case 'processed': case 'delivered': case 'receive': return this.message(change);
      case 'fixture': throw new Error('fixture_archive');
    }
    const { expected, audit, kind, confirmed } = change;
    check(audit && typeof confirmed === 'boolean');
    const value = expand(change.value, (key, count) => {
      const added = append.filter(row => row.stream === key);
      const items = this.stream(change.value.execution.attempt.id, key, count - added.length);
      for (const row of added) {
        check(row.position === items.length);
        items.push(row.item);
      }
      return items;
    });
    switch (kind) {
      case 'commit': return this.commitSnapshot(expected, value, audit);
      case 'attempt': return this.history(expected, value.execution, confirmed, audit);
      case 'task': return this.decide(value.execution.task.id, expected, value.taskCommands!.at(-1)!, audit);
      case 'register': return this.register(value.execution.launchIntent!, expected, audit);
      default: throw new Error('unsupported_change');
    }
  }

  private integrity() {
    check(this.db.prepare('PRAGMA integrity_check').get()?.integrity_check === 'ok'
      && !this.db.prepare('PRAGMA foreign_key_check').get(), 'integrity_check');
  }

  private withReplay<T>(archive: Archive, use: (copy: SQLiteExecutionStore) => T) {
    check(archive.version === 1 && Array.isArray(archive.entries));
    const copy = new SQLiteExecutionStore(':memory:');
    try {
      transaction(copy.db, () => {
        for (const entry of archive.entries) copy.replay(entry);
        check(equal(copy.archive(), archive), 'projection_mismatch');
        copy.integrity();
      });
      return use(copy);
    } finally { copy.close(); }
  }

  private compare(copy: SQLiteExecutionStore) {
    this.integrity();
    for (const table of tables) {
      const query = 'SELECT * FROM ' + table + ' ORDER BY rowid';
      check(equal(this.db.prepare(query).all(), copy.db.prepare(query).all()), 'projection_mismatch:' + table);
    }
  }

  importSnapshot(archive: Archive) {
    check(!this.#integrated, 'scheduler_complete_backup_required');
    // Replay once outside the destination lock. Only rows produced by the reducer
    // are copied. Deferred references allow catalog order, checked before COMMIT.
    const input: Archive = JSON.parse(encode(archive));
    this.withReplay(input, copy => transaction(this.db, () => {
      if (tables.some(table => this.db.prepare('SELECT 1 FROM ' + table + ' LIMIT 1').get())) {
        check(equal(this.archive(), input), 'nonempty_target');
      } else {
        this.db.exec('PRAGMA defer_foreign_keys=ON');
        for (const table of tables) {
          const rows = copy.db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid');
          const insert = this.db.prepare('INSERT INTO ' + table + ' VALUES (' + rows.columns().map(() => '?').join(',') + ')');
          for (const row of rows.iterate()) insert.run(...Object.values(row));
        }
      }
      this.compare(copy);
    }));
  }

  verify() {
    return transaction(this.db, () => {
      const archive = this.archive();
      this.withReplay(archive, copy => this.compare(copy));
      return archive;
    }, true);
  }

  async backup(path: string) {
    check(!this.#integrated, 'scheduler_complete_backup_required');
    const archive = this.verify();
    const payload = encode(archive);
    const digest = createHash('sha256').update(payload).digest('hex');
    await writeFile(path, digest + '\n' + payload, { flag: 'wx', mode: 0o600, flush: true });
    return digest;
  }

  async restore(path: string, digest: string) {
    check(!this.#integrated, 'scheduler_complete_backup_required');
    const data = await readFile(path);
    const payload = data.subarray(65);
    check(data.subarray(0, 65).equals(Buffer.from(digest + '\n'))
      && createHash('sha256').update(payload).digest('hex') === digest, 'checksum');
    this.importSnapshot(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload)));
  }
}
