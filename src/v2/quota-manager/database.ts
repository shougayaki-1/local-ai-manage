import { DatabaseSync } from 'node:sqlite';
import { transaction } from '../sqlite/database.ts';
import { requireQuota } from './contract.ts';

// This is not the ExecutionStore (25001) or the Supervisor journal. A pre-Gate
// hold is an intent to account for capacity, not a newly created Domain Attempt.
const schema = `
CREATE TABLE control(id INTEGER PRIMARY KEY CHECK(id=1), policy TEXT NOT NULL, high INTEGER NOT NULL) STRICT;
CREATE TABLE windows(pool TEXT PRIMARY KEY, gate TEXT NOT NULL) STRICT;
CREATE TABLE holds(reservation TEXT PRIMARY KEY, attempt TEXT UNIQUE NOT NULL, task TEXT NOT NULL,
  repo TEXT NOT NULL, run TEXT, binding TEXT NOT NULL, budget TEXT NOT NULL, cost INTEGER NOT NULL CHECK(cost>=0),
  state TEXT NOT NULL CHECK(state IN ('held','used','unused')), created INTEGER NOT NULL,
  settled INTEGER, stop TEXT, release_hash TEXT, UNIQUE(repo, run)) STRICT;
CREATE UNIQUE INDEX held_task ON holds(task) WHERE state='held';
CREATE INDEX ceiling ON holds(budget,state);
CREATE TABLE units(reservation TEXT NOT NULL REFERENCES holds, pool TEXT NOT NULL REFERENCES windows,
  PRIMARY KEY(reservation, pool)) STRICT;
CREATE INDEX shared ON units(pool, reservation);
PRAGMA application_id=34001;
PRAGMA user_version=1;`;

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

  constructor(path: string) {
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
    return transaction(this.db, () => {
      checked(this.db);
      requireQuota(this.db.prepare('PRAGMA journal_mode').get()?.journal_mode === this.mode, 'quota_wal');
      return action(this.db);
    });
  }
}
