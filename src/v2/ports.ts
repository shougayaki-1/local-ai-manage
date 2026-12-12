import type { LaunchIntent } from './launch-intent.ts';
import type { AgentEvent, Completion, Execution, TaskCommand } from './lifecycle.ts';
import type {
  AccountIdentity, Capability, Checkpoint, EpochMs, ExecutionOwner, Id, QuotaObservation, Revision, RunRoute, RunSpec, Verification,
} from './model.ts';

export interface Clock {
  now(): EpochMs;
}

export type AuditEvent = Readonly<{
  requestId: Id<'request'>;
  actorId: string;
  reason: string;
  eventAt: EpochMs;
  observedAt: EpochMs;
}>;

export type ExecutionSnapshot = Readonly<{
  /** Decisions since release. Kept out of the immutable Attempt history. */
  taskCommands?: readonly TaskCommand[];
  revision: Revision;
  execution: Execution;
}>;

export type AttemptRelease = Readonly<{
  intent: LaunchIntent;
  revision: Revision;
  /** The retained execution contains the Attempt, Domain reservation state and its evidence. */
  execution: Execution;
  gateRelease: 'pending' | 'confirmed';
  audit: readonly Readonly<{ revision: Revision; event: AuditEvent }>[];
}>;

/**
 * Allocate each Attempt and Reservation ID once, at their first save. The IDs, Task ownership and
 * Attempt/Reservation relationship remain immutable, including after release and snapshot rollover.
 * Check the same rules on import. Enforce uniqueness and CAS in the transaction that writes the
 * snapshot, history and audit. A rejected write leaves all three unchanged.
 *
 * Evidence is append-only: retain first receipts, completion, and the exact order and content of
 * existing events and reports. Record contradictions without discarding older evidence. Neither
 * evidenceConflict nor Gate confirmation can regress. Exact replays are no-ops after rereading
 * committed state, while a stale revision cannot commit a new change.
 */
export interface ExecutionStore {
  read(taskId: Id<'task'>): Promise<ExecutionSnapshot | null>;
  /** CAS the current snapshot, matching Attempt record, and audit together, including Domain release. */
  commit(expectedRevision: Revision, value: ExecutionSnapshot, audit: AuditEvent): Promise<void>;
  /** Persist a Task decision after release, with no authority to mutate Attempt evidence. */
  commitTask(taskId: Id<'task'>, expectedRevision: Revision, command: TaskCommand, audit: AuditEvent): Promise<void>;
  /** CAS the current snapshot's revision and journal its exact intent before Gate bind. Idempotent. */
  registerLaunchIntent(intent: LaunchIntent, expectedTaskRevision: Revision, audit: AuditEvent): Promise<void>;
  readAttempt(intent: LaunchIntent): Promise<AttemptRelease | null>;
  /** CAS late evidence or Gate confirmation against the released Attempt alone. */
  commitReleasedAttempt(
    expectedRevision: Revision, execution: Execution, gateRelease: AttemptRelease['gateRelease'], audit: AuditEvent,
  ): Promise<void>;
  /** Repository-wide unresolved evidence and other Attempts with unconfirmed Gate release block start. */
  launchBlocked(intent: LaunchIntent): Promise<boolean>;
}

export type StartInput =
  | Readonly<{ kind: 'fresh'; prompt: string }>
  | Readonly<{ kind: 'native_resume'; nativeId: string; prompt: string }>
  | Readonly<{ kind: 'handoff'; checkpoint: Checkpoint; prompt: string }>;

export interface AgentRun {
  /** Consume in sequence. Producers must respect backpressure and preserve control events. */
  readonly events: AsyncIterable<Exclude<AgentEvent, Completion>>;
  /** Resolved independently of progress. EOF alone supplies no terminal evidence. */
  readonly completion: Promise<Completion | null>;
}

export interface AgentAdapter {
  discover(route: RunRoute): Promise<readonly Capability[]>;
  observeIdentity(route: RunRoute): Promise<AccountIdentity>;
  observeQuota(route: RunRoute): Promise<readonly QuotaObservation[]>;
  /** Supervisor invokes after durable authorization. Receives scoped references with no publish or storage methods. */
  start(spec: RunSpec, owner: ExecutionOwner, input: StartInput): Promise<AgentRun>;
  steer?(owner: ExecutionOwner, expectedTurnId: string, input: string): Promise<void>;
  /** Acknowledges the request. Independent supervisor evidence establishes termination. */
  cancel?(owner: ExecutionOwner): Promise<void>;
}

export interface Verifier {
  verify(checkpoint: Checkpoint): Promise<Verification>;
}
