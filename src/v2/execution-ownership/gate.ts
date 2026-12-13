import { randomUUID } from "node:crypto";
import type { LaunchDependencies } from "./coordinator.ts";
import type { DispatchFacts } from "../authority.ts";
import { matchesExecution, sameLaunchIntent, validLaunchIntent } from "../launch-intent.ts";
import type { LaunchIntent } from "../launch-intent.ts";
import { authorizeAgentStart } from "../lifecycle.ts";
import type { Execution } from "../lifecycle.ts";
import type { RunSpec } from "../model.ts";
import { snapshotStartInput, startInputMatches } from "../observations.ts";
import type { AttemptRelease, AuditEvent, ExecutionStore, StartInput } from "../ports.ts";

export function assertStartInput(spec: RunSpec, input: unknown, facts: DispatchFacts): void {
  const { continuation } = facts;
  const source = continuation.kind === "native_resume" ? continuation.session
    : continuation.kind === "handoff" ? continuation.checkpoint : undefined;
  if (!startInputMatches(spec, input, source)) throw new Error("domain_denied");
}

export type Engine = "v1" | "v2";
export type Owner = Readonly<{ engine: Engine; epoch: string }>;

type Run = Readonly<{ id: string; phase: "reserved" | "released"; intent?: LaunchIntent; gateOnly?: true }>;
export type ClearedRun = Readonly<{ intent: LaunchIntent; launchPermitted: boolean }>;
type Handoff = Readonly<{ id: string; witness: string | null }>;

export type Ownership = Readonly<{
  owner: Owner;
  paused: boolean;
  run: Run | null;
  handoff: Handoff | null;
  reviewRequired?: Readonly<{ intent: LaunchIntent; audit: AuditEvent }>;
}>;

export type Transfer = Readonly<{
  category: "execution-ownership-transfer";
  repositoryId: string;
  handoffId: string;
  from: Owner;
  to: Engine;
  witness: string;
}>;

export type TransferReceipt = Readonly<{
  transfer: Transfer;
  approvalId: string;
  actor: string;
  newOwner: Owner;
}>;

export interface OwnershipLedger {
  // Serialize by canonical repository ID across gate instances. Return only after durable commit.
  // Reject corrupt/unsupported persisted formats and write state and receipt atomically.
  transaction<T>(repositoryId: string, action: (entry: {
    read(): Ownership | null;
    readCleared(runId: string): ClearedRun | null;
    write(state: Ownership, receipt?: TransferReceipt, cleared?: ClearedRun, launchRevision?: number): void;
  }) => T): T;
}

export type Evidence = Readonly<{
  // Verified inventory of live repo processes, including descendants of dead supervisors.
  processes: readonly Readonly<{ supervisor: "verified" | "absent" | "unknown" }>[] | "unknown";
  externalState: "reconciled" | "unknown";
  fenced: readonly Engine[];
  // Irrevocable termination or cancellation of the exact intent, including any late launch.
  settledRunId?: string;
  // Both engines fenced, input/output state and backup/restore verified for this handoff.
  handoffWitness?: string;
}>;

export type RepositoryAdmission = <T>(repositoryId: string, action: () => Promise<T>) => Promise<T>;

export interface OwnershipChecks {
  // Read current, repository-scoped evidence inside the serialized transition.
  observe(repositoryId: string, state: Ownership, unboundCancellation?: LaunchIntent): Evidence;
  // Optional synchronous writer fence around the entire v2 clear transaction (including commit).
  // Only this clear may use a release-specific observer. All admissions still use observe above.
  withV2Settlement?<T>(
    record: AttemptRelease, source: Pick<LaunchDependencies, "store" | "inbox">,
    clear: (observe: OwnershipChecks["observe"]) => T,
  ): T;
  // Resolve a trusted human decision for the exact transfer binding.
  approvedActor(approvalId: string, transfer: Transfer): string | null;
}

type Denial =
  | "unknown_ownership" | "unavailable" | "stale_owner" | "paused" | "not_paused"
  | "busy" | "stale_run" | "launch_binding" | "domain_denied" | "handoff_pending" | "stale_handoff"
  | "manual_reconciliation" | "orphan" | "running" | "unreconciled" | "unfenced" | "approval_required";

type Result<T> = { ok: true; value: T } | { ok: false; reason: Denial };

const allow = <T>(value: T): Result<T> => ({ ok: true, value });
const deny = (reason: Denial): Result<never> => ({ ok: false, reason });
const opposite = (engine: Engine): Engine => engine === "v1" ? "v2" : "v1";
const sameOwner = (a: Owner, b: Owner) => a.engine === b.engine && a.epoch === b.epoch;

export function validOwnership(state: Ownership | null, repositoryId: string): state is Ownership {
  return !!state &&
    (state.owner?.engine === "v1" || state.owner?.engine === "v2") &&
    nonempty(state.owner.epoch) &&
    typeof state.paused === "boolean" &&
    (state.reviewRequired === undefined || !!state.reviewRequired?.intent && state.paused
      && validLaunchIntent(state.reviewRequired.intent) && state.reviewRequired.intent.repositoryId === repositoryId
      && !!state.reviewRequired.audit) &&
    (state.run === null || (nonempty(state.run?.id) &&
      (state.run.phase === "reserved" || state.run.phase === "released") &&
      (state.run.gateOnly === undefined || state.run.gateOnly === true && state.owner.engine === "v2"
        && state.run.phase === "reserved" && state.run.intent === undefined) &&
      (state.run.intent === undefined
        ? state.owner.engine === "v1" || state.run.phase === "reserved"
        : validLaunchIntent(state.run.intent) && state.run.intent.repositoryId === repositoryId
          && state.run.intent.engine === state.owner.engine && state.run.intent.ownerEpoch === state.owner.epoch
          && state.run.intent.gateRunId === state.run.id))) &&
    (state.handoff === null || (state.paused && nonempty(state.handoff?.id) &&
      (state.handoff.witness === null || nonempty(state.handoff.witness))));
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export class OwnershipGate {
  private readonly ledger: OwnershipLedger;
  private readonly checks: OwnershipChecks;

  constructor(ledger: OwnershipLedger, checks: OwnershipChecks) {
    this.ledger = ledger;
    this.checks = checks;
  }

  status(repo: string): Result<Ownership> {
    return this.update(repo, state => allow(state));
  }

  pause(repo: string, owner: Owner): Result<undefined> {
    return this.update(repo, (state, write) => {
      if (!sameOwner(state.owner, owner)) return deny("stale_owner");
      if (!state.paused) write({ ...state, paused: true });
      return allow(undefined);
    });
  }

  resume(repo: string, owner: Owner): Result<undefined> {
    return this.update(repo, (state, write) => {
      if (!sameOwner(state.owner, owner)) return deny("stale_owner");
      if (state.reviewRequired) return deny("manual_reconciliation");
      if (state.handoff) return deny("handoff_pending");
      if (state.run) return deny("busy");
      const blocked = this.verify(this.checks.observe(repo, state), [opposite(owner.engine)]);
      if (blocked) return blocked;
      if (state.paused) write({ ...state, paused: false });
      return allow(undefined);
    });
  }

  /** v2 reservations are protected by default. Gate-only reservations can never be bound to a Domain Attempt. */
  reserve(repo: string, owner: Owner, options?: { gateOnly: true }): Result<string> {
    return this.admit(repo, owner, (state, write) => {
      if (state.run) return deny("busy");
      const blocked = this.verify(this.checks.observe(repo, state), [opposite(owner.engine)]);
      if (blocked) return blocked;
      const id = randomUUID();
      write({ ...state, run: { id, phase: "reserved", ...(owner.engine === "v2" && options?.gateOnly ? { gateOnly: true } : {}) } });
      return allow(id);
    });
  }

  releaseForLaunch(repo: string, owner: Owner, runId: string): Result<undefined> {
    return this.admit(repo, owner, (state, write) => {
      if (state.run?.id !== runId || state.run.phase !== "reserved") return deny("stale_run");
      if (owner.engine !== "v1") return deny("launch_binding");
      const blocked = this.verify(this.checks.observe(repo, state), [opposite(owner.engine)]);
      if (blocked) return blocked;
      write({ ...state, run: { id: runId, phase: "released" } });
      return allow(undefined);
    });
  }

  bindV2Launch(intent: LaunchIntent): Result<undefined> {
    const owner = { engine: intent.engine, epoch: intent.ownerEpoch };
    return this.admit(intent.repositoryId, owner, (state, write) => {
      if (!validLaunchIntent(intent)) return deny("launch_binding");
      if (state.run?.id !== intent.gateRunId || state.run.phase !== "reserved") return deny("stale_run");
      if (state.run.gateOnly) return deny("launch_binding");
      if (this.checks.observe(intent.repositoryId, state).settledRunId === intent.gateRunId) return deny("unreconciled");
      if (state.run.intent) {
        return sameLaunchIntent(state.run.intent, intent) ? allow(undefined) : deny("launch_binding");
      }
      write({ ...state, run: { ...state.run, intent } });
      return allow(undefined);
    });
  }

  /** Read the committed Domain revision under the shared admission lane before spending the Gate permit. */
  async releaseV2ForLaunch(
    intent: LaunchIntent, store: ExecutionStore, revision: number, dispatchFacts: () => DispatchFacts, input: StartInput,
  ): Promise<Result<Execution>> {
    const owner = { engine: intent.engine, epoch: intent.ownerEpoch };
    const payload = snapshotStartInput(input);
    if (!payload) return deny("domain_denied");
    intent = structuredClone(intent);
    const [snapshot, blockedByHistory] = await Promise.all([store.read(intent.taskId), store.launchBlocked(intent)])
      .catch(() => [null, true] as const);
    if (!snapshot || snapshot.revision !== revision || blockedByHistory) return deny("domain_denied");
    const { execution } = snapshot;
    return this.admit(intent.repositoryId, owner, (state, write) => {
      if (state.run?.id !== intent.gateRunId || state.run.phase !== "reserved") return deny("stale_run");
      if (!state.run.intent || !execution.launchIntent || !sameLaunchIntent(state.run.intent, intent)
        || !sameLaunchIntent(execution.launchIntent, intent) || !matchesExecution(intent, execution)) {
        return deny("launch_binding");
      }
      try {
        const facts = dispatchFacts();
        assertStartInput(execution.attempt.spec, payload, facts);
        authorizeAgentStart(execution, facts);
      } catch {
        return deny("domain_denied");
      }
      const evidence = this.checks.observe(intent.repositoryId, state);
      if (evidence.settledRunId === intent.gateRunId) return deny("unreconciled");
      const blocked = this.verify(evidence, ["v1"]);
      if (blocked) return blocked;
      write({ ...state, run: { ...state.run, phase: "released" } }, undefined, undefined, revision);
      return allow(execution);
    });
  }

  settle(repo: string, runId: string): Result<undefined> {
    return this.update(repo, (state, write) => {
      const { run } = state;
      if (!run || run.id !== runId) return deny("stale_run");
      if (run.intent || state.owner.engine === "v2" && !run.gateOnly) return deny("launch_binding");
      const denied = this.settlementBlock(repo, state, runId);
      if (denied) return denied;
      write({ ...state, run: null });
      return allow(undefined);
    });
  }

  launchState(intent: LaunchIntent): Result<{ run: Run | null; owner: Owner; cleared: ClearedRun | null }> {
    return this.update(intent.repositoryId, (state, _write, readCleared) => {
      const cleared = readCleared(intent.gateRunId);
      if (cleared && !this.matchesCleared(state, cleared, intent)) {
        return deny("launch_binding");
      }
      return allow({ run: state.run, owner: state.owner, cleared });
    });
  }

  verifyUnboundCancellation(intent: LaunchIntent): Result<undefined> {
    return this.update(intent.repositoryId, state => {
      if (!this.matchesRun(state, intent) || state.run.intent || state.run.phase !== "reserved") {
        return deny("launch_binding");
      }
      return this.settlementBlock(intent.repositoryId, state, intent.gateRunId,
        (repo, current) => this.checks.observe(repo, current, intent)) ?? allow(undefined);
    });
  }

  /** Keep the read, Gate clear and Domain confirmation inside the evidence writers' admission lane. */
  async settleV2(intent: LaunchIntent, options: {
    store: ExecutionStore;
    inbox?: LaunchDependencies["inbox"];
    withAdmission: RepositoryAdmission;
    matchesRepository: (record: AttemptRelease) => boolean;
    audit: AuditEvent;
  }): Promise<Result<undefined>> {
    intent = structuredClone(intent);
    if (!validLaunchIntent(intent)) return deny("launch_binding");
    return options.withAdmission(intent.repositoryId, async () => {
      const record = await options.store.readAttempt(intent).catch(() => null);
      if (!record || !options.matchesRepository(record)) return deny("domain_denied");
      let result: Result<undefined>;
      try {
        result = this.checks.withV2Settlement
          ? this.checks.withV2Settlement(record, { store: options.store, inbox: options.inbox },
            observe => this.clearV2(intent, record, observe))
          : this.clearV2(intent, record);
      } catch {
        return deny("unavailable");
      }
      if (result.ok && record.gateRelease === "pending") {
        await options.store.commitReleasedAttempt(record.revision, record.execution, "confirmed", options.audit);
      }
      return result;
    });
  }

  private clearV2(
    intent: LaunchIntent, record: AttemptRelease, observe?: OwnershipChecks["observe"],
  ): Result<undefined> {
    return this.update(intent.repositoryId, (state, write, readCleared) => {
      const { execution } = record;
      const { exitEvidence } = execution;
      if (!sameLaunchIntent(record.intent, intent) || !matchesExecution(intent, execution)
        || !execution.launchIntent || !sameLaunchIntent(execution.launchIntent, intent)
        || execution.reservation.status !== "released" || execution.evidenceConflict
        || !exitEvidence?.launchIntent || !sameLaunchIntent(exitEvidence.launchIntent, intent)) {
        return deny("launch_binding");
      }
      const cleared = readCleared(intent.gateRunId);
      if (cleared) {
        if (!this.matchesCleared(state, cleared, intent)) return deny("launch_binding");
        return record.gateRelease === "confirmed" && state.run ? deny("stale_run") : allow(undefined);
      }
      if (record.gateRelease === "confirmed" || !this.matchesRun(state, intent)) return deny("stale_run");
      const launchPermitted = state.run.phase === "released";
      if (!launchPermitted && exitEvidence.kind !== "never_started_confirmed") return deny("launch_binding");
      const denied = this.settlementBlock(intent.repositoryId, state, intent.gateRunId, observe);
      if (denied) return denied;
      write({ ...state, run: null }, undefined, { intent, launchPermitted });
      return allow(undefined);
    });
  }

  /** Holds all new admissions and handoffs, including after ownership has changed. */
  requireManualReview(intent: LaunchIntent, audit: AuditEvent): Result<undefined> {
    return this.update(intent.repositoryId, (state, write, readCleared) => {
      const cleared = readCleared(intent.gateRunId);
      if (!cleared || !this.matchesCleared(state, cleared, intent)) return deny("launch_binding");
      if (!state.reviewRequired) write({ ...state, paused: true, reviewRequired: { intent, audit } });
      return allow(undefined);
    });
  }

  private matchesCleared(state: Ownership, cleared: ClearedRun, intent: LaunchIntent): boolean {
    return typeof cleared.launchPermitted === "boolean" && !!cleared.intent && validLaunchIntent(cleared.intent)
      && sameLaunchIntent(cleared.intent, intent) && state.run?.id !== intent.gateRunId;
  }

  private matchesRun(state: Ownership, intent: LaunchIntent): state is Ownership & { run: Run } {
    return validLaunchIntent(intent) && sameOwner(state.owner, { engine: intent.engine, epoch: intent.ownerEpoch })
      && state.run?.id === intent.gateRunId && !state.run.gateOnly
      && (!state.run.intent || sameLaunchIntent(state.run.intent, intent));
  }

  private settlementBlock(
    repo: string, state: Ownership, runId: string, observe?: OwnershipChecks["observe"],
  ): Result<never> | undefined {
    const evidence = observe ? observe(repo, state) : this.checks.observe(repo, state);
    return this.verify(evidence, [opposite(state.owner.engine)])
      ?? (evidence.settledRunId === runId ? undefined : deny("unreconciled"));
  }

  beginHandoff(repo: string, owner: Owner): Result<string> {
    return this.update(repo, (state, write) => {
      if (!sameOwner(state.owner, owner)) return deny("stale_owner");
      if (!state.paused) return deny("not_paused");
      if (state.handoff) return deny("handoff_pending");
      const id = randomUUID();
      write({ ...state, handoff: { id, witness: null } });
      return allow(id);
    });
  }

  reconcile(repo: string, handoffId: string): Result<Transfer> {
    return this.update(repo, (state, write) => {
      const proposal = this.proposal(repo, state, handoffId);
      if (!proposal.ok) return proposal;
      write({ ...state, handoff: { id: handoffId, witness: proposal.value.witness } });
      return proposal;
    });
  }

  commitHandoff(repo: string, handoffId: string, approvalId: string): Result<Owner> {
    return this.update(repo, (state, write) => {
      const proposal = this.proposal(repo, state, handoffId);
      if (!proposal.ok) return proposal;
      const transfer = proposal.value;
      if (state.handoff?.witness !== transfer.witness) return deny("unreconciled");
      const actor = approvalId && this.checks.approvedActor(approvalId, transfer);
      if (!actor) return deny("approval_required");
      const newOwner = { engine: transfer.to, epoch: randomUUID() };
      write(
        { owner: newOwner, paused: true, run: null, handoff: null },
        { transfer, approvalId, actor, newOwner },
      );
      return allow(newOwner);
    });
  }

  private proposal(repo: string, state: Ownership, handoffId: string): Result<Transfer> {
    if (state.handoff?.id !== handoffId) return deny("stale_handoff");
    if (!state.paused) return deny("not_paused");
    if (state.reviewRequired) return deny("manual_reconciliation");
    const evidence = this.checks.observe(repo, state);
    const blocked = this.verify(evidence, ["v1", "v2"]);
    if (blocked) return blocked;
    if (state.run) return deny("busy");
    if (!evidence.handoffWitness) return deny("unreconciled");
    return allow({
      category: "execution-ownership-transfer",
      repositoryId: repo,
      handoffId,
      from: state.owner,
      to: opposite(state.owner.engine),
      witness: evidence.handoffWitness,
    });
  }

  private verify(evidence: Evidence, requiredFences: readonly Engine[]): Result<never> | undefined {
    const processes = evidence.processes;
    if (processes === "unknown") return deny("unreconciled");
    if (processes.some(process => process.supervisor === "absent")) return deny("orphan");
    if (processes.some(process => process.supervisor !== "verified")) return deny("unreconciled");
    if (processes.length) return deny("running");
    if (evidence.externalState !== "reconciled") {
      return deny("unreconciled");
    }
    if (!requiredFences.every(engine => evidence.fenced.includes(engine))) return deny("unfenced");
  }

  private admit<T>(repo: string, owner: Owner, action: (state: Ownership, write: WriteOwnership) => Result<T>): Result<T> {
    return this.update(repo, (state, write) => {
      if (!sameOwner(state.owner, owner)) return deny("stale_owner");
      if (state.reviewRequired) return deny("manual_reconciliation");
      if (state.paused || state.handoff) return deny("paused");
      return action(state, write);
    });
  }

  private update<T>(repo: string, action: Change<T>): Result<T> {
    // Use the stable GitHub repository ID supplied by a trusted registry.
    if (!/^[1-9][0-9]*$/.test(repo)) return deny("unknown_ownership");
    try {
      return this.ledger.transaction(repo, entry => {
        const state = entry.read();
        if (!validOwnership(state, repo)) return deny("unknown_ownership");
        return action(state, (...args) => entry.write(...args), runId => entry.readCleared(runId));
      });
    } catch {
      return deny("unavailable");
    }
  }
}

type WriteOwnership = (next: Ownership, receipt?: TransferReceipt, cleared?: ClearedRun, launchRevision?: number) => void;
type Change<T> = (
  state: Ownership,
  write: WriteOwnership,
  readCleared: (runId: string) => ClearedRun | null,
) => Result<T>;
