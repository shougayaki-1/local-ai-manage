import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as equal } from 'node:util';
import type { Author, Confirmation, Editor, Result, Saved, Snapshot, Source, View } from '../review-narrative/index.ts';
import { explain, narrativeView, resultId } from '../review-narrative/index.ts';
import { copyData } from '../project-registry/policy.ts';
import { privateFile, transaction } from '../sqlite/database.ts';

const application = 41004;
const definition = `CREATE TABLE pilot_narrative(
  id INTEGER PRIMARY KEY CHECK(id=1), plan TEXT NOT NULL, generation TEXT NOT NULL,
  target TEXT, value TEXT, CHECK((target IS NULL)=(value IS NULL))
) STRICT`;

/** Evidence owner distinct from both the explanation author and editor.
 * Read only durable, already redacted, exact-source witnesses. Neither the
 * Agent's output nor an editor's network reply alone is this port. */
export interface PilotNarrativeEvidence {
  source(result: Result): Source | null;
  witness(target: string): Confirmation | null;
}
export type NarrativeBinding = Readonly<{result: Result; verifiedCurrent(): boolean; now(): number}>;

/** Own DB, one pilot, one saved result. Both sidecar writes are independently
 * durable. A change in the Scheduler or authority invalidates display even if
 * it occurs after this sidecar's commit; no cross-DB commit is assumed. */
export class PilotNarrativeArchive {
  readonly #db: DatabaseSync;
  readonly #plan: string;
  readonly #generation: string;
  readonly #inspect: boolean;

  constructor(path: string, key: string, generation: string, mode: 'create' | 'open' | 'inspect') {
    privateFile(path, mode === 'create');
    this.#plan = key;
    this.#generation = generation;
    this.#inspect = mode === 'inspect';
    const db = this.#db = new DatabaseSync(path, { timeout: 5000, readOnly: this.#inspect });
    try {
      db.exec('PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF');
      if (mode === 'create') transaction(db, () => {
        db.exec(definition + '; PRAGMA application_id=' + application + '; PRAGMA user_version=1');
        db.prepare('INSERT INTO pilot_narrative VALUES(1,?,?,NULL,NULL)').run(key, generation);
      });
      this.#existing();
    } catch (error) { db.close(); throw error; }
  }

  #existing() {
    const objects = this.#db.prepare('SELECT name, sql FROM sqlite_schema').all();
    if (objects.length !== 1 || objects[0]?.name !== 'pilot_narrative' || objects[0]?.sql !== definition
      || this.#db.prepare('PRAGMA application_id').get()?.application_id !== application
      || this.#db.prepare('PRAGMA user_version').get()?.user_version !== 1) throw new Error('pilot_narrative_archive');
    const row = this.#db.prepare('SELECT * FROM pilot_narrative WHERE id=1').get();
    if (!row || row.plan !== this.#plan || row.generation !== this.#generation
      || row.target !== null && (typeof row.target !== 'string' || !/^[a-f0-9]{64}$/.test(row.target))
      || row.value !== null && (typeof row.value !== 'string' || Buffer.byteLength(row.value) > 16_384)
      || (row.value === null) !== (row.target === null)) throw new Error('pilot_narrative_archive');
    return {target: row.target as string | null, value: row.value === null ? null : JSON.parse(row.value) as Saved};
  }

  #store(binding: NarrativeBinding, evidence: PilotNarrativeEvidence, authorize: () => void) {
    const result = copyData(binding.result), target = resultId(result);
    const returnSnapshot = (): Snapshot => {
      const row = this.#existing(), now = binding.now();
      const source = binding.verifiedCurrent() ? copyData(evidence.source(copyData(result))) : null;
      const current = source && equal(source.result, result) ? source : null;
      const proposed = row.target === target ? row.value : null;
      // When checking the first draft, derive() must see the witness which
      // corresponds to the current evidence, even before anything is saved.
      const witness = current ? copyData(evidence.witness(target)) : null;
      return {source: current, now, saved: proposed ?? row.value, witness};
    };
    return {
      read: returnSnapshot,
      write: (derive: (s: Snapshot) => Saved) => {
        if (this.#inspect) throw new Error('pilot_narrative_readonly');
        transaction(this.#db, () => {
          authorize();
          const proposed = derive(returnSnapshot()), prior = this.#existing();
          if (prior.value !== null && !equal(prior, {target, value:proposed})) throw new Error('pilot_narrative_existing');
          authorize();
          if (!binding.verifiedCurrent()) throw new Error('pilot_narrative_stale');
          this.#db.prepare('UPDATE pilot_narrative SET target=?,value=? WHERE id=1')
            .run(target, JSON.stringify(proposed));
        });
      },
    };
  }

  read(binding: NarrativeBinding, evidence: PilotNarrativeEvidence): View {
    return narrativeView(this.#store(binding, evidence, () => {}).read());
  }

  async generate(binding: NarrativeBinding, evidence: PilotNarrativeEvidence, author: Author, editor: Editor, authorize: () => void) {
    if (this.#inspect) throw new Error('pilot_narrative_readonly');
    authorize();
    const index = this.#store(binding, evidence, authorize);
    const a: Author = { get identity(){ return author.identity; }, generate: plan => {authorize(); return author.generate(plan); }};
    const b: Editor = { get identity(){ return editor.identity; }, check: (plan, draft) => {authorize(); return editor.check(plan,draft); }};
    const result = await explain(index, a, b);
    authorize();
    return result;
  }

  close() { this.#db.close(); }
}
