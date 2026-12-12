import { isTimestamp } from './authority.ts';
import type { AgentEvent, Completion } from './lifecycle.ts';
import type { AccountIdentity, Capability, Checkpoint, EpochMs, Id, QuotaObservation, Revision, Verification } from './model.ts';
import type { AgentAdapter, AgentRun, AuditEvent, Clock, ExecutionSnapshot, ExecutionStore, Verifier } from './ports.ts';

export class FakeClock implements Clock {
  private time: EpochMs;

  constructor(initialTime = 0) {
    if (!isTimestamp(initialTime)) throw new Error('invalid_clock');
    this.time = initialTime;
  }

  now(): EpochMs {
    return this.time;
  }

  advance(ms: number): void {
    if (!isTimestamp(ms) || !isTimestamp(this.time + ms)) throw new Error('invalid_clock');
    this.time += ms;
  }
}

export function deferred<Value>() {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>(done => { resolve = done; });
  return { promise, resolve };
}

export class FakeExecutionStore implements ExecutionStore {
  private readonly snapshots = new Map<Id<'task'>, ExecutionSnapshot>();
  private readonly audit: AuditEvent[] = [];
  beforeCommit?: () => Promise<void>;
  afterCommit?: () => Promise<void>;

  constructor(initial: readonly ExecutionSnapshot[] = []) {
    for (const snapshot of initial) this.snapshots.set(snapshot.execution.task.id, structuredClone(snapshot));
  }

  async read(taskId: Id<'task'>): Promise<ExecutionSnapshot | null> {
    return structuredClone(this.snapshots.get(taskId) ?? null);
  }

  get events(): readonly AuditEvent[] {
    return structuredClone(this.audit);
  }

  async commit(expectedRevision: Revision, value: ExecutionSnapshot, audit: AuditEvent): Promise<void> {
    const proposed = structuredClone(value);
    const record = structuredClone(audit);
    await this.beforeCommit?.();
    const taskId = proposed.execution.task.id;
    const current = this.snapshots.get(taskId)?.revision ?? 0;
    if (current !== expectedRevision || proposed.revision !== current + 1) throw new Error('revision_conflict');
    this.snapshots.set(taskId, proposed);
    this.audit.push(record);
    await this.afterCommit?.();
  }
}

/** Deterministic, pull-driven run fixture. Tests signal terminal completion explicitly. */
export function fakeRun(progress: readonly Exclude<AgentEvent, Completion>[] = []) {
  const terminal = deferred<Completion | null>();
  const scripted = structuredClone(progress);
  const run: AgentRun = {
    events: {
      async *[Symbol.asyncIterator]() {
        for (const event of scripted) yield structuredClone(event);
      },
    },
    completion: terminal.promise,
  };
  return { run, complete: terminal.resolve };
}

export class FakeAgentAdapter implements AgentAdapter {
  readonly calls: Parameters<AgentAdapter['start']>[] = [];
  readonly cancellations: Parameters<NonNullable<AgentAdapter['cancel']>>[] = [];
  readonly steering: Parameters<NonNullable<AgentAdapter['steer']>>[] = [];

  constructor(
    privateRun: () => Promise<AgentRun>,
    capabilities: readonly Capability[] = [],
    quota: readonly QuotaObservation[] = [],
    identity: AccountIdentity = { status: 'unknown' },
  ) {
    this.run = privateRun;
    this.capabilities = structuredClone(capabilities);
    this.quota = structuredClone(quota);
    this.identity = structuredClone(identity);
  }

  private readonly run: () => Promise<AgentRun>;
  private readonly capabilities: readonly Capability[];
  private readonly quota: readonly QuotaObservation[];
  private readonly identity: AccountIdentity;

  async discover(): Promise<readonly Capability[]> {
    return structuredClone(this.capabilities);
  }

  async observeIdentity(): Promise<AccountIdentity> {
    return structuredClone(this.identity);
  }

  async observeQuota(): Promise<readonly QuotaObservation[]> {
    return structuredClone(this.quota);
  }

  async start(...args: Parameters<AgentAdapter['start']>): Promise<AgentRun> {
    this.calls.push(structuredClone(args));
    return this.run();
  }

  async cancel(...args: Parameters<NonNullable<AgentAdapter['cancel']>>): Promise<void> {
    this.cancellations.push(structuredClone(args));
  }

  async steer(...args: Parameters<NonNullable<AgentAdapter['steer']>>): Promise<void> {
    this.steering.push(structuredClone(args));
  }
}

export class FakeVerifier implements Verifier {
  private readonly answer: (checkpoint: Checkpoint) => Promise<Verification>;

  constructor(answer: (checkpoint: Checkpoint) => Promise<Verification>) {
    this.answer = answer;
  }

  async verify(checkpoint: Checkpoint): Promise<Verification> {
    return structuredClone(await this.answer(structuredClone(checkpoint)));
  }
}
