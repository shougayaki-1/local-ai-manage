import type { OwnershipChecks } from '../../src/v2/execution-ownership/gate.ts';
import assert from 'node:assert/strict';
import { startOwnedExecution } from '../../src/v2/execution-ownership/coordinator.ts';
import type { LaunchDependencies } from '../../src/v2/execution-ownership/coordinator.ts';
import { OwnershipGate } from '../../src/v2/execution-ownership/gate.ts';
import type { Owner } from '../../src/v2/execution-ownership/gate.ts';
import type { LaunchIntent } from '../../src/v2/launch-intent.ts';
import { fixtureChecks, openLedger, v1 } from './execution-ownership.ts';
import type { DispatchFacts } from '../../src/v2/authority.ts';
import { deferred, FakeAgentAdapter, FakeExecutionStore, fakeRun } from '../../src/v2/fakes.ts';
import { requeueTask, reserveTask } from '../../src/v2/lifecycle.ts';
import type { AgentEventHeader, Completion } from '../../src/v2/lifecycle.ts';
import { parseId } from '../../src/v2/model.ts';
import type { Attempt, Capability, Checkpoint, ExecutionOutcome, ExitReceipt, LaunchReceipt, QuotaObservation, Reservation, RunRoute, RunSpec, Session, Task } from '../../src/v2/model.ts';
import type { AuditEvent } from '../../src/v2/ports.ts';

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
const sessionId = id<'session'>(12);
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
const savedSession: Session = { id: sessionId, taskId, route, worktree, createdBy: attemptId,
  revision: 1, nativeId: 'opaque-session', namespace: 'isolated', status: 'resumable' };
const checkpoint: Checkpoint = { id: checkpointId, scope, attemptId, worktree, diff: finalDiff, revision: 1,
  status: 'sealed', artifactDigest: 'sha256:artifact', remainingWork: ['run independent checks'] };
const header: AgentEventHeader = { attemptId, version: 1, sequence: 1, occurredAt: 101 };
const complete = (outcome: ExecutionOutcome, sequence = 1): Completion =>
  ({ ...header, sequence, kind: 'complete', outcome });
function gateValue<T>(result: { ok: true; value: T } | { ok: false; reason: string }): T {
  assert.ok(result.ok, result.ok ? undefined : result.reason);
  return result.value;
}

function ownedFixture(t: { after: (cleanup: () => void) => void }, gateOnly = false, decorate = (checks: OwnershipChecks) => checks) {
  const repositoryId = '101';
  const db = openLedger(':memory:');
  t.after(() => db.close());
  const checks = fixtureChecks();
  const gate = new OwnershipGate(db.ledger, decorate(checks.checks));
  db.seed(repositoryId);
  function transfer(from: Owner) {
    gateValue(gate.pause(repositoryId, from));
    const handoff = gateValue(gate.beginHandoff(repositoryId, from));
    const approval = gateValue(gate.reconcile(repositoryId, handoff));
    checks.approve(handoff, approval);
    return gateValue(gate.commitHandoff(repositoryId, handoff, handoff));
  }
  const currentOwner = transfer(v1);
  gateValue(gate.resume(repositoryId, currentOwner));
  const gateRunId = gateValue(gate.reserve(repositoryId, currentOwner, gateOnly ? { gateOnly: true } : undefined));
  const intent: LaunchIntent = { ...owner, ownerEpoch: currentOwner.epoch, repositoryId, engine: 'v2', gateRunId,
    taskId, worktree };
  const execution = reserveTask(queued, attempt, { ...reservation, ownerEpoch: intent.ownerEpoch }, facts);
  const store = new FakeExecutionStore([{ revision: 1, execution }]);
  const goodFacts = { ...facts, ownerEpoch: intent.ownerEpoch };
  const audit: AuditEvent = { requestId: id<'request'>(36), actorId: 'supervisor', reason: 'ownership-integration',
    eventAt: 100, observedAt: 100 };
  let currentFacts: DispatchFacts = goodFacts;
  let admission = Promise.resolve();
  const deps: LaunchDependencies = {
    gate, store, repositoryIdFor: project => project === projectId ? repositoryId : null,
    dispatchFacts: () => currentFacts,
    withAdmission: async (_repo, action) => {
      const previous = admission;
      const release = deferred<void>();
      admission = release.promise;
      await previous;
      try {
        return await action();
      } finally {
        release.resolve();
      }
    },
  };
  const adapter = new FakeAgentAdapter(async () => fakeRun().run);
  const start = (using = adapter, binding = intent) => startOwnedExecution(deps, binding, using,
    { kind: 'fresh', prompt: 'fixture' }, audit);
  const started = { ...launch, ownerEpoch: intent.ownerEpoch, launchIntent: intent };
  const exited = { ...exit, ownerEpoch: intent.ownerEpoch, launchIntent: intent };
  const canceled = { ...exited, kind: 'never_started_confirmed' } as const;
  return { execution, intent, currentOwner, gate, store, deps, start, adapter, db, checks, goodFacts, audit, transfer,
    started, exited, canceled, updateFacts: (value: DispatchFacts) => { currentFacts = value; } };
}

export { id, taskId, attemptId, reservationId, sessionId, checkpointId, scope, worktree, diff, finalDiff, queued, spec, attempt, reservation, launch, exit, capability, savedSession, checkpoint, header, complete, gateValue, ownedFixture };

export async function reserveNext(
  f: Pick<ReturnType<typeof ownedFixture>, 'gate' | 'intent' | 'currentOwner' | 'store' | 'goodFacts' | 'audit'>, task: Task,
) {
  const gateRunId = gateValue(f.gate.reserve(f.intent.repositoryId, f.currentOwner));
  const next: LaunchIntent = { ...f.intent, gateRunId, attemptId: id<'attempt'>(71), reservationId: id<'reservation'>(72), fence: 'new' };
  const current = await f.store.read(taskId);
  assert.ok(current);
  const execution = reserveTask(requeueTask(task, 'human_recovery'), {
    ...attempt, id: next.attemptId, number: 2, spec: {
      ...spec, attemptId: next.attemptId, reservationId: next.reservationId, fence: next.fence,
    },
  }, { ...reservation, id: next.reservationId, attemptId: next.attemptId, fence: next.fence,
    ownerEpoch: next.ownerEpoch }, f.goodFacts);
  await f.store.commit(current.revision, { revision: current.revision + 1, execution }, f.audit);
  return next;
}
