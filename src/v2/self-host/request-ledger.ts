import { DatabaseSync } from 'node:sqlite';
import { dirname } from 'node:path';
import { lstatSync, realpathSync } from 'node:fs';
import { privateFile } from '../sqlite/database.ts';

const application = 41003;
const schema = `CREATE TABLE pilot_request(
  id INTEGER PRIMARY KEY CHECK(id=1), plan TEXT NOT NULL, generation TEXT NOT NULL,
  request TEXT, phase TEXT NOT NULL CHECK(phase IN ('empty','submitted','dispatched','held')),
  revision INTEGER NOT NULL CHECK(revision BETWEEN 0 AND 3),
  CHECK((phase='empty' AND request IS NULL AND revision=0)
    OR (phase<>'empty' AND request IS NOT NULL AND revision>=1))
) STRICT;`;
const uuid4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[0-9a-f]{12}$/;
type Phase = 'empty' | 'submitted' | 'dispatched' | 'held';
export type Claim = Readonly<{request: string | null; phase: Phase; revision: number}>;

/** Durable one-shot client intent, independent of the Scheduler WAL.
 * A gap between the two commits is held, not repaired by another dispatch. */
export class PilotLedger {
  readonly #db: DatabaseSync;
  readonly #plan: string;
  readonly #generation: string;
  readonly #shape: string;

  constructor(path: string, plan: string, generation: string, phase: 'create' | 'inspect') {
    if (realpathSync(dirname(path)) !== dirname(path)) throw new Error('pilot_path');
    if (phase === 'inspect' && (lstatSync(path).size === 0 || realpathSync(path) !== path)) throw new Error('pilot_path');
    privateFile(path, phase === 'create');
    this.#plan = plan;
    this.#generation = generation;
    const ref = new DatabaseSync(':memory:');
    try { ref.exec(schema); this.#shape = String(ref.prepare("SELECT sql FROM sqlite_schema WHERE name='pilot_request'").get()?.sql); }
    finally { ref.close(); }
    const db = this.#db = new DatabaseSync(path, {timeout: 5000, readOnly: phase === 'inspect'});
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL');
      if (phase === 'create') this.#write(() => {
        db.exec(schema + 'PRAGMA application_id=' + application + '; PRAGMA user_version=1');
        db.prepare("INSERT INTO pilot_request VALUES(1,?,?,NULL,'empty',0)").run(plan, generation);
      });
      this.view();
    } catch (error) { db.close(); throw error; }
  }

  #write<T>(fn: () => T) {
    this.#db.exec('BEGIN IMMEDIATE');
    try { const out = fn(); this.#db.exec('COMMIT'); return out; }
    catch (error) { if (this.#db.isTransaction) this.#db.exec('ROLLBACK'); throw error; }
  }

  view(): Claim {
    const objects = this.#db.prepare("SELECT name,sql FROM sqlite_schema").all();
    if (objects.length !== 1 || objects[0]?.name !== 'pilot_request' || objects[0]?.sql !== this.#shape
      || this.#db.prepare('PRAGMA application_id').get()?.application_id !== application
      || this.#db.prepare('PRAGMA user_version').get()?.user_version !== 1) throw new Error('pilot_ledger');
    const x = this.#db.prepare('SELECT * FROM pilot_request WHERE id=1').get();
    if (!x || x.plan !== this.#plan || x.generation !== this.#generation
      || (x.request !== null && (typeof x.request !== 'string' || !uuid4.test(x.request)))
      || typeof x.revision !== 'number' || !Number.isSafeInteger(x.revision)
      || !['empty','submitted','dispatched','held'].includes(String(x.phase))
      || (x.phase === 'empty' ? x.request !== null || x.revision !== 0
        : x.request === null || x.revision !== (x.phase === 'submitted' ? 1 : 2))) throw new Error('pilot_binding');
    return {request: x.request, phase: x.phase as Phase, revision: x.revision};
  }

  claim(id: string, commitGate: () => void) {
    if (!uuid4.test(id)) throw new Error('pilot_request');
    return this.#write(() => {
      const prior = this.view();
      if (prior.phase !== 'empty') throw new Error('pilot_claimed');
      commitGate();
      if (this.#db.prepare("UPDATE pilot_request SET request=?,phase='submitted',revision=1 WHERE id=1 AND phase='empty'")
        .run(id).changes !== 1) throw new Error('pilot_claimed');
    });
  }

  finish(id: string, result: 'dispatched' | 'held') {
    this.#write(() => {
      const prior = this.view();
      if (prior.request !== id || prior.phase !== 'submitted') throw new Error('pilot_record');
      if (this.#db.prepare("UPDATE pilot_request SET phase=?,revision=2 WHERE id=1 AND request=? AND phase='submitted'")
        .run(result, id).changes !== 1) throw new Error('pilot_record');
    });
  }

  close() { this.#db.close(); }
}
