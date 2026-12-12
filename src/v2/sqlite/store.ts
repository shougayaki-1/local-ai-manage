import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as equal } from 'node:util';
import { isTimestamp } from '../authority.ts';
import { assertExecutionUpdate } from '../execution-store-invariants.ts';
import { matchesExecution, sameLaunchIntent } from '../launch-intent.ts';
import type { LaunchIntent } from '../launch-intent.ts';
import { advanceTask, projectReservation, requeueTask } from '../lifecycle.ts';
import type { Execution, TaskCommand } from '../lifecycle.ts';
import { parseId } from '../model.ts';
import type { Id, Session } from '../model.ts';
import type { AttemptRelease, AuditEvent, ExecutionSnapshot, ExecutionStore } from '../ports.ts';
import type { ReconciliationEvidence } from '../execution-ownership/coordinator.ts';
import { compareAndSwap, openDatabase, transaction } from './database.ts';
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
type Prior = { revision: number; execution: Execution; confirmed: boolean };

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

export class SQLiteExecutionStore implements ExecutionStore {
  private readonly db: DatabaseSync;
  readonly ledger: SQLiteLedger;

  constructor(path: string) {
    this.db = openDatabase(path);
    this.ledger = new SQLiteLedger(this.db, change => {
      if (change.cleared) {
        const { intent, launchPermitted } = change.cleared;
        const prior = this.prior(intent.attemptId);
        const e = prior?.execution;
        check(e && !prior.confirmed && !e.evidenceConflict && e.reservation.status === 'released'
          && equal(e.launchIntent, intent) && equal(e.exitEvidence?.launchIntent, intent)
          && (launchPermitted || e.exitEvidence?.kind === 'never_started_confirmed'), 'receipt_binding');
      }
      if (change.state.reviewRequired) auditValid(change.state.reviewRequired.audit);
      this.record(change);
    });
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

  private task(id: string) {
    const row = this.db.prepare('SELECT head,revision FROM tasks WHERE id=?').get(id);
    if (!row) return null;
    const value = this.load(Number(row.head));
    check(value.execution.task.id === id && row.revision === value.revision);
    return value;
  }

  private prior(id: string): Prior | null {
    const row = this.db.prepare('SELECT * FROM attempts WHERE id=?').get(id);
    if (!row) return null;
    const { execution } = this.load(Number(row.head));
    check(execution.attempt.id === id && execution.task.id === row.task);
    return { execution, revision: Number(row.revision), confirmed: !!row.confirmed };
  }

  async read(taskId: Id<'task'>) {
    return transaction(this.db, () => this.task(taskId), true);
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
    const rows = this.db.prepare(`SELECT blocked, payload FROM attempts JOIN changes ON changes.id=attempts.head
      WHERE repo=? AND (blocked OR NOT confirmed)
      UNION ALL SELECT 1, NULL FROM inbox WHERE repo=? AND NOT processed`).all(intent.repositoryId, intent.repositoryId);
    return rows.some(row => {
      if (row.blocked) return true;
      const stored: Packed = JSON.parse(String(row.payload));
      const binding = stored.value.execution.launchIntent;
      return !binding || !sameLaunchIntent(binding, intent);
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

  receive(item: Pending) { transaction(this.db, () => this.message({ kind: 'receive', item })); }
  processed(id: string) { transaction(this.db, () => this.message({ kind: 'processed', id })); }
  delivered(id: number) { transaction(this.db, () => this.message({ kind: 'delivered', id })); }

  private message(change: Exclude<Change, Write | GateWrite>) {
    if (change.kind === 'receive') {
      const { item } = change;
      const prior = this.prior(item.intent.attemptId);
      check(item.id && prior && equal(prior.execution.launchIntent, item.intent) && isTimestamp(item.evidence.observedAt));
      const old = this.db.prepare('SELECT payload FROM inbox WHERE id=?').get(item.id);
      if (old) {
        check(equal(JSON.parse(String(old.payload)), item), 'message_reuse');
        return;
      }
      this.db.prepare('INSERT INTO inbox(id,repo,payload) VALUES (?,?,?)').run(item.id, item.intent.repositoryId, encode(item));
    } else {
      const result = change.kind === 'processed'
        ? this.db.prepare('UPDATE inbox SET processed=1 WHERE id=? AND NOT processed').run(change.id)
        : this.db.prepare('UPDATE outbox SET delivered=1 WHERE id=? AND NOT delivered').run(change.id);
      if (!result.changes) return;
    }
    this.record(change);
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

  async commit(expected: number, value: ExecutionSnapshot, audit: AuditEvent) {
    compareAndSwap(this.db, () => this.commitSnapshot(expected, value, audit));
  }

  private commitSnapshot(expected: number, value: ExecutionSnapshot, audit: AuditEvent) {
    const { execution } = value;
    const current = this.task(execution.task.id);
    check(equal(Object.keys(value).sort(), ['execution', 'revision']) && !value.taskCommands && (current?.revision ?? 0) === expected && value.revision === expected + 1,
      'revision_conflict');
    const prior = this.prior(execution.attempt.id);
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

  private checkReceipt(intent: LaunchIntent) {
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

  private save(write: Write, prior: Prior | null) {
    const { kind, value, audit, confirmed } = write;
    const { execution: e } = value;
    const { task, attempt, reservation, launchIntent: intent } = e;
    check(isTimestamp(value.revision) && isTimestamp(attempt.revision) && isTimestamp(task.revision)
      && isTimestamp(reservation.revision));
    if (kind !== 'task') assertExecutionUpdate(e, prior?.execution);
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
    check(audit);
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

  importSnapshot(archive: Archive) {
    check(archive.version === 1 && Array.isArray(archive.entries));
    transaction(this.db, () => {
      if (this.db.prepare('SELECT 1 FROM changes').get()) {
        check(equal(this.archive(), archive), 'nonempty_target');
        return;
      }
      for (const entry of archive.entries) this.replay(entry);
      check(equal(this.archive(), archive), 'projection_mismatch');
    });
  }

  verify() {
    const copy = new SQLiteExecutionStore(':memory:');
    try {
      return transaction(this.db, () => {
        check(this.db.prepare('PRAGMA integrity_check').get()?.integrity_check === 'ok'
          && !this.db.prepare('PRAGMA foreign_key_check').get(), 'integrity_check');
        const archive = this.archive();
        copy.importSnapshot(archive);
        for (const table of ['tasks','attempts','reservations','journal','identities','audit','inbox','outbox','ownership','transfers','cleared']) {
          const query = 'SELECT * FROM ' + table + ' ORDER BY rowid';
          check(equal(this.db.prepare(query).all(), copy.db.prepare(query).all()), 'projection_mismatch:' + table);
        }
        return archive;
      }, true);
    } finally { copy.close(); }
  }

  async backup(path: string) {
    const archive = this.verify();
    const payload = encode(archive);
    const digest = createHash('sha256').update(payload).digest('hex');
    await writeFile(path, digest + '\n' + payload, { flag: 'wx', mode: 0o600 });
    return digest;
  }

  async restore(path: string, digest: string) {
    const data = await readFile(path, 'utf8');
    const payload = data.slice(65);
    check(data.startsWith(digest + '\n') && createHash('sha256').update(payload).digest('hex') === digest, 'checksum');
    this.importSnapshot(JSON.parse(payload));
    this.verify();
  }
}
