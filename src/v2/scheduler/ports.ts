import type { AccountManager } from '../account-manager/index.ts';
import type { DispatchFacts } from '../authority.ts';
import type { OwnershipChecks } from '../execution-ownership/gate.ts';
import type { LaunchIntent } from '../launch-intent.ts';
import type { Id, RunSpec, Task } from '../model.ts';
import type { Clock, StartInput } from '../ports.ts';
import type { ProjectRegistry } from '../project-registry/index.ts';
import type { QuotaPolicy } from '../quota-manager/index.ts';
import type { RecoveryBinding, RecoveryFeed, RecoveryObservation } from '../session-recovery/index.ts';
import type { ProcessHost, Reconciler } from '../supervisor/ports.ts';

export type Policy = Readonly<{
  machineId: Id<'machine'>;
  slots: number;
  providers: readonly { id: Id<'provider'>; slots: number }[];
  repositories: readonly { id: string; projectId: Id<'project'>; ownerEpoch: string }[];
  quota: QuotaPolicy | null;
}>;

export type Runtime = Pick<DispatchFacts,
  'agent' | 'provider' | 'ownerEpoch' | 'workerId' | 'machineId' | 'approvals' | 'capabilities'> & Readonly<{
    observedAt: number;
    validUntil: number;
    local?: Extract<DispatchFacts['backend'], { kind: 'local' }>;
  }>;

export type RecoveryDecision = Omit<RecoveryObservation, 'facts'>;

export type Services = Readonly<{
  projects: Pick<ProjectRegistry, 'launch' | 'routeFor' | 'repositoryIdFor'>;
  accounts: Pick<AccountManager, 'forDispatch'>;
  checks: OwnershipChecks;
  host: ProcessHost;
  external: Reconciler;
  clock: Clock;
  /** Trusted, synchronous, revocation-aware snapshots. No discovery or I/O. */
  runtime(spec: RunSpec): Runtime | null;
  recovery?(binding: RecoveryBinding): RecoveryDecision | null;
  /** Optional refresh. Runs only outside admission; never grants authority itself. */
  preflight?(spec: RunSpec): Promise<void>;
  feed?: RecoveryFeed;
}>;

// Explicitly queued controller proposals only. No Issue body, label or Agent
// may supply runtime authority, a continuation grant, or a launch receipt.
export type Ticket = Readonly<{
  priority: number;
  spec: RunSpec;
  input: StartInput;
}> & (
  | { task: Task; previous?: never }
  | { previous: LaunchIntent; task?: never; sessionOrigin?: LaunchIntent; checkpointOrigin?: LaunchIntent }
);

export type Hold = Readonly<{ kind: 'hold'; reason: string; retryAt?: number | null; intent?: LaunchIntent }>;
export type Recovered = Hold | { kind: 'settled'; intent: LaunchIntent };
export type Dispatch = Hold | Readonly<{
  kind: 'committed';
  intent: LaunchIntent;
  /** Acknowledgement / event delivery are not part of admission. */
  done: Promise<Recovered>;
}>;
export type Control = 'pause' | 'disable' | 'resume' | 'enable';
