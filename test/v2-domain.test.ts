import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { admissionFor } from '../src/v2/sqlite/database.ts';
import { SQLiteExecutionStore } from '../src/v2/sqlite/store.ts';

import { FixtureStore, sqliteHarness } from './fixtures/sqlite.ts';
import { executionStoreConformance } from './fixtures/execution-store-conformance.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { approvalStatus, parseGrant } from '../src/approval-policy.ts';
import {
  reconcileOwnedLaunch, settleOwnedLaunch, startOwnedExecution,
} from '../src/v2/execution-ownership/coordinator.ts';
import type { LaunchDependencies } from '../src/v2/execution-ownership/coordinator.ts';
import { OwnershipGate } from '../src/v2/execution-ownership/gate.ts';
import type { Owner } from '../src/v2/execution-ownership/gate.ts';
import type { LaunchIntent } from '../src/v2/launch-intent.ts';
import { clear, fixtureChecks, openLedger, v1 } from './fixtures/execution-ownership.ts';
import { approvalCovers, launchBlock } from '../src/v2/authority.ts';
import type { DispatchFacts } from '../src/v2/authority.ts';
import { deferred, FakeAgentAdapter, FakeClock, FakeExecutionStore, FakeVerifier, fakeRun } from '../src/v2/fakes.ts';
import {
  authorizeAgentStart, authorizePublication, beginLaunch, exhaustRepairs, markRunning, pauseQueuedTask, preparePublication,
  recordAgentEvent, recordDraft, recordMerged, recoverLaunchReceipt, requeueTask, requireReconciliation, reserveTask, settleExecution,
} from '../src/v2/lifecycle.ts';
import type { AgentEventHeader, Completion } from '../src/v2/lifecycle.ts';
import { initialLocalInferenceSlots, parseId } from '../src/v2/model.ts';
import type {
  Approval, ApprovalTarget, Attempt, Capability, Checkpoint, ExecutionOutcome, ExitReceipt, LaunchReceipt,
  QuotaObservation, Reservation, RunRoute, RunSpec, Session, Task, Verification,
} from '../src/v2/model.ts';
import { acceptQuotaObservation, classifyAgentError, startInputMatches } from '../src/v2/observations.ts';
import type { AuditEvent } from '../src/v2/ports.ts';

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
const verification: Verification = { scope, checkpointId, diff: finalDiff, verdict: 'passed', evidenceRef: 'verifier-result' };
const header: AgentEventHeader = { attemptId, version: 1, sequence: 1, occurredAt: 101 };
const complete = (outcome: ExecutionOutcome, sequence = 1): Completion =>
  ({ ...header, sequence, kind: 'complete', outcome });
const candidate = complete({ kind: 'candidate', checkpointId });

const reserved = () => reserveTask(queued, attempt, reservation, facts);
const running = () => markRunning(beginLaunch(reserved(), facts), launch);
const verifiedTask = () => settleExecution(running(), candidate, exit, 102, checkpoint).task;

test('persistent IDs survive JSON and reservations bind the entire execution', () => {
  assert.throws(() => parseId('native-session-id'), /invalid_persistent_id/);
  assert.equal(parseId(JSON.parse(JSON.stringify(taskId))), taskId);
  assert.throws(() => reserveTask(queued, attempt, { ...reservation, fence: 'stale' }, facts), /reservation_binding/);
  assert.throws(() => reserveTask(queued, { ...attempt, number: 2 }, reservation, facts), /reservation_binding/);
  assert.equal(reserved().task.status, 'reserved');
  assert.throws(() => reserveTask(reserved().task, attempt, reservation, facts), /task_not_reservable/);
});

test('launch checks pause, disable, lease, scope, account drift and observed capabilities', () => {
  const { task } = reserved();
  assert.equal(launchBlock(task, attempt, reservation, facts), null);
  assert.throws(() => authorizeAgentStart(reserved(), facts), /launch_not_claimed/);
  const launching = beginLaunch(reserved(), facts);
  authorizeAgentStart(launching, facts);
  assert.throws(() => authorizeAgentStart(launching, { ...facts, projectEnabled: false }), /dispatch_paused/);
  assert.throws(() => reserveTask(queued, attempt, reservation, { ...facts, globallyPaused: true }), /dispatch_paused/);
  for (const controls of [{ globallyPaused: true }, { projectPaused: true }, { projectEnabled: false }]) {
    assert.equal(launchBlock(task, attempt, reservation, { ...facts, ...controls }), 'dispatch_paused');
  }
  assert.equal(launchBlock(task, attempt, { ...reservation, expiresAt: 99 }, facts), 'reservation');
  assert.equal(launchBlock(task, attempt, reservation, { ...facts, ownerEpoch: 'another-boot' }), 'reservation');
  assert.equal(launchBlock(task, attempt, reservation, { ...facts,
    observedDiff: { ...diff, digest: 'other' } }), 'worktree');
  assert.equal(launchBlock(task, attempt, reservation, { ...facts, capabilities: [
    { ...capability, status: 'unknown', evidence: 'handshake' },
  ] }), 'capability');
  assert.equal(launchBlock(task, attempt, reservation, { ...facts, backend: { ...facts.backend,
    profile: { ...facts.backend.profile, generation: 2 } } }), 'identity');
  assert.equal(launchBlock(task, attempt, reservation, { ...facts, backend: { ...facts.backend,
    identity: { ...facts.backend.identity, billingScope: 'different-billing-scope' } } }), 'identity');
  assert.equal(launchBlock(task, attempt, reservation, { ...facts, backend: { ...facts.backend,
    spendAuthorized: false } }), 'spend');
  assert.equal(markRunning(beginLaunch(reserved(), facts),
    { ...launch, effectiveRoute: { ...route, model: 'different' } }).reservation.status, 'reconciling');
});

test('every verified shared quota gate is required, including after its reported reset', () => {
  const secondPool = id<'quotaPool'>(15);
  const multi = { ...route, backend: { ...route.backend, quotaPoolIds: [poolId, secondPool] } };
  const nextAttempt = { ...attempt, spec: { ...spec, route: multi } };
  const nextReservation = { ...reservation, route: multi };
  const expected = { ...facts, approvedRoute: multi, capabilities: [{ ...capability, route: multi }],
    backend: { ...facts.backend, pools: [...facts.backend.pools, { ...facts.backend.pools[0], id: secondPool }] } };
  const { task } = reserveTask(queued, nextAttempt, nextReservation, facts);
  assert.equal(launchBlock(task, nextAttempt, nextReservation, expected), 'quota');
  assert.equal(launchBlock(task, nextAttempt, nextReservation, { ...expected, backend: { ...expected.backend,
    observations: [quota, { ...quota, poolId: secondPool, status: 'limited', resetsAt: 99 }] } }), 'quota');
  assert.equal(launchBlock(task, nextAttempt, nextReservation, { ...expected, backend: { ...expected.backend,
    observations: [quota, { ...quota, poolId: secondPool }] } }), null);
});

test('local inference has an initial one-slot default and pins digest, context and local-only evidence', () => {
  const capacityId = id<'machineCapacity'>(16);
  const local = { ...route, backend: { kind: 'local', capacityId, modelDigest: 'sha256:model',
    effectiveContextTokens: 65536 } } as const;
  const nextAttempt = { ...attempt, spec: { ...spec, route: local } };
  const nextReservation = { ...reservation, route: local };
  const { task } = reserveTask(queued, nextAttempt, nextReservation, facts);
  const localFacts = { ...facts, approvedRoute: local, provider: { ...facts.provider, kind: 'local' },
    capabilities: [{ ...capability, route: local }], backend: {
      kind: 'local', machine: { id: capacityId, revision: 1, machineId, status: 'available',
        localInferenceSlots: initialLocalInferenceSlots }, modelDigest: 'sha256:model', effectiveContextTokens: 65536,
      localOnlyVerified: true,
    } } as const satisfies DispatchFacts;
  assert.equal(initialLocalInferenceSlots, 1);
  assert.equal(launchBlock(task, nextAttempt, nextReservation, localFacts), null);
  for (const backend of [{ modelDigest: 'different' }, { effectiveContextTokens: 4096 }, { localOnlyVerified: false }]) {
    assert.equal(launchBlock(task, nextAttempt, nextReservation,
      { ...localFacts, backend: { ...localFacts.backend, ...backend } }), 'local_model');
  }
  assert.equal(launchBlock(task, nextAttempt, nextReservation,
    { ...localFacts, backend: { ...localFacts.backend, machine: { ...localFacts.backend.machine,
      localInferenceSlots: 0 } } }), 'machine_capacity');
  assert.equal(launchBlock(task, nextAttempt, nextReservation, { ...localFacts, approvedRoute: route }), 'route');
});

test('native resume uses the saved profile generation and worktree, and handoff requires explicit authorization', () => {
  const next = { ...attempt, spec: { ...spec, intent: { kind: 'native_resume', sessionId } as const } };
  const previous = { ...queued, sessionId, checkpointId };
  const { task } = reserveTask(previous, next, reservation, facts);
  const resumeFacts = { ...facts, continuation: { kind: 'native_resume', session: savedSession },
    capabilities: [capability, { ...capability, operation: 'native_resume' }] } as const;
  assert.equal(launchBlock(task, next, reservation, resumeFacts), null);
  for (const session of [{ ...savedSession, namespace: 'other' },
    { ...savedSession, route: { ...route, backend: { ...route.backend, profile: { ...profile, generation: 5 } } } },
    { ...savedSession, worktree: { ...worktree, identity: 'different' } }]) {
    assert.equal(launchBlock(task, next, reservation,
      { ...resumeFacts, continuation: { kind: 'native_resume', session } }), 'continuation');
  }
  assert.equal(launchBlock(task, next, reservation, { ...resumeFacts, capabilities: [capability] }), 'continuation');
  assert.equal(launchBlock(task, attempt, reservation, facts), 'continuation');
  assert.ok(startInputMatches(next.spec, { kind: 'native_resume', prompt: 'next', nativeId: savedSession.nativeId }, savedSession));
  assert.ok(!startInputMatches(next.spec, { kind: 'native_resume', prompt: 'next', nativeId: 'another' }, savedSession));

  const handoff = { ...attempt, spec: { ...spec, diff: finalDiff, intent: { kind: 'handoff', checkpointId } as const } };
  const continuing = { ...facts, observedDiff: finalDiff, continuation: { kind: 'handoff', checkpoint, authorized: true } } as const;
  assert.equal(launchBlock(task, handoff, reservation, continuing), null);
  assert.equal(launchBlock(task, handoff, reservation, { ...continuing,
    continuation: { ...continuing.continuation, authorized: false } }), 'continuation');
  assert.ok(startInputMatches(handoff.spec, { kind: 'handoff', prompt: 'next', checkpoint }, checkpoint));
  assert.ok(!startInputMatches(handoff.spec, { kind: 'handoff', prompt: 'next',
    checkpoint: { ...checkpoint, remainingWork: ['changed'] } }, checkpoint));
  assert.ok(!startInputMatches({ ...spec, maxInputBytes: 2 }, { kind: 'fresh', prompt: '再' }));
});

test('approval matches one category, operation, scope and immutable binding and expires exactly on time', () => {
  const target: ApprovalTarget = { operation: 'implement', category: 'db', diff };
  const grant: Approval = { id: id<'approval'>(17), revision: 1, scope, target, status: 'granted',
    source: 'github', actorId: 'reviewer', decidedAt: 10, expiresAt: 110 };
  assert.ok(approvalCovers(grant, scope, target, 109));
  assert.ok(!approvalCovers(grant, scope, target, 110));
  assert.ok(!approvalCovers(grant, { ...scope, policyRevision: 3 }, target, 109));
  assert.ok(!approvalCovers(grant, scope, { ...target, operation: 'publish' }, 109));
  assert.ok(!approvalCovers(grant, scope, { ...target, category: 'auth' }, 109));
  assert.ok(!approvalCovers(grant, scope, { ...target, diff: finalDiff }, 109));
  const e2e = { operation: 'verify', category: 'local_e2e', diff, issueDigest: 'issue-version', scopeDigest: 'desktop-checks' } as const;
  assert.ok(!approvalCovers({ ...grant, target: e2e }, scope, { ...e2e, scopeDigest: 'mobile-checks' }, 109));
  assert.ok(!approvalCovers({ ...grant, target: e2e }, scope, { ...e2e, issueDigest: 'changed-issue' }, 109));
  assert.equal(launchBlock(reserved().task, attempt, reservation,
    { ...facts, requiredApprovals: [target, { ...target, category: 'auth' }], approvals: [grant] }), 'approval');
});

test('v1 persisted approval and v2 binding both reject cross-category and changed content', () => {
  const binding = { kind: 'diff', base: 'a'.repeat(40), head: 'b'.repeat(40), diffDigest: 'c'.repeat(64) } as const;
  const v1 = parseGrant({ repositoryId: 'example--repo', repo: 'example/repo', issue: 23,
    reason: 'security', binding, approvedAt: 97, e2e: null });
  const v2Diff = { base: binding.base, head: binding.head, digest: binding.diffDigest };
  const target = { operation: 'publish', category: 'security', diff: v2Diff } as const;
  const v2: Approval = { id: id<'approval'>(24), revision: 1, scope, target, status: 'granted',
    actorId: 'human', source: 'local', decidedAt: 97, expiresAt: 102 };
  assert.equal(approvalStatus([v1], v1.repositoryId, v1.repo, v1.issue, v1.reason, binding), 'approved');
  assert.ok(approvalCovers(v2, scope, target, 100));
  assert.equal(approvalStatus([v1], v1.repositoryId, v1.repo, v1.issue, 'auth', binding), 'missing');
  assert.ok(!approvalCovers(v2, scope, { ...target, category: 'auth' }, 100));
  const changed = 'd'.repeat(64);
  assert.equal(approvalStatus([v1], v1.repositoryId, v1.repo, v1.issue, v1.reason, { ...binding, diffDigest: changed }), 'stale');
  assert.ok(!approvalCovers(v2, scope, { ...target, diff: { ...v2Diff, digest: changed } }, 100));
});

test('event ordering preserves a saved session and compares event time with the read-side observation', () => {
  const execution = running();
  const session = { ...header, kind: 'session', session: { ...savedSession, status: 'active' } } as const;
  assert.throws(() => recordAgentEvent(execution, { ...header, kind: 'quota',
    observation: { ...quota, poolId: id<'quotaPool'>(99) } }, 102), /quota_binding/);
  assert.throws(() => recordAgentEvent(execution, session, 100), /event_timestamp/);
  assert.throws(() => recordAgentEvent(execution, { ...session, sequence: 2 }, 101), /event_gap/);
  const updated = recordAgentEvent(execution, session, 102);
  assert.equal(updated.task.sessionId, sessionId);
  assert.strictEqual(recordAgentEvent(updated, session, 102), updated);
  assert.equal(recordAgentEvent(updated, { ...session, sequence: 2, occurredAt: 99 }, 102).attempt.lastSequence, 2);
});

test('completion remains durable while waiting for matching exit evidence and replays do not mutate state', () => {
  const active = running();
  const awaitingExit = settleExecution(active, candidate, { ...exit, fence: 'stale' }, 102, checkpoint);
  assert.equal(awaitingExit.task.status, 'reconcile_required');
  assert.equal(awaitingExit.reservation.status, 'reconciling');
  assert.equal(awaitingExit.attempt.completion?.observedAt, 102);
  assert.equal(awaitingExit.attempt.completion?.occurredAt, 101);
  const result = settleExecution(awaitingExit, null, exit, 103, checkpoint);
  assert.equal(result.task.status, 'verifying');
  assert.equal(result.reservation.status, 'released');
  assert.strictEqual(settleExecution(result, candidate, exit, 103, checkpoint), result);
  assert.equal(settleExecution(active, null, exit, 102).reservation.status, 'reconciling');
  assert.equal(settleExecution(active, candidate, exit, 102,
    { ...checkpoint, worktree: { ...worktree, identity: 'outside' } }).reservation.status, 'reconciling');
  const double = settleExecution(awaitingExit, complete({ kind: 'unknown' }), exit, 104, checkpoint);
  assert.equal(double.task.status, 'reconcile_required');
  assert.equal(double.reservation.status, 'reconciling');
  assert.strictEqual(settleExecution(double, candidate, exit, 104, checkpoint), double);
});

test('a confirmed never-start releases only an unstarted reservation', () => {
  const neverStarted = { ...exit, kind: 'never_started_confirmed' } as const;
  assert.equal(settleExecution(reserved(), null, null, 999).reservation.status, 'reconciling');
  assert.equal(settleExecution(reserved(), null, neverStarted, 999).reservation.status, 'released');
  assert.equal(settleExecution(running(), null, neverStarted, 999).reservation.status, 'reconciling');
  assert.throws(() => requeueTask(settleExecution(running(), null, null, 999).task, 'human_recovery'), /task_not_requeueable/);
  assert.equal(requeueTask(pauseQueuedTask(queued), 'operator_resume').status, 'queued');
});

test('Safety, Copyright, billing, context and machine pressure cannot enter the quota retry path', () => {
  const known = ['content_safety', 'copyright_filter', 'billing_blocked', 'context_limited', 'machine_overloaded'] as const;
  for (const kind of known) {
    const error = classifyAgentError([{ kind, evidence: 'versioned_diagnostic' }], 'sanitized', spec, 101);
    const failed = settleExecution(running(), complete({ kind: 'failed', error }), exit, 102);
    assert.equal(error.kind, kind);
    assert.equal(failed.task.status, 'blocked');
    assert.throws(() => requeueTask(failed.task, 'quota_recovered'), /task_not_requeueable/);
  }
  const limited = { kind: 'quota_limited', poolId, evidence: 'structured', resetsAt: 151 } as const;
  const quotaError = classifyAgentError([limited], 'quota', spec, 101);
  assert.equal(quotaError.kind, 'quota_limited');
  assert.equal(settleExecution(running(), complete({ kind: 'failed', error: quotaError }), exit, 102).task.status, 'quota_wait');
  assert.equal(classifyAgentError([], 'retries exhausted', spec, 101).kind, 'unknown_agent_error');
  assert.equal(classifyAgentError([{ ...limited, evidence: 'versioned_diagnostic' }], '429', spec, 101).kind, 'unknown_agent_error');
  assert.equal(classifyAgentError([limited, { kind: 'content_safety', evidence: 'structured' }],
    'conflict', spec, 101).kind, 'unknown_agent_error');
});

test('stale and future quota observations cannot overwrite a limit', () => {
  const limited = { ...quota, status: 'limited', resetsAt: null, sequence: 2 } as const;
  assert.strictEqual(acceptQuotaObservation(quota, limited, 100), limited);
  assert.strictEqual(acceptQuotaObservation(limited, quota, 100), limited);
  assert.strictEqual(acceptQuotaObservation(limited, { ...quota, sequence: 3, observedAt: 101 }, 100), limited);
  assert.strictEqual(acceptQuotaObservation(limited, { ...quota, sequence: 3, topologyRevision: 2 }, 100), limited);
});

test('finite repair records consumption and survives pause or quota requeue', () => {
  const initial = verifiedTask();
  const repairAttemptId = id<'attempt'>(18);
  const repairAttempt: Attempt = { ...attempt, id: repairAttemptId, number: 2,
    spec: { ...spec, attemptId: repairAttemptId, stage: 'repair', diff: finalDiff,
      intent: { kind: 'handoff', checkpointId } } };
  const failedVerification = { ...verification, verdict: 'failed' } as const;
  const allocated = reserveTask(initial, repairAttempt, { ...reservation, attemptId: repairAttemptId }, facts, failedVerification);
  assert.equal(allocated.task.repairsUsed, 1);
  const exhausted = { ...initial, repairsUsed: allocated.task.repairsUsed };
  assert.throws(() => reserveTask(exhausted, repairAttempt, { ...reservation, attemptId: repairAttemptId }, facts,
    failedVerification), /task_not_reservable/);
  assert.equal(exhaustRepairs(exhausted, checkpoint, failedVerification).status, 'failed');
  assert.equal(requeueTask({ ...exhausted, status: 'quota_wait' }, 'quota_recovered').repairsUsed, 1);
});

test('publication uses independent verifier evidence, exact current approval, and bound Draft and merge receipts', async () => {
  const task = verifiedTask();
  const verifier = new FakeVerifier(async () => verification);
  const target = { operation: 'publish', category: 'security', diff: finalDiff } as const;
  const preflight = { checkpoint, verification: await verifier.verify(checkpoint), currentDiff: finalDiff,
    currentPolicyRevision: 2, requiredApprovals: [target], approvals: [], now: 100 };
  assert.throws(() => preparePublication(task, { ...preflight, verification: { ...verification, verdict: 'failed' } }),
    /verification_binding/);
  const waiting = preparePublication(task, preflight);
  assert.equal(waiting.status, 'approval_required');
  const grant: Approval = { id: id<'approval'>(19), revision: 1, scope, target, status: 'granted',
    actorId: 'human', source: 'local', decidedAt: 96, expiresAt: 105 };
  const approved = { ...preflight, approvals: [grant] };
  const publishing = preparePublication(waiting, approved);
  authorizePublication(publishing, approved);
  assert.throws(() => authorizePublication(publishing, { ...approved, now: 105 }), /publication_binding/);
  assert.throws(() => authorizePublication(publishing, { ...approved, currentDiff: diff }), /publication_binding/);
  const draftPrId = id<'pullRequest'>(20);
  const review = recordDraft(publishing, { taskId, checkpointId, diff: finalDiff, draftPrId });
  assert.equal(review.status, 'review');
  assert.throws(() => recordMerged(review, { draftPrId: id<'pullRequest'>(21) }), /merge_binding/);
  assert.equal(recordMerged(review, { draftPrId }).status, 'completed');
});

test('fake storage hides pending writes, injects failures and rejects concurrent stale writes', async () => {
  const clock = new FakeClock(100);
  const store = new FakeExecutionStore();
  const writeGate = deferred<void>();
  const audit: AuditEvent = { requestId: id<'request'>(22), actorId: 'operator', reason: 'reserve',
    eventAt: 99, observedAt: clock.now() };
  store.beforeCommit = async () => { await writeGate.promise; throw new Error('storage_failed'); };
  const write = store.commit(0, { revision: 1, execution: reserved() }, audit);
  assert.equal(await store.read(taskId), null);
  writeGate.resolve();
  await assert.rejects(write, /storage_failed/);
  assert.equal(await store.read(taskId), null);
  assert.equal(store.events.length, 0);
  store.beforeCommit = undefined;
  clock.advance(1);
  const results = await Promise.allSettled([1, 2].map(() =>
    store.commit(0, { revision: 1, execution: reserved() }, { ...audit, observedAt: clock.now() })));
  assert.deepEqual(results.map(value => value.status).sort(), ['fulfilled', 'rejected']);
  assert.equal((await store.read(taskId))?.revision, 1);
  assert.equal(store.events[0]?.observedAt, 101);
  assert.throws(() => clock.advance(-1), /invalid_clock/);
});

test('fake adapter progresses on demand and EOF does not imply completion', async () => {
  const { run, complete } = fakeRun([{ ...header, kind: 'progress', messageRef: 'first' },
    { ...header, sequence: 2, kind: 'progress', messageRef: 'second' }]);
  const adapter = new FakeAgentAdapter(async () => run, [capability], [quota]);
  const handle = await adapter.start(spec, owner, { kind: 'fresh', prompt: 'fixture' });
  let completed = false;
  void handle.completion.then(() => { completed = true; });
  const events = handle.events[Symbol.asyncIterator]();
  assert.equal((await events.next()).value?.sequence, 1);
  assert.equal((await events.next()).value?.sequence, 2);
  assert.ok((await events.next()).done);
  await adapter.cancel(owner);
  assert.ok(!completed);
  complete(null);
  assert.equal(await handle.completion, null);
  assert.ok(completed);
  assert.equal(adapter.cancellations.length, 1);
});

test('lost startup response can be reconciled from the committed launch without spawning again', async () => {
  const store = new FakeExecutionStore([{ revision: 1, execution: reserved() }]);
  const audit: AuditEvent = { requestId: id<'request'>(31), actorId: 'worker', reason: 'launch',
    eventAt: 100, observedAt: 100 };
  const launching = beginLaunch(reserved(), facts);
  await store.commit(1, { revision: 2, execution: launching }, audit);
  let processStarts = 0;
  const adapter = new FakeAgentAdapter(async () => {
    processStarts += 1;
    throw new Error('startup_response_lost');
  });
  const committed = await store.read(taskId);
  assert.ok(committed);
  authorizeAgentStart(committed.execution, facts);
  await assert.rejects(adapter.start(spec, owner, { kind: 'fresh', prompt: 'fixture' }), /startup_response_lost/);
  const waiting = requireReconciliation(committed.execution);
  await store.commit(2, { revision: 3, execution: waiting }, audit);
  assert.equal(waiting.reservation.status, 'reconciling');

  const recovered = recoverLaunchReceipt(waiting, launch);
  store.beforeCommit = async () => { throw new Error('not_saved'); };
  await assert.rejects(store.commit(3, { revision: 4, execution: recovered }, audit), /not_saved/);
  assert.deepEqual((await store.read(taskId))?.execution, waiting);
  store.beforeCommit = undefined;
  store.afterCommit = async () => { throw new Error('recovery_response_lost'); };
  await assert.rejects(store.commit(3, { revision: 4, execution: recovered }, audit), /recovery_response_lost/);
  const reread = await store.read(taskId);
  assert.ok(reread);
  assert.strictEqual(recoverLaunchReceipt(reread.execution, launch), reread.execution);
  const result = settleExecution(reread.execution, candidate, exit, 102, checkpoint);
  store.afterCommit = undefined;
  await store.commit(4, { revision: 5, execution: result }, audit);
  assert.equal(result.task.status, 'verifying');
  assert.equal(result.reservation.status, 'released');
  assert.equal(adapter.calls.length, 1);
  assert.equal(processStarts, 1);
});

test('startup reconciliation accepts only the claimed reservation, worker, epoch, fence and route', () => {
  const waiting = requireReconciliation(beginLaunch(reserved(), facts));
  for (const mismatch of [
    { reservationId: id<'reservation'>(99) }, { attemptId: id<'attempt'>(99) },
    { workerId: id<'worker'>(99) }, { ownerEpoch: 'old-epoch' }, { fence: 'old-fence' },
  ]) {
    assert.throws(() => recoverLaunchReceipt(waiting, { ...launch, ...mismatch }), /launch_receipt/);
    assert.equal(settleExecution(waiting, candidate, { ...exit, ...mismatch }, 102, checkpoint)
      .reservation.status, 'reconciling');
  }
  assert.throws(() => recoverLaunchReceipt(requireReconciliation(reserved()), launch), /launch_not_recoverable/);
  assert.throws(() => markRunning(waiting, launch), /launch_receipt/);
  const otherRoute = { ...launch, effectiveRoute: { ...route, model: 'other' } };
  for (const conflict of [recoverLaunchReceipt(waiting, otherRoute), markRunning(beginLaunch(reserved(), facts), otherRoute)]) {
    const recorded = recoverLaunchReceipt(conflict, launch);
    assert.deepEqual(recorded.launchReports, [otherRoute, launch]);
    assert.strictEqual(recoverLaunchReceipt(recorded, launch), recorded);
    assert.equal(settleExecution(recorded, candidate, exit, 102, checkpoint).reservation.status, 'reconciling');
  }
});

test('recovery joins independently replayed exit, completion and startup evidence in either order', () => {
  const waiting = requireReconciliation(beginLaunch(reserved(), facts));
  const exitFirst = settleExecution(waiting, null, exit, 102);
  const completionFirst = settleExecution(waiting, candidate, null, 102);
  assert.equal(exitFirst.reservation.status, 'reconciling');
  assert.equal(completionFirst.reservation.status, 'reconciling');
  for (const result of [
    settleExecution(recoverLaunchReceipt(exitFirst, launch), candidate, null, 103, checkpoint),
    settleExecution(recoverLaunchReceipt(completionFirst, launch), null, exit, 103, checkpoint),
    settleExecution(recoverLaunchReceipt(settleExecution(waiting, candidate, exit, 102, checkpoint), launch),
      null, null, 103, checkpoint),
  ]) {
    assert.equal(result.task.status, 'verifying');
    assert.equal(result.reservation.status, 'released');
    assert.strictEqual(settleExecution(result, candidate, exit, 104, checkpoint), result);
  }
});

test('gaps, contradictory events and conflicting supervisor evidence retain the reservation', () => {
  const waiting = requireReconciliation(beginLaunch(reserved(), facts));
  const recovered = recoverLaunchReceipt(waiting, launch);
  const event = { ...header, kind: 'progress', messageRef: 'first' } as const;
  const terminal = { ...candidate, sequence: 2 };
  const never = { ...exit, kind: 'never_started_confirmed' } as const;
  assert.throws(() => recordAgentEvent(waiting, event, 102), /attempt_not_running/);
  assert.throws(() => settleExecution(recovered, terminal, exit, 102, checkpoint), /event_gap/);
  const progressed = recordAgentEvent(recovered, event, 102);
  assert.strictEqual(recordAgentEvent(progressed, event, 102), progressed);
  assert.equal(settleExecution(progressed, terminal, exit, 102, checkpoint).task.status, 'verifying');
  const conflicts = [
    recordAgentEvent(progressed, { ...event, messageRef: 'conflicting' }, 102),
    settleExecution(progressed, candidate, exit, 102, checkpoint),
    settleExecution(settleExecution(waiting, null, exit, 102), null, never, 102),
    settleExecution(recovered, null, never, 102),
  ];
  for (const state of conflicts) {
    assert.equal(state.evidenceConflict, true);
    assert.equal(settleExecution(state, terminal, exit, 103, checkpoint).reservation.status, 'reconciling');
  }
  const canceled = settleExecution(waiting, null, never, 103);
  assert.equal(canceled.reservation.status, 'released');
  assert.equal(canceled.attempt.status, 'interrupted');
  assert.strictEqual(settleExecution(canceled, null, never, 104), canceled);
});

function gateValue<T>(result: { ok: true; value: T } | { ok: false; reason: string }): T {
  assert.ok(result.ok, result.ok ? undefined : result.reason);
  return result.value;
}

function ownedFixture(t: { after: (cleanup: () => void) => void }) {
  const repositoryId = '101';
  const db = openLedger(':memory:');
  t.after(() => db.close());
  const checks = fixtureChecks();
  const gate = new OwnershipGate(db.ledger, checks.checks);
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
  const gateRunId = gateValue(gate.reserve(repositoryId, currentOwner));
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

test('Gate and Domain must both approve the same bound launch', async t => {
  const f = ownedFixture(t);
  const { gate, intent, store, adapter, currentOwner, goodFacts } = f;
  assert.deepEqual(gate.releaseForLaunch(intent.repositoryId, currentOwner, intent.gateRunId),
    { ok: false, reason: 'launch_binding' });
  f.updateFacts({ ...goodFacts, projectEnabled: false });
  await assert.rejects(f.start(), /dispatch_paused/);
  assert.equal(gateValue(gate.status(intent.repositoryId)).run?.phase, 'reserved');
  assert.equal((await store.read(taskId))?.execution.reservation.status, 'reserved');
  f.updateFacts(goodFacts);
  store.afterCommit = async () => { gateValue(gate.pause(intent.repositoryId, currentOwner)); };
  await assert.rejects(f.start(), /paused/);
  assert.equal((await store.read(taskId))?.execution.reservation.status, 'launching');
  assert.equal(gateValue(gate.status(intent.repositoryId)).run?.phase, 'reserved');
  assert.equal(adapter.calls.length, 0);

  const committed = await store.read(taskId);
  assert.ok(committed);
  const impossible = settleExecution(markRunning(committed.execution, f.started), candidate, f.exited, 102, checkpoint);
  assert.equal(impossible.reservation.status, 'released');
  f.checks.observe({ ...clear, settledRunId: intent.gateRunId });
  const inconsistent = new FakeExecutionStore([{ revision: committed.revision + 1, execution: impossible }]);
  assert.deepEqual(await settleOwnedLaunch({ ...f.deps, store: inconsistent }, intent), { ok: false, reason: 'launch_binding' });
  assert.equal(gateValue(gate.status(intent.repositoryId)).run?.phase, 'reserved');
});

test('normal launch admits exactly one of two competing start requests', async t => {
  const { start, gate, intent, store, adapter } = ownedFixture(t);
  const results = await Promise.allSettled([start(), start()]);
  assert.deepEqual(results.map(result => result.status), ['fulfilled', 'rejected']);
  assert.equal(adapter.calls.length, 1);
  assert.deepEqual(adapter.calls[0]?.[1], intent);
  assert.deepEqual(gateValue(gate.status(intent.repositoryId)).run,
    { id: intent.gateRunId, intent, phase: 'released' });
  assert.deepEqual((await store.read(taskId))?.execution.launchIntent, intent);
});

test('Gate bindings reject every changed execution identifier and both worktree identities', async t => {
  const { gate, intent, execution, goodFacts, start, adapter, store } = ownedFixture(t);
  await assert.rejects(start(adapter, { ...intent, repositoryId: '102' }), /launch_binding/);
  gateValue(gate.bindV2Launch(intent));
  const committed = beginLaunch(execution, goodFacts, intent);
  const committedStore = new FakeExecutionStore([{ revision: 2, execution: committed }]);
  assert.deepEqual(await gate.releaseV2ForLaunch(intent, store, 2, () => goodFacts, { kind: 'fresh', prompt: 'fixture' }),
    { ok: false, reason: 'domain_denied' });
  for (const patch of [
    { repositoryId: '102' }, { engine: 'v1' as LaunchIntent['engine'] }, { ownerEpoch: 'old' }, { gateRunId: 'other' },
    { taskId: id<'task'>(99) }, { attemptId: id<'attempt'>(99) },
    { reservationId: id<'reservation'>(99) }, { workerId: id<'worker'>(99) }, { fence: 'old' },
    { worktree: { ...worktree, identity: 'other' } }, { worktree: { ...worktree, gitCommonDirIdentity: 'other' } },
  ]) {
    assert.ok(!(await gate.releaseV2ForLaunch({ ...intent, ...patch }, committedStore, 2, () => goodFacts, { kind: 'fresh', prompt: 'fixture' })).ok);
  }
  assert.deepEqual(await gate.releaseV2ForLaunch(intent, committedStore, 2, () => ({ ...goodFacts, globallyPaused: true }), { kind: 'fresh', prompt: 'fixture' }),
    { ok: false, reason: 'domain_denied' });
  assert.equal(gateValue(gate.status(intent.repositoryId)).run?.phase, 'reserved');
  assert.equal(adapter.calls.length, 0);
});

test('lost startup response reconciles both ledgers; an orphan and a duplicate release cannot clear a slot', async t => {
  const f = ownedFixture(t);
  const { gate, intent, deps, audit, started, exited } = f;
  const lost = new FakeAgentAdapter(async () => { throw new Error('spawn_ack_lost'); });
  await assert.rejects(f.start(lost), /spawn_ack_lost/);
  assert.equal(lost.calls.length, 1);
  assert.deepEqual(gate.settle(intent.repositoryId, intent.gateRunId), { ok: false, reason: 'launch_binding' });
  const pending = await reconcileOwnedLaunch(deps, intent,
    { launch: null, completion: null, exit: null, observedAt: 102 }, audit);
  assert.equal(pending.reservation.status, 'reconciling');
  await assert.rejects(reconcileOwnedLaunch(deps, intent,
    { launch: { ...started, launchIntent: undefined }, completion: null, exit: null, observedAt: 102 }, audit),
  /launch_binding/);
  const complete = await reconcileOwnedLaunch(deps, intent,
    { launch: started, completion: candidate, exit: exited, observedAt: 103, checkpoint }, audit);
  assert.equal(complete.reservation.status, 'released');
  assert.equal(complete.task.status, 'verifying');
  const settled = { ...clear, settledRunId: intent.gateRunId };
  f.checks.observe({ ...settled, processes: [{ supervisor: 'absent' }] });
  assert.deepEqual(await settleOwnedLaunch(deps, intent), { ok: false, reason: 'orphan' });
  assert.equal(gateValue(gate.status(intent.repositoryId)).run?.phase, 'released');
  f.checks.observe(settled);
  gateValue(await settleOwnedLaunch(deps, intent));
  const next = gateValue(gate.reserve(intent.repositoryId, f.currentOwner));
  assert.deepEqual(await settleOwnedLaunch(deps, intent), { ok: false, reason: 'stale_run' });
  assert.equal(gateValue(gate.status(intent.repositoryId)).run?.id, next);
  assert.equal(lost.calls.length, 1);
});

test('store errors and lost commit responses require read-side reconciliation without spawn', async t => {
  for (const phase of ['binding_lost', 'domain_failed', 'domain_lost', 'gate_failed', 'gate_lost'] as const) {
    const f = ownedFixture(t);
    const { db, store, adapter, deps, gate, intent, audit, canceled } = f;
    if (phase === 'binding_lost') db.faults.afterCommit = () => { throw new Error('lost'); };
    if (phase === 'domain_failed') store.beforeCommit = async () => { throw new Error('failed'); };
    if (phase === 'domain_lost') store.afterCommit = async () => { throw new Error('lost'); };
    if (phase === 'gate_failed' || phase === 'gate_lost') {
      store.afterCommit = async () => {
        db.faults[phase === 'gate_failed' ? 'beforeCommit' : 'afterCommit'] = () => { throw new Error(phase); };
      };
    }
    await assert.rejects(f.start(), /failed|lost|unavailable/);
    store.beforeCommit = store.afterCommit = undefined;
    db.faults.beforeCommit = db.faults.afterCommit = undefined;
    assert.equal(adapter.calls.length, 0);
    const state = gateValue(gate.status(intent.repositoryId));
    assert.equal(state.run?.phase, phase === 'gate_lost' ? 'released' : 'reserved');
    assert.deepEqual(state.run?.intent, intent);
    assert.equal((await store.read(taskId))?.execution.reservation.status,
      phase === 'domain_failed' || phase === 'binding_lost' ? 'reserved' : 'launching');

    f.checks.observe({ ...clear, settledRunId: intent.gateRunId });
    assert.deepEqual(await settleOwnedLaunch(deps, intent), { ok: false, reason: 'launch_binding' });
    const interrupted = await reconcileOwnedLaunch(deps, intent,
      { launch: null, completion: null, exit: canceled, observedAt: 103 }, audit);
    assert.equal(interrupted.attempt.status, 'interrupted');
    gateValue(await settleOwnedLaunch(deps, intent));
    assert.equal(adapter.calls.length, 0);
  }
});

test('handoff and rollback fence every previously persisted launch epoch', async t => {
  const f = ownedFixture(t);
  const { gate, intent, deps, audit, canceled, adapter } = f;
  gateValue(gate.bindV2Launch(intent));
  await reconcileOwnedLaunch(deps, intent, { launch: null, completion: null, exit: canceled, observedAt: 103 }, audit);
  f.checks.observe({ ...clear, settledRunId: intent.gateRunId });
  gateValue(await settleOwnedLaunch(deps, intent));
  f.checks.observe(clear);
  const returned = f.transfer(f.currentOwner);
  assert.equal(returned.engine, 'v1');
  assert.notEqual(returned.epoch, v1.epoch);
  gateValue(gate.resume(intent.repositoryId, returned));
  assert.deepEqual(gate.reserve(intent.repositoryId, v1), { ok: false, reason: 'stale_owner' });
  await assert.rejects(f.start(), /stale_owner/);
  const next = f.transfer(returned);
  gateValue(gate.resume(intent.repositoryId, next));
  await assert.rejects(f.start(), /stale_owner/);
  assert.equal(adapter.calls.length, 0);
});

const storeIntent: LaunchIntent = { ...owner, repositoryId: '101', engine: 'v2', gateRunId: 'one', taskId, worktree };
const startedForStore = markRunning(beginLaunch(reserved(), facts, storeIntent), { ...launch, launchIntent: storeIntent });
const progressedForStore = ['first', 'second'].reduce((execution, messageRef, i) => recordAgentEvent(execution,
  { ...header, kind: 'progress', messageRef, sequence: i + 1 }, 102), startedForStore);
const releasedForStore = settleExecution(progressedForStore, complete({ kind: 'interrupted' }, 3),
  { ...exit, launchIntent: storeIntent }, 103);
const contradictionForStore = settleExecution(releasedForStore, null,
  { ...exit, kind: 'never_started_confirmed', launchIntent: storeIntent }, 104);
const otherTask = { ...queued, id: id<'task'>(51) };

function allocateForStore(task: Task, newAttemptId: Attempt['id'], newReservationId: Reservation['id']) {
  return reserveTask(task, { ...attempt, id: newAttemptId, number: task.attemptCount + 1,
    spec: { ...spec, attemptId: newAttemptId, reservationId: newReservationId, scope: { ...scope, taskId: task.id } },
  }, { ...reservation, taskId: task.id, id: newReservationId, attemptId: newAttemptId }, facts);
}

const conformanceFixture = {
  reserved: reserved(),
  sameAttemptOnOtherTask: allocateForStore(otherTask, attemptId, id<'reservation'>(52)),
  sameReservationOnOtherAttempt: allocateForStore(otherTask, id<'attempt'>(53), reservationId),
  running: progressedForStore,
  released: releasedForStore,
  releasedWithoutIntent: settleExecution(running(), complete({ kind: 'interrupted' }), exit, 103),
  contradictory: contradictionForStore,
  laterCompletion: { ...complete({ kind: 'candidate', checkpointId }, 4), occurredAt: 104 },
  next: allocateForStore(requeueTask(releasedForStore.task, 'human_recovery'), id<'attempt'>(53), id<'reservation'>(52)),
  intent: storeIntent,
  audit: { requestId: id<'request'>(54), actorId: 'store-conformance', reason: 'fixture', eventAt: 100, observedAt: 104 },
} as const;
executionStoreConformance('ExecutionStore conformance / SQLite', conformanceFixture, sqliteHarness);
executionStoreConformance('ExecutionStore conformance / Fake', conformanceFixture, async initial => {
  const store = new FakeExecutionStore(initial);
  return {
    store,
    audit: () => store.events,
    loseNextResponse(write) {
      const hook = write === 'commit' ? 'afterCommit' : 'afterAttemptCommit';
      store[hook] = async () => {
        store[hook] = undefined;
        throw new Error('response_lost');
      };
    },
  };
});

test('runtime start payloads require the correct shape and UTF-8 size for each continuation', () => {
  const nativeSpec: RunSpec = { ...spec, intent: { kind: 'native_resume', sessionId } };
  const handoffSpec: RunSpec = { ...spec, diff: finalDiff, intent: { kind: 'handoff', checkpointId } };
  const fresh = { kind: 'fresh', prompt: '再' };
  const native = { kind: 'native_resume', prompt: '再', nativeId: savedSession.nativeId };
  const handoff = { kind: 'handoff', prompt: '再', checkpoint };
  for (const [runSpec, valid, source] of [
    [spec, fresh, undefined], [nativeSpec, native, savedSession], [handoffSpec, handoff, checkpoint],
  ] as const) {
    assert.equal(startInputMatches(runSpec, valid, source), true);
    for (const invalid of [3, true, null, undefined, [], {}]) {
      assert.equal(startInputMatches(runSpec, invalid, source), false);
      assert.equal(startInputMatches(runSpec, { ...valid, prompt: invalid }, source), false);
      assert.equal(startInputMatches(runSpec, { ...valid, kind: invalid }, source), false);
    }
    assert.equal(startInputMatches(runSpec, { ...valid, extra: '' }, source), false);
  }
  for (const invalid of [3, true, null, undefined, [], {}, '']) {
    assert.equal(startInputMatches(nativeSpec, { ...native, nativeId: invalid }, savedSession), false);
    assert.equal(startInputMatches(handoffSpec, { ...handoff, checkpoint: invalid }, checkpoint), false);
  }
  for (const changes of [
    { remainingWork: [17] }, { remainingWork: new Array(1) }, { remainingWork: 'wrong' },
    { remainingWork: Object.assign([...checkpoint.remainingWork], { extra: 'unexpected' }) },
    { scope: null }, { diff: [] }, { worktree: {} }, { revision: '1' }, { artifactDigest: [] },
  ]) {
    assert.equal(startInputMatches(handoffSpec, { ...handoff, checkpoint: { ...checkpoint, ...changes } }, checkpoint), false);
  }
  const nativeBytes = new TextEncoder().encode(native.nativeId).length + 3;
  const handoffBytes = new TextEncoder().encode(JSON.stringify([handoff.prompt, checkpoint.remainingWork])).length;
  for (const [runSpec, valid, source, bytes] of [
    [spec, fresh, undefined, 3], [nativeSpec, native, savedSession, nativeBytes],
    [handoffSpec, handoff, checkpoint, handoffBytes],
  ] as const) {
    assert.equal(startInputMatches({ ...runSpec, maxInputBytes: bytes }, valid, source), true);
    assert.equal(startInputMatches({ ...runSpec, maxInputBytes: bytes - 1 }, valid, source), false);
  }
});

for (const Store of [FakeExecutionStore, FixtureStore]) test(Store.name + ' live delivery, import and both CAS paths reject invalid payloads even with matching journal edits', async t => {
  const session = { ...savedSession, status: 'active' } as const;
  const audit = { requestId: id<'request'>(55), actorId: 'test', reason: 'observe', eventAt: 101, observedAt: 102 };
  const live = new Store([{ revision: 1, execution: startedForStore }]);
  const history = new Store([{ revision: 1, execution: releasedForStore }]);
  t.after(() => {
    if (live instanceof FixtureStore) live.close();
    if (history instanceof FixtureStore) history.close();
  });
  const before = await history.readAttempt(storeIntent);
  assert.ok(before);
  const variants = [
    { kind: 'progress', messageRef: '' },
    { kind: 'quota', observation: { ...quota, observedAt: 103 } },
    { kind: 'quota', observation: { ...quota, sequence: 0 } },
    { kind: 'quota', observation: { ...quota, validUntil: quota.observedAt } },
    { kind: 'quota', observation: { ...quota, poolId: id<'quotaPool'>(99) } },
    { kind: 'complete', outcome: { kind: 'failed', error: { kind: 'quota_limited', evidence: 'structured',
      diagnosticRef: 'other', poolId: id<'quotaPool'>(99), resetsAt: null } } },
    ...[{ taskId: id<'task'>(99) }, { createdBy: id<'attempt'>(99) }, { namespace: 'other' }, { nativeId: '' },
      { worktree: { ...worktree, gitCommonDirIdentity: 'other' } },
      ...[{ generation: 9 }, { accountId: id<'account'>(99) }, { profileId: id<'authProfile'>(99) }].map(change =>
        ({ route: { ...route, backend: { ...route.backend, profile: { ...profile, ...change } } } })),
    ].map(change => ({ kind: 'session' as const, session: { ...session, ...change } })),
  ] as const;
  for (const variant of variants) {
    for (const base of [startedForStore, releasedForStore]) {
      const sequence = base.attempt.lastSequence + 1;
      const bad = { ...header, ...variant, sequence };
      const deliver = (event: typeof bad | Completion | (AgentEventHeader & { kind: 'progress'; messageRef: string })) =>
        event.kind === 'complete' ? settleExecution(base, event, null, 102) : recordAgentEvent(base, event, 102);
      assert.throws(() => deliver(bad));
      const valid = deliver(bad.kind === 'complete' ? complete({ kind: 'interrupted' }, sequence)
        : { ...header, kind: 'progress', sequence, messageRef: 'ok' });
      // Mutate the authoritative input as well as the materialized event list.
      const forged = JSON.parse(JSON.stringify(valid));
      const command = forged.journal.commands.at(-1);
      command[bad.kind === 'complete' ? 'completion' : 'event'] = bad;
      forged.events[forged.events.length - 1] = bad;
      assert.throws(() => new Store([{ revision: 2, execution: forged }]));
      if (base === startedForStore) await assert.rejects(live.commit(1, { revision: 2, execution: forged }, audit));
      else await assert.rejects(history.commitReleasedAttempt(before.revision, forged, 'pending', audit));
    }
  }
  assert.deepEqual(await history.readAttempt(storeIntent), before);
  assert.deepEqual(await live.read(taskId), { revision: 1, execution: startedForStore });
  assert.deepEqual([...live.events, ...history.events], []);
});

test('conflict quarantines all event types once without advancing the accepted projection', async () => {
  const audit = { requestId: id<'request'>(55), actorId: 'test', reason: 'observe', eventAt: 101, observedAt: 102 };
  const accepted = recordAgentEvent(startedForStore, { ...header, kind: 'progress', messageRef: 'first' }, 102);
  let state = recordAgentEvent(accepted, { ...header, kind: 'progress', messageRef: 'other' }, 102);
  const store = new FakeExecutionStore([{ revision: 1, execution: state }]);
  let revision = 1;
  for (const event of [
    { ...header, kind: 'session', session: { ...savedSession, status: 'active' }, sequence: 2 },
    { ...header, kind: 'quota', observation: quota, sequence: 3 },
    { ...header, kind: 'progress', messageRef: 'late', sequence: 4 },
    complete({ kind: 'interrupted' }, 5), complete({ kind: 'unknown' }, 5),
  ] as const) {
    const deliver = (current: typeof state) => event.kind === 'complete'
      ? settleExecution(current, event, null, 102) : recordAgentEvent(current, event, 102);
    state = deliver(state);
    await store.commit(revision, { revision: revision + 1, execution: state }, audit);
    revision++;
    const reloaded = (await store.read(taskId))!.execution;
    assert.strictEqual(deliver(reloaded), reloaded);
    assert.deepEqual(reloaded.attempt, state.attempt);
    assert.equal(reloaded.attempt.lastSequence, 1);
    assert.equal(reloaded.attempt.completion, null);
    assert.equal(reloaded.task.sessionId, null);
    assert.equal(reloaded.events?.length, revision + 1);
    assert.equal(await store.launchBlocked(storeIntent), true);
  }
});

test('a stable Session UUID cannot be rebound to another native session', () => {
  const event = { ...header, kind: 'session', session: { ...savedSession, status: 'active' } } as const;
  const active = recordAgentEvent(startedForStore, event, 102);
  const changed = { ...event, session: { ...event.session, nativeId: 'another' } };
  assert.throws(() => recordAgentEvent(active, { ...changed, sequence: 2 }, 102), /session_binding/);
  const native = reserveTask({ ...queued, sessionId }, { ...attempt,
    spec: { ...spec, intent: { kind: 'native_resume', sessionId } } }, reservation, facts);
  const resumed = markRunning(beginLaunch(native, { ...facts, continuation: { kind: 'native_resume', session: savedSession },
    capabilities: [capability, { ...capability, operation: 'native_resume' }] }), launch);
  assert.throws(() => recordAgentEvent(resumed, changed, 102), /session_binding/);
  assert.equal(recordAgentEvent(resumed, event, 102).attempt.sessionId, sessionId);
});

test('post-release decisions survive import without changing the Attempt or accepting a forged projection', async () => {
  const audit = { requestId: id<'request'>(55), actorId: 'test', reason: 'publish', eventAt: 101, observedAt: 102 };
  const execution = settleExecution(startedForStore, candidate, { ...exit, launchIntent: storeIntent }, 102, checkpoint);
  const store = new FakeExecutionStore([{ revision: 1, execution }]);
  const frozen = await store.readAttempt(storeIntent);
  const preflight = { checkpoint, verification, currentDiff: finalDiff,
    currentPolicyRevision: 2, requiredApprovals: [], approvals: [], now: 103 };
  await assert.rejects(store.commitTask(taskId, 1, { kind: 'prepare',
    facts: { ...preflight, checkpoint: { ...checkpoint, artifactDigest: 'replaced' } } }, audit), /verification_binding/);
  await store.commitTask(taskId, 1, { kind: 'prepare', facts: preflight }, audit);
  const snapshot = await store.read(taskId);
  assert.ok(snapshot);
  assert.equal(snapshot.execution.task.status, 'publishing');
  assert.deepEqual(await store.readAttempt(storeIntent), frozen);
  const restored = new FakeExecutionStore([snapshot]);
  assert.deepEqual(await restored.readAttempt(storeIntent), frozen);
  assert.throws(() => new FakeExecutionStore([{ ...snapshot, taskCommands: [] }]));
  await assert.rejects(store.commitTask(taskId, 2, { kind: 'exhaust', checkpoint, verification }, audit));
  assert.deepEqual(await store.read(taskId), snapshot);
  assert.deepEqual(store.events, [audit]);
});

function temporaryDb(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'v2-25-'));
  t.after(() => rmSync(dir, { recursive: true }));
  return join(dir, 'test.db');
}

function processWrite(path: string, mode: string, input: unknown = {}) {
  return new Promise<number | null>((resolve, reject) => {
    const child = spawn(process.execPath, ['test/fixtures/sqlite-writer.ts', path, mode, JSON.stringify(input)],
      { stdio: ['ignore', 'ignore', 'pipe'] });
    let error = '';
    child.stderr.on('data', data => { error += data; });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (signal === 'SIGKILL' || code === 0 || code === 2) resolve(code);
      else reject(new Error(error));
    });
  });
}

test('SQLite serializes separate processes and recovers only complete WAL commits', async t => {
  const path = temporaryDb(t);
  const initial = { revision: 1, execution: reserved() };
  const { audit } = conformanceFixture;
  const store = new SQLiteExecutionStore(path);
  try {
    assert.equal(await processWrite(path, 'before', { initial, audit }), null);
    assert.equal(await store.read(taskId), null);
    assert.deepEqual(store.outbox(), []);
    assert.equal(await processWrite(path, 'after', { initial, audit }), null);
    assert.deepEqual(await store.read(taskId), initial);
    assert.deepEqual(store.events, [audit]);
    assert.equal(store.outbox().length, 1);
    store.verify();
  } finally { store.close(); }

  const other = temporaryDb(t);
  const race = new SQLiteExecutionStore(other);
  try {
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => processWrite(other, 'race',
      { initial: i % 2 ? initial : { revision: 1, execution: conformanceFixture.sameReservationOnOtherAttempt }, audit })));
    assert.equal(results.filter(code => code === 0).length, 1);
    assert.equal(race.events.length, 1);
    race.verify();
    await Promise.all(Array.from({ length: 5 }, (_, i) => processWrite(other, 'lock', i)));
    const log = readFileSync(other + '.log', 'utf8').trim().split('\n');
    assert.equal(log.length, 10);
    for (let i = 0; i < log.length; i += 2) assert.equal(log[i], log[i + 1]);
  } finally { race.close(); }
});

// Use the deterministic run ID from the shared store fixture.
async function claimForStore(store: SQLiteExecutionStore) {
  const { audit, intent } = conformanceFixture;
  const repo = intent.repositoryId;
  const current = { engine: intent.engine, epoch: intent.ownerEpoch };
  const gate = new OwnershipGate(store.ledger, fixtureChecks().checks);
  store.ledger.initialize(repo, current);
  gateValue(gate.resume(repo, current));
  store.ledger.transaction(repo, entry => entry.write({ ...entry.read()!, run: { id: intent.gateRunId, phase: 'reserved' } }));
  await store.registerLaunchIntent(intent, 1, audit);
  gateValue(gate.bindV2Launch(intent));
  await store.commit(1, { revision: 2, execution: beginLaunch(reserved(), facts, intent) }, audit);
  gateValue(await gate.releaseV2ForLaunch(intent, store, 2, () => facts, { kind: 'fresh', prompt: 'fixture' }));
}

test('SQLite rejects legacy and newer schemas, partial imports and changed journals', async t => {
  for (const ddl of ['CREATE TABLE ownership(repo,state)', 'PRAGMA user_version=2',
    'PRAGMA application_id=25001; PRAGMA user_version=1']) {
    const path = temporaryDb(t);
    const db = new DatabaseSync(path);
    db.exec(ddl);
    db.close();
    assert.throws(() => new SQLiteExecutionStore(path), /unsupported_database/);
  }
  const store = new SQLiteExecutionStore(temporaryDb(t));
  const target = new SQLiteExecutionStore(temporaryDb(t));
  try {
    const { audit } = conformanceFixture;
    await store.commit(0, { revision: 1, execution: reserved() }, audit);
    await claimForStore(store);
    await store.commit(2, { revision: 3, execution: progressedForStore }, audit);
    const snapshot = store.snapshot();
    const edited = structuredClone(progressedForStore);
    Object.assign(edited.journal!.commands.at(-1)!, { observedAt: 103 });
    await assert.rejects(store.commit(3, { revision: 4, execution: edited }, audit));
    assert.deepEqual(store.snapshot().archive, snapshot.archive);
    assert.throws(() => target.importSnapshot(JSON.parse(JSON.stringify([progressedForStore]))));
    for (const bad of ['projection','missing','order']) {
      const copy = structuredClone(snapshot.archive);
      const last = copy.entries.at(-1)!;
      if (bad === 'projection' && 'value' in last.change) Object.assign(last.change.value.execution.attempt, { lastSequence: 99 });
      if (bad === 'missing') last.append.pop();
      if (bad === 'order') last.append.reverse();
      assert.throws(() => target.importSnapshot(copy));
      assert.deepEqual(target.events, []);
      assert.deepEqual(target.outbox(), []);
      assert.equal(await target.read(taskId), null);
    }
    target.importSnapshot(snapshot.archive);
    target.importSnapshot(snapshot.archive);
    assert.deepEqual(await target.read(taskId), await store.read(taskId));
  } finally { store.close(); target.close(); }
});

test('SQLite recovers a Gate receipt between commits and restores all history, inbox, decisions and outbox', async t => {
  const path = temporaryDb(t);
  const store = new SQLiteExecutionStore(path);
  const checks = fixtureChecks();
  const gate = new OwnershipGate(store.ledger, checks.checks);
  const repo = '101';
  const { audit } = conformanceFixture;
  const withAdmission = admissionFor(path);
  const deps = { store, gate, withAdmission, repositoryIdFor: () => repo, dispatchFacts: () => facts };
  const current = { engine: 'v2', epoch: owner.ownerEpoch } as const;
  const restored = new SQLiteExecutionStore(temporaryDb(t));
  try {
    store.ledger.initialize(repo, current);
    gateValue(gate.resume(repo, current));
    const intent = { ...storeIntent, gateRunId: gateValue(gate.reserve(repo, current)) };
    await store.commit(0, { revision: 1, execution: reserved() }, audit);
    await store.registerLaunchIntent(intent, 1, audit);
    assert.equal(await store.readAttempt({ ...intent, fence: 'other' }), null);
    assert.deepEqual(gate.bindV2Launch({ ...intent, ownerEpoch: 'old' }), { ok: false, reason: 'stale_owner' });
    const canceled = { ...exit, launchIntent: intent, kind: 'never_started_confirmed' } as const;
    const evidence = { launch: null, completion: null, exit: canceled, observedAt: 103 };
    await assert.rejects(reconcileOwnedLaunch(deps, intent, evidence, audit));
    checks.observe({ ...clear, settledRunId: intent.gateRunId });
    const released = await reconcileOwnedLaunch(deps, intent, evidence, audit);
    const prior = await store.readAttempt(intent);
    assert.ok(prior);
    await assert.rejects(store.commitReleasedAttempt(prior.revision, released, 'confirmed', audit), /missing_gate_receipt/);
    const clearGate = { intent, audit, target: 'INSERT INTO cleared' };
    const confirm = { intent, audit, target: 'INSERT INTO attempts' };
    assert.equal(await processWrite(path, 'before', clearGate), null);
    assert.equal(store.ledger.cleared(repo, intent.gateRunId), null);
    assert.equal(gateValue(gate.status(repo)).run?.id, intent.gateRunId);
    assert.equal(await processWrite(path, 'after', clearGate), null);
    assert.equal(await processWrite(path, 'before', confirm), null);
    assert.equal(store.ledger.cleared(repo, intent.gateRunId)?.launchPermitted, false);
    assert.equal((await store.readAttempt(intent))?.gateRelease, 'pending');
    assert.equal(await store.launchBlocked(intent), true);
    assert.equal(await processWrite(path, 'after', confirm), null);
    assert.equal((await store.readAttempt(intent))?.gateRelease, 'confirmed');
    const reopened = new SQLiteExecutionStore(path);
    try {
      gateValue(await settleOwnedLaunch({ ...deps, store: reopened,
        gate: new OwnershipGate(reopened.ledger, checks.checks) }, intent, audit));
    } finally { reopened.close(); }
    assert.equal(await store.launchBlocked(intent), false);
    await store.commitTask(taskId, 2, { kind: 'requeue', cause: 'human_recovery' }, audit);
    const snapshot = await store.read(taskId);
    assert.ok(snapshot);
    const next = allocateForStore(snapshot.execution.task, id<'attempt'>(53), id<'reservation'>(52));
    await store.commit(3, { revision: 4, execution: next }, audit);
    const late = { ...evidence, launch: { ...launch, launchIntent: intent }, exit: null };
    const message = { id: 'late', intent, evidence: late };
    store.receive(message);
    store.receive(message);
    assert.equal(await store.launchBlocked(intent), true);
    await reconcileOwnedLaunch(deps, intent, late, audit);
    assert.equal(gateValue(gate.status(repo)).paused, true);
    assert.equal((await store.readAttempt(intent))?.execution.evidenceConflict, true);
    assert.deepEqual(await store.read(taskId), { revision: 4, execution: next });
    store.delivered(store.outbox()[0]!.id);
    const digest = await store.backup(path + '.archive');
    await assert.rejects(restored.restore(path + '.archive', 'wrong'));
    await restored.restore(path + '.archive', digest);
    await restored.restore(path + '.archive', digest);
    assert.deepEqual(restored.snapshot().archive, store.snapshot().archive);
    assert.deepEqual(restored.events, store.events);
    assert.deepEqual(restored.outbox(), store.outbox());
    assert.deepEqual(restored.pending(), [message]);
    assert.deepEqual(await restored.readAttempt(intent), await store.readAttempt(intent));
    assert.deepEqual(await restored.read(taskId), await store.read(taskId));
    restored.processed('late');
    assert.equal(await restored.launchBlocked(intent), true);
    restored.verify();
  } finally { store.close(); restored.close(); }
});

test('SQLite WAL snapshot sets its observation cutoff after pinning a consistent read', async t => {
  const path = temporaryDb(t);
  const store = new SQLiteExecutionStore(path);
  try {
    const writer = processWrite(path, 'telemetry');
    let previous = 0;
    do {
      const { archive, observedAt } = store.snapshot();
      assert.ok(archive.entries.length >= previous);
      for (const [i, { change }] of archive.entries.entries()) {
        assert.ok(change.kind === 'gate' && change.repo.endsWith(String(i)));
        assert.ok(Number(change.repo.slice(0, 13)) <= observedAt);
      }
      previous = archive.entries.length;
      if (await Promise.race([writer, new Promise(resolve => setTimeout(resolve, 3, -1))]) === 0) break;
    } while (previous < 50);
    assert.equal(await writer, 0);
    assert.equal(store.snapshot().archive.entries.length, 50);
    store.verify();
  } finally { store.close(); }
});

test('SQLite Gate transfer and launch survive reload, conflicting sequences retain both reports once', async t => {
  const path = temporaryDb(t);
  const store = new SQLiteExecutionStore(path);
  const checks = fixtureChecks();
  const gate = new OwnershipGate(store.ledger, checks.checks);
  const repo = '101';
  const { audit } = conformanceFixture;
  try {
    store.ledger.initialize(repo, v1);
    const handoff = gateValue(gate.beginHandoff(repo, v1));
    checks.approve(handoff, gateValue(gate.reconcile(repo, handoff)));
    const current = gateValue(gate.commitHandoff(repo, handoff, handoff));
    gateValue(gate.resume(repo, current));
    const intent = { ...storeIntent, ownerEpoch: current.epoch, gateRunId: gateValue(gate.reserve(repo, current)) };
    const execution = reserveTask(queued, attempt, { ...reservation, ownerEpoch: current.epoch }, facts);
    await store.commit(0, { revision: 1, execution }, audit);
    const adapter = new FakeAgentAdapter(async () => fakeRun().run);
    const deps = { store, gate, withAdmission: admissionFor(path), repositoryIdFor: () => repo,
      dispatchFacts: () => ({ ...facts, ownerEpoch: current.epoch }) };
    const start = () => startOwnedExecution(deps, intent, adapter, { kind: 'fresh', prompt: 'fixture' }, audit);
    await Promise.allSettled([start(), start()]);
    assert.equal(adapter.calls.length, 1);
    const events = ['first','other','other'].map(messageRef => ({ ...header, kind: 'progress' as const, messageRef }));
    const result = await reconcileOwnedLaunch(deps, intent, {
      launch: { ...launch, launchIntent: intent, ownerEpoch: current.epoch }, completion: null, exit: null,
      events, observedAt: 102,
    }, audit);
    assert.deepEqual(result.events, events.slice(0, 2));
    assert.equal(result.attempt.lastSequence, 1);
    assert.equal(result.evidenceConflict, true);
    assert.equal((await settleOwnedLaunch(deps, intent, audit)).ok, false);
    const copy = new SQLiteExecutionStore(temporaryDb(t));
    try {
      copy.importSnapshot(store.verify());
      assert.deepEqual(await copy.readAttempt(intent), await store.readAttempt(intent));
      assert.equal(copy.ledger.transaction(repo, entry => entry.read())?.run?.id, intent.gateRunId);
    } finally { copy.close(); }
  } finally { store.close(); }
});

test('SQLite appends only new command and event rows per progress CAS', async t => {
  const path = temporaryDb(t);
  const store = new SQLiteExecutionStore(path);
  const { audit } = conformanceFixture;
  try {
    await store.commit(0, { revision: 1, execution: reserved() }, audit);
    await claimForStore(store);
    let execution = startedForStore;
    await store.commit(2, { revision: 3, execution }, audit);
    const offset = store.snapshot().archive.entries.length;
    const samples = [];
    for (let i = 1; i <= 200; i++) {
      execution = recordAgentEvent(execution, { ...header, sequence: i, kind: 'progress', messageRef: 'fixture' }, 102);
      const start = performance.now();
      await store.commit(i + 2, { revision: i + 3, execution }, audit);
      samples.push(performance.now() - start);
    }
    const start = performance.now();
    const archive = store.verify();
    const elapsed = performance.now() - start;
    assert.ok(archive.entries.slice(offset).every(entry => entry.append.length === 2));
    samples.sort((a, b) => a - b);
    t.diagnostic(JSON.stringify({ n: samples.length, medianMs: samples[99], p95Ms: samples[189],
      verifyMs: elapsed, archiveBytes: Buffer.byteLength(JSON.stringify(archive)) }));
  } finally { store.close(); }
});

test('SQLite holds Session and Checkpoint identities across Tasks and retains the first journal', async t => {
  const path = temporaryDb(t);
  const store = new SQLiteExecutionStore(path);
  const { audit } = conformanceFixture;
  try {
    for (const first of [true, false]) {
      const initial = first ? reserved() : allocateForStore(otherTask, id<'attempt'>(90), id<'reservation'>(91));
      const aid = initial.attempt.id;
      const tid = initial.task.id;
      const claimed = beginLaunch(initial, facts);
      const receipts = { ...owner, attemptId: aid, reservationId: initial.reservation.id };
      const active = markRunning(claimed, { ...launch, ...receipts });
      const event = { ...header, attemptId: aid, kind: 'session', session: { ...savedSession, status: 'active',
        createdBy: aid, taskId: tid } } as const;
      const observed = recordAgentEvent(active, event, 102);
      const sealed = { ...checkpoint, attemptId: aid, scope: initial.attempt.spec.scope };
      const released = settleExecution(observed, { ...candidate, attemptId: aid, sequence: 2 },
        { ...exit, ...receipts }, 103, sealed);
      await store.commit(0, { revision: 1, execution: initial }, audit);
      await store.commit(1, { revision: 2, execution: claimed }, audit);
      if (first) {
        await store.commit(2, { revision: 3, execution: released }, audit);
        continue;
      }
      const before = store.snapshot().archive;
      await assert.rejects(store.commit(2, { revision: 3, execution: observed }, audit), /session_binding/);
      const collision = settleExecution(active, { ...candidate, attemptId: aid }, { ...exit, ...receipts }, 103, sealed);
      await assert.rejects(store.commit(2, { revision: 3, execution: collision }, audit), /checkpoint_binding/);
      assert.deepEqual(store.verify(), before);
    }
    const db = new DatabaseSync(path);
    try {
      assert.throws(() => db.exec("UPDATE journal SET item='{}'"), /immutable_entry/);
      assert.throws(() => db.exec('DELETE FROM changes'), /retain_change/);
      db.exec('UPDATE outbox SET delivered=1');
      assert.throws(() => store.verify(), /projection_mismatch:outbox/);
    } finally { db.close(); }
  } finally { store.close(); }
});

test('SQLite checks the entire catalog at open and again inside live transactions', async t => {
  for (const ddl of [
    ...['outbox', 'audit', 'journal', 'changes'].map(table =>
      'CREATE TRIGGER sqliteXskip BEFORE INSERT ON ' + table + ' BEGIN SELECT RAISE(IGNORE); END'),
    'CREATE VIEW sqliteXview AS SELECT * FROM audit', 'CREATE TABLE sqliteXextra(id)',
    'CREATE INDEX sqliteXindex ON ownership(state)', 'DROP INDEX outstanding', 'DROP TRIGGER immutable_entry',
    'DROP TABLE outbox; CREATE TABLE outbox(id INTEGER PRIMARY KEY, delivered INTEGER NOT NULL DEFAULT 0) STRICT',
    'DROP TABLE reservations; CREATE TABLE reservations(id TEXT PRIMARY KEY, task TEXT, attempt TEXT) STRICT',
    'PRAGMA application_id=1', 'PRAGMA user_version=2',
  ]) {
    const path = temporaryDb(t);
    const store = new SQLiteExecutionStore(path);
    const raw = new DatabaseSync(path);
    try {
      raw.exec('ANALYZE');
      store.verify();
      raw.exec(ddl);
      assert.throws(() => new SQLiteExecutionStore(path), /unsupported_database/);
      assert.throws(() => store.verify(), /unsupported_database/);
      assert.throws(() => store.importSnapshot({ version: 1, entries: [] }), /unsupported_database/);
      await assert.rejects(store.commit(0, { revision: 1, execution: reserved() }, conformanceFixture.audit),
        /unsupported_database/);
      assert.equal(raw.prepare('SELECT count(*) n FROM changes').get()?.n, 0);
    } finally { raw.close(); store.close(); }
  }
});

test('SQLite restore rejects orphan rows, rolls back final verification failure and checks retries', async t => {
  const path = temporaryDb(t);
  const source = new SQLiteExecutionStore(temporaryDb(t));
  const target = new SQLiteExecutionStore(path);
  const raw = new DatabaseSync(path);
  try {
    await source.commit(0, { revision: 1, execution: reserved() }, conformanceFixture.audit);
    const archive = source.verify();
    const digest = await source.backup(path + '.archive');
    raw.prepare('INSERT INTO ownership VALUES (?,?)').run('101', JSON.stringify({ owner: v1, paused: false, run: null, handoff: null }));
    await assert.rejects(target.restore(path + '.archive', digest), /nonempty_target/);
    assert.equal(raw.prepare('SELECT count(*) n FROM ownership').get()?.n, 1);
    assert.deepEqual(target.events, []);
    assert.deepEqual(target.outbox(), []);
    assert.equal(await target.read(taskId), null);
    raw.exec('DELETE FROM ownership');
    // Fault after rows are copied but before the destination integrity check.
    const prepare = DatabaseSync.prototype.prepare;
    let injected = false;
    DatabaseSync.prototype.prepare = function(sql) {
      if (sql === 'PRAGMA integrity_check' && prepare.call(this, 'PRAGMA journal_mode').get()?.journal_mode === 'wal') {
        assert.equal(prepare.call(this, 'SELECT count(*) n FROM outbox').get()?.n, 1);
        this.exec('DELETE FROM outbox');
        injected = true;
      }
      return prepare.call(this, sql);
    };
    try {
      await assert.rejects(target.restore(path + '.archive', digest), /projection_mismatch:outbox/);
    } finally { DatabaseSync.prototype.prepare = prepare; }
    assert.ok(injected);
    assert.deepEqual(target.verify().entries, []);
    target.importSnapshot(archive);
    await target.restore(path + '.archive', digest);
    raw.exec('DELETE FROM outbox');
    assert.throws(() => target.importSnapshot(archive), /projection_mismatch:outbox/);
    assert.deepEqual(target.outbox(), []);
    await assert.rejects(target.backup(path + '.bad'), /projection_mismatch:outbox/);
  } finally { raw.close(); target.close(); source.close(); }
});

test('SQLite validates Gate operations against each committed Domain prefix, including low-level writes', async t => {
  const path = temporaryDb(t);
  const store = new SQLiteExecutionStore(path);
  const target = new SQLiteExecutionStore(temporaryDb(t));
  const { intent, audit } = conformanceFixture;
  const repo = intent.repositoryId;
  const current = { engine: intent.engine, epoch: intent.ownerEpoch };
  const gate = new OwnershipGate(store.ledger, fixtureChecks().checks);
  try {
    await store.commit(0, { revision: 1, execution: reserved() }, audit);
    store.ledger.initialize(repo, current);
    gateValue(gate.resume(repo, current));
    const run = { id: intent.gateRunId, phase: 'reserved' } as const;
    store.ledger.transaction(repo, entry => entry.write({ ...entry.read()!, run }));
    assert.equal(gate.bindV2Launch(intent).ok, false);
    await assert.rejects(store.registerLaunchIntent({ ...intent, gateRunId: 'other' }, 1, audit));
    await store.registerLaunchIntent(intent, 1, audit);
    for (const drift of [{ fence: 'other' }, { workerId: id<'worker'>(88) }, { taskId: otherTask.id },
      { reservationId: id<'reservation'>(88) }, { attemptId: id<'attempt'>(88) }]) {
      assert.equal(gate.bindV2Launch({ ...intent, ...drift }).ok, false);
    }
    gateValue(gate.bindV2Launch(intent));
    const bound = store.verify();
    const permit = { ...gateValue(gate.status(repo)), run: { ...run, intent, phase: 'released' as const } };
    const write = (revision: number) => store.ledger.transaction(repo, entry =>
      entry.write(permit, undefined, undefined, revision));
    assert.throws(() => write(1), /claim_not_committed/);
    const forged = structuredClone(bound);
    Object.assign(forged.entries.at(-1)!.change, { state: permit });
    assert.throws(() => target.importSnapshot(forged), /invalid_ownership/);
    Object.assign(forged.entries.at(-1)!.change, { state: gateValue(gate.status(repo)) });
    forged.entries.push({ change: { kind: 'gate', repo, state: permit, launchRevision: 1 }, append: [] });
    assert.throws(() => target.importSnapshot(forged), /claim_not_committed/);
    assert.deepEqual(store.verify(), bound);
    await store.commit(1, { revision: 2, execution: beginLaunch(reserved(), facts, intent) }, audit);
    assert.throws(() => write(1), /claim_not_committed/);
    await assert.rejects(store.commit(2, { revision: 3, execution: startedForStore }, audit), /unpermitted_launch/);
    const claimed = store.verify();
    gateValue(gate.pause(repo, current));
    assert.throws(() => write(2));
    assert.throws(() => store.ledger.transaction(repo, entry => entry.write({ ...entry.read()!, paused: false })));
    target.importSnapshot(claimed);
    const msg = { id: 'pending', intent, evidence: { launch: { ...launch, launchIntent: intent },
      completion: null, exit: null, observedAt: 104 } };
    target.receive(msg);
    assert.throws(() => target.processed(msg.id), /unrecorded_evidence/);
    assert.throws(() => target.ledger.transaction(repo, entry => entry.write(permit, undefined, undefined, 2)), /launch_blocked/);
    assert.deepEqual(target.pending(), [msg]);
    target.verify();
    const raw = new DatabaseSync(path);
    try {
      raw.prepare('INSERT INTO changes(payload) VALUES (?)').run(JSON.stringify(forged.entries.at(-1)!.change));
      assert.throws(() => store.verify(), /invalid_ownership/);
    } finally { raw.close(); }
  } finally { target.close(); store.close(); }
});

test('SQLite holds the Gate until pending evidence for the exact run is durably accounted for', async t => {
  for (const conflict of [false, true]) {
    const path = temporaryDb(t);
    const store = new SQLiteExecutionStore(path);
    try {
      const { audit, intent } = conformanceFixture;
      const repo = intent.repositoryId;
      const current = { engine: intent.engine, epoch: intent.ownerEpoch };
      const checks = fixtureChecks();
      const gate = new OwnershipGate(store.ledger, checks.checks);
      const deps = { store, gate, withAdmission: admissionFor(path), repositoryIdFor: () => repo, dispatchFacts: () => facts };
      store.ledger.initialize(repo, current);
      gateValue(gate.resume(repo, current));
      store.ledger.transaction(repo, entry => entry.write({ ...entry.read()!, run: { id: intent.gateRunId, phase: 'reserved' } }));
      await store.commit(0, { revision: 1, execution: reserved() }, audit);
      await store.registerLaunchIntent(intent, 1, audit);
      const canceled = { ...exit, launchIntent: intent, kind: 'never_started_confirmed' } as const;
      const evidence = { launch: null, completion: null, exit: canceled, observedAt: 103 };
      checks.observe({ ...clear, settledRunId: intent.gateRunId });
      store.receive({ id: 'cancel', intent, evidence });
      await reconcileOwnedLaunch(deps, intent, evidence, audit);
      assert.throws(() => store.processed('cancel'), /missing_gate_receipt/);
      if (conflict) {
        store.receive({ id: 'started', intent, evidence: { ...evidence, launch: { ...launch, launchIntent: intent }, exit: null } });
        const before = store.verify();
        assert.equal((await settleOwnedLaunch(deps, intent, audit)).ok, false);
        assert.deepEqual(store.verify(), before);
        assert.equal(store.ledger.cleared(repo, intent.gateRunId), null);
      } else {
        gateValue(await settleOwnedLaunch(deps, intent, audit));
        store.processed('cancel');
        store.processed('cancel');
        assert.deepEqual(store.pending(), []);
        store.verify();
      }
    } finally { store.close(); }
  }
});

async function inboxAttempt(t: Parameters<typeof temporaryDb>[0]) {
  const path = temporaryDb(t);
  const store = new SQLiteExecutionStore(path);
  t.after(() => store.close());
  const checks = fixtureChecks();
  const gate = new OwnershipGate(store.ledger, checks.checks);
  const { audit } = conformanceFixture;
  const repo = storeIntent.repositoryId;
  const current = { engine: storeIntent.engine, epoch: storeIntent.ownerEpoch };
  const deps = { store, gate, withAdmission: admissionFor(path), repositoryIdFor: () => repo, dispatchFacts: () => facts };
  store.ledger.initialize(repo, current);
  gateValue(gate.resume(repo, current));
  const intent = { ...storeIntent, gateRunId: gateValue(gate.reserve(repo, current)) };
  await store.commit(0, { revision: 1, execution: reserved() }, audit);
  await store.registerLaunchIntent(intent, 1, audit);
  gateValue(gate.bindV2Launch(intent));
  await store.commit(1, { revision: 2, execution: beginLaunch(reserved(), facts, intent) }, audit);
  gateValue(await gate.releaseV2ForLaunch(intent, store, 2, () => facts, { kind: 'fresh', prompt: 'fixture' }));
  checks.observe({ ...clear, settledRunId: intent.gateRunId });
  const progress = { ...header, kind: 'progress', messageRef: 'ref' } as const;
  const observation = { ...header, kind: 'quota', sequence: 2, observation: { ...quota, observedAt: 104 } } as const;
  const message = { launch: { ...launch, launchIntent: intent }, exit: { ...exit, launchIntent: intent },
    events: [progress, observation], completion: { ...candidate, sequence: 3, occurredAt: 105 }, checkpoint, observedAt: 109 };
  async function apply(key: string, evidence: Parameters<typeof store.receive>[0]['evidence']) {
    store.receive({ id: key, intent, evidence });
    return reconcileOwnedLaunch(deps, intent, evidence, audit);
  }
  const settle = () => settleOwnedLaunch(deps, intent, audit);
  const reserve = () => gate.reserve(repo, current);
  const hold = async () => {
    const before = store.verify();
    assert.throws(() => store.processed('invalid'), /unrecorded_evidence/);
    assert.equal((await settle()).ok, false);
    assert.equal(store.ledger.cleared(repo, intent.gateRunId), null);
    assert.equal((await store.readAttempt(intent))?.gateRelease, 'pending');
    assert.equal(reserve().ok, false);
    assert.deepEqual(store.verify(), before);
    const restored = new SQLiteExecutionStore(temporaryDb(t));
    try {
      restored.importSnapshot(before);
      restored.importSnapshot(before);
      assert.deepEqual(restored.pending(), store.pending());
      assert.throws(() => restored.processed('invalid'), /unrecorded_evidence/);
      assert.deepEqual(restored.verify(), before);
      const forged = structuredClone(before);
      forged.entries.push({ change: { kind: 'processed', id: 'invalid' }, append: [] });
      assert.throws(() => restored.importSnapshot(forged), /unrecorded_evidence/);
      assert.deepEqual(restored.verify(), before);
    } finally { restored.close(); }
  };
  return { store, gate, repo, intent, apply, message, settle, reserve, hold };
}

for (const wrong of ['event clock', 'quota clock', 'completion clock', 'completion in events', 'event in completion'] as const) {
  test('SQLite refuses an unreplayable duplicate in the Inbox: ' + wrong, async t => {
    const { apply, message, hold } = await inboxAttempt(t);
    await apply('good', message);
    const invalid = {
      'event clock': { ...message, observedAt: 100 },
      'quota clock': { ...message, observedAt: 103 },
      'completion clock': { ...message, observedAt: 104 },
      'completion in events': { ...message, completion: null, events: [...message.events, message.completion as never] },
      'event in completion': { ...message, completion: message.events[0] as never },
    }[wrong];
    await assert.rejects(apply('invalid', invalid), /event_timestamp|quota_binding|event_kind/);
    await hold();
  });
}

for (const wrong of ['id', 'attempt', 'unsealed', 'unrelated'] as const) {
  test('SQLite does not acknowledge a retained but unaccepted seal: ' + wrong, async t => {
    const { store, apply, message, hold } = await inboxAttempt(t);
    const invalid = {
      id: { ...checkpoint, id: id<'checkpoint'>(783) },
      attempt: { ...checkpoint, attemptId: id<'attempt'>(784) },
      unsealed: { ...checkpoint, status: 'invalid' as never },
      unrelated: { ...checkpoint, scope: { ...scope, projectId: id<'project'>(785) } },
    }[wrong];
    const pending = await apply('invalid', { ...message, checkpoint: invalid });
    assert.equal(pending.reservation.status, 'reconciling');
    assert.throws(() => store.processed('invalid'), /unrecorded_evidence/);
    if (wrong === 'id') {
      assert.equal((await apply('good', message)).reservation.status, 'released');
    } else {
      // The existing permanent identity rule still forbids rebinding the same ID.
      await assert.rejects(apply('good', message), /checkpoint_binding/);
    }
    await hold();
  });
}

test('SQLite accepts split deliveries, later clocks and exact seals even after a late conflict', async t => {
  const { store, gate, repo, apply, message, settle, reserve } = await inboxAttempt(t);
  const { checkpoint: seal, ...completion } = message;
  await apply('completion', { ...completion, exit: null });
  store.processed('completion');
  await apply('candidate', { ...completion, checkpoint: seal, exit: null });
  assert.throws(() => store.processed('candidate'), /unrecorded_evidence/);
  await apply('exit', message);
  await apply('retry', { ...message, observedAt: 113 });
  assert.throws(() => store.processed('candidate'), /missing_gate_receipt/);
  gateValue(await settle());
  for (const key of ['candidate', 'exit', 'retry']) store.processed(key);
  assert.deepEqual(store.pending(), []);
  assert.equal((await apply('late', { ...completion, completion: complete({ kind: 'interrupted' }, 3) })).evidenceConflict, true);
  await apply('original', message);
  store.processed('late');
  store.processed('original');
  assert.deepEqual(store.pending(), []);
  assert.ok(gateValue(gate.status(repo)).reviewRequired);
  assert.equal(reserve().ok, false);
  store.verify();
});

test('SQLite replays complete evidence with a later valid clock through the next reservation', async t => {
  const { store, apply, message, settle, reserve } = await inboxAttempt(t);
  await apply('first', message);
  await apply('retry', { ...message, observedAt: 113 });
  gateValue(await settle());
  store.processed('first');
  store.processed('retry');
  assert.deepEqual(store.pending(), []);
  gateValue(reserve());
  store.verify();
});

test('SQLite never acknowledges a different Inbox ID after UTF-8 replacement, including on replay', async t => {
  const { store, apply, message, settle, reserve, intent } = await inboxAttempt(t);
  const valid = 'delivery-\uFFFD';
  await apply(valid, message);
  gateValue(await settle());
  const before = store.verify();
  const restored = new SQLiteExecutionStore(temporaryDb(t));
  t.after(() => restored.close());
  for (const id of ['delivery-\uD800', 'delivery-\uDC00']) {
    assert.throws(() => store.processed(id), /invalid_message_id/);
    assert.throws(() => store.receive({ id, intent, evidence: message }), /invalid_message_id/);
    assert.deepEqual(store.pending().map(p => p.id), [valid]);
    assert.equal(reserve().ok, false);
    const archive = structuredClone(before);
    archive.entries.push({ change: { kind: 'processed', id }, append: [] });
    assert.throws(() => restored.importSnapshot(archive), /invalid_message_id/);
    assert.deepEqual(restored.verify().entries, []);
  }
  assert.deepEqual(store.verify(), before);
  store.processed(valid);
  const paired = 'delivery-\uD83D\uDE80';
  store.receive({ id: paired, intent, evidence: message });
  store.processed(paired);
  restored.importSnapshot(store.verify());
  assert.deepEqual(restored.pending(), []);
  gateValue(reserve());
});

test('SQLite keeps canonically equivalent Inbox IDs distinct across restore and exact replay', async t => {
  const { store, apply, message, settle, reserve, intent } = await inboxAttempt(t);
  const first = 'delivery-\u00e9', second = 'delivery-e\u0301';
  await apply(first, message);
  await apply(second, message);
  gateValue(await settle());
  store.processed(first);
  store.processed(first);
  store.receive({ id: first, intent, evidence: message });
  assert.throws(() => store.receive({ id: second, intent, evidence: { ...message, observedAt: 119 } }), /message_reuse/);
  assert.throws(() => store.processed(second + '\0suffix'), /invalid_message_id/);
  assert.throws(() => store.receive({ id: second + '\0suffix', intent, evidence: message }), /invalid_message_id/);
  assert.deepEqual(store.pending().map(item => item.id), [second]);
  assert.equal(reserve().ok, false);
  const restored = new SQLiteExecutionStore(temporaryDb(t));
  t.after(() => restored.close());
  restored.importSnapshot(store.verify());
  assert.deepEqual(restored.pending(), store.pending());
  assert.equal(await restored.launchBlocked(intent), true);
  restored.processed(second);
  assert.equal(await restored.launchBlocked(intent), false);
  store.processed(second);
  gateValue(reserve());
});
