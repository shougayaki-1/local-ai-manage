import { DatabaseSync } from 'node:sqlite';
import { realpathSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import type { RepositoryAdmission } from '../execution-ownership/gate.ts';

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

function reference() {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(migration1);
    const schema = catalog(db);
    db.exec('ANALYZE');
    return { plain: JSON.stringify(schema), analyzed: JSON.stringify(catalog(db)),
      tables: schema.filter(row => row.type === 'table').map(row => String(row.name)) };
  } finally { db.close(); }
}

const expected = reference();
export const tables = Object.freeze(expected.tables);

function validateSchema(db: DatabaseSync) {
  const definition = JSON.stringify(catalog(db));
  if (definition !== expected.plain && definition !== expected.analyzed
    || db.prepare('PRAGMA user_version').get()?.user_version !== 1
    || db.prepare('PRAGMA application_id').get()?.application_id !== 25001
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
    const result = action();
    if (result instanceof Promise) throw new Error('async_transaction');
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
export function admissionFor(path: string): RepositoryAdmission {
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
          if ((error as { errcode?: number }).errcode !== 5) throw error;
          await delay(5 + Math.random() * 10);
        }
      }
      return await action();
    } finally {
      lock.close();
    }
  };
}
