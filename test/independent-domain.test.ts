import assert from 'node:assert/strict';
import test from 'node:test';
import type { DispatchFacts } from '../src/v2/authority.ts';
import {
  beginLaunch, recoverLaunchReceipt, requireReconciliation, reserveTask, settleExecution,
} from '../src/v2/lifecycle.ts';
import type { AgentEventHeader, Completion } from '../src/v2/lifecycle.ts';
import { parseId } from '../src/v2/model.ts';
import type {
  Attempt, Capability, Checkpoint, ExecutionOutcome, ExitReceipt, LaunchReceipt,
  QuotaObservation, Reservation, RunRoute, RunSpec, Task,
} from '../src/v2/model.ts';

function id<Entity extends string>(value: number) {
  return parseId<Entity>(`00000000-0000-4000-8000-${String(value).padStart(12, '0')}`);
}

const projectId = id<'project'>(1);
const issueId = id<'issue'>(2);
const taskId = id<'task'>(3);
const agentId = id<'agent'>(4);
const providerId = id<'provider'>(5);
const accountId = id<'account'>(6);
const profileId = id<'authProfile'>(7);
const poolId = id<'quotaPool'>(8);
const workerId = id<'worker'>(9);
const machineId = id<'machine'>(23);
const attemptId = id<'attempt'>(10);
const reservationId = id<'reservation'>(11);
const checkpointId = id<'checkpoint'>(13);
const scope = { projectId, issueId, taskId, policyRevision: 2 };
const worktree = { identity: 'synthetic-worktree', gitCommonDirIdentity: 'git-identity' };
const diff = { base: 'base', head: 'head', digest: 'sha256:draft' };
const finalDiff = { ...diff, head: 'candidate', digest: 'sha256:candidate' };
const profile = { accountId, profileId, generation: 1, namespace: 'isolated' } as const;
const route = { agentId, providerId, model: 'pinned-model', effort: 'exact',
  backend: { kind: 'remote', profile, quotaPoolIds: [poolId], spend: 'included_only' } } as const satisfies RunRoute;
const queued: Task = { id: taskId, projectId, issueId, policyRevision: 2, revision: 0,
  generation: 1, status: 'queued', attemptId: null, attemptCount: 0, checkpointId: null,
  sessionId: null, draftPrId: null, publication: null, lastOutcome: null, repairBudget: 1, repairsUsed: 0 };
const spec: RunSpec = { version: 1, scope, attemptId, reservationId, fence: 'fence', route, capabilityRevision: 2,
  worktree, diff, sessionNamespace: 'isolated', intent: { kind: 'fresh' }, stage: 'implement', expiresAt: 200, maxInputBytes: 200 };
const attempt: Attempt = { id: attemptId, number: 1, revision: 0, spec, status: 'reserved', sessionId: null,
  lastSequence: 0, effectiveRoute: null, completion: null };
const reservation: Reservation = { id: reservationId, taskId, attemptId, workerId, route, worktree,
  ownerEpoch: 'boot', fence: 'fence', status: 'reserved', expiresAt: 200, revision: 0 };
const owner = { reservationId, attemptId, workerId, ownerEpoch: 'boot', fence: 'fence' };
const launch: LaunchReceipt = { ...owner, kind: 'started', effectiveRoute: route };
const exit: ExitReceipt = { ...owner, kind: 'exit_confirmed' };

const capability: Capability = {
  id: id<'capability'>(14), revision: 2, evidenceRef: 'check', route, status: 'supported', evidence: 'runtime',
  operation: 'execute', adapterVersion: '1', protocolVersion: '1', binaryIdentity: 'binary', observedAt: 80, validUntil: 150,
};
const quota: QuotaObservation = { poolId, topologyRevision: 1, sequence: 1, observedAt: 90, validUntil: 150, status: 'available' };
const facts = { now: 100, globallyPaused: false, projectPaused: false, projectEnabled: true, ownerEpoch: 'boot', workerId, machineId,
  approvedRoute: route, observedDiff: diff, observedWorktree: worktree, requiredApprovals: [], approvals: [],
  agent: { id: agentId, revision: 1, kind: 'codex', availability: 'available',
    adapterVersion: '1', protocolVersion: '1', binaryIdentity: 'binary' },
  provider: { id: providerId, kind: 'remote', enabled: true, revision: 1 },
  capabilities: [capability], continuation: { kind: 'fresh' }, backend: { kind: 'remote',
    account: { id: accountId, providerId, revision: 1, subject: 'synthetic-subject', billingScope: 'plan', ownership: 'verified' },
    profile: { id: profileId, agentId, accountId, revision: 1, generation: 1, namespace: 'isolated',
      credentialRef: 'opaque-ref', status: 'authorized' },
    identity: { status: 'verified', providerId, subject: 'synthetic-subject', billingScope: 'plan' },
    spendAuthorized: true, extraSpendAuthorized: false, observations: [quota],
    pools: [{ id: poolId, providerId, revision: 1, owner: 'org', externalPoolId: 'weekly', scope: 'all-models',
      accountIds: [accountId, id<'account'>(99)], window: 'week', status: 'verified' }],
  },
} as const satisfies DispatchFacts;
const checkpoint: Checkpoint = { id: checkpointId, scope, attemptId, worktree, diff: finalDiff, revision: 1,
  status: 'sealed', artifactDigest: 'sha256:artifact', remainingWork: ['run independent checks'] };
const header: AgentEventHeader = { attemptId, version: 1, sequence: 1, occurredAt: 101 };
const complete = (outcome: ExecutionOutcome, sequence = 1): Completion =>
  ({ ...header, sequence, kind: 'complete', outcome });
const candidate = complete({ kind: 'candidate', checkpointId });

const reserved = () => reserveTask(queued, attempt, reservation, facts);

const evidenceOrders = ['LCE', 'LEC', 'CLE', 'CEL', 'ELC', 'ECL'];
for (const order of evidenceOrders) {
  test('recovery joins and replays evidence in order ' + order, () => {
    let execution = requireReconciliation(beginLaunch(reserved(), facts));
    for (const [index, kind] of [...order].entries()) {
      const apply = (state: ReturnType<typeof reserved>) => kind === 'L'
        ? recoverLaunchReceipt(state, launch)
        : settleExecution(state, kind === 'C' ? candidate : null, kind === 'E' ? exit : null, 102, checkpoint);
      execution = apply(execution);
      assert.equal(execution.reservation.status, index === 2 && kind !== 'L' ? 'released' : 'reconciling');
      assert.deepEqual(apply(execution), execution);
    }
    execution = settleExecution(execution, null, null, 102, checkpoint);
    assert.equal(execution.reservation.status, 'released');
    assert.equal(execution.task.status, 'verifying');
  });
}
test('startup and never-start contradiction is recorded even if cancellation arrived first', () => {
  const waiting = requireReconciliation(beginLaunch(reserved(), facts));
  const canceled = settleExecution(waiting, null, { ...owner, kind: 'never_started_confirmed' }, 102);
  assert.equal(canceled.reservation.status, 'released');
  assert.equal(recoverLaunchReceipt(canceled, launch).evidenceConflict, true);
});

for (const first of ['started', 'canceled'] as const) {
  test('startup and cancellation retain both reports when ' + first + ' arrives first', () => {
    const waiting = requireReconciliation(beginLaunch(reserved(), facts));
    const never = { ...owner, kind: 'never_started_confirmed' } as const;
    const cancel = (execution: ReturnType<typeof reserved>) => settleExecution(execution, null, never, 102);
    const start = (execution: ReturnType<typeof reserved>) => recoverLaunchReceipt(execution, launch);
    const resolved = first === 'started' ? cancel(start(waiting)) : start(cancel(waiting));
    assert.equal(resolved.evidenceConflict, true);
    assert.deepEqual(resolved.launchReports, [launch]);
    assert.deepEqual(resolved.exitReports, [never]);
    assert.strictEqual(cancel(start(resolved)), resolved);
  });
}
