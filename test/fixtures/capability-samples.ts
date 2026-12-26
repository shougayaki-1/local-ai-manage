// Disposable, closed inputs for the integrated #18 diagnostic. No installed
// binary, environment, database, user data or writable worker is involved.
import { PassThrough, Writable } from 'node:stream';
import { syntheticAntigravity } from '../../src/v2/antigravity/adapter.ts';
import type { DispatchFacts } from '../../src/v2/authority.ts';
import { auditCapabilities } from '../../src/v2/capability-audit.ts';
import { SyntheticClaudeAdapter } from '../../src/v2/claude/adapter.ts';
import { CodexAdapter } from '../../src/v2/codex/adapter.ts';
import { beginLaunch, reserveTask } from '../../src/v2/lifecycle.ts';
import { parseId, type Agent, type Capability, type RunSpec } from '../../src/v2/model.ts';
import { OpenCodeAdapter } from '../../src/v2/opencode/adapter.ts';
import type { AgentAdapter } from '../../src/v2/ports.ts';

const now = () => 100;
function deny(): never { throw Error('discovery_only'); }
const profiles = [
  ['codex', 'codex-v2.4', '0.172.0', 'codex.fixture'],
  ['claude_code', 'sdk.fixture', 'sdk.fixture.1', 'claude.fixture'],
  ['opencode', 'acp.fixture', 'acp.fixture.1', 'opencode.fixture'],
  ['antigravity', 'agy.synthetic.2', 'headless.fixture.1', 'agy.fixture'],
] as const;

function fixture(index: number) {
  const [kind, adapterVersion, protocolVersion, binaryIdentity] = profiles[index]!;
  const id = <T extends string>(n: number) => parseId<T>('00000000-0000-4000-8000-' + String(100 * index + n).padStart(12, '0'));
  const agent: Agent = { id: id(1), kind, revision: 1, availability: 'available', adapterVersion, protocolVersion, binaryIdentity };
  const providerId = id<'provider'>(2), poolId = id<'quotaPool'>(3);
  const account = { id: id<'account'>(4), revision: 1, providerId, subject: 'synthetic', billingScope: 'fixture', ownership: 'verified' as const };
  const identity = { status: 'verified' as const, providerId, subject: account.subject, billingScope: account.billingScope };
  const auth = { id: id<'authProfile'>(5), revision: 1, generation: 1, namespace: 'fixture-' + index,
    agentId: agent.id, accountId: account.id, status: 'authorized' as const, credentialRef: 'none' };
  const spec: RunSpec = { version: 1, attemptId: id(6), reservationId: id(7), capabilityRevision: 1,
    scope: { projectId: id(8), issueId: id(9), taskId: id(10), policyRevision: 1 },
    sessionNamespace: auth.namespace, intent: { kind: 'fresh' }, stage: 'plan', maxInputBytes: 1,
    expiresAt: 200, fence: 'fixture', worktree: { identity: 'fixture', gitCommonDirIdentity: 'fixture-common' },
    diff: { base: 'a', head: 'b', digest: 'fixture' },
    route: { agentId: agent.id, providerId, model: 'fixture-model', effort: kind === 'claude_code' ? null : 'high',
      backend: { kind: 'remote', spend: 'included_only', quotaPoolIds: [poolId],
        profile: { accountId: account.id, profileId: auth.id, namespace: auth.namespace, generation: 1 } } } };
  const { route } = spec;
  const proofs: Capability[] = (['execute', 'cancel', 'native_resume', 'steer'] as const)
    .map((operation, i) => ({ id: id(20 + i), operation, revision: 1, route, adapterVersion, protocolVersion,
      binaryIdentity, evidence: 'runtime', evidenceRef: 'synthetic-only', status: 'supported', observedAt: 90, validUntil: 150 }));
  function adapter(): Pick<AgentAdapter, 'discover'> {
    if (kind === 'claude_code') return new SyntheticClaudeAdapter({ mode: 'synthetic', now, current: deny,
      async inspect(actual) { return { actual, method: 'claude_ai', identity, billing: 'included_only', autoPurchase: false,
        models: [route.model], savedSession: null, query: deny, interrupt: deny }; } },
    { transport: 'sdk', agent, identity, route, proofs });
    if (kind === 'opencode') {
      const instance = { server: 'fixture', database: 'fixture-db', binaryIdentity, protocolVersion, version: 'fixture' };
      return new OpenCodeAdapter({ ...instance, route, adapterVersion, identity, proofs }, {
        mode: 'synthetic', now, switchIdle: deny, prompt: deny, prepare: deny, assertCurrent: deny,
        async inspect() { return { ...instance, active: identity, effectiveRoute: route, billing: 'included_only',
          autoPurchase: false, idle: true, managed: true, credentialSource: 'managed', loadSession: false, cancel: true }; },
      });
    }
    if (kind === 'codex') {
      const home = '/synthetic/' + auth.id + '/1';
      const replies = new Map<string, unknown>([
        ['initialize', { userAgent: 'codex_cli_rs/0.172.0', codexHome: home }],
        ['account/read', { account: { type: 'chatgpt' }, requiresOpenaiAuth: true, userId: identity.subject }],
        ['accountSession/list', { activeSessionId: 'fixture', sessions: [{ sessionId: 'fixture', isActive: true,
          userId: identity.subject, selectedWorkspaceAccountId: identity.billingScope }] }],
        ['model/list', { data: [{ model: route.model, hidden: false, supportedReasoningEfforts: [{ reasoningEffort: route.effort }] }], nextCursor: null }],
      ]);
      return new CodexAdapter({ now, nextQuotaSequence: deny, async connect(actual) {
        if (actual.purpose !== 'observe') deny();
        const stdout = new PassThrough();
        const stdin = new Writable({ write(chunk, _, done) {
          const { id, method } = JSON.parse(String(chunk));
          if (method !== 'initialized') {
            if (!replies.has(method)) return done(Error('discovery_only'));
            stdout.write(JSON.stringify({ id, result: replies.get(method) }) + '\n');
          }
          done();
        }, final(done) { stdout.end(); done(); } });
        return { actual, stdout, stdin };
      } }, { agent, home, auth, account, loginSessionId: 'fixture', proofTransport: 'app-server', windows: [], proofs });
    }
    // Antigravity discovery requires a bound synthetic execution. Construct
    // only the in-memory domain value; no scheduler, store, or launch channel.
    const { attemptId, reservationId, fence, worktree, scope } = spec;
    const owner = { attemptId, reservationId, fence, workerId: id<'worker'>(30), ownerEpoch: 'fixture' };
    const facts: DispatchFacts = { now: now(), agent, capabilities: proofs, approvedRoute: route,
      globallyPaused: false, projectEnabled: true, projectPaused: false, observedDiff: spec.diff, observedWorktree: worktree,
      machineId: id(31), workerId: owner.workerId, ownerEpoch: owner.ownerEpoch, continuation: { kind: 'fresh' },
      provider: { kind: 'remote', id: providerId, revision: 1, enabled: true }, approvals: [], requiredApprovals: [],
      backend: { kind: 'remote', account, profile: auth, identity, spendAuthorized: true, extraSpendAuthorized: false,
        pools: [{ id: poolId, revision: 1, providerId, owner: 'fixture', accountIds: [account.id], scope: 'fixture',
          externalPoolId: 'fixture', window: 'week', status: 'verified' }],
        observations: [{ poolId, topologyRevision: 1, sequence: 1, status: 'available', observedAt: 90, validUntil: 150 }] } };
    const reserved = reserveTask({ id: scope.taskId, projectId: scope.projectId, issueId: scope.issueId, policyRevision: 1,
      revision: 0, generation: 1, status: 'queued', attemptId: null, attemptCount: 0, checkpointId: null,
      sessionId: null, draftPrId: null, publication: null, lastOutcome: null, repairBudget: 0, repairsUsed: 0 },
    { id: attemptId, number: 1, revision: 0, spec, status: 'reserved', sessionId: null, lastSequence: 0,
      effectiveRoute: null, completion: null },
    { ...owner, id: reservationId, taskId: scope.taskId, route, worktree, status: 'reserved', expiresAt: spec.expiresAt, revision: 0 }, facts);
    const execution = beginLaunch(reserved, facts, { ...owner, engine: 'v2', repositoryId: '101',
      gateRunId: 'fixture', taskId: scope.taskId, worktree });
    return syntheticAntigravity('headless.fixture.1', execution, { mode: 'synthetic', permit: { owner }, now,
      stopped: deny, open: deny, session: deny, checkpoint: deny, current: () => ({ execution, facts, autoPurchase: false }) });
  }
  return { spec, agent, adapter: adapter() };
}

export async function capabilitySamples() {
  const attempts = [];
  for (const index of profiles.keys()) {
    const { agent, spec, adapter } = fixture(index);
    const observed = await adapter.discover(structuredClone(spec.route));
    attempts.push({ attemptId: spec.attemptId, agent: agent.kind, model: spec.route.model, effort: spec.route.effort,
      findings: auditCapabilities(spec, agent, observed, now()) });
  }
  return { source: 'synthetic-discovery', at: now(), attempts };
}
