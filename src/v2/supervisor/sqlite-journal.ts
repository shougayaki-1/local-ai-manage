import { participate, SchedulerDatabase, validDeliveryId } from '../sqlite/database.ts';
import { schema } from './schema.ts';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as equal } from 'node:util';
import { sameLaunchIntent, validLaunchIntent } from '../launch-intent.ts';
import type { LaunchIntent } from '../launch-intent.ts';
import type { Delivery, RecordState, SupervisorJournal } from './ports.ts';

function definition(db: DatabaseSync) {
  return db.prepare("SELECT name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name").all();
}

// Match Inbox IDs exactly. Reject lossy UTF-8 conversion before any SQLite
// lookup, including ACKs that would otherwise match a different delivery.
function checkDeliveryId(id: unknown) {
  if (!validDeliveryId(id)) throw new Error('journal_id');
}

function encode(value: unknown) {
  const json = JSON.stringify(value);
  if (!equal(JSON.parse(json), value)) throw new Error('journal_encoding');
  return json;
}

function check(state: RecordState, prior?: RecordState) {
  const { intent, decision: next, terminal } = state;
  const old = prior?.decision;
  if (!validLaunchIntent(intent) || prior && !sameLaunchIntent(intent, prior.intent)
    || old && old.kind !== next?.kind || prior?.terminal && !equal(prior.terminal, terminal)
    || next !== undefined && (!next || next.kind !== 'spent' && !equal(next, { kind: 'revoked' }))) {
    throw new Error('journal_binding');
  }
  if (next?.kind === 'spent') {
    const { key, process: id } = next;
    if (![key.boot, key.nonce, key.supervisor].every(value => typeof value === 'string' && value)
      || id !== undefined && (!id || !Number.isSafeInteger(id.pid) || id.pid < 2 || id.group !== id.pid
        || id.boot !== key.boot || id.supervisor !== key.supervisor || id.nonce !== key.nonce)
      || (next.death || next.stopRequested) && !id
      || old?.kind === 'spent' && (!equal(key, old.key) || old.process && !equal(old.process, id)
        || old.death && !equal(old.death, next.death) || old.stopRequested && !next.stopRequested)) {
      throw new Error('journal_identity');
    }
  }
  // SQL treats false, 0 and empty strings as non-NULL. They must not
  // masquerade as completed launches in the unresolved query.
  if (terminal !== undefined && (!terminal || !next
    || terminal.kind !== (next.kind === 'spent' && next.process ? 'exit_confirmed' : 'never_started_confirmed')
    || !terminal.launchIntent || !sameLaunchIntent(intent, terminal.launchIntent)
    || terminal.workerId !== intent.workerId || terminal.attemptId !== intent.attemptId
    || terminal.fence !== intent.fence || terminal.ownerEpoch !== intent.ownerEpoch
    || terminal.reservationId !== intent.reservationId)) throw new Error('journal_terminal');
}

// Dedicated file or verified integrated connection. Never recreate a missing journal on reopen.
export class SQLiteSupervisorJournal implements SupervisorJournal {
  private readonly db: DatabaseSync;
  readonly #project?: (intent: LaunchIntent, item: Delivery) => void;

  constructor(path: string | SchedulerDatabase, mode: 'create' | 'open' = 'open',
    project?: (intent: LaunchIntent, item: Delivery) => void) {
    if (path instanceof SchedulerDatabase) {
      if (mode !== 'open') throw new Error('journal_version');
      this.db = path.db;
      this.#project = project;
      this.verify();
      return;
    }
    const directory = lstatSync(dirname(path));
    if (!directory.isDirectory() || directory.uid !== process.getuid?.() || directory.mode & 0o077) {
      throw new Error('journal_directory');
    }
    if (mode === 'create') closeSync(openSync(path, 'wx', 0o600));
    const file = lstatSync(path);
    if (!file.isFile() || file.nlink !== 1 || file.uid !== directory.uid || file.mode & 0o077) throw new Error('journal_file');
    const db = this.db = new DatabaseSync(path, { timeout: 5000 });
    try {
      if (mode === 'create') db.exec('BEGIN IMMEDIATE;' + schema + 'COMMIT;');
      if (db.prepare('PRAGMA application_id').get()?.application_id !== 32001
        || db.prepare('PRAGMA user_version').get()?.user_version !== 1
        || db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode !== 'wal') throw new Error('journal_version');
      db.exec('PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON');
      const expected = new DatabaseSync(':memory:');
      try {
        expected.exec(schema);
        if (!equal(definition(db), definition(expected))) throw new Error('journal_schema');
      } finally { expected.close(); }
      this.verify();
    } catch (error) {
      db.close();
      throw error;
    }
  }

  close() { this.db.close(); }

  // Startup / offline restore only. Never scan the full history in a launch transaction.
  verify() {
    const db = this.db;
    db.exec('BEGIN');
    try {
      if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok'
        || db.prepare('PRAGMA foreign_key_check').get()) throw new Error('journal_corrupt');
      for (const row of db.prepare('SELECT * FROM launches').iterate()) {
        const state = this.decode(row);
        const terminal = state.terminal;
        if (terminal && !this.history(state.intent).some(item => equal(item.report, terminal))) {
          throw new Error('terminal_delivery');
        }
      }
      for (const row of db.prepare('SELECT id,payload FROM deliveries').iterate()) {
        checkDeliveryId(row.id);
        if (JSON.parse(String(row.payload)).id !== row.id) throw new Error('journal_id');
      }
    } finally { db.exec('ROLLBACK'); }
  }

  private decode(row: Record<string, unknown>) {
    const state = JSON.parse(String(row.state)) as RecordState;
    check(state);
    if (state.intent.attemptId !== row.attempt || state.intent.repositoryId !== row.repo
      || state.intent.gateRunId !== row.run) throw new Error('journal_binding');
    return state;
  }

  byRun(repo: string, run: string) {
    const row = this.db.prepare('SELECT * FROM launches WHERE repo=? AND run=?').get(repo, run);
    return row ? this.decode(row) : null;
  }

  read(intent: LaunchIntent) {
    if (!validLaunchIntent(intent)) throw new Error('journal_binding');
    const row = this.db.prepare('SELECT * FROM launches WHERE attempt=? OR (repo=? AND run=?)')
      .get(intent.attemptId, intent.repositoryId, intent.gateRunId);
    if (!row) return null;
    const state = this.decode(row);
    if (!sameLaunchIntent(intent, state.intent)) throw new Error('journal_binding');
    return state;
  }

  unresolved(repo: string) {
    return this.db.prepare(`SELECT * FROM launches l WHERE repo=? AND
      (json_extract(state,'$.terminal.attemptId') IS NOT l.attempt
       OR json_extract(state,'$.terminal.launchIntent.gateRunId') IS NOT l.run
       OR json_extract(state,'$.terminal.launchIntent.repositoryId') IS NOT l.repo
       OR EXISTS
       (SELECT 1 FROM deliveries d WHERE d.attempt=l.attempt AND ack=0))`)
      .all(repo).map(row => this.decode(row).intent);
  }

  private items(intent: LaunchIntent, pending: boolean) {
    if (!this.read(intent)) return [];
    return this.db.prepare('SELECT id,payload FROM deliveries WHERE attempt=?'
      + (pending ? ' AND ack=0' : '') + ' ORDER BY position').all(intent.attemptId).map(row => {
      const item = JSON.parse(String(row.payload)) as Delivery;
      if (item.id !== row.id) throw new Error('journal_id');
      return item;
    });
  }

  history(intent: LaunchIntent) { return this.items(intent, false); }
  pending(intent: LaunchIntent) { return this.items(intent, true); }

  transaction<T>(intent: LaunchIntent, action: (entry: JournalEntry) => T): T {
    intent = structuredClone(intent);
    const db = this.db;
    return participate(db, 'journal', () => this.apply(intent, action));
  }

  private apply<T>(intent: LaunchIntent, action: (entry: JournalEntry) => T): T {
    const db = this.db;
    let active = true;
    const project = this.#project;
    const guard = () => { if (!active) throw new Error('transaction_closed'); };
    try {
      const prior = this.read(intent);
      let state: RecordState = prior ?? { intent };
      if (!prior) db.prepare('INSERT INTO launches VALUES (?,?,?,?)')
        .run(intent.attemptId, intent.repositoryId, intent.gateRunId, encode(state));
      const appended: Delivery[] = [];
      const result = action({
        current: structuredClone(state),
        save(value) {
          guard();
          check(value, state);
          state = structuredClone(value);
          db.prepare('UPDATE launches SET state=? WHERE attempt=?').run(encode(state), intent.attemptId);
        },
        append(item) {
          guard();
          checkDeliveryId(item.id);
          const payload = encode(item);
          const old = db.prepare('SELECT attempt,payload FROM deliveries WHERE id=?').get(item.id);
          if (old) {
            if (old.attempt !== intent.attemptId || old.payload !== payload) throw new Error('journal_id');
            return;
          }
          db.prepare('INSERT INTO deliveries(id,attempt,payload) VALUES (?,?,?)').run(item.id, intent.attemptId, payload);
          // The scheduler's restrictive projection shares this commit, so a
          // crash before Inbox delivery cannot leave stale sibling capacity.
          project?.(structuredClone(intent), structuredClone(item));
          appended.push(structuredClone(item));
        },
        acknowledge(id) {
          guard();
          checkDeliveryId(id);
          if (!db.prepare('UPDATE deliveries SET ack=1 WHERE attempt=? AND id=?').run(intent.attemptId, id).changes) {
            throw new Error('journal_id');
          }
        },
      });
      if (result && typeof (result as { then?: unknown }).then === 'function') {
        void Promise.resolve(result).catch(() => {});
        throw new Error('async_transaction');
      }
      if (state.terminal && !prior?.terminal && !appended.some(item => equal(item.report, state.terminal)
        && db.prepare('SELECT 1 FROM deliveries WHERE id=? AND ack=0').get(item.id))) throw new Error('terminal_delivery');
      return result;
    } finally {
      active = false;
    }
  }
}

type JournalEntry = Parameters<Parameters<SupervisorJournal['transaction']>[1]>[0];
