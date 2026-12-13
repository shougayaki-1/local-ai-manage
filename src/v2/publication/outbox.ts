import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as equal } from 'node:util';
import { isTimestamp } from '../authority.ts';
import { parseId } from '../model.ts';
import type { Id } from '../model.ts';
import type { Publication, PublicationOutbox } from './ports.ts';
import { check, checkedPull, checkTarget, publishKey } from './remote.ts';

const phases = ['intended', 'pushing', 'pushed', 'creating', 'draft', 'acknowledged'];

export function checkAppend(previous: Publication | null, next: Publication) {
  const { phase, intent, pull, audit } = next;
  const { job, target, generation, key, scope } = intent;
  const index = phases.indexOf(phase);
  for (const id of [job.taskId, job.attemptId, scope.projectId, scope.issueId, intent.draftPrId,
    intent.checkpointId, audit.requestId]) parseId(id);
  checkTarget(target, key);
  check(index >= 0 && index === (previous ? phases.indexOf(previous.phase) + 1 : 0)
    && job.repositoryId === target.repositoryId && scope.taskId === job.taskId
    && key === publishKey(target.repositoryId, target.issueExternalId, generation)
    && audit.actorId === 'v2-publication' && audit.reason === phase && isTimestamp(audit.observedAt)
    && audit.eventAt === audit.observedAt && (!previous || audit.observedAt >= previous.audit.observedAt)
    && (!previous || equal(previous.intent, intent))
    && (index < 4 ? pull === null : pull && equal(pull, checkedPull(pull)))
    && (!previous?.pull || equal(previous.pull, pull)), 'publication_transition');
}

// Append-only records. One active lane per physical Issue. The receipt is immutable
// even if committing the corresponding Domain Task decision loses its response.
const ddl = `
CREATE TABLE delivery(
  payload TEXT NOT NULL CHECK(json_valid(payload)),
  task TEXT GENERATED ALWAYS AS (json_extract(payload, '$.intent.job.taskId')) STORED NOT NULL,
  repo TEXT GENERATED ALWAYS AS (json_extract(payload, '$.intent.target.repositoryId')) STORED NOT NULL,
  issue TEXT GENERATED ALWAYS AS (json_extract(payload, '$.intent.target.issueExternalId')) STORED NOT NULL,
  phase TEXT GENERATED ALWAYS AS (json_extract(payload, '$.phase')) STORED NOT NULL,
  json_key TEXT GENERATED ALWAYS AS (json_extract(payload, '$.intent.key')) STORED NOT NULL,
  UNIQUE(task, phase), UNIQUE(json_key, phase)
) STRICT;
CREATE UNIQUE INDEX local_pr ON delivery(json_extract(payload, '$.intent.draftPrId')) WHERE phase='intended';
CREATE UNIQUE INDEX remote_pr ON delivery(json_extract(payload, '$.pull.databaseId')) WHERE phase='draft';
CREATE UNIQUE INDEX repo_pr ON delivery(repo, json_extract(payload, '$.pull.number')) WHERE phase='draft';
CREATE TRIGGER retain BEFORE DELETE ON delivery BEGIN SELECT RAISE(ABORT, 'retained'); END;
CREATE TRIGGER immutable BEFORE UPDATE ON delivery BEGIN SELECT RAISE(ABORT, 'immutable'); END;
PRAGMA application_id=35001;
PRAGMA user_version=1;
`;

function catalog(db: DatabaseSync) {
  return JSON.stringify(db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name').all());
}

function reference() {
  const db = new DatabaseSync(':memory:');
  try { db.exec(ddl); return catalog(db); } finally { db.close(); }
}

const schema = reference();

/** Separate database: no change to #25's schema, audit delivery or archive format. */
export class SQLitePublicationOutbox implements PublicationOutbox {
  private readonly db: DatabaseSync;
  private readonly memory: boolean;

  constructor(path: string) {
    this.memory = path === ':memory:';
    const db = this.db = new DatabaseSync(path, { timeout: 5000 });
    try {
      db.exec('PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE');
      if (catalog(db) === '[]' && db.prepare('PRAGMA application_id').get()?.application_id === 0
        && db.prepare('PRAGMA user_version').get()?.user_version === 0) db.exec(ddl);
      this.validate();
      db.exec('COMMIT');
      check(db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode === (this.memory ? 'memory' : 'wal'),
        'publication_wal');
    } catch (error) { db.close(); throw error; }
  }

  close() { this.db.close(); }

  private validate() {
    const db = this.db;
    check(catalog(db) === schema && db.prepare('PRAGMA application_id').get()?.application_id === 35001
      && db.prepare('PRAGMA user_version').get()?.user_version === 1
      && db.prepare('PRAGMA synchronous').get()?.synchronous === 2
      && db.prepare('PRAGMA trusted_schema').get()?.trusted_schema === 0, 'publication_schema');
  }

  private transaction<T>(action: () => T, writing = false): T {
    const db = this.db;
    db.exec(writing ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      this.validate();
      check(db.prepare('PRAGMA journal_mode').get()?.journal_mode === (this.memory ? 'memory' : 'wal'),
        'publication_wal');
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  private load(task: string) {
    let tip: Publication | null = null;
    for (const row of this.db.prepare('SELECT payload FROM delivery WHERE task=? ORDER BY rowid').all(task)) {
      const next: Publication = JSON.parse(String(row.payload));
      checkAppend(tip, next);
      tip = next;
    }
    return tip;
  }

  read(taskId: Id<'task'>) { return this.transaction(() => this.load(taskId)); }

  pending() {
    return this.transaction(() => this.db.prepare(`SELECT task FROM delivery WHERE phase='intended'
      EXCEPT SELECT task FROM delivery WHERE phase='acknowledged'`).all()
      .map(row => this.load(String(row.task))!.intent.job));
  }

  append(expected: Publication | null, entry: Publication) {
    const next = structuredClone(entry);
    const payload = JSON.stringify(next);
    check(equal(JSON.parse(payload), next), 'publication_encoding');
    this.transaction(() => {
      const { job, target, generation } = next.intent;
      const tip = this.load(job.taskId);
      check(equal(tip, expected), 'publication_conflict');
      checkAppend(tip, next);
      if (!tip) {
        // Never open another generation over an unresolved issue, or remap its external identity.
        const old = this.db.prepare(`SELECT task FROM delivery WHERE phase='intended' AND repo=?
          AND (issue=? OR json_extract(payload,'$.intent.target.issueNumber')=?
          OR json_extract(payload,'$.intent.scope.issueId')=?)`)
          .all(job.repositoryId, target.issueExternalId, target.issueNumber, next.intent.scope.issueId);
        for (const row of old) {
          const prior = this.load(String(row.task))!;
          check(prior.phase === 'acknowledged' && prior.intent.generation < generation
            && prior.intent.target.issueExternalId === target.issueExternalId
            && prior.intent.target.issueNumber === target.issueNumber
            && prior.intent.scope.issueId === next.intent.scope.issueId, 'publication_busy');
        }
      }
      check(this.db.prepare('INSERT INTO delivery(payload) VALUES (?)').run(payload).changes === 1);
    }, true);
  }
}
