import { isDeepStrictEqual as equal } from 'node:util';
import { join } from 'node:path';
import { approvalCovers, sameDiff, sameScope } from '../authority.ts';
import type { LaunchDependencies } from '../execution-ownership/coordinator.ts';
import { preparePublication } from '../lifecycle.ts';
import type { LaunchIntent } from '../launch-intent.ts';
import type { AuditEvent } from '../ports.ts';
import type { Approval, Checkpoint, RunSpec, Verification } from '../model.ts';
import { SQLitePublicationOutbox } from '../publication/outbox.ts';
import type { GitHubPublication, PublicationAuthority } from '../publication/ports.ts';
import { publishDraft } from '../publication/publish.ts';
import { requireControlPermit, type Context } from '../scheduler/authority.ts';
import { position } from '../scheduler/checkpoint.ts';
import { acceptedSeal, confirmed, readBound } from '../session-recovery/evidence.ts';
import { operationFixture } from '../sqlite/database.ts';
import type { SQLiteExecutionStore } from '../sqlite/store.ts';
import type { ProcessIdentity, SupervisorJournal } from '../supervisor/ports.ts';
import type { SQLiteSupervisorJournal } from '../supervisor/sqlite-journal.ts';
import { matchingRecord } from './synthetic-review.ts';
import { briefStatus, boundDecision, type StoredBrief, type StoredDisposition } from './synthetic-brief.ts';
import { previewDiffs, type IndependentReview, type ReviewDecision, type ReviewDiff } from './actions-contract.ts';
import { catalogView, check, time, type CatalogEntry } from './catalog.ts';

export type SavedReview = Readonly<{
  verification: Verification;
  independent: IndependentReview | null;
  approval: Approval | null;
  brief?: StoredBrief | null;
  disposition?: StoredDisposition | null;
}>;
type Guard = () => void;

export type OperatorAdmission = (kind: 'cancel' | 'reconcile', intent: LaunchIntent) => void;

// The command preview only. Check permission at the first durable boundary,
// after any awaited reads and inside the existing Journal write transaction.
// Do not gate replay, ACK, recorded deaths, or ordinary automatic settlement.
export function commandJournal(inner: SupervisorJournal, admit: OperatorAdmission): SupervisorJournal {
  return {
    read: intent => inner.read(intent), byRun: (repo, run) => inner.byRun(repo, run),
    history: intent => inner.history(intent), pending: intent => inner.pending(intent),
    unresolved: repo => inner.unresolved(repo),
    transaction(intent, apply) {
      return inner.transaction(intent, tx => apply({ ...tx, save(next) {
        const prior = tx.current;
        const stop = next.decision?.kind === 'spent' && next.decision.stopRequested
          && !(prior.decision?.kind === 'spent' && prior.decision.stopRequested);
        if (stop || !prior.decision && next.decision?.kind === 'revoked') requireControlPermit(() => admit('cancel', prior.intent));
        if (!prior.terminal && next.terminal) requireControlPermit(() => admit('reconcile', prior.intent));
        tx.save(next);
      } }));
    },
  };
}

/** Controller-only. Never exported by the HTTP adapter or given to an Agent. */
export class FixtureLedger {
  readonly #ctx: Context;
  readonly #deps: LaunchDependencies;
  readonly #store: SQLiteExecutionStore;
  readonly #journal: SQLiteSupervisorJournal;
  readonly #outbox: SQLitePublicationOutbox;
  #closed = false;

  constructor(ctx: Context, store: SQLiteExecutionStore, deps: LaunchDependencies,
    journal: SQLiteSupervisorJournal, directory: string) {
    check(operationFixture(ctx.system.db), 'control_fixture_only');
    this.#ctx = ctx;
    this.#store = store;
    this.#deps = deps;
    this.#journal = journal;
    this.#outbox = new SQLitePublicationOutbox(join(directory, 'synthetic-outbox.sqlite'));
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#outbox.close();
  }

  #tip(cursor: string) {
    const { system } = this.#ctx;
    const stamp = position(system.db, system.generation);
    check([stamp.generation, stamp.revision, stamp.root].join(':') === cursor, 'stale');
  }

  // A resume COMMIT may succeed just before its reply is lost. Only the
  // exact control, caller nonce and single-step cursor advance can install
  // the prepared registration. "Enabled" by itself proves nothing.
  registrationCommitted(repo: string, audit: AuditEvent, cursor: string) {
    const { db, generation } = this.#ctx.system;
    if (db.isTransaction) return false;
    const stamp = position(db, generation);
    const prior = db.prepare('SELECT root FROM scheduler_commits WHERE revision=?').get(stamp.revision - 1);
    const row = db.prepare('SELECT repo,command,audit FROM scheduler_controls ORDER BY id DESC LIMIT 1').get();
    return !!prior && [generation, stamp.revision - 1, prior.root].join(':') === cursor
      && row?.repo === repo && row.command === 'resume' && equal(JSON.parse(String(row.audit)), audit)
      && db.prepare('SELECT status FROM repositories WHERE repo=?').get(repo)?.status === 'enabled';
  }

  catalog(cursor: string, entries: readonly CatalogEntry[], permit: Guard) {
    const { system, services, policy } = this.#ctx;
    const observedAt = time(services.clock.now());
    const catalog = catalogView(structuredClone(entries), policy, observedAt);
    const payload = JSON.stringify(catalog);
    const read = system.db.prepare('SELECT id,payload,high FROM route_facts ORDER BY id DESC LIMIT 1');
    const previous = Number(read.get()?.id ?? 0);
    try {
      system.write(() => {
        this.#tip(cursor);
        requireControlPermit(permit);
        system.db.prepare('INSERT INTO route_facts(payload,high) VALUES(?,?)').run(payload, observedAt);
      });
    } catch (error) {
      // Distinguish an actual rollback from a lost COMMIT reply. Never swap
      // the in-memory registry after an unconfirmed or different append.
      const latest = read.get();
      if (system.db.isTransaction || latest?.id !== previous + 1 || latest.payload !== payload
        || latest.high !== observedAt) throw error;
    }
  }

  #clear(intent: LaunchIntent) {
    const { gate } = this.#deps;
    const current = gate.status(intent.repositoryId);
    const launch = gate.launchState(intent);
    const evidence = this.#journal.read(intent);
    const dispatched = this.#ctx.system.db.prepare('SELECT active FROM dispatches WHERE attempt=?').get(intent.attemptId);
    check(dispatched?.active === 0 && current.ok && !current.value.paused && !current.value.run && !current.value.handoff
      && !current.value.reviewRequired && current.value.owner.engine === 'v2' && current.value.owner.epoch === intent.ownerEpoch
      && launch.ok && launch.value.cleared?.launchPermitted && equal(launch.value.cleared.intent, intent)
      && evidence?.terminal?.kind === 'exit_confirmed' && !this.#journal.pending(intent).length
      && !this.#journal.unresolved(intent.repositoryId).length, 'reconciling');
  }

  // Read-only bootstrap material for the disposable in-process adapter. It
  // cannot claim or restore a permit. No method is wired to the HTTP port.
  async launching(intent: LaunchIntent, identity: ProcessIdentity) {
    const snapshot = await this.#store.readAttempt(intent);
    const decision = this.#journal.read(intent)?.decision;
    const execution = snapshot?.execution;
    check(decision?.kind === 'spent' && !decision.death && !decision.stopRequested
      && equal(decision.process, identity) && execution?.launchClaimed && !execution.evidenceConflict
      && execution.reservation.status === 'launching' && execution.attempt.status === 'launching'
      && equal(execution.launchIntent, intent) && execution.task.attemptId === intent.attemptId, 'stale');
    return structuredClone(execution);
  }

  async retainArtifact(intent: LaunchIntent, seal: Checkpoint, body: string) {
    // Fresh fixture setup only. The HTTP and command ports cannot supply files.
    const exact = previewDiffs.find(d => d.body === body && sameDiff(d, seal.diff));
    const row = await this.#store.read(intent.taskId);
    check(exact && row && equal(acceptedSeal(row.execution), seal)
      && equal(row.execution.launchIntent, intent) && seal.artifactDigest === seal.diff.digest, 'stale');
    this.#clear(intent);
    const { system } = this.#ctx;
    const expected = { ...exact, checkpointId: seal.id };
    try {
      system.write(() => system.db.prepare('INSERT INTO review_assets VALUES(?,?)')
        .run(intent.attemptId, JSON.stringify(expected)));
    } catch (error) {
      if (system.db.isTransaction || !equal(this.artifact(intent), expected)) throw error;
    }
  }

  artifact(intent: LaunchIntent): ReviewDiff | null {
    const row = this.#ctx.system.db.prepare('SELECT payload FROM review_assets WHERE attempt=?').get(intent.attemptId);
    if (!row) return null;
    const data: ReviewDiff = JSON.parse(String(row.payload));
    check(previewDiffs.some(d => equal(data, { ...d, checkpointId: data.checkpointId })), 'stale');
    return data;
  }

  #readReview(intent: LaunchIntent): SavedReview | null {
    const row = this.#ctx.system.db.prepare('SELECT payload FROM review_facts WHERE attempt=? ORDER BY id DESC LIMIT 1')
      .get(intent.attemptId);
    return row ? JSON.parse(String(row.payload)) : null;
  }

  async review(cursor: string, intent: LaunchIntent, permit: Guard,
    inspect: (spec: RunSpec, seal: Checkpoint, prior: SavedReview | null) => SavedReview, decision?: ReviewDecision) {
    await this.#deps.withAdmission(intent.repositoryId, async () => {
      const snapshot = await this.#store.read(intent.taskId);
      const history = { deps: this.#deps, journal: this.#journal };
      const prior = await readBound(history, intent);
      const execution = snapshot?.execution;
      const seal = execution && acceptedSeal(execution);
      check(execution && seal && equal(execution.launchIntent, intent) && prior && confirmed(history, prior)
        && !await this.#store.launchBlocked(intent)
        && ['verifying', 'approval_required', 'publishing'].includes(execution.task.status), 'stale');
      this.#clear(intent);
      const saved = this.#readReview(intent);
      // A lost Draft response may leave a previously *approved* candidate
      // in publishing. Only the exact historical prepare transition may move
      // its Task ahead of the retained Attempt. No old grant authorizes retry.
      if (execution.task.status === 'publishing') {
        const outbox = this.#outbox.read(intent.taskId);
        const decision = saved?.approval;
        check(saved && outbox && outbox.phase !== 'acknowledged' && decision?.status === 'granted'
          && equal(outbox.intent.job, { taskId: intent.taskId, repositoryId: intent.repositoryId, attemptId: intent.attemptId })
          && outbox.intent.checkpointId === seal.id && sameDiff(outbox.intent.target.diff, seal.diff)
          && saved.verification.evidenceRef === outbox.intent.evidenceRef, 'stale');
        const task = preparePublication(prior.execution.task, { checkpoint: seal, verification: saved.verification,
          currentDiff: seal.diff, currentPolicyRevision: seal.scope.policyRevision,
          requiredApprovals: [{ operation: 'publish', category: 'permission', diff: seal.diff }],
          approvals: [decision], now: decision.decidedAt });
        check(equal({ ...prior.execution, task }, execution), 'stale');
      } else check(equal(prior.execution, execution), 'stale');
      const { services, system } = this.#ctx;
      system.write(() => {
        this.#tip(cursor);
        // Verify the current candidate, reviewer and operator *under* the
        // writer, not on stale data sampled before acquiring it. This callback
        // is synchronous and local to the disposable fixture.
        requireControlPermit(permit);
        check(equal(saved, this.#readReview(intent)), 'stale');
        const next = structuredClone(inspect(execution.attempt.spec, seal, structuredClone(saved)));
        const { verification, independent, approval } = next;
        check(verification.checkpointId === seal.id && sameScope(verification.scope, seal.scope)
          && sameDiff(verification.diff, seal.diff) && verification.evidenceRef
          && ['passed', 'failed'].includes(verification.verdict), 'verification_required');
        const now = time(services.clock.now());
        const record = matchingRecord(execution.attempt.spec, seal, verification, independent);
        check(!independent || record, 'review_required');
        const subject = { repositoryId: intent.repositoryId, spec: execution.attempt.spec, seal,
          artifact: this.artifact(intent), verification, independent };
        if (saved) check(equal(saved.verification, verification) && equal(saved.independent, independent)
          && equal(saved.brief, next.brief), 'stale');
        if (!saved && next.brief) check(briefStatus(subject, next.brief, now).status !== 'stale', 'review_required');
        if (decision) {
          check(saved && !approval && execution.task.status !== 'publishing'
            && (!saved.approval || saved.approval.status === 'granted' && saved.approval.expiresAt <= now)
            && record && record.validUntil > now, 'stale');
          const previous = saved.disposition;
          if (previous) check(boundDecision(subject, previous, now), 'stale');
          if (decision === 'release_review' || decision === 'withdraw_changes') {
            check(!next.disposition && previous?.state === (decision === 'release_review' ? 'held' : 'changes_requested'), 'stale');
          } else {
            check(!previous && next.disposition && boundDecision(subject, next.disposition, now)
              && next.disposition.state === (decision === 'hold_review' ? 'held' : 'changes_requested'), 'stale');
          }
        } else check(!next.disposition && !saved?.disposition, 'decision_pending');
        if (approval) check(record?.verdict === 'accepted' && record.validUntil > now
          && equal(saved?.independent, record) && approval.status === 'granted' && approval.expiresAt <= record.validUntil,
        'review_required');
        if (approval) check(saved && equal(saved.verification, verification) && verification.verdict === 'passed'
          && approval.status === 'granted' && approval.source === 'local' && approvalCovers(approval, seal.scope,
            { operation: 'publish', category: 'permission', diff: seal.diff }, now), 'approval_required');
        requireControlPermit(permit);
        system.db.prepare('INSERT INTO review_facts(attempt,payload,high) VALUES(?,?,?)')
          .run(intent.attemptId, JSON.stringify(next), now);
      });
    });
  }

  async publish(intent: LaunchIntent, github: GitHubPublication, permit: Guard,
    current: (spec: RunSpec, seal: Checkpoint, saved: SavedReview) => PublicationAuthority) {
    const { gate, withAdmission } = this.#deps;
    const receipt = await publishDraft({
      gate, withAdmission, clock: this.#ctx.services.clock, store: this.#store, outbox: this.#outbox, github,
      withClearEvidence: (target, action) => {
        // Single synthetic host and Scheduler admission, just as in #35.
        // No transaction spans the outbox, Scheduler, or fake remote.
        check(equal(target, intent), 'stale');
        this.#clear(intent);
        requireControlPermit(permit);
        return action();
      },
      current: (spec, seal) => {
        const saved = this.#readReview(intent);
        check(saved && spec.attemptId === intent.attemptId && seal.attemptId === intent.attemptId, 'stale');
        check(!saved.disposition, 'decision_pending');
        const facts = current(spec, seal, saved);
        const record = matchingRecord(spec, seal, saved.verification, saved.independent);
        check(record?.verdict === 'accepted' && record.validUntil > this.#ctx.services.clock.now(), 'review_required');
        check(facts.requiredApprovals.length === 1 && facts.requiredApprovals[0]!.category === 'permission'
          && saved.approval && approvalCovers(saved.approval, seal.scope, facts.requiredApprovals[0]!,
            this.#ctx.services.clock.now()), 'approval_expired');
        requireControlPermit(permit);
        return facts;
      },
    }, intent);
    check(receipt.phase === 'acknowledged', 'publication_unknown');
  }
}
