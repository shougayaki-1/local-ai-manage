import { isDeepStrictEqual as equal } from 'node:util';
import type { AccountFacts } from '../account-manager/index.ts';
import { isTimestamp, sameRoute } from '../authority.ts';
import type { RunRoute } from '../model.ts';
import { copyData, fields, token } from '../project-registry/policy.ts';
import type { Runtime } from '../scheduler/ports.ts';
import { exactIssue61, legacyCodexRoute } from '../codex/protocol-version.ts';
import type { PinnedPilot } from './plan.ts';

type Profile = Extract<RunRoute['backend'], { kind: 'remote' }>['profile'];

/** Supplied by a privileged, separate spend authority, from a genuinely
 * provider-enforced denial for this native route. There is deliberately no
 * issuer/default. Standard service tier, credit balance, auto-reload off,
 * a product budget flag or ordinaryUsageAllowed is not this evidence. */
export type NativeSpendDenial = Readonly<{
  kind: 'provider_enforced_native_paid_fallback_denied';
  route: 'codex_native_app_server';
  planKey: string;
  reportId: string;
  // Lifetime guarantee, not a momentary balance snapshot. If the authority
  // cannot affirm no fallback for the whole operation, it must not issue.
  protectedThroughPlanExpiry: true;
  accountId: string;
  subject: string;
  billingScope: string;
  profile: Profile;
  binaryIdentity: string;
  observedAt: number;
  validUntil: number;
}>;

export type NativeSpendDenialSource = () => NativeSpendDenial | null;
export type LocalAttemptEvidence = Readonly<{ account: AccountFacts; runtime: Runtime; denial: NativeSpendDenial }>;

function requireEvidence(ok: unknown): asserts ok {
  if (!ok) throw new Error('observation_unknown');
}

export function nativeLocalEvidence(pinned: PinnedPilot, runtime: Runtime, account: AccountFacts,
  denialInput: NativeSpendDenial | null, now: number): LocalAttemptEvidence {
  const { plan: { spec }, policy } = pinned;
  const { route } = spec, { backend } = route;
  const denial = copyData(denialInput);
  requireEvidence(denial && backend.kind === 'remote');
  fields(denial, 'kind route planKey reportId protectedThroughPlanExpiry accountId subject billingScope profile binaryIdentity observedAt validUntil');
  const repository = policy.repositories[0], budget = policy.quota?.budgets[0];
  const pools = policy.quota?.pools;
  const fresh = (observedAt: number, validUntil: number) => isTimestamp(observedAt) && isTimestamp(validUntil)
    && observedAt <= now && now < validUntil;
  requireEvidence(isTimestamp(now) && denial.kind === 'provider_enforced_native_paid_fallback_denied'
    && denial.route === 'codex_native_app_server' && denial.planKey === pinned.key && token(denial.reportId)
    && denial.protectedThroughPlanExpiry === true
    && fresh(denial.observedAt, denial.validUntil) && denial.validUntil - denial.observedAt <= 30_000
    && runtime.agent.kind === 'codex' && runtime.agent.id === route.agentId && runtime.agent.availability === 'available'
    && (legacyCodexRoute(runtime.agent, route) || exactIssue61(pinned, runtime.agent, route))
    && runtime.agent.binaryIdentity === denial.binaryIdentity && /^sha256:[0-9a-f]{64}$/.test(denial.binaryIdentity)
    && runtime.provider.kind === 'remote' && runtime.provider.enabled === true && runtime.provider.id === route.providerId
    && runtime.machineId === policy.machineId && runtime.ownerEpoch === repository?.ownerEpoch
    && fresh(runtime.observedAt, runtime.validUntil) && fresh(account.observedAt, account.validUntil)
    && runtime.capabilities.some(c => c.operation === 'execute' && c.adapterVersion === runtime.agent.adapterVersion
      && c.protocolVersion === runtime.agent.protocolVersion && c.binaryIdentity === denial.binaryIdentity
      && c.revision === spec.capabilityRevision && c.status === 'supported' && c.evidence === 'runtime'
      && token(c.evidenceRef) && sameRoute(c.route, route) && fresh(c.observedAt, c.validUntil))
    && backend.spend === 'included_only' && denial.accountId === account.account.id
    && denial.accountId === backend.profile.accountId && account.account.ownership === 'verified'
    && account.account.providerId === route.providerId
    && denial.subject === account.account.subject && token(denial.subject) && denial.billingScope === account.account.billingScope
    && budget?.billingScope === denial.billingScope
    && account.identity.status === 'verified' && account.identity.subject === denial.subject
    && account.identity.providerId === route.providerId && account.identity.billingScope === denial.billingScope
    && equal(denial.profile, backend.profile)
    && account.profile.id === backend.profile.profileId && account.profile.accountId === account.account.id
    && account.profile.agentId === route.agentId && account.profile.status === 'authorized'
    && account.profile.generation === backend.profile.generation && account.profile.namespace === backend.profile.namespace
    && pools?.length === 2 && account.observations.length === pools.length
    && new Set(account.observations.map(o => o.poolId)).size === pools.length && account.observations.every(o =>
      pools.some(pool => pool.id === o.poolId && pool.revision === o.topologyRevision && pool.status === 'verified')
      && o.status === 'available' && fresh(o.observedAt, o.validUntil) && o.validUntil - o.observedAt <= 30_000));
  return { runtime, account, denial };
}
