import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export type Position = Readonly<{ generation: string; revision: number; root: string }>;

// Dirty keys are captured inside SQLite, including writes by the existing
// Store, Gate, Quota and Supervisor. A changed projection without a matching
// commit stamp fails closed. No table scan on the admission hot path.
export function manifestSchema(names: readonly string[]) {
  const triggers = names.flatMap(name => ['INSERT', 'DELETE', 'UPDATE'].map(op =>
    `CREATE TRIGGER track_${name}_${op} AFTER ${op} ON ${name} BEGIN
      INSERT INTO scheduler_dirty VALUES('${name}',${op === 'DELETE' ? 'OLD' : 'NEW'}.rowid);
    END;`));
  return `
    CREATE TABLE scheduler_stamp(id INTEGER PRIMARY KEY CHECK(id=1), generation TEXT NOT NULL,
      revision INTEGER NOT NULL, root TEXT NOT NULL, state TEXT NOT NULL) STRICT;
    CREATE TABLE scheduler_commits(revision INTEGER PRIMARY KEY, state TEXT NOT NULL, root TEXT NOT NULL UNIQUE) STRICT;
    CREATE TRIGGER immutable_scheduler_commit BEFORE UPDATE ON scheduler_commits
      BEGIN SELECT RAISE(ABORT,'immutable_scheduler_commit'); END;
    CREATE TRIGGER retain_scheduler_commit BEFORE DELETE ON scheduler_commits
      BEGIN SELECT RAISE(ABORT,'retain_scheduler_commit'); END;
    CREATE TABLE scheduler_dirty(part TEXT NOT NULL, key INTEGER NOT NULL) STRICT;
    CREATE TABLE scheduler_hashes(part TEXT, key INTEGER, digest TEXT NOT NULL, PRIMARY KEY(part,key)) STRICT;
    ${triggers.join('\n')}`;
}

function link(previous: Position, state: string) {
  return createHash('sha256').update(JSON.stringify([previous.generation, previous.revision + 1, previous.root, state])).digest('hex');
}

function digest(generation: string, name: string, key: number, data: object) {
  return createHash('sha256').update(JSON.stringify([generation, name, key, data])).digest();
}

function mix(root: Buffer, digest: Buffer) {
  if (digest.length !== 32) throw new Error('scheduler_digest');
  for (let i = 0; i < 32; ++i) root[i] = root[i]! ^ digest[i]!;
}

export function position(db: DatabaseSync, generation: string): Position {
  const stamp = db.prepare('SELECT * FROM scheduler_stamp WHERE id=1').get();
  if (!stamp || stamp.generation !== generation || !Number.isSafeInteger(stamp.revision)
    || Number(stamp.revision) < 0 || !/^[a-f0-9]{64}$/.test(String(stamp.root))
    || !/^[a-f0-9]{64}$/.test(String(stamp.state))
    || stamp.revision !== 0 && !db.prepare('SELECT 1 FROM scheduler_commits WHERE revision=? AND root=? AND state=?')
      .get(Number(stamp.revision), String(stamp.root), String(stamp.state))
    || db.prepare('SELECT 1 FROM scheduler_dirty LIMIT 1').get()) throw new Error('scheduler_generation');
  return { generation, revision: Number(stamp.revision), root: String(stamp.root) };
}

// XOR of row-specific SHA-256 digests permits replacing ONLY changed rows.
// Integrity check for a trusted state directory, not a signature against an
// administrator able to replace this file and all external restore receipts.
export function seal(db: DatabaseSync, names: ReadonlySet<string>, before: Position) {
  const dirty = db.prepare('SELECT DISTINCT part,key FROM scheduler_dirty').all();
  if (!dirty.length) return;
  const root = Buffer.from(String(db.prepare('SELECT state FROM scheduler_stamp WHERE id=1').get()?.state), 'hex');
  const lookup = db.prepare('SELECT digest FROM scheduler_hashes WHERE part=? AND key=?');
  const put = db.prepare('INSERT OR REPLACE INTO scheduler_hashes VALUES(?,?,?)');
  const remove = db.prepare('DELETE FROM scheduler_hashes WHERE part=? AND key=?');
  for (const { part, key } of dirty) {
    const table = String(part);
    if (!names.has(table) || !Number.isSafeInteger(key)) throw new Error('scheduler_part');
    const row = db.prepare(`SELECT * FROM ${table} WHERE rowid=?`).get(Number(key));
    const old = lookup.get(table, Number(key));
    if (old) mix(root, Buffer.from(String(old.digest), 'hex'));
    if (!row) remove.run(table, Number(key));
    else {
      const next = digest(before.generation, table, Number(key), row);
      mix(root, next);
      put.run(table, Number(key), next.toString('hex'));
    }
  }
  db.exec('DELETE FROM scheduler_dirty');
  const state = root.toString('hex');
  const commitment = link(before, state);
  db.prepare('INSERT INTO scheduler_commits VALUES(?,?,?)').run(before.revision + 1, state, commitment);
  if (!Number.isSafeInteger(before.revision + 1)
    || db.prepare('UPDATE scheduler_stamp SET revision=revision+1, root=?,state=? WHERE generation=? AND revision=?')
      .run(commitment, state, before.generation, before.revision).changes !== 1) throw new Error('scheduler_stamp');
}

// Full check at cold start / offline restore. Validate the row index, too:
// substituting old journal tables or even one quota window invalidates a set.
export function verifyManifest(db: DatabaseSync, names: ReadonlySet<string>, stamp: Position) {
  // Revision alone is insufficient: two independent copies of a backup
  // can both advance. The trusted lower bound must be an actual ancestor.
  let previous: Position = { generation: stamp.generation, revision: 0, root: '0'.repeat(64) };
  for (const row of db.prepare('SELECT * FROM scheduler_commits ORDER BY revision').iterate()) {
    if (row.revision !== previous.revision + 1 || row.root !== link(previous, String(row.state))) {
      throw new Error('scheduler_history');
    }
    previous = { generation: stamp.generation, revision: Number(row.revision), root: String(row.root) };
  }
  if (previous.revision !== stamp.revision || previous.root !== stamp.root) throw new Error('scheduler_tip');
  let count = 0;
  const root = Buffer.alloc(32);
  const lookup = db.prepare('SELECT digest FROM scheduler_hashes WHERE part=? AND key=?');
  for (const table of names) {
    for (const { _key, ...row } of db.prepare(`SELECT rowid AS _key,* FROM ${table}`).iterate()) {
      const key = Number(_key);
      const value = digest(stamp.generation, table, key, row);
      if (lookup.get(table, key)?.digest !== value.toString('hex')) throw new Error('scheduler_projection:' + table);
      mix(root, value);
      count++;
    }
  }
  if (db.prepare('SELECT COUNT(*) AS n FROM scheduler_hashes').get()?.n !== count
    || root.toString('hex') !== db.prepare('SELECT state FROM scheduler_stamp WHERE id=1').get()?.state) throw new Error('scheduler_manifest');
}
