import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as equal } from 'node:util';
import { validOwnership } from '../execution-ownership/gate.ts';
import type { ClearedRun, Ownership, OwnershipLedger, Owner, TransferReceipt } from '../execution-ownership/gate.ts';
import { sameLaunchIntent, validLaunchIntent } from '../launch-intent.ts';
import { participate } from './database.ts';

export type GateWrite = { kind: 'gate'; repo: string; state: Ownership; receipt?: TransferReceipt; cleared?: ClearedRun; launchRevision?: number };

type Entry = Parameters<Parameters<OwnershipLedger['transaction']>[1]>[0];

// One persisted change must correspond to one Gate operation. External observations
// and human approvals remain the responsibility of OwnershipChecks.
function transition(prior: Ownership, change: GateWrite): boolean {
  const { state, receipt, cleared, launchRevision } = change;
  const { run, owner, handoff, paused, reviewRequired } = prior;
  const next = state.run;
  const matches = (patch: Partial<Ownership>) => equal(state, { ...prior, ...patch });
  if (launchRevision !== undefined || run?.phase === 'reserved' && next?.phase === 'released' && owner.engine === 'v2') {
    return owner.engine === 'v2' && !paused && !receipt && !cleared && run?.phase === 'reserved'
      && !!run.intent && Number.isSafeInteger(launchRevision) && matches({ run: { ...run, phase: 'released' } });
  }
  if (cleared) return !receipt && !!run && matches({ run: null });
  if (receipt) return !reviewRequired && receipt.newOwner.epoch !== owner.epoch
    && matches({ owner: receipt.newOwner, handoff: null });
  if (!reviewRequired && state.reviewRequired) return matches({ paused: true, reviewRequired: state.reviewRequired });
  if (paused !== state.paused) return (!paused || !run && !handoff && !reviewRequired) && matches({ paused: !paused });
  if (!handoff && state.handoff) return paused && matches({ handoff: { id: state.handoff.id, witness: null } });
  if (handoff && state.handoff?.witness && !run && !reviewRequired
    && matches({ handoff: { id: handoff.id, witness: state.handoff.witness } })) return true;
  if (run && !next) return (owner.engine === 'v1' || !!run.gateOnly) && matches({ run: null });
  if (paused || !next) return false;
  if (!run) return matches({ run: { id: next.id, phase: 'reserved', ...(next.gateOnly && { gateOnly: true }) } });
  if (run.phase !== 'reserved' || run.gateOnly || run.intent) return false;
  return owner.engine === 'v1' ? matches({ run: { ...run, phase: 'released' } })
    : !!next.intent && matches({ run: { ...run, intent: next.intent } });
}

export class SQLiteLedger implements OwnershipLedger {
  private readonly db: DatabaseSync;
  private readonly record: (write: GateWrite, prior: Ownership | null) => void;

  constructor(db: DatabaseSync, record: (write: GateWrite, prior: Ownership | null) => void) {
    this.db = db;
    this.record = record;
  }

  initialize(repo: string, owner: Owner) {
    this.transaction(repo, entry => {
      if (entry.read()) throw new Error('already_initialized');
      entry.write({ owner, paused: true, run: null, handoff: null });
    });
  }

  read(repo: string): Ownership | null {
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
    return participate(this.db, 'gate', () => action({
      read: () => this.read(repo),
      readCleared: run => this.cleared(repo, run),
      write: (state, receipt, cleared, launchRevision) => {
        this.append({ kind: 'gate', repo, state, ...(receipt !== undefined && { receipt }),
          ...(cleared !== undefined && { cleared }), ...(launchRevision !== undefined && { launchRevision }) });
      },
    }));
  }

  // A low-level caller catching a failed append must never commit partial effects.
  append(change: GateWrite) {
    if (!this.db.isTransaction) throw new Error('transaction_required');
    this.db.exec('SAVEPOINT gate_write');
    try {
      this.apply(change);
    } catch (error) {
      this.db.exec('ROLLBACK TO gate_write');
      throw error;
    } finally {
      this.db.exec('RELEASE gate_write');
    }
  }

  private apply(change: GateWrite) {
    const { repo, state, receipt, cleared } = change;
    const prior = this.read(repo);
    if (change.kind !== 'gate' || typeof repo !== 'string' || !/^[1-9][0-9]*$/.test(repo) || !validOwnership(state, repo)
      || ('receipt' in change && !receipt) || ('cleared' in change && !cleared)
      || (state.run && this.cleared(repo, state.run.id))
      || !(prior ? transition(prior, change) : equal(change, { kind: 'gate', repo,
        state: { owner: state.owner, paused: true, run: null, handoff: null } }))) throw new Error('invalid_ownership');

    if (state.reviewRequired && !equal(this.cleared(repo, state.reviewRequired.intent.gateRunId)?.intent,
      state.reviewRequired.intent)) throw new Error('review_binding');
    if (receipt) {
      const { transfer, newOwner, actor, approvalId } = receipt;
      const reused = this.db.prepare(`SELECT 1 FROM transfers WHERE json_extract(receipt,'$.transfer.repositoryId')=?
        AND json_extract(receipt,'$.transfer.from.epoch')=?`).get(repo, newOwner.epoch);
      if (reused) throw new Error('epoch_reuse');
      if (typeof actor !== 'string' || !actor || typeof approvalId !== 'string' || !approvalId
        || !prior?.paused || prior.run || !prior.handoff?.witness
        || transfer.category !== 'execution-ownership-transfer' || transfer.repositoryId !== repo
        || transfer.handoffId !== prior.handoff.id || transfer.witness !== prior.handoff.witness
        || !equal(transfer.from, prior.owner) || transfer.to === prior.owner.engine || transfer.to !== newOwner.engine
        || !equal(newOwner, state.owner) || !state.paused || state.run || state.handoff) throw new Error('transfer_binding');
      this.db.prepare('INSERT INTO transfers VALUES (?,?)').run(transfer.handoffId, JSON.stringify(receipt));
    }
    const run = prior?.run;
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
    this.record(change, prior);
  }
}
