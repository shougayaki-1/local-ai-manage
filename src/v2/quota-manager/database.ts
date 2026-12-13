import { schema } from './schema.ts';
import { DatabaseSync } from 'node:sqlite';
import { participate, SchedulerDatabase, transaction } from '../sqlite/database.ts';
import { requireQuota } from './contract.ts';

// A standalone 34001 file is never an ExecutionStore or a Supervisor journal.
// In 36001 the pre-Gate hold and Domain booking share one writer.

function catalog(db: DatabaseSync) {
  return JSON.stringify(db.prepare('SELECT type,name,tbl_name,sql FROM main.sqlite_schema ORDER BY type,name').all());
}

function reference() {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(schema);
    const original = catalog(db);
    db.exec('ANALYZE');
    return [original, catalog(db)];
  } finally { db.close(); }
}

const expected = reference();

function checked(db: DatabaseSync) {
  requireQuota(expected.includes(catalog(db)) && db.prepare('PRAGMA application_id').get()?.application_id === 34001
    && db.prepare('PRAGMA user_version').get()?.user_version === 1
    && db.prepare('PRAGMA foreign_keys').get()?.foreign_keys === 1
    && db.prepare('PRAGMA trusted_schema').get()?.trusted_schema === 0
    && db.prepare('PRAGMA synchronous').get()?.synchronous === 2, 'unsupported_quota_database');
}

export class Ledger {
  readonly db: DatabaseSync;
  readonly mode: 'memory' | 'wal';

  readonly integrated: boolean;

  constructor(path: string | SchedulerDatabase) {
    this.integrated = path instanceof SchedulerDatabase;
    if (path instanceof SchedulerDatabase) {
      this.db = path.db;
      this.mode = 'wal';
      return;
    }
    this.mode = path === ':memory:' ? 'memory' : 'wal';
    const db = this.db = new DatabaseSync(path, { timeout: 5000 });
    try {
      db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF');
      transaction(db, () => {
        if (db.prepare('PRAGMA application_id').get()?.application_id === 0
          && db.prepare('PRAGMA user_version').get()?.user_version === 0 && catalog(db) === '[]') db.exec(schema);
        checked(db);
      });
      requireQuota(db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode === this.mode, 'quota_wal');
    } catch (error) {
      db.close();
      throw error;
    }
  }

  write<T>(action: (db: DatabaseSync) => T) {
    if (this.integrated) return participate(this.db, 'quota', () => action(this.db));
    return transaction(this.db, () => {
      checked(this.db);
      requireQuota(this.db.prepare('PRAGMA journal_mode').get()?.journal_mode === this.mode, 'quota_wal');
      return action(this.db);
    });
  }
}
