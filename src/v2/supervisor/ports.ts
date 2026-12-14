import type { LaunchIntent } from '../launch-intent.ts';
import type { AgentEvent, Execution } from '../lifecycle.ts';
import type { Checkpoint, ExitReceipt, LaunchReceipt, RunRoute, RunSpec } from '../model.ts';
import type { AgentRun, StartInput } from '../ports.ts';

export type Report = LaunchReceipt | ExitReceipt | AgentEvent;
export type Delivery = Readonly<{
  id: string;
  report: Report;
  observedAt: number;
  checkpoint?: Checkpoint;
}>;

export type ProcessKey = Readonly<{
  boot: string;
  supervisor: string;
  nonce: string;
}>;

export type ProcessIdentity = ProcessKey & Readonly<{ pid: number; group: number }>;
export type Death = Readonly<{ code: number | null; signal: string | null }>;
export type Decision =
  | { kind: 'revoked' }
  | { kind: 'spent'; key: ProcessKey; process?: ProcessIdentity; death?: Death; stopRequested?: true };

export type RecordState = Readonly<{
  intent: LaunchIntent;
  decision?: Readonly<Decision>;
  terminal?: ExitReceipt;
}>;

/** Synchronous, short, durable transactions. No external calls or deferred spawn in a transaction.
 * Unique repo/run and Attempt. Reject binding changes, corrupt records and stale decisions.
 * Keep acknowledged reports for audit. See docs/v2/worker-supervisor.md.
 */
export interface SupervisorJournal {
  transaction<T>(intent: LaunchIntent, action: (entry: {
    current: RecordState;
    save(record: RecordState): void;
    append(item: Delivery): void;
    acknowledge(id: string): void;
  }) => T): T;
  read(intent: LaunchIntent): RecordState | null;
  byRun(repositoryId: string, run: string): RecordState | null;
  history(intent: LaunchIntent): readonly Delivery[];
  pending(intent: LaunchIntent): readonly Delivery[];
  unresolved(repositoryId: string): readonly LaunchIntent[];
}

export type Inventory = Readonly<{
  status: 'live' | 'orphan' | 'empty' | 'reused' | 'unknown';
  members: readonly number[];
}>;

export interface WorkerHandle {
  readonly identity: ProcessIdentity;
  /** Open the private bootstrap pipe only after process identity commits. */
  activate(): void;
  abandon(): void;
  readonly exited: Promise<Death>;
  readonly acknowledged: Promise<{ effectiveRoute: RunRoute; run: AgentRun }>;
}

/** From the controller's still-live, durably claimed launch. Never sourced
 * from an Agent, a browser, or a recovery/reopened state. */
export type LaunchContext = Readonly<{ execution: Execution; assertCurrent(): void }>;

export interface ProcessHost {
  readonly boot: string;
  /** Require a current, durably claimed execution from the protected Scheduler wrapper. */
  readonly requiresBoundContext?: true;
  /** Invoke spawn synchronously. Acknowledgement, Agent protocol and inventory run outside admission. */
  spawn(key: ProcessKey, spec: RunSpec, intent: LaunchIntent, input: StartInput, context?: LaunchContext): WorkerHandle;
  inspect(key: ProcessKey, identity?: ProcessIdentity): Promise<Inventory>;
  requestStop(identity: ProcessIdentity): void;
}

/** Independent verification of external effects, escaped descendants and the sealed process tree.
 * bootstrap_fenced_no_effects requires a complete journal, an irrevocably fenced launcher,
 * proof no bootstrap can activate, no surviving descendants and no external effects.
 * For a lost wait status an independent positive termination witness is mandatory. */
export interface Reconciler {
  verify(record: RecordState): Promise<'unknown' | 'bootstrap_fenced_no_effects' | 'no_effects' | 'terminated_and_reconciled'>;
}
