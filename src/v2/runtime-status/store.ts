import type { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../ports.ts';
import { position } from '../scheduler/checkpoint.ts';
import type { Policy } from '../scheduler/ports.ts';
import { assertPreviewReader, transaction } from '../sqlite/database.ts';
import { check } from './catalog.ts';
import { cursorPattern } from './decode.ts';
import { projectDetail } from './detail-catalog.ts';
import type { DetailRequest } from './detail-contract.ts';
import { projectStatus, publicStatus, type Scope } from './projection.ts';

/** The only database handle held by this adapter is opened read-only. */
export class RuntimeStatus {
  readonly #generation: string;
  readonly #reader: DatabaseSync;
  readonly #policy: Policy;
  readonly #clock: Clock;
  #floor?: { revision: number; root: string; observedAt: number };

  constructor(reader: DatabaseSync, generation: string, policy: Policy, clock: Clock) {
    assertPreviewReader(reader);
    this.#reader = reader;
    this.#generation = generation;
    this.#policy = policy;
    this.#clock = clock;
    this.position();
  }

  position() { return transaction(this.#reader, () => position(this.#reader, this.#generation), true); }

  read(scope: Scope) {
    const permitted = structuredClone(scope);
    check(Array.isArray(permitted.projects) && Array.isArray(permitted.accounts)
      && new Set(permitted.accounts).size === permitted.accounts.length
      && permitted.accounts.every(a => this.#policy.quota?.pools.some(p => p.accountIds.some(id => id === a))),
    'display_forbidden');
    const result = transaction(this.#reader, () => {
      const stamp = position(this.#reader, this.#generation);
      const frame = projectStatus(this.#reader, this.#policy, stamp, permitted, this.#clock);
      if (this.#floor) {
        const { revision, root, observedAt } = this.#floor;
        check(revision <= stamp.revision && observedAt <= frame.observedAt && this.#reader.prepare(
          'SELECT 1 FROM scheduler_commits WHERE revision=? AND root=?').get(revision, root), 'display_rollback');
      }
      return { frame, stamp };
    }, true);
    this.#floor = { ...result.stamp, observedAt: result.frame.observedAt };
    return result.frame;
  }

  detail(scope: Scope, request: DetailRequest) {
    const allowed = structuredClone(scope);
    return projectDetail(this.#reader, this.read(allowed), allowed, request);
  }

  publicStatus() { return transaction(this.#reader, () => publicStatus(this.#reader), true); }

  /** A reconnect can skip only to the next commit of this verified lineage. */
  continuous(cursor: string, until: number) {
    const match = cursorPattern.exec(cursor);
    if (!match || match[1] !== this.#generation || ![0, 1].includes(until - Number(match[2]))) return false;
    return transaction(this.#reader, () => Boolean(this.#reader.prepare(
      'SELECT 1 FROM scheduler_commits WHERE revision=? AND root=?').get(Number(match[2]), match[3]!)), true);
  }
}
