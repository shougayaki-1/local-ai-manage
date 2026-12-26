import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { CodexAdapter } from '../src/v2/codex/adapter.ts';
import type { CodexHost, Invocation } from '../src/v2/codex/adapter.ts';
import type { Profile } from '../src/v2/codex/profile.ts';
import type { DispatchFacts } from '../src/v2/authority.ts';
import type { AgentEvent, Completion } from '../src/v2/lifecycle.ts';
import { beginLaunch, markRunning, recordAgentEvent, reserveTask, settleExecution } from '../src/v2/lifecycle.ts';
import { parseId } from '../src/v2/model.ts';
import type { Attempt, Capability, Checkpoint, LaunchReceipt, QuotaObservation, Reservation,
  RunRoute, RunSpec, Session, Task } from '../src/v2/model.ts';
import type { StartInput } from '../src/v2/ports.ts';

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
const profile = { accountId, profileId, generation: 1, namespace: 'isolated' } as const;
const route = { agentId, providerId, model: 'pinned-model', effort: 'high',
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

const capability: Capability = {
  id: id<'capability'>(14), revision: 2, evidenceRef: 'check', route, status: 'supported', evidence: 'runtime',
  operation: 'execute', adapterVersion: 'codex-v2.4', protocolVersion: '0.172.0', binaryIdentity: 'binary', observedAt: 80, validUntil: 150,
};
const quota: QuotaObservation = { poolId, topologyRevision: 1, sequence: 1, observedAt: 90, validUntil: 150, status: 'available' };
const facts = { now: 100, globallyPaused: false, projectPaused: false, projectEnabled: true, ownerEpoch: 'boot', workerId, machineId,
  approvedRoute: route, observedDiff: diff, observedWorktree: worktree, requiredApprovals: [], approvals: [],
  agent: { id: agentId, revision: 1, kind: 'codex', availability: 'available',
    adapterVersion: 'codex-v2.4', protocolVersion: '0.172.0', binaryIdentity: 'binary' },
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

const native = '01900000-0000-7000-8000-000000000001';
const saved: Session = { id: sessionId, taskId, route, worktree, createdBy: id(23), revision: 2, nativeId: native,
  namespace: 'isolated', status: 'resumable' };
const cp: Checkpoint = { id: id(24), attemptId: id(23), revision: 1, status: 'sealed', scope, worktree, diff,
  remainingWork: ['check'], artifactDigest: 'digest' };
const capabilities = (['execute', 'native_resume', 'steer', 'cancel'] as const)
  .map(operation => ({ ...capability, operation }));
const cwd = '/fixture/worktree';
const home = '/fixture/' + profileId + '/1';
const sandbox = { type: 'workspaceWrite', networkAccess: false, writableRoots: [],
  excludeTmpdirEnvVar: true, excludeSlashTmp: true };
const empty = { items: [], itemsView: 'notLoaded', error: null };
const thread = { id: native, model: route.model, reasoningEffort: route.effort, environments: null, cwd, ephemeral: false, modelProvider: 'openai', status: { type: 'idle' } };
const limits = { accountId: 'plan', ordinaryUsageAllowed: false,
  rateLimits: { limitId: 'codex', primary: { windowDurationMins: 300, usedPercent: 100, resetsAt: 500 },
    rateLimitReachedType: null } };
const responses: Record<string, unknown> = {
  initialize: { userAgent: 'codex_cli_rs/0.172.0', codexHome: home },
  'account/read': { account: { type: 'chatgpt' } },
  'accountSession/list': { activeSessionId: 's', sessions: [{ isActive: true, sessionId: 's',
    userId: 'synthetic-subject', selectedWorkspaceAccountId: 'plan' }] },
  'model/list': { data: [{ model: route.model, hidden: false, supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }],
    nextCursor: null },
  'account/rateLimits/read': limits,
  'thread/read': { thread },
  'thread/start': { runtimeWorkspaceRoots: [cwd], activePermissionProfile: null, cwd, thread, modelProvider: 'openai', model: route.model, reasoningEffort: route.effort,
    sandbox, approvalPolicy: 'never', serviceTier: null },
  'turn/start': { turn: { ...empty, id: 't', status: 'inProgress' } },
  'turn/interrupt': {}, 'turn/steer': { turnId: 't' },
};
responses['thread/resume'] = responses['thread/start'];

function fixture(kind: StartInput['kind'] = 'fresh', overrides: Record<string, unknown> = {},
  transport: 'exec' | 'app-server' = 'app-server', source?: Session, config: Partial<Profile> = {}, wrongSource = false) {
  const calls: Invocation[] = [];
  const requests: { method: string; params: Record<string, unknown> }[] = [];
  let stdout = new PassThrough();
  const send = (method: string, params: unknown) => stdout.write(JSON.stringify({ method, params }) + '\n');
  const host: CodexHost = {
    now: () => 100, nextQuotaSequence: () => 1,
    async connect(actual) {
      calls.push(actual);
      stdout = new PassThrough();
      const out = stdout;
      const stdin = new Writable({ final(done) {
        if (!overrides.holdOpen && !out.writableEnded) out.end();
        done();
      }, write(chunk, _, done) {
        if (actual.argv[0] === 'exec') {
          out.write(String(overrides.jsonl ?? transcript));
          if (!overrides.holdOpen) out.end();
          done();
          return;
        }
        const request = JSON.parse(chunk.toString());
        requests.push(request);
        const { method, id } = request;
        if (method !== 'initialized') {
          const result = { ...responses, ...overrides }[method];
          if (method === 'turn/start' && typeof overrides.wire === 'function') overrides.wire(out, { id, result }, stdin);
          else if (result === 'lost') out.end();
          else if (result !== 'silent') {
            out.write(JSON.stringify({ id, result }) + '\n');
            if (method === 'turn/start') send('turn/started', { threadId: native, ...result as object });
          }
        }
        done();
      } });
      return { actual: wrongSource ? { ...actual, owner: { ...owner, attemptId: id<'attempt'>(99) } } : actual, stdin, stdout };
    },
  };
  const continuation = kind === 'native_resume' ? { kind, session: saved }
    : kind === 'handoff' ? { kind, checkpoint: cp, authorized: true as const } : { kind };
  const current: RunSpec = { ...spec, stage: overrides.plan ? 'plan' : spec.stage, intent: kind === 'native_resume' ? { kind, sessionId }
    : kind === 'handoff' ? { kind, checkpointId: cp.id } : { kind } };
  const task = { ...queued, sessionId: kind === 'native_resume' ? sessionId : null,
    checkpointId: kind === 'handoff' ? cp.id : null };
  const execution = beginLaunch(reserveTask(task, { ...attempt, spec: current }, reservation, facts),
    { ...facts, capabilities, continuation });
  if (overrides.boundIntent) Object.assign(execution, { launchIntent: overrides.boundIntent });
  if (overrides.staleIntent) Object.assign(execution, { launchIntent: {
    ...owner, ownerEpoch: 'old', taskId, worktree, engine: 'v2', repositoryId: '10', gateRunId: 'gate',
  } });
  const adapter = new CodexAdapter(host, {
    home, loginSessionId: 's', account: facts.backend.account, agent: facts.agent, auth: facts.backend.profile,
    proofTransport: transport, proofs: capabilities,
    windows: [{ poolId, limitId: 'codex', slot: 'primary', minutes: 300, topologyRevision: 1 }], ...config,
  }, { execution, cwd, source: source ?? (kind === 'native_resume' ? saved : kind === 'handoff' ? cp : undefined),
    transport, checkpointId, schemaPath: '/fixture/schema.json' });
  const prompt = 'private';
  const input: StartInput = kind === 'native_resume' ? { kind, prompt, nativeId: native }
    : kind === 'handoff' ? { kind, prompt, checkpoint: cp } : { kind, prompt };
  return { adapter, execution, requests, calls, send, input, host, get stdout() { return stdout; },
    start: () => adapter.start(current, owner, input) };
}

const transcript = readFileSync(new URL('./fixtures/codex-exec.jsonl', import.meta.url), 'utf8');
const target = { threadId: native, turnId: 't' };
const final = { ...target, item: { type: 'agentMessage', moderation: null, id: 'a', phase: 'final_answer',
  text: '{"status":"completed","safe_to_open_pr":true}' } };
const complete = { threadId: native, turn: { ...empty, id: 't', status: 'completed', error: null } };

for (const mode of ['fresh', 'native_resume', 'handoff'] as const) {
  test('Codex ' + mode + ' binds Session, replays gaps and feeds the common reducer', async () => {
    const f = fixture(mode);
    const run = await f.start();
    assert.deepEqual(f.calls[0]?.env, { CODEX_HOME: home });
    const start = f.requests.find(r => r.method === 'turn/start')!.params;
    assert.equal(start.model, route.model);
    assert.equal(start.effort, route.effort);
    assert.equal(JSON.stringify(start.input).includes('check'), mode === 'handoff');
    f.send('item/agentMessage/delta', { ...target, itemId: 'a', delta: 'secret' });
    f.send('item/completed', final);
    f.send('item/completed', final);
    f.send('turn/completed', complete);
    const completion = await run.completion;
    assert.deepEqual(completion?.outcome, { kind: 'candidate', checkpointId });
    const events: Exclude<AgentEvent, Completion>[] = [];
    for await (const event of run.events) events.push(event);
    assert.deepEqual(events.map(e => e.sequence), [1, 2, 3]);
    assert.equal(JSON.stringify(events).includes('secret'), false);
    const first = events[0];
    assert.ok(first?.kind === 'session');
    assert.equal(first.session.createdBy, mode === 'native_resume' ? saved.createdBy : attemptId);
    assert.equal(first.session.id === sessionId, mode === 'native_resume');
    let state = markRunning(f.execution, launch);
    assert.throws(() => recordAgentEvent(state, events[1]!, 100), /event_gap/);
    for await (const e of run.replay(1)) state = recordAgentEvent(state, e, 100);
    assert.equal(recordAgentEvent(state, first, 100), state);
    assert.notEqual(settleExecution(state, completion, null, 100).reservation.status, 'released');
  });
}

test('Codex rejects changed saved origins and owner before I/O', async () => {
  for (const change of [{ id: id<'session'>(88) }, { nativeId: id(80) }, { createdBy: id<'attempt'>(89) },
    { worktree: { ...worktree, identity: 'other' } }, { route: { ...route, backend: { ...route.backend,
      profile: { ...profile, generation: 2 } } } }]) {
    const f = fixture('native_resume', {}, 'app-server', { ...saved, ...change });
    await assert.rejects(f.start());
    assert.equal(f.calls.length, 0);
  }
  const f = fixture();
  await assert.rejects(f.adapter.start(spec, { ...owner, fence: 'wrong' }, f.input));
  assert.equal(f.calls.length, 0);
});

test('Codex never retries lost resume / wrong thread / mismatched identity or model', async () => {
  for (const overrides of [{ 'thread/resume': 'lost' }, { 'turn/start': 'lost' },
    { 'thread/read': { thread: { ...thread, cwd: '/elsewhere' } } },
    { 'thread/resume': { ...responses['thread/start'] as object, thread: { ...thread, id: id(90) } } },
    { 'accountSession/list': { activeSessionId: 'x', sessions: [] } },
    { 'model/list': { data: [], nextCursor: null } }, { initialize: { codexHome: home, userAgent: 'cli/99' } }]) {
    const f = fixture('native_resume', overrides);
    await assert.rejects(f.start());
    await assert.rejects(f.start());
    assert.equal(f.calls.length, 1);
    assert.ok(!f.requests.some(r => r.method === 'thread/start'));
  }
});

test('Codex invalid JSON, disconnection and foreign turns do not establish completion', async () => {
  for (const line of ['{', '', JSON.stringify({ method: 'turn/completed', params: { ...complete, threadId: id(90) } }),
    JSON.stringify({ method: 'item/completed', params: { ...final, turnId: 'x' } })]) {
    const f = fixture();
    const run = await f.start();
    f.stdout.end(line + (line ? '\n' : ''));
    assert.equal(await run.completion, null);
  }
});

test('Codex controls bind owner and expected turn, interrupt ACK is not termination', async () => {
  const f = fixture();
  const run = await f.start();
  await assert.rejects(f.adapter.cancel({ ...owner, ownerEpoch: 'x' }));
  await assert.rejects(f.adapter.steer(owner, 'x', 'no'));
  await f.adapter.steer(owner, f.adapter.currentTurn(owner), 'continue');
  await f.adapter.cancel(owner);
  f.send('turn/completed', { threadId: native, turn: { ...empty, id: 't', status: 'interrupted', error: null } });
  assert.equal((await run.completion)?.outcome.kind, 'interrupted');
});

test('Codex discovery needs runtime proofs and quota needs a mapped account/window', async () => {
  const f = fixture();
  assert.equal((await f.adapter.discover(route))[0]?.status, 'supported');
  assert.equal((await fixture('fresh', {}, 'app-server', undefined, { proofs: [] }).adapter.discover(route))[0]?.status, 'unknown');
  assert.equal((await f.adapter.observeIdentity(route)).status, 'verified');
  const q = (await f.adapter.observeQuota(route))[0];
  assert.ok(q?.status === 'limited' && q.resetsAt === 500000);
  for (const [change, status] of [[{ accountId: 'wrong' }, 'unknown'], [{ rateLimits: null }, 'unknown'],
    [{ ordinaryUsageAllowed: true, rateLimits: { ...limits.rateLimits, primary: { windowDurationMins: 300,
      usedPercent: 1 } } }, 'available']] as const) {
    const g = fixture('fresh', { 'account/rateLimits/read': { ...limits, ...change } });
    assert.equal((await g.adapter.observeQuota(route))[0]?.status, status);
  }
});

test('Codex structured failure only, no diagnostic text or rerouting', async () => {
  for (const [code, kind] of Object.entries({ unauthorized: 'auth_error', cyberPolicy: 'content_safety',
    other: 'unknown_agent_error', usageLimitExceeded: 'quota_limited', rateLimitExceeded: 'unknown_agent_error' })) {
    const f = fixture();
    const run = await f.start();
    f.send('turn/completed', { threadId: native, turn: { ...empty, id: 't', status: 'failed',
      error: { codexErrorInfo: code, message: 'secret quota exceeded' } } });
    const outcome = (await run.completion)?.outcome;
    assert.ok(outcome?.kind === 'failed' && outcome.error.kind === kind);
    assert.equal(JSON.stringify(outcome).includes('secret'), false);
    assert.equal(f.calls.length, 1);
  }
});

test('Codex exec JSONL fixture with explicit resume ID and stdin prompt', async () => {
  const f = fixture('native_resume', {}, 'exec');
  const run = await f.start();
  assert.deepEqual(f.calls[1]?.argv.slice(-3), ['resume', native, '-']);
  assert.equal((await run.completion)?.outcome.kind, 'candidate');
  await assert.rejects(f.adapter.cancel(owner));
});

test('Codex rejects a substituted supervisor pipe before handshake', async () => {
  const f = fixture('fresh', {}, 'app-server', undefined, {}, true);
  await assert.rejects(f.start(), /codex_source/);
  assert.equal(f.requests.length, 0);
});

test('Codex rejects profile generation, login subject and billing scope changes', async () => {
  assert.throws(() => fixture('fresh', {}, 'app-server', undefined,
    { auth: { ...facts.backend.profile, generation: 2 } }), /codex_home/);
  for (const change of [{ userId: 'another' }, { selectedWorkspaceAccountId: 'other' }]) {
    const f = fixture('fresh', { 'accountSession/list': { activeSessionId: 's', sessions: [
      { isActive: true, sessionId: 's', userId: 'synthetic-subject', selectedWorkspaceAccountId: 'plan', ...change }] } });
    await assert.rejects(f.start(), /codex_auth/);
    assert.ok(!f.requests.some(r => r.method === 'thread/start'));
  }
});

test('Codex rejects changed model, permissions and conflicting duplicates before candidate', async () => {
  const settings = { cwd, modelProvider: 'openai', model: route.model, effort: route.effort,
    approvalPolicy: 'never', serviceTier: null, sandboxPolicy: sandbox, activePermissionProfile: null, environments: null };
  for (const change of [{ model: 'other' }, { sandboxPolicy: { type: 'dangerFullAccess' } }, null]) {
    const f = fixture();
    const run = await f.start();
    f.send('item/completed', final);
    if (change) f.send('thread/settings/updated', { threadId: native, threadSettings: { ...settings, ...change } });
    else f.send('item/completed', { ...final, item: { ...final.item, text: 'different' } });
    f.send('turn/completed', complete);
    assert.equal(await run.completion, null);
  }
});

test('Codex no inferred quota recovery or reset, and mixed safety cannot trigger quota wait', async () => {
  const f = fixture('fresh', { 'account/rateLimits/read': { ...limits,
    rateLimits: { ...limits.rateLimits, primary: { ...limits.rateLimits.primary, resetsAt: null } } } });
  const q = (await f.adapter.observeQuota(route))[0];
  assert.ok(q?.status === 'limited' && q.resetsAt === null);
  const run = await f.start();
  f.send('error', { ...target, willRetry: false, error: { codexErrorInfo: 'cyberPolicy' } });
  f.send('turn/completed', { threadId: native, turn: { ...empty, id: 't', status: 'failed',
    error: { codexErrorInfo: 'usageLimitExceeded' } } });
  const outcome = (await run.completion)?.outcome;
  assert.ok(outcome?.kind === 'failed' && outcome.error.kind === 'unknown_agent_error');
});

type Fixture = ReturnType<typeof fixture>;
type Run = Awaited<ReturnType<Fixture['start']>>;

async function settle(f: Fixture, run: Run, accepted = false) {
  const completion = await run.completion;
  let state = markRunning(f.execution, launch);
  for await (const event of run.events) state = recordAgentEvent(state, event, 100);
  assert.notEqual(settleExecution(state, completion, null, 100).reservation.status, 'released');
  state = settleExecution(state, completion, { ...owner, kind: 'exit_confirmed' }, 100,
    { ...cp, id: checkpointId, attemptId });
  assert.equal(completion?.outcome.kind === 'candidate', accepted);
  assert.equal(state.task.status, accepted ? 'verifying' : 'reconcile_required');
  assert.equal(state.reservation.status, accepted ? 'released' : 'reconciling');
}

const stop = { ...final.item, id: 'b', text: '{"status":"needs_human","safe_to_open_pr":false}' };
const block = { moderated: true, display: { mode: 'block', version: 1, reason: { kind: 'cyber' } } };
const invalid = [
  { phase: 'partial_answer' }, { phase: 'commentary' }, { phase: null }, { phase: 'unknown' },
  { moderation: block }, { moderation: { moderated: false, display: { mode: 'hide' } } },
  { text: '{"status":"needs_human","status":"completed","safe_to_open_pr":true}' },
  { text: '{"status":"completed","safe_to_open_pr":false,"safe_to_open_\\u0070r":true}' },
  { text: '{"status":"completed","safe_to_open_pr":1}' }, { text: '{"status":"completed"}' },
  { text: '{"status":"completed","safe_to_open_pr":true,"extra":null}' }, { text: 1 },
];

test('Codex never settles a partial, ambiguous, moderated or overwritten report as success', async () => {
  const partial = { ...final.item, phase: 'partial_answer' };
  for (const items of [...invalid.map(change => [{ ...final.item, ...change }]),
    [stop, final.item], [stop, partial], [{ ...stop, phase: 'commentary' }, final.item],
    [{ ...stop, phase: 'partial_answer' }, final.item], [final.item, stop]]) {
    const f = fixture();
    const run = await f.start();
    for (const item of items) f.send('item/completed', { ...target, item });
    f.send('turn/completed', { ...complete, turn: { ...complete.turn, itemsView: 'full', items } });
    await settle(f, run);
  }
});

test('Codex full snapshots must agree with completed messages including identity and moderation', async () => {
  for (const items of [[], [stop], [final.item, final.item], [{ ...final.item, moderation: block }],
    [{ ...final.item, text: stop.text }], [{ ...final.item, phase: 'partial_answer' }], [final.item]]) {
    const f = fixture();
    const run = await f.start();
    f.send('item/completed', final);
    f.send('turn/completed', { ...complete, turn: { ...complete.turn, itemsView: 'full', items } });
    await settle(f, run, items.length === 1 && items[0] === final.item);
  }
});

test('Codex exec checks reports, item replays, updates and finite transcript boundaries', async () => {
  const rows = transcript.trim().split('\n');
  const message = JSON.parse(rows[4]!);
  for (const change of invalid) {
    const lines = [...rows];
    lines[4] = JSON.stringify({ ...message, item: { ...message.item, ...change } });
    const f = fixture('fresh', { jsonl: lines.join('\n') + '\n' }, 'exec');
    await settle(f, await f.start());
    assert.deepEqual(f.calls.map(c => c.purpose), ['preflight', 'execute']);
  }
  for (const type of ['item.started', 'item.updated', 'item.completed']) {
    const lines = [...rows];
    lines.splice(4, 0, JSON.stringify({ type, item: { ...message.item, text: stop.text } }));
    const f = fixture('fresh', { jsonl: lines.join('\n') + '\n' }, 'exec');
    await settle(f, await f.start());
  }
  for (const trailing of [true, false]) {
    const lines = [...rows];
    lines.splice(trailing ? 6 : 4, 0, rows[4]!);
    const f = fixture('fresh', { jsonl: lines.join('\n') + '\n' }, 'exec');
    await settle(f, await f.start(), !trailing);
  }
});

test('Codex advisory notifications are not execution evidence, authority changes invalidate the run', async () => {
  for (const [method, params, ok] of [
    ['thread/goal/updated', { threadId: native, turnId: null, goal: { threadId: native } }, true],
    ['future/status', { turnId: null }, true],
    ['account/updated', { reason: 'workspaceRoutingReady', authMode: 'chatgpt' }, true],
    ['account/updated', { reason: 'unknown', authMode: 'chatgpt' }, false],
    ['thread/environment/connected', { threadId: native, environmentId: 'remote' }, false],
    ['guardianWarning', { threadId: native }, false], ['turn/moderationMetadata', target, false],
    ['model/rerouted', target, false], ['modelProvider/authRecoveryStarted', {}, false],
    ['error', { ...target, willRetry: true, error: { codexErrorInfo: 'bioPolicy' } }, false],
  ] as const) {
    const f = fixture();
    const run = await f.start();
    f.send(method, params);
    f.send('item/completed', { ...target, item: { ...final.item, id: 'x', phase: 'commentary', text: 'progress' } });
    f.send('item/completed', final);
    f.send('turn/completed', complete);
    await settle(f, run, ok);
  }
});

test('Codex checks workspace boundaries on start, resume, settings and plan', async () => {
  const start = responses['thread/start'] as object;
  for (const change of [{ writableRoots: [cwd, '/elsewhere'] }, { writableRoots: undefined },
    { excludeTmpdirEnvVar: false }, { excludeSlashTmp: false }, { networkAccess: true }]) {
    const unsafe = { ...sandbox, ...change };
    for (const kind of ['fresh', 'native_resume'] as const) {
      const f = fixture(kind, { [kind === 'fresh' ? 'thread/start' : 'thread/resume']: { ...start, sandbox: unsafe } });
      await assert.rejects(f.start());
      assert.ok(!f.requests.some(r => r.method === 'turn/start'));
    }
    const f = fixture();
    const run = await f.start();
    f.send('thread/settings/updated', { threadId: native, threadSettings: {
      ...start, effort: route.effort, environments: null, sandboxPolicy: unsafe } });
    f.send('item/completed', final);
    f.send('turn/completed', complete);
    await settle(f, run);
  }
  for (const change of [{ runtimeWorkspaceRoots: ['/other'] }, { activePermissionProfile: { id: ':danger-full-access' } },
    { thread: { ...thread, model: 'other' } }, { thread: { ...thread, environments: [
      { environmentId: 'local', cwd, runtimeWorkspaceRoots: ['/other'] }] } }]) {
    await assert.rejects(fixture('fresh', { 'thread/start': { ...start, ...change } }).start());
  }
  await assert.rejects(fixture('fresh', { plan: true }).start());
  const f = fixture('fresh', { plan: true, 'thread/start': { ...start, sandbox: { type: 'readOnly', networkAccess: false } } });
  const run = await f.start();
  f.send('item/completed', final);
  f.send('turn/completed', complete);
  await settle(f, run, true);
});

test('Codex stdin loss around response resolution closes completion and all readers', { timeout: 2000 }, async () => {
  for (const delay of [1, 2, 3, 4]) {
    const f = fixture('fresh', { wire(out: PassThrough, response: object, stdin: Writable) {
      out.write(JSON.stringify(response) + '\n');
      let n = delay;
      const cut = () => {
        if (n-- > 0) queueMicrotask(cut);
        else { stdin.emit('error', new Error('broken')); out.end(); }
      };
      out.once('readable', () => queueMicrotask(cut));
    } });
    const run = await f.start().catch((e: Error) => { assert.match(e.message, /response_lost/); });
    if (run) await settle(f, run);
    await assert.rejects(f.start());
    assert.equal(f.calls.length, 1);
  }
});

test('Codex turn notifications on either side of response, duplicates and EOF', async () => {
  for (const mode of ['before', 'after', 'repeat', 'eof', 'bad', 'wrong']) {
    const f = fixture('fresh', { wire(out: PassThrough, response: { id: number; result: object }) {
      const frames = [{ method: 'turn/started', params: { threadId: native, ...response.result } },
        { method: 'item/completed', params: final }, { method: 'turn/completed', params: complete }];
      const batch = mode === 'before' ? [...frames, response] : mode === 'eof' ? [response]
        : mode === 'wrong' ? [{ ...response, id: response.id + 1 }, ...frames]
        : mode === 'repeat' ? [response, response, ...frames] : [response, ...frames];
      const lines = batch.map(frame => JSON.stringify(frame));
      if (mode === 'bad') lines.splice(1, 0, '{"id":0,"id":1}');
      out.end(lines.join('\n') + '\n');
    } });
    if (mode === 'wrong') await assert.rejects(f.start(), /response_lost/);
    else await settle(f, await f.start(), !['eof', 'bad'].includes(mode));
  }
});

test('Codex safety or human stop cannot become quota-only failure', async () => {
  for (const item of [stop, { ...final.item, moderation: block }]) {
    const f = fixture();
    const run = await f.start();
    f.send('item/completed', { ...target, item });
    f.send('turn/completed', { threadId: native, turn: { ...empty, id: 't', status: 'failed',
      error: { codexErrorInfo: 'usageLimitExceeded' } } });
    const outcome = (await run.completion)?.outcome;
    assert.ok(outcome?.kind === 'failed' && outcome.error.kind === 'unknown_agent_error');
  }
});

test('Codex RPC timeout during launch or control never permits another launch', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const launchLost = fixture('fresh', { wire() { queueMicrotask(() => t.mock.timers.tick(15_000)); } });
  await assert.rejects(launchLost.start(), /response_lost/);
  await assert.rejects(launchLost.start());
  assert.equal(launchLost.calls.length, 1);
  const f = fixture('fresh', { 'turn/steer': 'silent' });
  const run = await f.start();
  const control = f.adapter.steer(owner, 't', 'more');
  t.mock.timers.tick(15_000);
  await assert.rejects(control, /response_lost/);
  await settle(f, run);
});

test('Codex invalid control ACK invalidates the channel', async () => {
  for (const steer of [true, false]) {
    const f = fixture('fresh', { 'turn/steer': { turnId: 'other' }, 'turn/interrupt': { ok: true } });
    const run = await f.start();
    await assert.rejects(steer ? f.adapter.steer(owner, 't', 'more') : f.adapter.cancel(owner));
    await settle(f, run);
  }
});

test('Codex a tool action after the final report invalidates both transports', async () => {
  const f = fixture();
  const run = await f.start();
  f.send('item/completed', final);
  f.send('item/started', { ...target, item: { id: 'late', type: 'fileChange' } });
  f.send('turn/completed', complete);
  await settle(f, run);
  const lines = transcript.trim().split('\n');
  lines.splice(5, 0, JSON.stringify({ type: 'item.started', item: { id: 'late', type: 'command_execution' } }));
  const exec = fixture('fresh', { jsonl: lines.join('\n') + '\n' }, 'exec');
  await settle(exec, await exec.start());
});

const command = { type: 'commandExecution', id: 'c', command: 'pwd', cwd, status: 'inProgress', exitCode: null };
const exited = { ...command, status: 'completed', exitCode: 0 };
const commentary = { ...final.item, id: 'comment', phase: 'commentary', text: 'Checking' };
const resultFrame = { method: 'turn/completed', params: complete };
const answerFrame = { method: 'item/completed', params: final };
const quotaFrame = { method: 'turn/completed', params: { ...complete, turn: { ...complete.turn,
  status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded' } } } };
const safetyFrame = { method: 'error', params: { ...target, willRetry: false, error: { codexErrorInfo: 'bioPolicy' } } };
const retryFrame = { method: 'error', params: { ...target, willRetry: true,
  error: { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } } } } };

test('Codex requires terminal operations for every view, accepting failed tools and replays', async () => {
  for (const view of ['notLoaded', 'summary', 'full']) {
    for (const tool of [null, command, exited, { ...exited, status: 'failed', exitCode: 1 }]) {
      const f = fixture();
      const run = await f.start();
      f.send('item/completed', { ...target, item: commentary });
      const operation = () => {
        f.send('item/started', { ...target, item: command });
        if (tool) f.send('item/completed', { ...target, item: tool });
      };
      operation();
      f.send('item/completed', final);
      operation();
      const items = view === 'full' ? [commentary, tool ?? command, final.item] : [];
      f.send('turn/completed', { ...complete, turn: { ...complete.turn, itemsView: view, items } });
      await settle(f, run, !!tool && tool !== command);
    }
  }
});

test('Codex summary may omit output but cannot invent or regress an operation', async () => {
  for (const item of [command, { ...exited, cwd: '/other' }, { ...exited, id: 'other' }, { ...exited, exitCode: 1 }, { ...exited, status: 'failed' },
    { ...exited, type: 'fileChange' }, { id: 'c', type: 'commandExecution', status: 'completed' }]) {
    const f = fixture();
    const run = await f.start();
    f.send('item/completed', { ...target, item: exited });
    f.send('item/completed', final);
    f.send('turn/completed', { ...complete, turn: { ...complete.turn, itemsView: 'summary', items: [item] } });
    await settle(f, run, !('exitCode' in item));
  }
});

test('Codex operation-specific status, patch and progress notifications bind the lifecycle', async () => {
  for (const [type, method, status] of [
    ['fileChange', 'item/fileChange/patchUpdated', 'declined'],
    ['mcpToolCall', 'item/mcpToolCall/progress', 'failed'],
    ['commandExecution', 'item/commandExecution/outputDelta', 'completed'],
    ['dynamicToolCall', null, 'failed'], ['collabAgentToolCall', null, 'interrupted'],
  ] as const) {
    for (const mode of ['open', 'busy', 'done', 'late']) {
      const f = fixture();
      const run = await f.start();
      const fields = {
        commandExecution: { command: 'pwd', cwd }, fileChange: { changes: [] },
        mcpToolCall: { server: 'local', tool: 'read', arguments: {} },
        dynamicToolCall: { tool: 'local', arguments: null },
        collabAgentToolCall: { tool: 'wait', senderThreadId: native, receiverThreadIds: ['child'] },
      };
      const item = { type, id: 'tool', status: 'inProgress', ...fields[type] };
      const update = () => method ? f.send(method, { ...target, itemId: item.id, changes: [], delta: 'data', message: 'progress' })
        : f.send('item/started', { ...target, item });
      if (mode !== 'late') update();
      if (mode === 'done' || mode === 'busy') {
        f.send('item/completed', { ...target, item: { ...item, status: mode === 'done' ? status : 'inProgress' } });
      }
      f.send('item/completed', final);
      if (mode === 'late') update();
      f.send('turn/completed', complete);
      await settle(f, run, mode === 'done');
    }
  }
});

test('Codex exec requires operation completion and clean EOF, including the v2.2 fixture gap', async () => {
  const [threadRow, turnRow, start, end, answer, report] = transcript.trim().split('\n');
  const update = JSON.stringify({ ...JSON.parse(start!), type: 'item.updated' });
  const busy = JSON.stringify({ ...JSON.parse(start!), type: 'item.completed' });
  const failed = end!.replace('"completed"', '"failed"').replace('"exit_code":0', '"exit_code":1');
  for (const [ops, ok] of [
    [[start], false], [[update], false], [[start, busy], false], [[start, update, end], true],
    [[start, failed], true], [[start, end, start, end], true],
    [[JSON.stringify({ type: 'item.started', item: { id: 'item_0', type: 'command_execution' } })], false],
  ] as const) {
    const jsonl = [threadRow, turnRow, ...ops, answer, report].join('\n') + '\n';
    const f = fixture('fresh', { jsonl }, 'exec');
    await settle(f, await f.start(), ok);
  }
  for (const jsonl of [transcript + '{', transcript.trim(), transcript + '{}\n', transcript + JSON.stringify(quotaFrame) + '\n']) {
    const f = fixture('fresh', { jsonl }, 'exec');
    await settle(f, await f.start());
  }
});

function batchFixture(events: object[], early: boolean, split: boolean, suffix = '') {
  return fixture('fresh', { holdOpen: true, wire(out: PassThrough, response: { result: object }) {
    const frames: object[] = [{ method: 'turn/started', params: { threadId: native, ...response.result } }, ...events];
    if (early) frames.push(response);
    else frames.unshift(response);
    const data = frames.map(frame => JSON.stringify(frame)).join('\n') + '\n' + suffix;
    if (!split) out.end(data);
    else {
      let offset = 0;
      const next = () => {
        if (offset >= data.length) return out.end();
        out.write(data.slice(offset, offset + 37));
        offset += 37;
        setImmediate(next);
      };
      next();
    }
  } });
}

test('Codex drains all frames before and after the start response regardless of chunking', async () => {
  for (const early of [true, false]) for (const split of [true, false]) {
    for (const tail of [answerFrame, resultFrame, quotaFrame, safetyFrame,
      { method: 'item/started', params: { ...target, item: command } },
      { method: 'item/completed', params: { ...target, item: stop } }]) {
      const f = batchFixture([answerFrame, resultFrame, tail], early, split);
      await settle(f, await f.start(), tail === answerFrame || tail === resultFrame);
    }
    const f = batchFixture([answerFrame, resultFrame], early, split, '{');
    await settle(f, await f.start());
  }
});

test('Codex diagnostic aggregation includes late safety and failed retry attempts', async () => {
  const copyright = { ...safetyFrame, params: { ...safetyFrame.params, error: { codexErrorInfo: 'copyright' } } };
  for (const diagnostic of [safetyFrame, retryFrame, copyright]) {
    for (const early of [true, false]) for (const split of [true, false]) {
      for (const events of [[diagnostic, quotaFrame], [quotaFrame, diagnostic], [diagnostic, answerFrame, quotaFrame]]) {
        const f = batchFixture(events, early, split);
        const run = await f.start();
        const completion = await run.completion;
        assert.ok(completion?.outcome.kind === 'failed' && completion.outcome.error.kind === 'unknown_agent_error');
        let state = markRunning(f.execution, launch);
        for await (const event of run.events) state = recordAgentEvent(state, event, 100);
        assert.equal(settleExecution(state, completion, { ...owner, kind: 'exit_confirmed' }, 100).task.status, 'blocked');
      }
    }
  }
  for (const first of [true, false]) {
    const f = batchFixture(first ? [retryFrame, answerFrame, resultFrame] : [answerFrame, retryFrame, resultFrame], false, true);
    await settle(f, await f.start(), first);
  }
});

test('Codex open operation prevents quota wait and interrupted release', async () => {
  for (const status of [quotaFrame, { ...resultFrame, params: { ...complete, turn: { ...complete.turn, status: 'interrupted' } } }]) {
    const f = batchFixture([{ method: 'item/started', params: { ...target, item: command } }, status], true, false);
    await settle(f, await f.start());
  }
});

test('Codex drain timeouts close both readers without guessing success', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const transport of ['app-server', 'exec'] as const) {
    const f = fixture('fresh', { holdOpen: true }, transport);
    const run = await f.start();
    if (transport === 'app-server') {
      f.send('item/completed', final);
      f.send('turn/completed', complete);
    }
    await new Promise<void>(resolve => setImmediate(resolve));
    t.mock.timers.tick(15_000);
    await settle(f, run);
    f.stdout.end();
  }
});

for (const adapterVersion of ['codex-v2.2', 'codex-v2.3']) test(adapterVersion + ' proofs are invalid before any connection', async () => {
  const f = fixture('fresh', {}, 'app-server', undefined, {
    proofs: capabilities.map(c => ({ ...c, adapterVersion })),
  });
  await assert.rejects(f.start(), /codex_capability/);
  assert.equal(f.calls.length, 0);
});

test('Codex verifies every supplied summary field including tool identity and result', async () => {
  for (const [item, change] of [
    [{ type: 'dynamicToolCall', tool: 'local', arguments: null, success: true }, { success: false }],
    [{ type: 'mcpToolCall', server: 'local', tool: 'read', arguments: {} }, { tool: 'write' }],
  ] as const) {
    const tool = { ...item, id: 'tool', status: 'completed' };
    const f = fixture();
    const run = await f.start();
    f.send('item/completed', { ...target, item: tool });
    f.send('item/completed', final);
    f.send('turn/completed', { ...complete, turn: { ...complete.turn, itemsView: 'summary', items: [{ ...tool, ...change }] } });
    await settle(f, run);
  }
});

type WireItem = Record<string, unknown>;
const args = { input: { path: 'private', options: [1, null] }, count: 1 };
const reordered = { count: 1, input: { options: [1, null], path: 'private' } };
const mcp = { server: 'fixture', tool: 'read', arguments: args };

async function appOperation(begin: WireItem | null, finish: WireItem, accepted: boolean,
  view = 'notLoaded', updates: object[] = []) {
  const f = fixture();
  const run = await f.start();
  if (begin) f.send('item/started', { ...target, item: begin });
  for (const changes of updates) f.send('item/fileChange/patchUpdated', { ...target, itemId: finish.id, changes });
  f.send('item/completed', { ...target, item: finish });
  f.send('item/completed', final);
  const items = view === 'notLoaded' ? [] : [finish, final.item];
  f.send('turn/completed', { ...complete, turn: { ...complete.turn, itemsView: view, items } });
  await settle(f, run, accepted);
}

async function execOperation(begin: WireItem | null, finish: WireItem, accepted: boolean, updates: WireItem[] = []) {
  const rows = transcript.trim().split('\n');
  const frames = [
    ...(begin ? [{ type: 'item.started', item: begin }] : []),
    ...updates.map(item => ({ type: 'item.updated', item })),
    { type: 'item.completed', item: finish },
  ];
  rows.splice(2, 2, ...frames.map(frame => JSON.stringify(frame)));
  const f = fixture('fresh', { jsonl: rows.join('\n') + '\n' }, 'exec');
  await settle(f, await f.start(), accepted);
}

test('Codex MCP identity spans both transports and all views, even when the snapshot agrees with the replacement', async () => {
  const start = { ...mcp, id: 'm', type: 'mcpToolCall', status: 'inProgress' };
  const end = { ...start, status: 'completed', arguments: reordered, result: { content: [] }, durationMs: 1 };
  const execStart = { ...start, type: 'mcp_tool_call', status: 'in_progress' };
  const execEnd = { ...end, type: 'mcp_tool_call' };
  for (const [change, accepted] of [
    [{}, true], [{ server: 'elsewhere' }, false], [{ tool: 'write' }, false], [{ arguments: null }, false],
    [{ arguments: { ...args, input: { ...args.input, options: [null, 1] } } }, false],
    [{ arguments: undefined }, false], [{ server: null }, false],
  ] as const) {
    for (const view of ['notLoaded', 'summary', 'full']) {
      await appOperation(start, { ...end, ...change }, accepted, view);
    }
    await execOperation(execStart, { ...execEnd, ...change }, accepted);
  }
  await appOperation(null, end, true);
  await execOperation(null, execEnd, true);
  await appOperation({ ...start, arguments: null }, { ...end, arguments: null }, true);
  await appOperation({ ...start, environmentId: null }, { ...end, environmentId: 'remote' }, false);
});

test('Codex sparse updates retain earlier bindings and can introduce initially absent fields', async () => {
  const start = { ...mcp, id: 'm', type: 'mcp_tool_call', status: 'in_progress' };
  const end = { ...start, status: 'completed' };
  const sparse = { id: start.id, type: start.type, status: start.status };
  await execOperation(start, end, true, [sparse, { ...sparse, arguments: reordered }]);
  await execOperation(start, end, false, [{ ...sparse, server: 'other' }]);
  await execOperation(start, { ...end, arguments: null }, false, [sparse]);
  await execOperation(null, end, false, [{ ...sparse, tool: 'write' }, sparse]);
  await execOperation(null, end, true, [{ ...sparse, tool: mcp.tool }, sparse]);
  await execOperation(start, end, false, [{ ...sparse, arguments: null }]);
  const cmd = { id: 'c', type: 'command_execution', status: 'in_progress', command: 'pwd' };
  const done = { ...cmd, status: 'completed', exit_code: 0 };
  await execOperation(cmd, done, true, [{ ...cmd, aggregated_output: 'progress' }]);
  await execOperation(cmd, done, false, [{ ...cmd, command: 'ls' }]);
  await execOperation(cmd, { ...done, command: 'ls' }, false);
});

test('Codex binds command targets, dynamic calls and agent recipients without freezing output', async () => {
  for (const [type, fields, result, changes] of [
    ['commandExecution', { command: 'pwd', cwd, source: 'agent', processId: null },
      { processId: 'pid', aggregatedOutput: 'output', exitCode: 0 }, [{ cwd: '/other' }, { command: 'ls' }, { source: 'userShell' }]],
    ['dynamicToolCall', { namespace: null, tool: 'read', arguments: args },
      { arguments: reordered, success: true, contentItems: [] }, [{ namespace: 'other' }, { tool: 'write' }, { arguments: {} }]],
    ['collabAgentToolCall', { tool: 'wait', senderThreadId: native, receiverThreadIds: ['a', 'b'], prompt: null },
      { receiverThreadIds: ['b', 'a'], agentsStates: {} }, [{ senderThreadId: 'other' }, { receiverThreadIds: ['c'] }, { tool: 'closeAgent' }]],
    ['imageGeneration', { generationId: null }, { generationId: 'g', result: 'done' }, [{ generationId: 1 }]],
  ] as const) {
    const start = { id: 'op', type, status: 'inProgress', ...fields };
    const end = { ...start, ...result, status: 'completed' };
    await appOperation(start, end, true);
    for (const change of changes) await appOperation(start, { ...end, ...change }, false);
  }
  const spawn = { id: 's', type: 'collabAgentToolCall', senderThreadId: native,
    tool: 'spawnAgent', receiverThreadIds: [], status: 'inProgress' };
  await appOperation(spawn, { ...spawn, receiverThreadIds: ['child'], status: 'completed' }, true);
  const exec = { id: 's', type: 'collab_tool_call', sender_thread_id: native,
    tool: 'spawn_agent', receiver_thread_ids: [], status: 'in_progress' };
  const done = { ...exec, receiver_thread_ids: ['child'], status: 'completed' };
  await execOperation(exec, done, true);
  await execOperation(exec, { ...done, sender_thread_id: 'other' }, false);
  await execOperation(exec, done, false, [{ ...exec, receiver_thread_ids: ['another'] }]);
});

test('Codex binds file targets across patch updates, allowing new diff content and completion-only exec changes', async () => {
  const change = { path: 'a', kind: { type: 'update', move_path: 'b' }, diff: 'before' };
  const start = { id: 'patch', type: 'fileChange', status: 'inProgress', changes: [change] };
  const updated = { ...change, diff: 'after' };
  const end = { ...start, status: 'completed', changes: [updated] };
  await appOperation(start, end, true, 'full', [[updated]]);
  await appOperation({ ...start, changes: [] }, end, true, 'full', [[updated]]);
  for (const replaced of [{ ...updated, path: 'other' }, { ...updated, kind: { type: 'add' } },
    { ...updated, kind: { type: 'update', move_path: 'other' } }]) {
    await appOperation(start, { ...end, changes: [replaced] }, false);
    await appOperation(start, { ...end, changes: [replaced] }, false, 'full', [[replaced]]);
  }
  await execOperation(null, { id: 'p', type: 'file_change', status: 'completed', changes: [{ path: 'a', kind: 'add' }] }, true);
});

test('Codex other item targets, completion-only calls and replays use structural equality', async () => {
  for (const [type, field, from, to] of [
    ['subAgentActivity', 'agentThreadId', 'child', 'other'], ['imageView', 'path', 'a', 'b'],
    ['sleep', 'durationMs', 100, 200], ['webSearch', 'query', 'a', 'b'],
    ['functionCallOutput', 'name', 'read', 'write'], ['userMessage', 'clientId', null, 'client'],
  ] as const) {
    const start = { id: 'one', type, kind: 'started', agentPath: 'child', [field]: from };
    await appOperation(start, start, true);
    await appOperation(start, { ...start, [field]: to }, false);
  }
  const f = fixture();
  const run = await f.start();
  const tool = { id: 'm', type: 'mcpToolCall', status: 'completed', ...mcp };
  f.send('item/completed', { ...target, item: tool });
  f.send('item/completed', final);
  f.send('item/completed', { ...target, item: { ...tool, arguments: reordered } });
  f.send('turn/completed', complete);
  await settle(f, run, true);
});

test('Codex interrupted retains normalized diagnostics before, within or after the report', async () => {
  const error = { codexErrorInfo: 'bioPolicy', message: 'private-raw-diagnostic' };
  const safety = { ...safetyFrame, params: { ...safetyFrame.params, error } };
  const interrupted = { method: 'turn/completed', params: { ...complete, turn: { ...complete.turn, status: 'interrupted' } } };
  for (const events of [[safety, interrupted], [interrupted, safety], [retryFrame, safety, interrupted],
    [{ ...interrupted, params: { ...complete, turn: { ...interrupted.params.turn, error } } }]]) {
    const f = batchFixture(events, false, true);
    const run = await f.start();
    let state = markRunning(f.execution, launch);
    for await (const event of run.events) state = recordAgentEvent(state, event, 100);
    state = settleExecution(state, await run.completion, { ...owner, kind: 'exit_confirmed' }, 100);
    assert.equal(state.task.lastOutcome?.kind, 'interrupted');
    assert.equal(state.task.status, 'blocked');
    assert.ok(state.events?.some(e => e.kind === 'progress' && e.messageRef === 'codex/diagnostic/content_safety'));
    assert.ok(!JSON.stringify(state.events).includes(error.message));
  }
});

test('Codex refuses unsent controls during EOF drain and still validates outstanding replies', async () => {
  for (const method of ['turn/steer', 'turn/interrupt']) for (const mode of ['none', 'valid', 'invalid', 'missing', 'tail']) {
    const f = fixture('fresh', { holdOpen: true, [method]: 'silent' });
    const run = await f.start();
    const control = () => method === 'turn/steer' ? f.adapter.steer(owner, 't', 'next') : f.adapter.cancel(owner);
    const pending = mode === 'none' ? null : control().then(() => true, () => false);
    const id = (f.requests.at(-1) as { id?: number }).id;
    f.send('item/completed', final);
    f.send('turn/completed', complete);
    await new Promise<void>(resolve => setImmediate(resolve));
    const count = f.requests.length;
    await assert.rejects(control(), /codex_disconnected/);
    assert.equal(f.requests.length, count);
    if (pending && mode !== 'missing') {
      const result = mode === 'invalid' ? { turnId: 'wrong' } : method === 'turn/steer' ? { turnId: 't' } : {};
      f.stdout.write(JSON.stringify({ id, result }) + '\n');
    }
    if (mode === 'tail') f.send('error', safetyFrame.params);
    f.stdout.end();
    if (pending) assert.equal(await pending, mode === 'valid' || mode === 'tail');
    await settle(f, run, mode === 'none' || mode === 'valid');
  }
});

test('Codex compares MCP connector identity independently of its display metadata', async () => {
  const appContext = { connectorId: 'connector', linkId: 'account', appName: 'old' };
  const start = { ...mcp, type: 'mcpToolCall', id: 'm', status: 'inProgress', appContext };
  const end = { ...start, status: 'completed' };
  await appOperation(start, { ...end, appContext: { ...appContext, appName: 'new' } }, true);
  await appOperation(start, { ...end, appContext: { ...appContext, connectorId: 'other' } }, false);
  await appOperation(start, { ...end, appContext: { ...appContext, linkId: null } }, false);
});

test('Codex rejects numeric aliases before item replay and operation comparison', async () => {
  for (const [first, last, valid] of [['9007199254740992', '9007199254740993', false], ['1e400', 'null', false],
    ['0.1', '0.10000000000000001', false], ['1.00e-1', '0.1', true]] as const) {
    const raw = (type: string, status: string, value: string) =>
      JSON.stringify({ type, id: 'm', status, ...mcp, arguments: 'VALUE' }).replace('"VALUE"', value);
    const f = fixture();
    const run = await f.start();
    const send = (method: string, item: string) => f.stdout.write(JSON.stringify({
      method, params: { ...target, item: 'ITEM' },
    }).replace('"ITEM"', item) + '\n');
    send('item/started', raw('mcpToolCall', 'inProgress', first));
    send('item/completed', raw('mcpToolCall', 'completed', last));
    f.send('item/completed', final);
    f.send('turn/completed', complete);
    await settle(f, run, valid);
    const rows = transcript.trim().split('\n');
    rows.splice(2, 2, '{"type":"item.started","item":' + raw('mcp_tool_call', 'in_progress', first) + '}',
      '{"type":"item.completed","item":' + raw('mcp_tool_call', 'completed', last) + '}');
    const exec = fixture('fresh', { jsonl: rows.join('\n') + '\n' }, 'exec');
    await settle(exec, await exec.start(), valid);
  }
});

test('Codex late process and search identifiers bind only after they become known', async () => {
  for (const processId of ['pty', 'different']) {
    const f = fixture();
    const run = await f.start();
    f.send('item/started', { ...target, item: { ...command, processId: null } });
    f.send('item/commandExecution/terminalInteraction', { ...target, itemId: command.id, processId: 'pty', stdin: 'private' });
    f.send('item/completed', { ...target, item: { ...exited, processId } });
    f.send('item/completed', final);
    f.send('turn/completed', complete);
    await settle(f, run, processId === 'pty');
  }
  const search = { type: 'web_search', id: 'search', query: '', action: null };
  const resolved = { ...search, query: 'docs', call_id: 'call' };
  await execOperation(search, resolved, true);
  await execOperation(search, resolved, false, [{ ...resolved, call_id: 'other' }]);
  for (const [type, field] of [['tool_call', 'tool'], ['function_call_output', 'name'], ['sub_agent_activity', 'kind']] as const) {
    const op = { type, id: 'operation', [field]: 'interacted' };
    await execOperation(op, op, true);
    await execOperation(op, { ...op, [field]: 'interrupted' }, false);
  }
});

test('Codex rejects duplicate interrupts and new steering before and after the interrupt ACK', async () => {
  const f = fixture();
  const run = await f.start();
  const first = f.adapter.cancel(owner);
  const concurrent = f.adapter.cancel(owner).then(() => true, () => false);
  const steer = f.adapter.steer(owner, 't', 'later').then(() => true, () => false);
  await first;
  const retry = await f.adapter.cancel(owner).then(() => true, () => false);
  f.send('turn/completed', { threadId: native, turn: { ...empty, id: 't', status: 'interrupted' } });
  assert.equal((await run.completion)?.outcome.kind, 'interrupted');
  assert.deepEqual([await concurrent, await steer, retry], [false, false, false]);
  assert.equal(f.requests.filter(r => r.method === 'turn/interrupt').length, 1);
  assert.ok(!f.requests.some(r => r.method === 'turn/steer'));
});

test('Codex stale launch ownership fails before connecting', async () => {
  const f = fixture('fresh', { staleIntent: true });
  await assert.rejects(f.start(), /codex_binding/);
  assert.deepEqual(f.calls, []);
});

test('Codex explicitly conflicting account evidence overrides a matching login list', async () => {
  for (const change of [{ userId: 'other' }, { requiresOpenaiAuth: false }]) {
    const f = fixture('native_resume', { 'account/read': { account: { type: 'chatgpt' }, ...change } });
    await assert.rejects(f.start(), /codex_auth/);
    assert.ok(!f.requests.some(r => r.method === 'thread/resume' || r.method === 'turn/start'));
  }
});

test('Codex revoked admission prevents steering but does not remove the stop path', async () => {
  const f = fixture();
  const run = await f.start();
  f.host.assertCurrent = () => { throw Error('revoked'); };
  const sent = await f.adapter.steer(owner, 't', 'later').then(() => true, () => false);
  await f.adapter.cancel(owner);
  f.stdout.end();
  assert.equal(await run.completion, null);
  assert.equal(sent, false);
  assert.ok(!f.requests.some(r => r.method === 'turn/steer'));
});

test('Codex an asynchronous admission result is not a synchronous permit', async () => {
  const f = fixture();
  f.host.assertCurrent = async () => false;
  await assert.rejects(f.start(), /codex_admission/);
  assert.deepEqual(f.calls, []);
});

test('Codex a reentrant admission hook cannot spend one launch twice', async () => {
  const f = fixture();
  let nested: Promise<Run> | undefined;
  f.host.assertCurrent = () => {
    delete f.host.assertCurrent;
    nested = f.start();
  };
  const outer = f.start();
  assert.ok(nested);
  const starts = await Promise.allSettled([outer, nested]);
  f.stdout.end();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(starts.map(r => r.status), ['fulfilled', 'rejected']);
  for (const result of starts) if (result.status === 'fulfilled') assert.equal(await result.value.completion, null);
});

test('Codex cannot deliver a prompt when the last synchronous admission crosses a deadline', async () => {
  for (const deadline of [capability.validUntil, reservation.expiresAt, 99]) {
    const proofs = deadline === reservation.expiresAt ? capabilities.map(c => ({ ...c, validUntil: 300 })) : capabilities;
    const f = fixture('fresh', {}, 'app-server', undefined, { proofs });
    let now = 100;
    f.host.now = () => now;
    f.host.assertCurrent = () => {
      if (f.requests.some(r => r.method === 'thread/start')) now = deadline;
    };
    await assert.rejects(f.start(), /codex_expired|codex_capability/);
    assert.equal(f.requests.some(r => r.method === 'thread/start'), true);
    assert.equal(f.requests.some(r => r.method === 'turn/start'), false);
  }
});

test('Codex a claimed Gate run cannot supply a different repository or run at connection time', async () => {
  const boundIntent = { ...owner, taskId, worktree, engine: 'v2', repositoryId: '10', gateRunId: 'gate' };
  for (const change of [{ repositoryId: '11' }, { gateRunId: 'other' }]) {
    const f = fixture('fresh', { boundIntent });
    const supplied = { ...boundIntent, ...change };
    await assert.rejects(f.adapter.start(spec, supplied, f.input), /codex_binding/);
    assert.deepEqual(f.calls, []);
  }
});

test('Codex conflicts for one active capability cannot authorize execution or resume in either order', async () => {
  for (const operation of ['execute', 'native_resume'] as const) {
    const negative: Capability = { ...capability, id: id(950), operation, status: 'unsupported' };
    for (const proofs of [[negative, ...capabilities], [...capabilities, negative]]) {
      const f = fixture(operation === 'execute' ? 'fresh' : 'native_resume', {}, 'app-server', undefined, { proofs });
      await assert.rejects(f.start(), /codex_capability/);
      assert.equal(f.calls.length, 0);
      assert.equal((await f.adapter.discover(route)).find(p => p.operation === operation)?.status, 'unknown');
    }
  }
});

test('Codex ignores unrelated negative proofs and keeps interruption independent of steering', async () => {
  const negative: Capability = { ...capability, id: id(950), status: 'unsupported' };
  const proofs: Capability[] = [{ ...negative, revision: 1 }, { ...negative, validUntil: 100 },
    { ...negative, observedAt: 101 }, { ...negative, binaryIdentity: 'other' },
    { ...negative, route: { ...route, model: 'other' } }, { ...negative, operation: 'steer' }, ...capabilities];
  const f = fixture('fresh', {}, 'app-server', undefined, { proofs });
  const run = await f.start();
  await f.adapter.cancel(owner);
  f.send('turn/completed', { threadId: native, turn: { ...empty, id: 't', status: 'interrupted', error: null } });
  assert.equal((await run.completion)?.outcome.kind, 'interrupted');
});

test('Codex ambiguous cancellation discovery does not remove an existing owner-bound stop', async () => {
  const proofs: Capability[] = [...capabilities, { ...capability, id: id(959), operation: 'cancel', status: 'unsupported' }];
  const f = fixture('fresh', {}, 'app-server', undefined, { proofs });
  assert.equal((await f.adapter.discover(route)).find(c => c.operation === 'cancel')?.status, 'unknown');
  const run = await f.start();
  await f.adapter.cancel(owner);
  f.send('turn/completed', { threadId: native, turn: { ...empty, id: 't', status: 'interrupted', error: null } });
  assert.equal((await run.completion)?.outcome.kind, 'interrupted');
});

test('Codex duplicate positive rows with overlapping lifetimes are not separate grants', async () => {
  const proofs = [...capabilities, { ...capability, id: id<'capability'>(960), observedAt: 90, validUntil: 140 }];
  const f = fixture('fresh', {}, 'app-server', undefined, { proofs });
  await assert.rejects(f.start(), /codex_capability/);
  assert.equal(f.calls.length, 0);
});

test('Codex cannot use a blank runtime reference or ignore a conflicting row with an empty reference', async () => {
  const blank = { ...capability, id: id<'capability'>(961), evidenceRef: '  ' };
  for (const proofs of [[blank], [...capabilities, { ...blank, status: 'unsupported' as const }]]) {
    const f = fixture('fresh', {}, 'app-server', undefined, { proofs });
    await assert.rejects(f.start(), /codex_capability/);
    assert.equal(f.calls.length, 0);
    assert.equal((await f.adapter.discover(route)).find(c => c.operation === 'execute')?.status, 'unknown');
  }
});
