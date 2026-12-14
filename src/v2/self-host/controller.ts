import { isDeepStrictEqual as equal } from 'node:util';
import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { isTimestamp, sameWorktree } from '../authority.ts';
import { parseId, type Checkpoint, type RunSpec, type Worktree } from '../model.ts';
import type { RecordState } from '../supervisor/ports.ts';
import type { AuditEvent } from '../ports.ts';
import type { Verification } from '../model.ts';
import type { Author, Editor, Result } from '../review-narrative/index.ts';
import { PilotNarrativeArchive, type PilotNarrativeEvidence } from './narrative.ts';
import { issue61OneShot, scopedIssue61Admission, type QuotaPreparation, type QuotaSample } from '../quota-manager/index.ts';
import { Scheduler, type Position, type Services } from '../scheduler/index.ts';
import type { PilotController, PilotRequest, PilotView } from './gui-contract.ts';
import { PilotLedger } from './request-ledger.ts';
import { inspectGlossary, type GlossaryCandidate, type GlossarySite } from './worker-checkout.ts';
import { glossaryPath, glossaryRepository } from './scope.ts';
import { pinPilot, type PinnedPilot } from './plan.ts';
import { nativeLocalEvidence, type LocalAttemptEvidence, type NativeSpendDenialSource } from './issue61-local-admission.ts';

export type PilotOperation = 'initialize' | 'enable' | 'observe' | 'execute' | 'seal' | 'stop' | 'explain';
/** From a separate, trusted local operator record, never inferred from login,
 * a config default, Issue body, browser cookie, or the plan itself. */
export type LocalPermit = Readonly<{
  planKey: string;
  isolatedRoot: string;
  actorId: string;
  repositoryId: string;
  ownerEpoch: string;
  operation: PilotOperation;
  expiresAt: number;
  noExtraSpend: true;
  exclusivityVerified: true;
}>;

export type PilotScopeEvidence = Readonly<{
  repository: typeof glossaryRepository; repositoryId: string; baseRef: 'develop/v2'; base: string;
  issueNumber: number; issueExternalId: string; issueDigest: string; worktree: Worktree;
  observedAt: number; validUntil: number;
}>;

export type PilotConnection = Readonly<{
  isolatedRoot: string;
  pinned: PinnedPilot;
  services: Services;
  permit(operation: PilotOperation): LocalPermit | null;
  /** Detached, read-only facts refreshed by independently scoped GitHub and
   * checkout ports. Never perform I/O inside an admission callback. */
  scopeEvidence(): PilotScopeEvidence | null;
  measureIncludedCapacity?(): Promise<readonly QuotaSample[]>;
  /** This is a separate revocable spend authority, not a local budget setting.
   * Synchronous cached read only; never perform provider I/O in admission. */
  nativeSpendDenial?: NativeSpendDenialSource;
  /** Optional only for ordinary mode. The #61 lane additionally requires a
   * zero-credit check on the same cached official observation, with no I/O. */
  nativeCurrentCreditsClear?(): boolean;
  /** Read a private, independently persisted witness issued while the file
   * was untracked. A late upload or a Worker-authored statement isn't a witness. */
  candidateEvidence?(record: RecordState): Readonly<{
    record: RecordState; planKey: string; observer: string; witnessId: string; observedAt: number;
    candidate: GlossaryCandidate;
  }> | null;
}>;

const requestPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[a-f0-9]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function requirePilot(ok: unknown, reason: string): asserts ok { if (!ok) throw new Error(reason); }

export class SelfHostController implements PilotController {
  readonly #scheduler: Scheduler;
  readonly #requests: PilotLedger;
  readonly #narrative: PilotNarrativeArchive;
  readonly #connection: PilotConnection;
  readonly #initialization: 'create' | 'inspect';
  readonly #localOneShot: boolean;
  #localEvidence: LocalAttemptEvidence | null = null;
  #operator?: () => boolean;
  #requestId?: string;
  #unknown = false;
  #capacity: readonly QuotaSample[] | null = null;
  #closed = false;
  #pending: Promise<unknown> | undefined;

  constructor(connection: PilotConnection, start: 'create' | Position) {
    const { isolatedRoot } = connection;
    const pinned = pinPilot(connection.pinned.plan, connection.pinned.policy);
    requirePilot(equal(connection.pinned, pinned), 'pilot_plan');
    const services = Object.freeze({...connection.services});
    this.#connection = Object.freeze({isolatedRoot, pinned, services,
      permit: connection.permit.bind(connection), scopeEvidence: connection.scopeEvidence.bind(connection),
      measureIncludedCapacity: connection.measureIncludedCapacity?.bind(connection),
      nativeSpendDenial: connection.nativeSpendDenial?.bind(connection),
      nativeCurrentCreditsClear: connection.nativeCurrentCreditsClear?.bind(connection),
      candidateEvidence: connection.candidateEvidence?.bind(connection),
    });
    const root = lstatSync(isolatedRoot);
    requirePilot(root.isDirectory() && root.uid === process.getuid?.() && !(root.mode & 0o077)
      && realpathSync(isolatedRoot) === isolatedRoot && isolatedRoot.endsWith('/self-host-pilot'),
    'pilot_isolation');
    requirePilot(services.host.requiresBoundContext === true, 'pilot_host');
    this.#initialization = start === 'create' ? 'create' : 'inspect';
    this.#localOneShot = pinned.policy.quota?.routes[0]?.capacityMode === issue61OneShot;
    requirePilot(!this.#localOneShot || !connection.measureIncludedCapacity, 'pilot_local_attempt_scope');
    if (start === 'create') this.#assert('initialize');
    const exact = (spec: RunSpec) => equal(pinned.plan.spec, spec);
    // No recovery connector can create another Attempt. Native resume is not
    // part of the first work order; the existing durable recovery path is read-only here.
    const schedulerPath = join(isolatedRoot, 'scheduler.sqlite');
    this.#scheduler = new Scheduler(schedulerPath, start, pinned.policy, {
      ...services,
      recovery: undefined,
      runtime: spec => exact(spec) && this.#canDispatch() ? services.runtime(spec) : null,
      preflight: async spec => {
        requirePilot(exact(spec) && this.#canDispatch(), 'permission_changed');
        await services.preflight?.(spec);
        requirePilot(this.#canDispatch(), 'permission_changed');
      },
    }, undefined, this.#localOneShot
      ? scopedIssue61Admission(schedulerPath, pinned.plan.spec, pre => this.#localClaimAllows(pre)) : undefined);
    let ledger: PilotLedger | undefined;
    try {
      this.#requests = ledger = new PilotLedger(join(isolatedRoot, 'request.sqlite'), pinned.key,
        this.#scheduler.position().generation, this.#initialization);
      const observed = this.#scheduler.inspectPilot(pinned.plan.spec);
      const request = this.#requests.view();
      requirePilot(!observed.attempt || request.phase !== 'empty', 'pilot_restore_pair');
      this.#narrative = new PilotNarrativeArchive(join(isolatedRoot, 'narrative.sqlite'), pinned.key,
        this.#scheduler.position().generation, this.#initialization);
    } catch (error) { ledger?.close(); this.#scheduler.close(); throw error; }
  }

  #now() {
    const time = this.#connection.services.clock.now();
    requirePilot(isTimestamp(time), 'pilot_clock');
    return time;
  }

  #assert(operation: PilotOperation) {
    const {pinned, isolatedRoot} = this.#connection;
    const receipt = this.#connection.permit(operation);
    const now = this.#now();
    requirePilot(!this.#closed && receipt?.operation === operation && receipt.planKey === pinned.key
      && receipt.isolatedRoot === isolatedRoot && receipt.actorId === pinned.plan.actorId
      && receipt.repositoryId === pinned.plan.repositoryId && receipt.ownerEpoch === pinned.policy.repositories[0]?.ownerEpoch
      && receipt.noExtraSpend === true && receipt.exclusivityVerified === true && isTimestamp(receipt.expiresAt)
      && now < receipt.expiresAt && ((['stop','seal'].includes(operation)) || now < pinned.plan.spec.expiresAt), 'approval_required');
  }

  #assertScope() {
    const { pinned } = this.#connection;
    const a = pinned.plan, note = this.#connection.scopeEvidence(), now = this.#now();
    requirePilot(note && note.repository === glossaryRepository && note.repositoryId === a.repositoryId
      && note.issueNumber === a.issueNumber && note.issueExternalId === a.issueExternalId
      && note.issueDigest === a.issueDigest && note.baseRef === a.baseBranch && note.base === a.spec.diff.base
      && sameWorktree(note.worktree, a.spec.worktree) && isTimestamp(note.observedAt)
      && isTimestamp(note.validUntil) && note.observedAt <= now && now < note.validUntil, 'observation_unknown');
  }

  #nativeEvidence() {
    try {
      const { pinned, services, nativeSpendDenial, nativeCurrentCreditsClear } = this.#connection;
      const spec = pinned.plan.spec;
      const runtime = structuredClone(services.runtime(structuredClone(spec)));
      requirePilot(runtime && nativeSpendDenial && nativeCurrentCreditsClear?.() === true, 'observation_unknown');
      const account = structuredClone(services.accounts.forDispatch(structuredClone(spec.route), structuredClone(runtime.agent)));
      return nativeLocalEvidence(pinned, runtime, account, nativeSpendDenial(), this.#now());
    } catch { throw new Error('observation_unknown'); }
  }

  #assertCapacity() {
    if (this.#localOneShot) {
      // A fresh provider status and distinct no-paid-spend witness are both
      // revocable. Never silently re-arm a different observation for this run.
      requirePilot(this.#localEvidence && equal(this.#localEvidence, this.#nativeEvidence()), 'observation_unknown');
      return;
    }
    const now = this.#now();
    requirePilot(this.#capacity?.length && this.#capacity.every(({observation: o, remaining}) =>
      o.status === 'available' && o.observedAt <= now && now < o.validUntil
      && Number.isSafeInteger(remaining) && (remaining ?? 0) > 0), 'observation_unknown');
  }

  #localClaimAllows(pre: QuotaPreparation) {
    const { pinned } = this.#connection;
    const evidence = this.#localEvidence;
    return !!evidence && pre.repositoryId === pinned.plan.repositoryId && equal(pre.spec, pinned.plan.spec)
      && pre.workerId === evidence.runtime.workerId && pre.ownerEpoch === pinned.policy.repositories[0]?.ownerEpoch
      && pre.billingScope === evidence.account.account.billingScope && this.#canDispatch();
  }

  #canDispatch() {
    if (this.#unknown || this.#initialization !== 'create' || !this.#requestId || !this.#operator?.()) return false;
    try {
      this.#assert('execute'); this.#assertScope(); this.#assertCapacity();
      const claim = this.#requests.view();
      return claim.request === this.#requestId && (claim.phase === 'submitted' || claim.phase === 'dispatched');
    } catch { return false; }
  }

  #audit(requestId: string, reason: string): AuditEvent {
    const now = this.#now();
    return {requestId: parseId(requestId), actorId: this.#connection.pinned.plan.actorId,
      reason, eventAt: now, observedAt: now};
  }

  /** Explicit local operator actuation. Neither HTTP nor account observation
   * calls it. No current or reopened run can be re-enabled by this method. */
  async enable() {
    requirePilot(this.#initialization === 'create' && this.#requests.view().phase === 'empty', 'pilot_claimed');
    this.#assert('enable'); this.#assertScope();
    const permit = () => {
      this.#assert('enable'); this.#assertScope();
      requirePilot(this.#requests.view().phase === 'empty', 'pilot_claimed');
    };
    await this.#scheduler.controlPilot(this.#connection.pinned.plan.repositoryId, 'enable',
      this.#audit(randomUUID(), 'enable_scoped_first_run'), permit);
    // The isolated Scheduler starts globally paused. One configured repository,
    // exact plan and current permit are rechecked; a gap remains globally paused.
    await this.#scheduler.setPaused(false, this.#audit(randomUUID(), 'unpause_isolated_scheduler'), permit);
  }

  /** Required only when an authoritative remaining run allowance is available.
   * A percentage or a user-entered GUI number is not a durable reservation. */
  async observeCapacity() {
    this.#assert('observe'); this.#assertScope();
    if (this.#localOneShot) {
      requirePilot(this.#initialization === 'create' && !this.#unknown && this.#requests.view().phase === 'empty',
        'pilot_claimed');
      this.#localEvidence = null;
      const evidence = this.#nativeEvidence();
      this.#assert('observe'); this.#assertScope();
      requirePilot(this.#requests.view().phase === 'empty' && equal(evidence, this.#nativeEvidence()), 'observation_unknown');
      this.#localEvidence = evidence;
      return; // Do not insert a synthetic measurement or provider credit.
    }
    const backend = this.#connection.pinned.plan.spec.route.backend;
    requirePilot(backend.kind === 'remote' && this.#connection.measureIncludedCapacity, 'observation_unknown');
    this.#capacity = null;
    const samples = structuredClone(await this.#connection.measureIncludedCapacity());
    this.#assert('observe'); this.#assertScope();
    requirePilot(samples.length === backend.quotaPoolIds.length
      && new Set(samples.map(x => x.observation.poolId)).size === samples.length
      && samples.every(x => backend.quotaPoolIds.includes(x.observation.poolId)), 'observation_unknown');
    for (const sample of samples) this.#scheduler.observe(sample);
    this.#capacity = samples;
  }

  async pause() {
    this.#assert('stop');
    await this.#scheduler.controlPilot(this.#connection.pinned.plan.repositoryId, 'pause',
      this.#audit(randomUUID(), 'pause_scoped_first_run'), () => this.#assert('stop'));
  }

  view(): PilotView {
    const { pinned } = this.#connection;
    const { spec } = pinned.plan;
    const { stamp, attempt, paused, repository } = this.#scheduler.inspectPilot(spec);
    const command = this.#requests.view();
    let phase: PilotView['phase'] = 'locked', reason: PilotView['reason'] = 'approval_required';
    if (attempt) {
      if (attempt.conflicted || repository.review || attempt.attemptStatus === 'reconcile_required'
        || attempt.reservationStatus === 'reconciling'
        || attempt.reservationStatus === 'released' && (!attempt.confirmed || attempt.active)) {
        phase = 'reconciling'; reason = 'awaiting_independent_evidence';
      } else if (attempt.reservationStatus === 'released' && attempt.confirmed) {
        phase = attempt.checkpointId ? 'review_required' : 'finished';
        reason = attempt.checkpointId ? 'awaiting_review' : null;
      } else if (this.#localOneShot && (this.#unknown || command.phase === 'held')) {
        phase = 'reconciling'; reason = 'commit_unknown';
      } else if (['running', 'launching'].includes(attempt.attemptStatus)) {
        phase = 'running'; reason = null;
      } else if (this.#unknown || command.phase === 'held' || this.#initialization === 'inspect') {
        phase = 'reconciling'; reason = 'commit_unknown';
      } else { phase = 'submitted'; reason = null; }
    } else if (this.#unknown || command.phase !== 'empty') {
      phase = this.#pending && command.phase === 'submitted' ? 'submitted' : 'reconciling';
      reason = phase === 'submitted' ? null : 'commit_unknown';
    } else if (this.#initialization !== 'create') {
      reason = 'approval_required'; // reopening recovers facts only; never relaunch
    } else if (this.#now() >= spec.expiresAt) {
      reason = 'plan_expired';
    } else if (paused || repository.status !== 'enabled' || repository.review) {
      reason = 'repo_paused';
    } else {
      try {
        this.#assert('execute'); this.#assertScope(); this.#assertCapacity(); phase = 'ready'; reason = null;
      } catch (error) {
        if (error instanceof Error && error.message === 'observation_unknown') reason = 'observation_unknown';
      }
    }
    // Both DBs are observed from committed snapshots. Combining revisions does
    // not claim a transaction across them. In-flight gaps remain held/submitted.
    if (this.#unknown && !attempt && command.phase === 'empty') { phase = 'locked'; reason = 'commit_unknown'; }
    const revision = stamp.revision + command.revision;
    requirePilot(Number.isSafeInteger(revision), 'pilot_revision');
    return {schemaVersion: 1, source: 'self_host', generation: stamp.generation, revision,
      observedAt: this.#now(), repository: glossaryRepository, issueNumber: pinned.plan.issueNumber,
      file: glossaryPath, phase, requestAvailable: phase === 'ready', model: spec.route.model, effort: spec.route.effort!,
      task: attempt ? {status: attempt.taskStatus, attempt: attempt.intent.attemptId,
        session: attempt.sessionId, checkpoint: attempt.checkpointId} : null, reason};
  }

  async request(input: PilotRequest, stillAuthorized: () => boolean): Promise<PilotView> {
    const current = this.view();
    requirePilot(stillAuthorized() && this.#initialization === 'create' && current.requestAvailable
      && current.generation === input.generation && current.revision === input.revision
      && !this.#requestId && requestPattern.test(input.requestId), 'pilot_request_denied');
    const id = input.requestId;
    try {
      this.#requests.claim(id, () => {
        this.#assert('execute'); this.#assertScope(); this.#assertCapacity();
        const committed = this.view();
        requirePilot(stillAuthorized() && committed.requestAvailable
          && committed.generation === current.generation && committed.revision === current.revision, 'pilot_request_denied');
      });
    } catch (error) {
      // Never launch merely because a reread suggests a claim may have committed.
      this.#unknown = true;
      throw error;
    }
    this.#operator = stillAuthorized;
    this.#requestId = id;
    const work = this.#scheduler.dispatch(this.#connection.pinned.ticket,
      this.#audit(id, 'explicit_glossary_request'));
    this.#pending = work;
    try {
      const outcome = await work;
      if (outcome.kind === 'committed') {
        // An HTTP response is not the execution lifetime. Continue to display
        // only actual committed Scheduler facts. Never retry on a lost reply.
        const completed = outcome.done.then(settled => {
          if (this.#localOneShot && settled.kind === 'hold') this.#unknown = true;
        }, () => {
          if (this.#localOneShot) this.#unknown = true;
        });
        this.#pending = completed;
        void completed.finally(() => { this.#operator = undefined; if (this.#pending === completed) this.#pending = undefined; });
      } else {
        this.#unknown = true;
        this.#operator = undefined;
      }
      // Install the completion observer before writing the sidecar reply.
      // A fault writing this marker must not lose a live completion promise.
      this.#requests.finish(id, outcome.kind === 'committed' ? 'dispatched' : 'held');
      return this.view();
    } catch (error) {
      this.#unknown = true;
      this.#operator = undefined;
      throw error;
    } finally {
      if (this.#pending === work) this.#pending = undefined;
    }
  }

  /** Preserve/settle the exact untracked candidate only after the independently
   * observed exit and a separately authorized local commit. Reconciliation is
   * one bounded read/repair pass; neither method requests another launch. */
  async observeExit() {
    this.#assert('seal');
    const live = this.#scheduler.inspectPilot(this.#connection.pinned.plan.spec).attempt;
    requirePilot(live, 'awaiting_independent_evidence');
    return this.#scheduler.recover(live.intent, this.#audit(randomUUID(), 'reconcile_glossary_exit'));
  }

  async seal(site: GlossarySite, head: string) {
    this.#assert('seal');
    const { spec, repositoryId, repository, actorId } = this.#connection.pinned.plan;
    const archived = this.#scheduler.pilotCompletion(spec);
    requirePilot(archived && site.repository.repositoryId === repositoryId && site.repository.fullName === repository
      && site.base === spec.diff.base && site.root.startsWith(this.#connection.isolatedRoot + '/'),
    'awaiting_independent_evidence');
    const readProof = () => structuredClone(this.#connection.candidateEvidence?.(archived.record));
    const proof = readProof();
    requirePilot(proof && proof.planKey === this.#connection.pinned.key && equal(proof.record, archived.record)
      && /^[A-Za-z0-9_.:-]{1,96}$/.test(proof.observer) && /^[A-Za-z0-9_.:-]{1,96}$/.test(proof.witnessId)
      && ![actorId, spec.route.agentId, archived.intent.workerId].includes(proof.observer)
      && isTimestamp(proof.observedAt) && proof.observedAt <= this.#now()
      && proof.candidate.phase === 'candidate' && sameWorktree(proof.candidate.worktree, spec.worktree),
    'awaiting_independent_evidence');
    const candidate = proof.candidate;
    const stopped = inspectGlossary(site, 'committed', { head, candidate });
    requirePilot(stopped.artifactDigest === stopped.diff.digest
      && sameWorktree(stopped.worktree, spec.worktree), 'pilot_seal_scope');
    const checkpoint: Checkpoint = {revision: 1, id: archived.completion.outcome.checkpointId,
      scope: spec.scope, attemptId: spec.attemptId, worktree: spec.worktree, diff: stopped.diff,
      artifactDigest: stopped.artifactDigest, remainingWork: [], status: 'sealed'};
    this.#assert('seal');
    requirePilot(equal(proof, readProof()) && equal(this.#scheduler.pilotCompletion(spec), archived), 'awaiting_independent_evidence');
    if (!archived.settled) await this.#scheduler.ingest(archived.intent, [archived.completion],
      this.#audit(randomUUID(), 'seal_verified_glossary_candidate'), checkpoint);
    requirePilot(equal(await this.#scheduler.pilotSeal(spec), checkpoint), 'awaiting_independent_evidence');
    return Object.freeze({checkpoint, artifact: {checkpointId: checkpoint.id, ...stopped.diff, body: stopped.body}});
  }

  async #narrativeBinding(site: GlossarySite, head: string, verification: Verification) {
    const {spec, repositoryId, task} = this.#connection.pinned.plan;
    const first = this.#scheduler.pilotCompletion(spec);
    requirePilot(first?.settled && first.sealed, 'pilot_narrative_unsealed');
    const sealed = await this.seal(site, head);
    const result: Result = {repositoryId, generation: task.generation, spec,
      seal: sealed.checkpoint, artifact: sealed.artifact, verification: structuredClone(verification)};
    const committed = this.#scheduler.pilotCompletion(spec);
    requirePilot(committed?.settled && committed.sealed === sealed.checkpoint.id, 'pilot_narrative_unsealed');
    return {result, now: () => this.#now(), verifiedCurrent: () => {
      try {
        this.#assert('seal');
        const check = this.#scheduler.pilotCompletion(spec);
        // Quota and UI writes unrelated to the immutable result cannot substitute
        // the exact completion/exit slot, and a superseding conflict invalidates it.
        return equal(check, committed)
          && equal(inspectGlossary(site, 'committed', {head,
            candidate: this.#connection.candidateEvidence!(committed.record)!.candidate}).diff, sealed.checkpoint.diff);
      } catch { return false; }
    }};
  }

  async explain(site: GlossarySite, head: string, verification: Verification,
    evidence: PilotNarrativeEvidence, author: Author, editor: Editor) {
    const authorize = () => this.#assert('explain'); // distinct from launch or publishing; never from HTTP
    authorize();
    const binding = await this.#narrativeBinding(site, head, verification);
    return this.#narrative.generate(binding, evidence, author, editor, authorize);
  }

  async explanation(site: GlossarySite, head: string, verification: Verification, evidence: PilotNarrativeEvidence) {
    try { return this.#narrative.read(await this.#narrativeBinding(site, head, verification), evidence); }
    catch { return {status:'stale'} as const; }
  }

  /** Trusted offline restore receipt, not a browser endpoint. */
  position() { return this.#scheduler.position(); }

  /** No forceful shutdown or PID signals here. The operator stops through the
   * owned supervised path and sees ambiguity as a block. */
  async close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#operator = undefined;
    await this.#pending?.catch(() => undefined);
    try { this.#narrative.close(); }
    finally { try { this.#requests.close(); } finally { this.#scheduler.close(); } }
  }
}
