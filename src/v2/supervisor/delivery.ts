import { randomUUID } from 'node:crypto';
import { sameLaunchIntent } from '../launch-intent.ts';
import type { LaunchIntent } from '../launch-intent.ts';
import { markRunning, recordAgentEvent } from '../lifecycle.ts';
import { reconcileOwnedLaunch } from '../execution-ownership/coordinator.ts';
import type { LaunchDependencies, ReconciliationEvidence } from '../execution-ownership/coordinator.ts';
import type { OwnershipChecks } from '../execution-ownership/gate.ts';
import type { AuditEvent } from '../ports.ts';
import type { Delivery, SupervisorJournal } from './ports.ts';

/** Compose with independent inventory and fencing checks for BOTH engines. Never upgrade unknown evidence. */
export function supervisorChecks(base: OwnershipChecks, journal: SupervisorJournal): OwnershipChecks {
  return {
    approvedActor: (id, transfer) => base.approvedActor(id, transfer),
    observe(repo, state) {
      const evidence = base.observe(repo, state);
      const unresolved = journal.unresolved(repo);
      const run = state.run;
      if (unresolved.some(intent => intent.gateRunId !== run?.id)) return { ...evidence, processes: 'unknown' };
      const intent = run?.intent ?? (run && journal.byRun(repo, run.id)?.intent);
      if (!intent) return evidence;
      const record = journal.read(intent);
      if (!record) return run?.phase === 'released' ? { ...evidence, settledRunId: undefined } : evidence;
      const pending = journal.pending(intent);
      // The Gate checks an unbound cancellation inside Domain delivery, before its journal ACK.
      const cancelOnly = !run?.intent && record.terminal?.kind === 'never_started_confirmed'
        && pending.every(item => item.report.kind === 'never_started_confirmed');
      if (!record.terminal || pending.length && !cancelOnly) {
        return { ...evidence, processes: 'unknown', settledRunId: undefined };
      }
      return { ...evidence, settledRunId: run?.id };
    },
  };
}

function evidence({ report, observedAt, checkpoint }: Delivery): ReconciliationEvidence {
  const empty = { observedAt, checkpoint, launch: null, exit: null, completion: null };
  switch (report.kind) {
    case 'started': return { ...empty, launch: report };
    case 'exit_confirmed':
    case 'never_started_confirmed': return { ...empty, exit: report };
    case 'complete': return { ...empty, completion: report };
    case 'session':
    case 'quota':
    case 'progress': return { ...empty, events: [report] };
    default: throw new Error('invalid_report');
  }
}

// Only the direct acknowledgement path projects running. Recovery never restores a launch right.
async function live(deps: LaunchDependencies, intent: LaunchIntent, item: Delivery, audit: AuditEvent) {
  const { report } = item;
  if (report.kind === 'complete' || 'reservationId' in report && report.kind !== 'started') return false;
  return deps.withAdmission(intent.repositoryId, async () => {
    const state = deps.gate.launchState(intent);
    const snapshot = await deps.store.read(intent.taskId);
    if (!state.ok || state.value.run?.phase !== 'released' || !state.value.run.intent
      || !sameLaunchIntent(state.value.run.intent, intent) || !snapshot?.execution.launchIntent
      || !sameLaunchIntent(snapshot.execution.launchIntent, intent)
      || deps.repositoryIdFor(snapshot.execution.task.projectId) !== intent.repositoryId) return false;
    const status = snapshot.execution.reservation.status;
    if (status !== (report.kind === 'started' ? 'launching' : 'active')) return false;
    const execution = report.kind === 'started' ? markRunning(snapshot.execution, report)
      : recordAgentEvent(snapshot.execution, report, item.observedAt);
    if (execution !== snapshot.execution) {
      await deps.store.commit(snapshot.revision, { revision: snapshot.revision + 1, execution }, audit);
    }
    return true;
  });
}

export async function deliver(deps: LaunchDependencies, journal: SupervisorJournal, intent: LaunchIntent,
  item: Delivery, source: AuditEvent, direct = false) {
  // Imported receipts may prove a contradiction, but cannot replace local termination checks.
  if (item.report.kind === 'exit_confirmed' || item.report.kind === 'never_started_confirmed') {
    const record = journal.read(intent);
    if (!record?.terminal) {
      const prior = await deps.store.readAttempt(intent);
      const contradicted = prior?.execution.evidenceConflict || prior?.execution.exitEvidence
        || (item.report.kind === 'never_started_confirmed' && prior?.execution.launchReports?.length);
      if (!contradicted) throw new Error('termination_unverified');
    }
  }
  const audit = { ...source, requestId: randomUUID() as AuditEvent['requestId'], observedAt: item.observedAt };
  if (!direct || !await live(deps, intent, item, audit)) {
    await reconcileOwnedLaunch(deps, intent, evidence(item), audit);
  }
  journal.transaction(intent, tx => tx.acknowledge(item.id));
}
