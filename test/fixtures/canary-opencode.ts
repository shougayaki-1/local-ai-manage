import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import type { LaunchIntent } from '../../src/v2/launch-intent.ts';
import { parseId } from '../../src/v2/model.ts';
import { OpenCodeAdapter, type Observation, type Prepared, type SyntheticPort } from '../../src/v2/opencode/adapter.ts';
import type { StartInput } from '../../src/v2/ports.ts';
import { check } from '../../src/v2/runtime-status/catalog.ts';
import type { LaunchContext } from '../../src/v2/supervisor/ports.ts';
import type { CanaryWork } from './canary-projects.ts';
import type { Sources } from './control-projects.ts';

export type OpenCodeFaults = { openCodeFault?: 'identity_changed' | 'lost_prompt_reply' | 'eof' };

export async function openCode(work: CanaryWork, intent: LaunchIntent, input: StartInput, source: Sources,
  context: LaunchContext, permit: () => void, calls: string[], faults: OpenCodeFaults,
  quiescent: Promise<boolean>, abnormal: boolean) {
  const { spec, row } = work;
  const { route } = spec;
  const { agent, account, runtime } = row;
  const { binaryIdentity, protocolVersion, adapterVersion } = agent;
  const identity = { status: 'verified' as const, providerId: account.providerId,
    subject: account.subject, billingScope: account.billingScope };
  // One isolated instance per disposable worker, never a live server or account switch.
  const scope = { server: randomUUID(), database: randomUUID(), version: 'fixture', binaryIdentity, protocolVersion };
  const observation: Observation = { ...scope, active: identity, effectiveRoute: route, idle: true,
    billing: 'included_only', autoPurchase: false, credentialSource: 'managed', managed: true,
    loadSession: false, cancel: false };
  let prepared: Prepared | undefined;
  const current = () => {
    permit();
    context.assertCurrent();
    const auth = source.accounts.forDispatch(route, agent);
    check(equal(auth.account, account) && equal(auth.identity, identity), 'auth_error');
    return auth;
  };
  // assertCurrent and its immediately following synchronous comparison use one
  // observation, even if the preview's wall clock ticks between the two calls.
  // Prompt acceptance separately revalidates the live scheduler fence.
  let sample: number | undefined;
  const port: SyntheticPort = {
    mode: 'synthetic',
    now() {
      const now = sample ?? source.clock.now();
      sample = undefined;
      return now;
    },
    async switchIdle() { throw Error('unsupported'); },
    async inspect() { return structuredClone(observation); },
    assertCurrent(owner) {
      check(equal(owner, intent), 'stale');
      // Scheduler rechecks the actual registry, controls, authorization and spent claim.
      const auth = current();
      sample = source.clock.now();
      return { current: true, execution: context.execution, facts: {
        ...runtime, projectValidUntil: row.observation.validUntil, projectEnabled: true,
        globallyPaused: false, projectPaused: false, approvedRoute: route,
        observedWorktree: row.observation.worktree, observedDiff: spec.diff,
        requiredApprovals: row.profile.implement.map(category => ({ operation: 'implement', category, diff: spec.diff })),
        continuation: { kind: 'fresh' }, backend: { kind: 'remote', ...auth,
          spendAuthorized: true, extraSpendAuthorized: false,
          pools: source.policy.quota!.pools.filter(p => route.backend.quotaPoolIds.includes(p.id)) },
        now: sample,
      } };
    },
    async prepare(expected, requested, previous) {
      check(!prepared && !previous && equal(expected, observation) && equal(requested, spec), 'stale');
      prepared = { origin: 'created', previouslyKnown: false, scope: spec.scope,
        session: { id: parseId(randomUUID()), nativeId: randomUUID(), status: 'active', revision: 0,
          taskId: spec.scope.taskId, createdBy: spec.attemptId, namespace: spec.sessionNamespace,
          route, worktree: spec.worktree } };
      if (faults.openCodeFault === 'identity_changed') {
        observation.active = { ...identity, subject: 'different-synthetic-subject' };
        calls.push('opencode:identity_changed');
      }
      return prepared;
    },
    async prompt(expected, requested, owner, session, value) {
      current();
      check(prepared && equal(prepared, session) && equal(expected, observation) && equal(owner, intent)
        && equal(requested, spec) && equal(input, value) && !calls.length, 'stale');
      calls.push('opencode:execute');
      if (faults.openCodeFault === 'lost_prompt_reply') throw Error('lost_ack');
      return { nativeId: session.session.nativeId, progress: ['editing'], quiescent,
        result: Promise.resolve(abnormal || faults.openCodeFault === 'eof' ? null
          : { kind: 'end_turn' as const, checkpoint: structuredClone(work.seal) }),
        async cancel() { throw Error('unsupported'); } };
    },
  };
  const adapter = new OpenCodeAdapter({ ...scope, adapterVersion, identity, route,
    proofs: runtime.capabilities }, port, context.execution);
  check((await adapter.discover(route)).some(c => c.operation === 'execute' && c.status === 'supported'
    && equal(c.route, route)), 'route_denied');
  return adapter.start(spec, intent, input);
}
