import { randomUUID } from "node:crypto";

export type Engine = "v1" | "v2";
export type Owner = Readonly<{ engine: Engine; epoch: string }>;

type Run = Readonly<{ id: string; phase: "reserved" | "released" }>;
type Handoff = Readonly<{ id: string; witness: string | null }>;

export type Ownership = Readonly<{
  owner: Owner;
  paused: boolean;
  run: Run | null;
  handoff: Handoff | null;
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
    write(state: Ownership, receipt?: TransferReceipt): void;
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

export interface OwnershipChecks {
  // Read current, repository-scoped evidence inside the serialized transition.
  observe(repositoryId: string, state: Ownership): Evidence;
  // Resolve a trusted human decision for the exact transfer binding.
  approvedActor(approvalId: string, transfer: Transfer): string | null;
}

type Denial =
  | "unknown_ownership" | "unavailable" | "stale_owner" | "paused" | "not_paused"
  | "busy" | "stale_run" | "handoff_pending" | "stale_handoff"
  | "orphan" | "running" | "unreconciled" | "unfenced" | "approval_required";

type Result<T> = { ok: true; value: T } | { ok: false; reason: Denial };

const allow = <T>(value: T): Result<T> => ({ ok: true, value });
const deny = (reason: Denial): Result<never> => ({ ok: false, reason });
const opposite = (engine: Engine): Engine => engine === "v1" ? "v2" : "v1";
const sameOwner = (a: Owner, b: Owner) => a.engine === b.engine && a.epoch === b.epoch;

function valid(state: Ownership | null): state is Ownership {
  return !!state &&
    (state.owner?.engine === "v1" || state.owner?.engine === "v2") &&
    nonempty(state.owner.epoch) &&
    typeof state.paused === "boolean" &&
    (state.run === null || (nonempty(state.run?.id) &&
      (state.run.phase === "reserved" || state.run.phase === "released"))) &&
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
      if (state.handoff) return deny("handoff_pending");
      if (state.run) return deny("busy");
      const blocked = this.verify(this.checks.observe(repo, state), [opposite(owner.engine)]);
      if (blocked) return blocked;
      if (state.paused) write({ ...state, paused: false });
      return allow(undefined);
    });
  }

  reserve(repo: string, owner: Owner): Result<string> {
    return this.admit(repo, owner, (state, write) => {
      if (state.run) return deny("busy");
      const blocked = this.verify(this.checks.observe(repo, state), [opposite(owner.engine)]);
      if (blocked) return blocked;
      const id = randomUUID();
      write({ ...state, run: { id, phase: "reserved" } });
      return allow(id);
    });
  }

  releaseForLaunch(repo: string, owner: Owner, runId: string): Result<undefined> {
    return this.admit(repo, owner, (state, write) => {
      if (state.run?.id !== runId || state.run.phase !== "reserved") return deny("stale_run");
      const blocked = this.verify(this.checks.observe(repo, state), [opposite(owner.engine)]);
      if (blocked) return blocked;
      write({ ...state, run: { id: runId, phase: "released" } });
      return allow(undefined);
    });
  }

  settle(repo: string, runId: string): Result<undefined> {
    return this.update(repo, (state, write) => {
      if (state.run?.id !== runId) return deny("stale_run");
      const evidence = this.checks.observe(repo, state);
      const blocked = this.verify(evidence, [opposite(state.owner.engine)]);
      if (blocked) return blocked;
      if (evidence.settledRunId !== runId) return deny("unreconciled");
      write({ ...state, run: null });
      return allow(undefined);
    });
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

  private admit<T>(repo: string, owner: Owner, action: Change<T>): Result<T> {
    return this.update(repo, (state, write) => {
      if (!sameOwner(state.owner, owner)) return deny("stale_owner");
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
        if (!valid(state)) return deny("unknown_ownership");
        return action(state, (next, receipt) => entry.write(next, receipt));
      });
    } catch {
      return deny("unavailable");
    }
  }
}

type Change<T> = (state: Ownership, write: (next: Ownership, receipt?: TransferReceipt) => void) => Result<T>;
