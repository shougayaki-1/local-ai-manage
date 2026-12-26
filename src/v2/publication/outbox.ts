import { lstatSync } from 'node:fs';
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

// Opt-in at creation only. Never upgrade an existing delivery database.
const clockDdl = `
CREATE TABLE publication_clock(
  id INTEGER PRIMARY KEY CHECK(id=1),
  observed INTEGER NOT NULL CHECK(observed BETWEEN 0 AND 9007199254740991)
) STRICT;
INSERT INTO publication_clock VALUES(1,0);
CREATE TRIGGER keep_clock BEFORE DELETE ON publication_clock BEGIN SELECT RAISE(ABORT, 'retained'); END;
CREATE TRIGGER advance_clock BEFORE UPDATE ON publication_clock WHEN NEW.observed < OLD.observed
  BEGIN SELECT RAISE(ABORT, 'publication_time'); END;
PRAGMA user_version=2;
`;

function catalog(db: DatabaseSync) {
  return JSON.stringify(db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name').all());
}

function reference(extra = '') {
  const db = new DatabaseSync(':memory:');
  try { db.exec(ddl + extra); return catalog(db); } finally { db.close(); }
}

const schema = reference();
const clockSchema = reference(clockDdl);

/** Separate database: no change to #25's schema, audit delivery or archive format. */
export class SQLitePublicationOutbox implements PublicationOutbox {
  private readonly db: DatabaseSync;
  private readonly memory: boolean;

  readonly observeTime?: (now: number) => void;
  readonly withSendClock?: PublicationOutbox['withSendClock'];
  private readonly clocked: boolean;

  constructor(path: string, mode?: 'create-clocked' | 'open-clocked') {
    check(mode === undefined || mode === 'create-clocked' || mode === 'open-clocked', 'publication_mode');
    if (mode === 'open-clocked') check(lstatSync(path, { throwIfNoEntry: false })?.isFile(), 'publication_missing_clock');
    this.memory = path === ':memory:';
    const db = this.db = new DatabaseSync(path, { timeout: 5000 });
    try {
      db.exec('PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE');
      const empty = catalog(db) === '[]' && db.prepare('PRAGMA application_id').get()?.application_id === 0
        && db.prepare('PRAGMA user_version').get()?.user_version === 0;
      if (mode === 'create-clocked') check(empty, 'publication_not_empty');
      if (mode === 'open-clocked') check(!empty, 'publication_missing_clock');
      if (empty) db.exec(mode === 'create-clocked' ? ddl + clockDdl : ddl);
      this.clocked = db.prepare('PRAGMA user_version').get()?.user_version === 2;
      if (mode) check(this.clocked, 'publication_missing_clock');
      if (this.clocked) {
        this.observeTime = now => this.transaction(() => this.advanceClock(now), true);
        this.withSendClock = (entry, tick, start) => {
          const result = this.transaction(floor => {
            check((entry.phase === 'pushing' || entry.phase === 'creating')
              && equal(this.load(entry.intent.job.taskId), entry), 'publication_conflict');
            // Sample after acquiring the writer and checking the exact marker.
            // No other writer can change the floor before the port starts.
            const now = tick();
            check(isTimestamp(now) && now >= floor, 'publication_time');
            let outcome;
            try { outcome = { ok: true as const, value: start(now) }; }
            catch (error) { outcome = { ok: false as const, error }; }
            // A rejected approval must also advance the clock across restarts.
            this.advanceClock(now);
            return outcome;
          }, true);
          if (!result.ok) throw result.error;
          return result.value;
        };
      }
      this.validate();
      db.exec('COMMIT');
      check(db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode === (this.memory ? 'memory' : 'wal'),
        'publication_wal');
    } catch (error) { db.close(); throw error; }
  }

  close() { this.db.close(); }

  private validate() {
    const db = this.db;
    check(catalog(db) === (this.clocked ? clockSchema : schema)
      && db.prepare('PRAGMA application_id').get()?.application_id === 35001
      && db.prepare('PRAGMA user_version').get()?.user_version === (this.clocked ? 2 : 1)
      && db.prepare('PRAGMA synchronous').get()?.synchronous === 2
      && db.prepare('PRAGMA trusted_schema').get()?.trusted_schema === 0, 'publication_schema');
    if (!this.clocked) return 0;
    const row = this.db.prepare(`SELECT observed FROM publication_clock WHERE id=1 AND observed >=
      COALESCE((SELECT json_extract(payload,'$.audit.observedAt') FROM delivery ORDER BY rowid DESC LIMIT 1),0)`).get();
    check(row && typeof row.observed === 'number' && isTimestamp(row.observed), 'publication_time');
    return row.observed;
  }

  private advanceClock(now: number) {
    check(isTimestamp(now) && this.db.prepare(
      'UPDATE publication_clock SET observed=? WHERE id=1 AND observed<=?'
    ).run(now, now).changes === 1, 'publication_time');
  }

  private transaction<T>(action: (floor: number) => T, writing = false): T {
    const db = this.db;
    db.exec(writing ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      const floor = this.validate();
      check(db.prepare('PRAGMA journal_mode').get()?.journal_mode === (this.memory ? 'memory' : 'wal'),
        'publication_wal');
      const result = action(floor);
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
      if (this.clocked) this.advanceClock(next.audit.observedAt);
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
