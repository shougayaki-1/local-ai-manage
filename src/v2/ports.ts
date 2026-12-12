import type { AgentEvent, Completion, Execution } from './lifecycle.ts';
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
  revision: Revision;
  execution: Execution;
}>;

/** Atomically commits the aggregate and its audit event using compare-and-swap. */
export interface ExecutionStore {
  read(taskId: Id<'task'>): Promise<ExecutionSnapshot | null>;
  commit(expectedRevision: Revision, value: ExecutionSnapshot, audit: AuditEvent): Promise<void>;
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
