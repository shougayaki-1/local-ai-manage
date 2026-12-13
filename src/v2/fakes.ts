import { isDeepStrictEqual } from 'node:util';
import { isTimestamp, sameRoute, sameWorktree } from './authority.ts';
import { assertExecutionUpdate } from './execution-store-invariants.ts';
import { matchesExecution, sameLaunchIntent } from './launch-intent.ts';
import type { LaunchIntent } from './launch-intent.ts';
import { advanceTask, projectReservation, replayExecution, requeueTask, resumeSource } from './lifecycle.ts';
import type { AgentEvent, Completion, Execution, TaskCommand } from './lifecycle.ts';
import type { AccountIdentity, Capability, Checkpoint, EpochMs, Id, QuotaObservation, Revision, Verification } from './model.ts';
import type { AgentAdapter, AgentRun, AttemptRelease, AuditEvent, Clock, ExecutionSnapshot, ExecutionStore, Verifier } from './ports.ts';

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

type StoredAttempt = Omit<AttemptRelease, 'intent'> & { readonly intent?: LaunchIntent };

export class FakeExecutionStore implements ExecutionStore {
  private readonly snapshots = new Map<Id<'task'>, ExecutionSnapshot>();
  private readonly attempts = new Map<Id<'attempt'>, StoredAttempt>();
  private readonly reservationOwners = new Map<Id<'reservation'>, Id<'attempt'>>();
  private readonly audit: AuditEvent[] = [];
  beforeCommit?: () => Promise<void>;
  afterCommit?: () => Promise<void>;
  beforeAttemptCommit?: () => Promise<void>;
  afterAttemptCommit?: () => Promise<void>;

  constructor(initial: readonly ExecutionSnapshot[] = []) {
    for (const snapshot of structuredClone(initial)) {
      const { taskCommands = [] } = snapshot;
      const execution = taskCommands.length ? replayExecution(snapshot.execution) : snapshot.execution;
      const task = taskCommands.reduce((task, command) => advanceTask({ ...execution, task }, command), execution.task);
      if (!isDeepStrictEqual({ ...execution, task }, snapshot.execution)) {
        throw new Error('task_projection');
      }
      if (this.snapshots.has(execution.task.id) || this.attempts.has(execution.attempt.id)) throw new Error('attempt_reuse');
      this.assertWrite(execution);
      this.saveAttempt(execution, 'pending');
      this.snapshots.set(execution.task.id, snapshot);
    }
  }

  async read(taskId: Id<'task'>): Promise<ExecutionSnapshot | null> {
    return structuredClone(this.snapshots.get(taskId) ?? null);
  }

  async readAttempt(intent: LaunchIntent): Promise<AttemptRelease | null> {
    const record = this.attempts.get(intent.attemptId);
    return record?.intent && sameLaunchIntent(record.intent, intent)
      ? structuredClone({ ...record, intent: record.intent }) : null;
  }

  async launchBlocked(intent: LaunchIntent): Promise<boolean> {
    return [...this.attempts.values()].some(record => record.intent?.repositoryId === intent.repositoryId
      && (record.execution.evidenceConflict || record.gateRelease === 'pending'
        && (record.execution.reservation.status === 'released' || !sameLaunchIntent(record.intent, intent))));
  }

  get events(): readonly AuditEvent[] {
    return structuredClone(this.audit);
  }

  async registerLaunchIntent(intent: LaunchIntent, expectedTaskRevision: Revision, audit: AuditEvent): Promise<void> {
    const binding = structuredClone(intent);
    const event = structuredClone(audit);
    await this.beforeAttemptCommit?.();
    const snapshot = this.snapshots.get(binding.taskId);
    if (!snapshot || snapshot.revision !== expectedTaskRevision) throw new Error('revision_conflict');
    const prior = this.attempts.get(binding.attemptId);
    const execution = { ...snapshot.execution, launchIntent: binding };
    if (!prior || !matchesExecution(binding, snapshot.execution)) throw new Error('launch_binding');
    if (prior.intent) {
      if (!sameLaunchIntent(prior.intent, binding)) throw new Error('launch_binding');
      return;
    }
    if (execution.reservation.status !== 'reserved') throw new Error('launch_binding');
    this.assertWrite(execution, prior.execution);
    this.saveAttempt(execution, 'pending', event);
    this.audit.push(event);
    await this.afterAttemptCommit?.();
  }

  async commit(expectedRevision: Revision, value: ExecutionSnapshot, audit: AuditEvent): Promise<void> {
    const proposed = structuredClone(value);
    const event = structuredClone(audit);
    await this.beforeCommit?.();
    if (proposed.taskCommands) throw new Error('task_projection');
    const { execution } = proposed;
    const taskId = execution.task.id;
    const previous = this.snapshots.get(taskId);
    const current = previous?.revision ?? 0;
    if (current !== expectedRevision || proposed.revision !== current + 1) throw new Error('revision_conflict');

    const prior = this.attempts.get(execution.attempt.id);
    const previousId = previous?.execution.attempt.id;
    if (prior && previousId !== execution.attempt.id) throw new Error('attempt_reuse');
    if (previousId && previousId !== execution.attempt.id
      && previous.execution.reservation.status !== 'released') throw new Error('attempt_reserved');

    if (!prior) {
      if (execution.reservation.status !== 'reserved') throw new Error('attempt_transition');
      if (previous) {
        const task = previous.execution.task;
        const source = task.status === 'quota_wait' ? requeueTask(task, 'quota_recovered')
          : task.status === 'failed' || task.status === 'blocked' ? requeueTask(task, 'human_recovery') : task;
        // Reproduce the reservation from the persisted Task. Live controls are rechecked on admission.
        const reserved = projectReservation(source, execution.attempt, execution.reservation, execution.repairVerification);
        if (!isDeepStrictEqual(reserved, execution)) throw new Error('reservation_binding');
      }
    }
    const intent = execution.launchIntent ?? prior?.intent;
    if (prior?.intent && !execution.launchIntent
      && (previous?.execution.launchIntent || execution.reservation.status !== 'reserved')) throw new Error('launch_binding');
    const bound = intent ? { ...execution, launchIntent: intent } : execution;
    if (prior?.execution.reservation.status === 'released') {
      // Only an exact replay can reuse the current released Attempt. Late evidence belongs to history CAS.
      if (!previous || !isDeepStrictEqual(execution, previous.execution)) {
        throw new Error('attempt_released');
      }
      return;
    }
    this.assertWrite(bound, prior?.execution);
    if (previous && isDeepStrictEqual(execution, previous.execution)) return;
    this.saveAttempt(bound, 'pending', event);
    this.snapshots.set(taskId, proposed);
    this.audit.push(event);
    await this.afterCommit?.();
  }

  async commitTask(
    taskId: Id<'task'>, expectedRevision: Revision, command: TaskCommand, audit: AuditEvent,
  ): Promise<void> {
    const decision = structuredClone(command);
    const event = structuredClone(audit);
    await this.beforeCommit?.();
    const current = this.snapshots.get(taskId);
    if (!current || current.revision !== expectedRevision) throw new Error('revision_conflict');
    const { execution } = current;
    const prior = this.attempts.get(execution.attempt.id);
    if (!prior || prior.execution.reservation.status !== 'released' || prior.execution.evidenceConflict) {
      throw new Error('task_not_settled');
    }
    const task = advanceTask(execution, decision);
    if (task === execution.task) return;
    this.snapshots.set(taskId, { revision: current.revision + 1, execution: { ...execution, task },
      taskCommands: [...current.taskCommands ?? [], decision] });
    this.audit.push(event);
    await this.afterCommit?.();
  }

  async commitReleasedAttempt(
    expectedRevision: Revision, execution: Execution, gateRelease: AttemptRelease['gateRelease'], audit: AuditEvent,
  ): Promise<void> {
    const next = structuredClone(execution);
    const event = structuredClone(audit);
    await this.beforeAttemptCommit?.();
    const intent = next.launchIntent;
    const prior = this.attempts.get(next.attempt.id);
    if (!prior || prior.revision !== expectedRevision) throw new Error('revision_conflict');
    if (!intent || !prior.intent) throw new Error('launch_binding');
    this.assertWrite(next, prior.execution);
    if (prior.execution.reservation.status !== 'released' || next.reservation.status !== 'released'
      || (gateRelease !== 'pending' && gateRelease !== 'confirmed')
      || (prior.gateRelease === 'confirmed' && gateRelease !== 'confirmed')
      || !isDeepStrictEqual(next.task, prior.execution.task)
      || !isDeepStrictEqual(next.reservation, prior.execution.reservation)
      || !isDeepStrictEqual(next.attempt, { ...prior.execution.attempt, revision: next.attempt.revision })
      || (prior.gateRelease === 'pending' && gateRelease === 'confirmed'
        && (next.evidenceConflict || !isDeepStrictEqual(next, prior.execution)))) {
      throw new Error('attempt_release_transition');
    }
    if (prior.gateRelease === gateRelease && isDeepStrictEqual(prior.execution, next)) return;
    this.saveAttempt(next, gateRelease, event);
    this.audit.push(event);
    await this.afterAttemptCommit?.();
  }

  private assertWrite(execution: Execution, previous?: Execution): void {
    assertExecutionUpdate(execution, previous);
    const { launchIntent, attempt, reservation } = execution;
    const session = resumeSource(execution) ?? execution.events?.find(e => e.kind === 'session')?.session;
    if (session) {
      for (const { execution: other } of this.attempts.values()) {
        const known = resumeSource(other) ?? other.events?.find(e => e.kind === 'session')?.session;
        if (known?.id === session.id && (known.taskId !== session.taskId || known.createdBy !== session.createdBy
          || known.nativeId !== session.nativeId || known.namespace !== session.namespace
          || !sameRoute(known.route, session.route) || !sameWorktree(known.worktree, session.worktree))) {
          throw new Error('session_binding');
        }
      }
    }
    const owner = this.reservationOwners.get(reservation.id);
    if (owner && owner !== attempt.id) throw new Error('reservation_reuse');
    if (launchIntent && [...this.attempts.values()].some(record => record.intent?.repositoryId === launchIntent.repositoryId
      && record.intent.gateRunId === launchIntent.gateRunId && record.intent.attemptId !== attempt.id)) {
      throw new Error('launch_binding');
    }
  }

  private saveAttempt(execution: Execution, gateRelease: AttemptRelease['gateRelease'], event?: AuditEvent): void {
    const prior = this.attempts.get(execution.attempt.id);
    const revision = event ? (prior?.revision ?? 0) + 1 : 0;
    this.attempts.set(execution.attempt.id, {
      intent: execution.launchIntent, execution, gateRelease, revision,
      audit: event ? [...prior?.audit ?? [], { revision, event }] : [],
    });
    this.reservationOwners.set(execution.reservation.id, execution.attempt.id);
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
