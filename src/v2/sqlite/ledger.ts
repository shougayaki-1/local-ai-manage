import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as equal } from 'node:util';
import { validOwnership } from '../execution-ownership/gate.ts';
import type { ClearedRun, Ownership, OwnershipLedger, Owner, TransferReceipt } from '../execution-ownership/gate.ts';
import { sameLaunchIntent, validLaunchIntent } from '../launch-intent.ts';
import { transaction } from './database.ts';

export type GateWrite = { kind: 'gate'; repo: string; state: Ownership; receipt?: TransferReceipt; cleared?: ClearedRun };

type Entry = Parameters<Parameters<OwnershipLedger['transaction']>[1]>[0];

export class SQLiteLedger implements OwnershipLedger {
  private readonly db: DatabaseSync;
  private readonly record: (write: GateWrite) => void;

  constructor(db: DatabaseSync, record: (write: GateWrite) => void) {
    this.db = db;
    this.record = record;
  }

  initialize(repo: string, owner: Owner) {
    this.transaction(repo, entry => {
      if (entry.read()) throw new Error('already_initialized');
      entry.write({ owner, paused: true, run: null, handoff: null });
    });
  }

  private read(repo: string): Ownership | null {
    const row = this.db.prepare('SELECT state FROM ownership WHERE repo=?').get(repo);
    if (!row) return null;
    const state = JSON.parse(String(row.state));
    if (!validOwnership(state, repo)) throw new Error('invalid_ownership');
    return state;
  }

  cleared(repo: string, run: string): ClearedRun | null {
    const row = this.db.prepare('SELECT receipt FROM cleared WHERE repo=? AND run=?').get(repo, run);
    if (!row) return null;
    const value: ClearedRun = JSON.parse(String(row.receipt));
    if (!validLaunchIntent(value.intent) || value.intent.repositoryId !== repo || value.intent.gateRunId !== run
      || typeof value.launchPermitted !== 'boolean') throw new Error('invalid_receipt');
    return value;
  }

  transaction<T>(repo: string, action: (entry: Entry) => T): T {
    return transaction(this.db, () => action({
      read: () => this.read(repo),
      readCleared: run => this.cleared(repo, run),
      write: (state, receipt, cleared) => {
        const change: GateWrite = { kind: 'gate', repo, state, ...(receipt && { receipt }), ...(cleared && { cleared }) };
        this.append(change);
      },
    }));
  }

  // Replay also runs inside the archive import transaction.
  append(change: GateWrite) {
    if (!this.db.isTransaction) throw new Error('transaction_required');
    const { repo, state, receipt, cleared } = change;
    const prior = this.read(repo);
    if (!/^[1-9][0-9]*$/.test(repo) || !validOwnership(state, repo)
      || (!prior && (!state.paused || state.run || state.handoff || state.reviewRequired))
      || (state.run && this.cleared(repo, state.run.id))
      || (prior?.reviewRequired && !equal(prior.reviewRequired, state.reviewRequired))
      || (prior && !equal(prior.owner, state.owner) && !receipt)) throw new Error('invalid_ownership');

    if (state.reviewRequired && !equal(this.cleared(repo, state.reviewRequired.intent.gateRunId)?.intent,
      state.reviewRequired.intent)) throw new Error('review_binding');
    if (prior && state.run && !prior.run && (prior.paused || prior.handoff || state.run.phase !== 'reserved'
      || state.run.intent)) throw new Error('invalid_reservation');
    if (receipt) {
      const { transfer, newOwner, actor, approvalId } = receipt;
      if (!actor || !approvalId || !prior?.paused || prior.run || !prior.handoff?.witness
        || transfer.category !== 'execution-ownership-transfer' || transfer.repositoryId !== repo
        || transfer.handoffId !== prior.handoff.id || transfer.witness !== prior.handoff.witness
        || !equal(transfer.from, prior.owner) || transfer.to === prior.owner.engine || transfer.to !== newOwner.engine
        || !equal(newOwner, state.owner) || !state.paused || state.run || state.handoff) throw new Error('transfer_binding');
      this.db.prepare('INSERT INTO transfers VALUES (?,?)').run(transfer.handoffId, JSON.stringify(receipt));
    }
    const run = prior?.run;
    if (run && prior.owner.engine === 'v2' && !run.gateOnly) {
      if (!state.run && !cleared || state.run && (state.run.id !== run.id
        || run.intent && !equal(run.intent, state.run.intent) || state.run.gateOnly
        || run.phase === 'released' && state.run.phase !== 'released')) throw new Error('run_binding');
    }
    if (cleared) {
      const { intent } = cleared;
      if (!validLaunchIntent(intent) || intent.repositoryId !== repo || state.run || !run || run.gateOnly
        || run.id !== intent.gateRunId || prior.owner.engine !== 'v2' || prior.owner.epoch !== intent.ownerEpoch
        || run.intent && !sameLaunchIntent(run.intent, intent) || cleared.launchPermitted !== (run.phase === 'released')) {
        throw new Error('receipt_binding');
      }
      this.db.prepare('INSERT INTO cleared VALUES (?,?,?)').run(repo, run.id, JSON.stringify(cleared));
    }
    this.db.prepare('INSERT INTO ownership VALUES (?,?) ON CONFLICT(repo) DO UPDATE SET state=excluded.state')
      .run(repo, JSON.stringify(state));
    this.record(change);
  }
}
