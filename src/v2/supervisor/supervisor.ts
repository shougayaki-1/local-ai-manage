import { AsyncLocalStorage } from 'node:async_hooks';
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
import { deliver, type DeliveryDependencies } from './delivery.ts';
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

// Share this wrapper with controls, handoffs and the Coordinator. Nested lanes can deadlock.
const lane = new AsyncLocalStorage<{ held: boolean }>();
export function nonReentrant(admit: LaunchDependencies['withAdmission']): LaunchDependencies['withAdmission'] {
  return async (repo, action) => {
    if (lane.getStore()?.held) throw new Error('admission_reentry');
    return admit(repo, async () => {
      const token = { held: true };
      try { return await lane.run(token, action); }
      finally { token.held = false; }
    });
  };
}

type Services = {
  deps: DeliveryDependencies;
  journal: SupervisorJournal;
  host: ProcessHost;
  external: Reconciler;
  clock: Clock;
};

// The process already acknowledged. Await evidence recovery without retrying start.
export class LaunchDeliveryError extends Error {
  readonly recovery: Promise<string[]>;
  constructor(cause: unknown, recovery: Promise<string[]>) {
    super('launch_delivery: ' + (cause instanceof Error ? cause.message : 'unknown'), { cause });
    this.recovery = recovery;
    void recovery.catch(() => {});
  }
}

export class WorkerSupervisor {
  readonly instance = randomUUID();
  private readonly services: Services;

  constructor(services: Services) {
    this.services = services;
  }

  start(intent: LaunchIntent, input: StartInput, audit: AuditEvent) {
    const { deps, journal } = this.services;
    let release!: () => void;
    const outside = new Promise<void>(resolve => { release = resolve; });
    const guarded: LaunchDependencies = {
      ...deps,
      withAdmission: (repo, action) => deps.withAdmission(repo, async () => {
        if (journal.unresolved(repo).length) throw new Error('journal_pending');
        return action();
      }).finally(release),
    };
    audit = structuredClone(audit);
    return startOwnedExecution(guarded, intent, {
      start: (spec, allowed, payload) => this.spend(spec, allowed, payload, audit, outside),
    }, input, audit);
  }

  // No await between spending the permit and invoking spawn. Never resume a spent permit.
  private async spend(spec: RunSpec, intent: LaunchIntent, input: StartInput, audit: AuditEvent, outside: Promise<void>) {
    const { host, journal, deps } = this.services;
    const key = { boot: host.boot, supervisor: this.instance, nonce: randomUUID() };
    journal.transaction(intent, tx => {
      if (tx.current.decision) throw new Error('already_decided');
      tx.save({ intent, decision: { kind: 'spent', key } });
    });
    const handle = host.spawn(structuredClone(key), spec, structuredClone(intent), input);
    void handle.acknowledged.catch(() => {});
    void handle.exited.catch(() => {});
    try {
      const process = structuredClone(handle.identity);
      if (process.boot !== key.boot || process.nonce !== key.nonce || process.supervisor !== key.supervisor
        || !Number.isSafeInteger(process.pid) || process.pid < 2 || process.group !== process.pid) throw new Error('identity');
      journal.transaction(intent, tx => {
        tx.save({ intent, decision: { kind: 'spent', key, process } });
      });
      void handle.exited.then(death => {
        journal.transaction(intent, tx => {
          const decision = tx.current.decision;
          if (decision?.kind !== 'spent' || !isDeepStrictEqual(decision.process, process)) throw new Error('identity');
          tx.save({ ...tx.current, decision: { ...decision, death } });
        });
      }).catch(() => { /* Missing wait status requires independent termination evidence. */ });
      handle.activate();
    } catch (error) {
      handle.abandon();
      throw error;
    }
    const { effectiveRoute, run } = await handle.acknowledged;
    void run.completion.catch(() => {});
    const item = this.item({ ...receipt(intent), kind: 'started', effectiveRoute });
    await outside;
    const persist = () => deps.withAdmission(intent.repositoryId, async () =>
      journal.transaction(intent, tx => tx.append(item)));
    let saved = false;
    try {
      await persist();
      saved = true;
      await deliver(deps, journal, intent, item, audit, true);
      return run;
    } catch (error) {
      const recovery = async () => {
        if (!saved && !journal.history(intent).some(entry => entry.id === item.id)) await persist();
        return this.consume(intent, run, audit);
      };
      throw new LaunchDeliveryError(error, recovery());
    }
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
      const inventory = await host.inspect(structuredClone(target), structuredClone(target));
      // Inspection can race terminal recovery. Do not signal a stale target.
      const current = journal.read(intent);
      if (inventory.status !== 'live' || !Array.isArray(inventory.members) || !inventory.members.includes(target.pid)
        || target.supervisor !== this.instance || target.boot !== host.boot || current?.terminal
        || current?.decision?.kind !== 'spent' || !current.decision.stopRequested
        || !isDeepStrictEqual(current.decision.process, target)) throw new Error('control_lost');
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
  watch(intent: LaunchIntent, audit: AuditEvent, intervalMs: number, signal: AbortSignal) {
    return this.samples(binding(intent), structuredClone(audit), intervalMs, signal);
  }

  private async *samples(intent: LaunchIntent, audit: AuditEvent, intervalMs: number, signal: AbortSignal) {
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs > 2147483647) throw new Error('interval');
    while (!signal.aborted) {
      const sample = await this.heartbeat(intent);
      yield structuredClone(sample);
      if (signal.aborted) return;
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
    audit = structuredClone(audit);
    const paused = await this.pause(repo, owner);
    if (!paused.ok) throw new Error(paused.reason);
    return Promise.all(this.services.journal.unresolved(repo).map(intent => this.recover(intent, audit)));
  }

  /** One bounded pass. Never spawn, adopt, or clear a Gate reservation on the strength of absence. */
  async recover(intent: LaunchIntent, audit: AuditEvent) {
    audit = structuredClone(audit);
    intent = binding(intent);
    const { deps, host, journal, external } = this.services;
    const record = journal.read(intent);
    const decision = record?.decision;
    let status = 'unknown';
    if (record && decision && !record.terminal) {
      const revoked = decision.kind === 'revoked';
      const inventory = revoked || decision.key.boot !== host.boot ? null
        : await host.inspect(structuredClone(decision.key), structuredClone(decision.process));
      status = revoked ? 'revoked' : inventory?.status ?? 'unknown';
      // A lost PID may require an independent bootstrap fence, but a
      // contradictory live inventory cannot certify an empty process tree.
      if (revoked || inventory && Array.isArray(inventory.members) && inventory.members.length === 0
        && (status === 'empty' || !decision.process && status === 'unknown')) {
        const proof = await external.verify(structuredClone(record));
        const sealed = !revoked && !decision.process && proof === 'bootstrap_fenced_no_effects';
        if (sealed || (revoked ? proof === 'no_effects' : decision.process && proof === 'terminated_and_reconciled')) {
          await deps.withAdmission(intent.repositoryId, async () => {
            await this.active(intent);
            journal.transaction(intent, tx => {
              if (!isDeepStrictEqual(tx.current, record) || !revoked && decision.key.boot !== host.boot) return;
              const terminal: ExitReceipt = { ...receipt(intent), kind: revoked || sealed ? 'never_started_confirmed' : 'exit_confirmed' };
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
    if (!reports.length) return this.replay(intent, audit);
    const failures: unknown[] = [];
    const items: Delivery[] = [];
    for (const report of reports) {
      try {
        const item = this.item(report, report?.kind === 'complete' ? checkpoint : undefined);
        if (!isDeepStrictEqual(JSON.parse(JSON.stringify(item)), item)) throw new Error('unserializable');
        items.push(item);
      } catch (error) { failures.push(error); }
    }
    await deps.withAdmission(intent.repositoryId, async () => {
      if (!await deps.store.readAttempt(intent)) {
        const snapshot = await this.active(intent);
        await deps.store.registerLaunchIntent(intent, snapshot.revision, audit);
      }
      // Amortize sync writes. Resolve an ambiguous commit by immutable delivery ID.
      if (!items.length) return;
      try {
        journal.transaction(intent, tx => { for (const item of items) tx.append(item); });
      } catch {
        const recorded = new Map(journal.history(intent).map(item => [item.id, item]));
        for (const item of items) {
          if (isDeepStrictEqual(recorded.get(item.id), item)) continue;
          try { journal.transaction(intent, tx => tx.append(item)); }
          catch (error) { failures.push(error); }
        }
      }
    });
    const pending = await this.replay(intent, audit);
    if (failures.length) throw new AggregateError(failures, 'batch_incomplete');
    return pending;
  }

  async replay(intent: LaunchIntent, audit: AuditEvent) {
    audit = structuredClone(audit);
    intent = binding(intent);
    const { deps, journal } = this.services;
    const deferred: Delivery[] = [];
    for (const item of journal.pending(intent)) {
      try {
        await deliver(deps, journal, intent, item, audit);
      } catch (error) {
        if (error instanceof Error && ['checkpoint_pending', 'terminal_pending'].includes(error.message)) deferred.push(item);
      }
    }
    // The independent exit can follow a sealed completion in this same pass.
    if (deferred.length && journal.read(intent)?.terminal) {
      for (const item of deferred) {
        try { await deliver(deps, journal, intent, item, audit); }
        catch { /* Still pending. */ }
      }
    }
    return journal.pending(intent).map(item => item.id);
  }

  async consume(intent: LaunchIntent, run: AgentRun, audit: AuditEvent) {
    audit = structuredClone(audit);
    intent = binding(intent);
    const { journal, deps } = this.services;
    const snapshot = (event: AgentEvent) => {
      const item = this.item(event);
      const fields = { progress: 'messageRef', quota: 'observation', session: 'session', complete: 'outcome' };
      const report = item.report;
      if (!Object.hasOwn(fields, report.kind)) throw new Error('agent_event');
      const keys = ['version', 'attemptId', 'sequence', 'occurredAt', 'kind', fields[report.kind as AgentEvent['kind']]];
      if (Object.keys(report).length !== keys.length || !keys.every(key => Object.hasOwn(report, key))) {
        throw new Error('agent_event');
      }
      if (!isDeepStrictEqual(JSON.parse(JSON.stringify(item)), item)) throw new Error('agent_encoding');
      return item;
    };
    const send = async (item: Delivery) => {
      await deps.withAdmission(intent.repositoryId, async () => {
        journal.transaction(intent, tx => {
          if (tx.current.decision?.kind !== 'spent') throw new Error('launch_binding');
          tx.append(item);
        });
      });
      try {
        await deliver(deps, journal, intent, item, audit, true);
      } catch {
        // Already durable. Re-read pending once after both producers settle.
      }
    };
    const completion = run.completion.then(event => {
      if (event === null) return;
      const item = snapshot(event);
      if (item.report.kind !== 'complete') throw new Error('agent_completion');
      return send(item);
    });
    const progress = (async () => {
      let invalid = false;
      for await (const event of run.events) {
        // Never let an untrusted progress stream inject supervisor receipts or completion.
        let item: Delivery;
        try {
          item = snapshot(event);
          if (!['progress', 'quota', 'session'].includes(item.report?.kind)) throw new Error('agent_event');
        } catch {
          invalid = true;
          continue;
        }
        await send(item);
      }
      if (invalid) throw new Error('agent_event');
    })();
    const results = await Promise.allSettled([progress, completion]);
    const pending = await this.replay(intent, audit);
    const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
    if (errors.length) throw new AggregateError(errors, 'agent_stream');
    return pending;
  }
}
