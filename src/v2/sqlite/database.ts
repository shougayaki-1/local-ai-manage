import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { schema as quotaSchema } from '../quota-manager/schema.ts';
import { schema as supervisorSchema } from '../supervisor/schema.ts';
import { controlSchema, displaySchema } from '../runtime-status/schema.ts';
import { schedulerSchema } from '../scheduler/schema.ts';
import { manifestSchema, position, seal, verifyManifest, type Position } from '../scheduler/checkpoint.ts';
import { DatabaseSync } from 'node:sqlite';
import { closeSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import type { RepositoryAdmission } from '../execution-ownership/gate.ts';

// SQLite binds JS strings as UTF-8. Reject IDs that could alias a literal
// replacement character or be truncated when read by the other ledger.
export function validDeliveryId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && !id.includes('\0') && !/\p{Surrogate}/u.test(id);
}

const migration1 = `
CREATE TABLE changes(id INTEGER PRIMARY KEY, payload TEXT NOT NULL) STRICT;
CREATE TABLE tasks(id TEXT PRIMARY KEY, revision INTEGER NOT NULL, head INTEGER NOT NULL REFERENCES changes) STRICT;
CREATE TABLE attempts(id TEXT PRIMARY KEY, task TEXT NOT NULL REFERENCES tasks,
  revision INTEGER NOT NULL, head INTEGER NOT NULL REFERENCES changes, confirmed INTEGER NOT NULL,
  blocked INTEGER NOT NULL, repo TEXT, run TEXT, UNIQUE(repo,run), UNIQUE(task,id)) STRICT;
CREATE TABLE reservations(id TEXT PRIMARY KEY, task TEXT NOT NULL, attempt TEXT UNIQUE NOT NULL,
  FOREIGN KEY(task,attempt) REFERENCES attempts(task,id)) STRICT;
CREATE TABLE journal(attempt TEXT REFERENCES attempts, stream TEXT, position INTEGER,
  change_id INTEGER NOT NULL REFERENCES changes, item TEXT NOT NULL, PRIMARY KEY(attempt,stream,position)) STRICT;
CREATE INDEX journal_change ON journal(change_id);
CREATE TABLE identities(kind TEXT, id TEXT, binding TEXT NOT NULL, PRIMARY KEY(kind,id)) STRICT;
CREATE TABLE audit(id INTEGER PRIMARY KEY REFERENCES changes, attempt TEXT NOT NULL REFERENCES attempts,
  revision INTEGER, event TEXT NOT NULL, UNIQUE(attempt,revision)) STRICT;
CREATE TABLE outbox(id INTEGER PRIMARY KEY REFERENCES audit, delivered INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE TABLE inbox(id TEXT PRIMARY KEY, repo TEXT NOT NULL, payload TEXT NOT NULL, processed INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE INDEX outstanding ON inbox(repo,processed);
CREATE TABLE ownership(repo TEXT PRIMARY KEY, state TEXT NOT NULL) STRICT;
CREATE TABLE transfers(id TEXT PRIMARY KEY, receipt TEXT NOT NULL) STRICT;
CREATE TABLE cleared(repo TEXT, run TEXT, receipt TEXT NOT NULL, PRIMARY KEY(repo,run)) STRICT;
CREATE TRIGGER immutable_change BEFORE UPDATE ON changes BEGIN SELECT RAISE(ABORT,'immutable_change'); END;
CREATE TRIGGER retain_change BEFORE DELETE ON changes BEGIN SELECT RAISE(ABORT,'retain_change'); END;
CREATE TRIGGER immutable_entry BEFORE UPDATE ON journal BEGIN SELECT RAISE(ABORT,'immutable_entry'); END;
CREATE TRIGGER retain_entry BEFORE DELETE ON journal BEGIN SELECT RAISE(ABORT,'retain_entry'); END;
PRAGMA application_id=25001;
PRAGMA user_version=1;
`;

// Include implicit UNIQUE indexes. Only ANALYZE metadata produced by this SQLite
// build may be present in addition to the migration's exact catalog.
function catalog(db: DatabaseSync) {
  return db.prepare('SELECT type,name,tbl_name,sql FROM main.sqlite_schema ORDER BY type,name').all();
}

function reference(schemaSql: string) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(schemaSql);
    const schema = catalog(db);
    db.exec('ANALYZE');
    return { plain: JSON.stringify(schema), analyzed: JSON.stringify(catalog(db)),
      tables: schema.filter(row => row.type === 'table').map(row => String(row.name)) };
  } finally { db.close(); }
}

const expected = reference(migration1);
const parts = migration1 + quotaSchema + supervisorSchema + schedulerSchema;
const names = new Set(reference(parts).tables);
const integratedSql = parts + manifestSchema([...names]);
const integrated = reference(integratedSql);
// 41001 is a distinct opt-in catalog. Never accept it as a regular 36001
// installation or allow a 36001 database as the synthetic preview's target.
const previews = new WeakSet<DatabaseSync>();
const interactive = new WeakSet<DatabaseSync>();
export function operationFixture(db: DatabaseSync) { return interactive.has(db); }
const previewReaders = new WeakSet<DatabaseSync>();
export function assertPreviewReader(db: DatabaseSync) {
  if (!previewReaders.has(db)) throw new Error('preview_reader_only');
}
type DisplayDefinition = { names: Set<string>; sql: string; catalog: ReturnType<typeof reference> };
const definitions = new Map<boolean, DisplayDefinition>();
function previewSchema(db: DatabaseSync) {
  const operations = operationFixture(db);
  let definition = definitions.get(operations);
  if (!definition) {
    const tables = parts + displaySchema + (operations ? controlSchema : '');
    const names = new Set(reference(tables).tables);
    const sql = tables + manifestSchema([...names]);
    definition = { names, sql, catalog: reference(sql) };
    definitions.set(operations, definition);
  }
  return definition;
}
const generations = new WeakMap<DatabaseSync, string>();
export const tables = Object.freeze(expected.tables);

function validateSchema(db: DatabaseSync, scheduler = generations.has(db)) {
  const catalogRef = previews.has(db) ? previewSchema(db).catalog : scheduler ? integrated : expected;
  const definition = JSON.stringify(catalog(db));
  if (definition !== catalogRef.plain && definition !== catalogRef.analyzed
    || db.prepare('PRAGMA user_version').get()?.user_version !== 1
    || db.prepare('PRAGMA application_id').get()?.application_id !== (operationFixture(db) ? 41002 : previews.has(db) ? 41001 : scheduler ? 36001 : 25001)
    || db.prepare('PRAGMA foreign_keys').get()?.foreign_keys !== 1
    || db.prepare('PRAGMA synchronous').get()?.synchronous !== 2
    || db.prepare('PRAGMA trusted_schema').get()?.trusted_schema !== 0) {
    throw new Error('unsupported_database');
  }
}

const modes = new WeakMap<DatabaseSync, string>();

export function transaction<T>(db: DatabaseSync, action: () => T, deferred = false): T {
  db.exec(deferred ? 'BEGIN' : 'BEGIN IMMEDIATE');
  try {
    // Pin the catalog in the same snapshot as the operation, including CAS retries.
    const mode = modes.get(db);
    if (mode) {
      validateSchema(db);
      if (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== mode) throw new Error('wal_unavailable');
    }
    const generation = generations.get(db);
    const before = generation ? position(db, generation) : null;
    const result = synchronous(action);
    if (before) seal(db, previews.has(db) ? previewSchema(db).names : names, before);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

// Validate against a WAL read snapshot before taking the writer lock. On a stale
// snapshot retry only pure Domain operations, never a Gate callback or OS action.
export function compareAndSwap(db: DatabaseSync, action: () => void) {
  for (let retry = 0; retry < 4; retry++) {
    try {
      return transaction(db, action, true);
    } catch (error) {
      const code = (error as { errcode?: number }).errcode;
      if (code !== 517 && code !== 5) throw error;
    }
  }
  return transaction(db, action);
}

export function openDatabase(path: string) {
  const db = new DatabaseSync(path, { timeout: 5000 });
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF');
    transaction(db, () => {
      const version = db.prepare('PRAGMA user_version').get()?.user_version;
      const app = db.prepare('PRAGMA application_id').get()?.application_id;
      if (version === 0 && app === 0 && !db.prepare('SELECT 1 FROM sqlite_schema').get()) db.exec(migration1);
      validateSchema(db);
    });
    if (db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode !== 'wal' && path !== ':memory:') {
      throw new Error('wal_unavailable');
    }
    modes.set(db, path === ':memory:' ? 'memory' : 'wal');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// Only the independent lock file spans awaits. A process exit releases its SQLite lock.
export function admissionFor(path: string, tryNow = false): RepositoryAdmission {
  const base = realpathSync(path);
  return async (repo, action) => {
    if (!/^[1-9][0-9]*$/.test(repo)) throw new Error('repository_id');
    const lock = new DatabaseSync(base + '.admission-' + repo, { timeout: 0 });
    try {
      for (;;) {
        try {
          lock.exec('BEGIN IMMEDIATE');
          break;
        } catch (error) {
          if (tryNow || (error as { errcode?: number }).errcode !== 5) throw error;
          await delay(5 + Math.random() * 10);
        }
      }
      return await action();
    } finally {
      lock.close();
    }
  };
}

function synchronous<T>(action: () => T): T {
  const result = action();
  if (result && typeof (result as { then?: unknown }).then === 'function') {
    void Promise.resolve(result).catch(() => {});
    throw new Error('async_transaction');
  }
  return result;
}

type Role = 'authorization' | 'scheduler' | 'journal' | 'gate' | 'inbox' | 'quota';
const active = new WeakMap<DatabaseSync, Role>();
const permitted: Record<Role, readonly Role[]> = {
  scheduler: ['gate', 'quota'], journal: ['inbox', 'gate', 'quota'], gate: ['authorization'], authorization: ['quota'], quota: [], inbox: [],
};

// Only the integrated database can enlist a synchronous participant. Do not
// infer authority to join from db.isTransaction (e.g., an unrelated callback).
// The outer operation owns the only BEGIN/COMMIT. The Gate converts exceptions
// to denials, so participant failure must roll back its own partial effects.
export function participate<T>(db: DatabaseSync, role: Role, operation: () => T): T {
  if (!generations.has(db)) return transaction(db, operation);
  const parent = active.get(db);
  const run = () => {
    active.set(db, role);
    try { return synchronous(operation); }
    finally {
      if (parent) active.set(db, parent);
      else active.delete(db);
    }
  };
  if (!parent) return transaction(db, run);
  if (!permitted[parent].includes(role) || !db.isTransaction) throw new Error('scheduler_reentry');
  db.exec('SAVEPOINT participant');
  try {
    const result = run();
    db.exec('RELEASE participant');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK TO participant; RELEASE participant');
    throw error;
  }
}

function privateFile(path: string, create: boolean) {
  const directory = lstatSync(dirname(path));
  if (!directory.isDirectory() || directory.uid !== process.getuid?.() || directory.mode & 0o077) {
    throw new Error('scheduler_directory');
  }
  if (create) closeSync(openSync(path, 'wx', 0o600));
  const file = lstatSync(path);
  if (!file.isFile() || file.nlink !== 1 || file.uid !== directory.uid || file.mode & 0o077) throw new Error('scheduler_file');
}

/** Only the controller owns this connection. Never expose it to a worker or caller of the Scheduler. */
export class SchedulerDatabase {
  readonly db: DatabaseSync;
  readonly generation: string;

  constructor(path: string, mode: 'create' | Position, synthetic: boolean | 'operations' = false) {
    if (synthetic && mode !== 'create') throw new Error('preview_create_only');
    privateFile(path, mode === 'create');
    const db = this.db = new DatabaseSync(path, { timeout: 5000 });
    if (synthetic) previews.add(db);
    if (synthetic === 'operations') interactive.add(db);
    const generation = this.generation = mode === 'create' ? randomUUID() : mode.generation;
    try {
      db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF');
      transaction(db, () => {
        if (mode === 'create') {
          db.exec(synthetic ? previewSchema(db).sql : integratedSql);
          db.prepare('INSERT INTO scheduler_stamp VALUES(1,?,0,?,?)').run(generation, '0'.repeat(64), '0'.repeat(64));
        }
        validateSchema(db, true);
        const stamp = position(db, generation);
        if (mode !== 'create' && (!Number.isSafeInteger(mode.revision) || mode.revision < 1
          || stamp.revision < mode.revision
          || db.prepare('SELECT root FROM scheduler_commits WHERE revision=?').get(mode.revision)?.root !== mode.root)) {
          throw new Error('scheduler_rollback');
        }
        verifyManifest(db, synthetic ? previewSchema(db).names : names, stamp);
      }, true);
      if (db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode !== 'wal') throw new Error('wal_unavailable');
      modes.set(db, 'wal');
      generations.set(db, generation);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  // Separate committed reader: view() must never see the writer's uncommitted rows,
  // not even if an observation callback asks for a view during admission.
  reader(path: string) {
    const db = new DatabaseSync(path, { timeout: 5000, readOnly: true });
    try {
      db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF');
      modes.set(db, 'wal');
      generations.set(db, this.generation);
      if (operationFixture(this.db)) interactive.add(db);
      if (previews.has(this.db)) { previews.add(db); previewReaders.add(db); }
      transaction(db, () => position(db, this.generation), true);
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  get isSynthetic() { return previews.has(this.db); }

  assertBooking() {
    if (active.get(this.db) !== 'scheduler' || !this.db.isTransaction) throw new Error('scheduler_transaction');
  }

  write<T>(action: () => T): T { return participate(this.db, 'scheduler', action); }

  position() { return transaction(this.db, () => position(this.db, this.generation), true); }
}

export { privateFile };
