import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { startOwnedExecution } from '../execution-ownership/coordinator.ts';
import type { LaunchDependencies } from '../execution-ownership/coordinator.ts';
import type { Owner } from '../execution-ownership/gate.ts';
import { matchesExecution, sameLaunchIntent, validLaunchIntent } from '../launch-intent.ts';
import type { LaunchIntent } from '../launch-intent.ts';
import type { AgentEvent } from '../lifecycle.ts';
import type { Checkpoint, ExecutionOwner, ExitReceipt, RunSpec } from '../model.ts';
import type { AgentRun, AuditEvent, Clock, StartInput } from '../ports.ts';
import { deliver } from './delivery.ts';
import type { Delivery, ProcessHost, Reconciler, Report, SupervisorJournal } from './ports.ts';

function binding(intent: LaunchIntent) {
  const copy = structuredClone(intent);
  if (!validLaunchIntent(copy)) throw new Error('launch_binding');
  return copy;
}

function receipt(intent: LaunchIntent): ExecutionOwner & { launchIntent: LaunchIntent } {
  const { workerId, ownerEpoch, fence, attemptId, reservationId } = intent;
  return { workerId, ownerEpoch, fence, attemptId, reservationId, launchIntent: intent };
}

type Services = {
  deps: LaunchDependencies;
  journal: SupervisorJournal;
  host: ProcessHost;
  external: Reconciler;
  clock: Clock;
};

export class WorkerSupervisor {
  readonly instance = randomUUID();
  private readonly services: Services;

  constructor(services: Services) {
    this.services = services;
  }

  start(intent: LaunchIntent, input: StartInput, audit: AuditEvent) {
    const { deps, journal } = this.services;
    const guarded: LaunchDependencies = {
      ...deps,
      withAdmission: (repo, action) => deps.withAdmission(repo, async () => {
        if (journal.unresolved(repo).length) throw new Error('journal_pending');
        return action();
      }),
    };
    audit = structuredClone(audit);
    return startOwnedExecution(guarded, intent, {
      start: (spec, allowed, payload) => this.spend(spec, allowed, payload, audit),
    }, input, audit);
  }

  // No await between spending the permit and invoking spawn. Never resume a spent permit.
  private async spend(spec: RunSpec, intent: LaunchIntent, input: StartInput, audit: AuditEvent) {
    const { host, journal, deps } = this.services;
    const key = { boot: host.boot, supervisor: this.instance, nonce: randomUUID() };
    journal.transaction(intent, tx => {
      if (tx.current.decision) throw new Error('already_decided');
      tx.save({ intent, decision: { kind: 'spent', key } });
    });
    const handle = host.spawn(structuredClone(key), spec, structuredClone(intent), input);
    void handle.acknowledged.catch(() => {});
    const process = structuredClone(handle.identity);
    try {
      if (process.boot !== key.boot || process.nonce !== key.nonce || process.supervisor !== key.supervisor
        || !Number.isSafeInteger(process.pid) || process.pid < 2 || process.group !== process.pid) throw new Error('identity');
      journal.transaction(intent, tx => {
        tx.save({ intent, decision: { kind: 'spent', key, process } });
      });
      handle.activate();
    } catch (error) {
      handle.abandon();
      throw error;
    }
    void handle.exited.then(death => {
      journal.transaction(intent, tx => {
        const decision = tx.current.decision;
        if (decision?.kind !== 'spent' || !isDeepStrictEqual(decision.process, process)) throw new Error('identity');
        tx.save({ ...tx.current, decision: { ...decision, death } });
      });
    }).catch(() => { /* Missing wait status requires independent termination evidence. */ });
    const { effectiveRoute, run } = await handle.acknowledged;
    const item = this.item({ ...receipt(intent), kind: 'started', effectiveRoute });
    await deps.withAdmission(intent.repositoryId, async () => journal.transaction(intent, tx => tx.append(item)));
    await deliver(deps, journal, intent, item, audit, true);
    return run;
  }

  private item(report: Report, checkpoint?: Checkpoint): Delivery {
    return structuredClone({ id: randomUUID(), report, observedAt: this.services.clock.now(), ...(checkpoint && { checkpoint }) });
  }

  pause(repo: string, owner: Owner) {
    const { deps } = this.services;
    const expected = structuredClone(owner);
    return deps.withAdmission(repo, async () => deps.gate.pause(repo, expected));
  }

  private async active(intent: LaunchIntent) {
    const { deps } = this.services;
    const state = deps.gate.launchState(intent);
    const snapshot = await deps.store.read(intent.taskId);
    if (!state.ok || state.value.cleared || state.value.owner.engine !== intent.engine
      || state.value.owner.epoch !== intent.ownerEpoch || state.value.run?.id !== intent.gateRunId
      || state.value.run.gateOnly || state.value.run.intent && !sameLaunchIntent(state.value.run.intent, intent)
      || !snapshot || !matchesExecution(intent, snapshot.execution)
      || deps.repositoryIdFor(snapshot.execution.task.projectId) !== intent.repositoryId
      || snapshot.execution.launchIntent && !sameLaunchIntent(snapshot.execution.launchIntent, intent)) {
      throw new Error('launch_binding');
    }
    return snapshot;
  }

  async cancel(intent: LaunchIntent, audit: AuditEvent) {
    intent = binding(intent);
    audit = structuredClone(audit);
    const { deps, host, journal } = this.services;
    const target = await deps.withAdmission(intent.repositoryId, async () => {
      const snapshot = await this.active(intent);
      await deps.store.registerLaunchIntent(intent, snapshot.revision, audit);
      return journal.transaction(intent, tx => {
        const decision = tx.current.decision;
        if (tx.current.terminal || decision?.kind === 'revoked') return;
        if (!decision) {
          tx.save({ intent, decision: { kind: 'revoked' } });
          return;
        }
        if (!decision.process) throw new Error('spawn_unknown');
        tx.save({ ...tx.current, decision: { ...decision, stopRequested: true } });
        return decision.process;
      });
    });
    if (target) {
      const inventory = await host.inspect(target, target);
      if (inventory.status !== 'live' || target.supervisor !== this.instance) throw new Error('control_lost');
      host.requestStop(target);
    }
    return this.recover(intent, audit);
  }

  async heartbeat(intent: LaunchIntent) {
    intent = binding(intent);
    const { journal, host, clock } = this.services;
    const decision = journal.read(intent)?.decision;
    if (decision?.kind !== 'spent' || !decision.process) throw new Error('identity_unknown');
    const inventory = await host.inspect(decision.key, decision.process);
    return { intent, process: decision.process, inventory, pending: journal.pending(intent).length, at: clock.now() };
  }

  /** Demand-driven polling. Consumers can await telemetry storage before requesting the next sample. */
  async *watch(intent: LaunchIntent, audit: AuditEvent, intervalMs: number, signal: AbortSignal) {
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs > 2147483647) throw new Error('interval');
    intent = binding(intent);
    while (!signal.aborted) {
      const sample = await this.heartbeat(intent);
      yield sample;
      if (sample.inventory.status !== 'live') {
        const result = await this.recover(intent, audit);
        if (result.terminal || result.status !== 'live') return;
      }
      try {
        await sleep(intervalMs, undefined, { signal });
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    }
  }

  async drain(repo: string, owner: Owner, audit: AuditEvent) {
    const paused = await this.pause(repo, owner);
    if (!paused.ok) throw new Error(paused.reason);
    return Promise.all(this.services.journal.unresolved(repo).map(intent => this.recover(intent, audit)));
  }

  /** One bounded pass. Never spawn, adopt, or clear a Gate reservation on the strength of absence. */
  async recover(intent: LaunchIntent, audit: AuditEvent) {
    intent = binding(intent);
    const { deps, host, journal, external } = this.services;
    const record = journal.read(intent);
    const decision = record?.decision;
    let status = 'unknown';
    if (record && decision && !record.terminal) {
      const revoked = decision.kind === 'revoked';
      status = revoked ? 'revoked' : (await host.inspect(decision.key, decision.process)).status;
      if (revoked || status === 'empty' && decision.process) {
        const proof = await external.verify(structuredClone(record));
        if (proof === (revoked ? 'no_effects' : 'terminated_and_reconciled')) {
          await deps.withAdmission(intent.repositoryId, async () => {
            await this.active(intent);
            journal.transaction(intent, tx => {
              if (!isDeepStrictEqual(tx.current, record)) return;
              const terminal: ExitReceipt = { ...receipt(intent), kind: revoked ? 'never_started_confirmed' : 'exit_confirmed' };
              tx.save({ ...record, terminal });
              tx.append(this.item(terminal));
            });
          });
        }
      }
    }
    const pending = await this.replay(intent, audit);
    return { status, pending, terminal: journal.read(intent)?.terminal };
  }

  /** Trusted supervisor recovery feed only. Agent transports use consume(), never this receipt path. */
  async ingest(intent: LaunchIntent, reports: readonly Report[], audit: AuditEvent, checkpoint?: Checkpoint) {
    intent = binding(intent);
    const { deps, journal } = this.services;
    audit = structuredClone(audit);
    const items = reports.map(report => this.item(report, checkpoint));
    await deps.withAdmission(intent.repositoryId, async () => {
      if (!await deps.store.readAttempt(intent)) {
        const snapshot = await this.active(intent);
        await deps.store.registerLaunchIntent(intent, snapshot.revision, audit);
      }
      journal.transaction(intent, tx => {
        for (const item of items) tx.append(item);
      });
    });
    return this.replay(intent, audit);
  }

  async replay(intent: LaunchIntent, audit: AuditEvent) {
    intent = binding(intent);
    const { deps, journal } = this.services;
    for (const item of journal.pending(intent)) {
      try {
        await deliver(deps, journal, intent, item, audit);
      } catch {
        // A gap, malformed entry or uncertain commit must not hide other reports.
      }
    }
    return journal.pending(intent).map(item => item.id);
  }

  async consume(intent: LaunchIntent, run: AgentRun, audit: AuditEvent) {
    intent = binding(intent);
    const { journal, deps } = this.services;
    const send = async (event: AgentEvent) => {
      if (!['progress', 'quota', 'session', 'complete'].includes(event.kind)) throw new Error('agent_event');
      const item = this.item(event);
      await deps.withAdmission(intent.repositoryId, async () => {
        journal.transaction(intent, tx => {
          if (tx.current.decision?.kind !== 'spent') throw new Error('launch_binding');
          tx.append(item);
        });
      });
      try {
        await deliver(deps, journal, intent, item, audit, true);
      } catch (error) {
        // Completion can race ahead of the final progress events.
        if (event.kind !== 'complete' || !(error instanceof Error) || error.message !== 'event_gap') throw error;
      }
    };
    const completion = run.completion.then(event => {
      if (event && event.kind !== 'complete') throw new Error('agent_completion');
      return event ? send(event) : undefined;
    });
    const progress = (async () => {
      for await (const event of run.events) await send(event);
    })();
    await Promise.all([progress, completion]);
    return this.replay(intent, audit);
  }
}
