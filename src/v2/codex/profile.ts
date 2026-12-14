import type { Account, Agent, AuthProfile, Capability, Id, QuotaObservation, RunRoute } from '../model.ts';
import type { Rpc } from './stdio.ts';
import { check, object, token } from './stdio.ts';
import type { PinnedPilot } from '../self-host/plan.ts';
import { exactIssue61, legacyCodexRoute, pinnedCodexObservation } from './protocol-version.ts';

export type Profile = {
  agent: Agent;
  account: Account;
  auth: AuthProfile;
  home: string;
  loginSessionId: string;
  proofTransport: 'app-server' | 'exec';
  proofs: readonly Capability[];
  windows: readonly {
    poolId: Id<'quotaPool'>;
    limitId: string;
    slot: 'primary' | 'secondary';
    minutes: number;
    topologyRevision: number;
  }[];
};

export function validateProfileBinding(
  profile: Profile,
  route: RunRoute,
  purpose: 'execute' | 'observe' = 'execute',
  pilot?: PinnedPilot,
) {
  const { agent, account, auth } = profile;
  const { backend } = route;
  check(agent.kind === 'codex' && agent.id === route.agentId && agent.availability === 'available'
    && agent.adapterVersion === 'codex-v2.4' && agent.binaryIdentity
    && (legacyCodexRoute(agent, route)
      || (profile.proofTransport === 'app-server' && pinnedCodexObservation(agent)
        && (purpose === 'observe' || exactIssue61(pilot, agent, route))))
    && account.providerId === route.providerId && account.ownership === 'verified'
    && account.subject && account.billingScope && profile.loginSessionId
    && auth.agentId === agent.id && auth.accountId === account.id
    && backend.kind === 'remote' && backend.spend === 'included_only'
    && backend.profile.accountId === account.id && backend.profile.profileId === auth.id
    && backend.profile.namespace === auth.namespace && backend.profile.generation === auth.generation, 'codex_profile');
}

export function validateProfile(profile: Profile, route: RunRoute, pilot?: PinnedPilot) {
  validateProfileBinding(profile, route, 'execute', pilot);
  check(profile.auth.status === 'authorized', 'codex_profile');
}

export async function identity(rpc: Rpc, profile: Profile, strict = false) {
  const { account, userId, requiresOpenaiAuth } = await rpc.request('account/read', { refreshToken: false });
  check(account && object(account).type === 'chatgpt', 'codex_auth');
  if (strict) {
    check(requiresOpenaiAuth === true && typeof userId === 'string' && userId, 'codex_auth');
    check(userId === profile.account.subject, 'codex_auth_drift');
  }
  const list = await rpc.request('accountSession/list', { refreshWorkspaceMetadata: false });
  if (strict && typeof list.activeSessionId === 'string') {
    check(list.activeSessionId === profile.loginSessionId, 'codex_auth_drift');
  }
  check(list.activeSessionId === profile.loginSessionId && Array.isArray(list.sessions)
    && list.sessions.length === 1, 'codex_auth');
  const session = object(list.sessions[0]);
  if (strict && session.isActive === true && session.sessionId === list.activeSessionId
    && typeof session.userId === 'string' && typeof session.selectedWorkspaceAccountId === 'string') {
    check(session.userId === userId && session.selectedWorkspaceAccountId === profile.account.billingScope, 'codex_auth_drift');
  }
  check(session.isActive === true && session.sessionId === list.activeSessionId
    && session.userId === profile.account.subject
    && session.selectedWorkspaceAccountId === profile.account.billingScope, 'codex_auth');
  return { status: 'verified' as const, providerId: profile.account.providerId,
    subject: profile.account.subject, billingScope: profile.account.billingScope };
}

export async function catalog(rpc: Rpc, includedModel?: string) {
  let cursor: string | null = null;
  const models = new Map<string, string[]>();
  const cursors = new Set<string>();
  do {
    const page = await rpc.request('model/list', { cursor, modelProvider: 'openai', includeHidden: false });
    check(Array.isArray(page.data));
    for (const entry of page.data) {
      const model = object(entry);
      if (model.hidden !== false) continue;
      const name = token(model.model);
      if (includedModel === name) check(model.defaultServiceTier === null, 'codex_default_tier');
      check(!models.has(name) && Array.isArray(model.supportedReasoningEfforts));
      models.set(name, model.supportedReasoningEfforts.map(option => token(object(option).reasoningEffort)));
    }
    if (page.nextCursor === null) break;
    check(typeof page.nextCursor === 'string' && page.nextCursor && !cursors.has(page.nextCursor) && cursors.size < 64);
    cursor = page.nextCursor;
    cursors.add(cursor);
  } while (cursor);
  return models;
}

export function quotas(profile: Profile, route: RunRoute, response: Record<string, unknown>,
  now: number, next: (pool: Id<'quotaPool'>) => number): QuotaObservation[] {
  check(route.backend.kind === 'remote');
  return route.backend.quotaPoolIds.map(poolId => {
    const mappings = profile.windows.filter(w => w.poolId === poolId);
    const window = mappings[0];
    check(window && mappings.length === 1 && Number.isSafeInteger(window.minutes) && window.minutes > 0);
    const sequence = next(poolId);
    check(Number.isSafeInteger(sequence) && sequence > 0 && Number.isSafeInteger(window.topologyRevision)
      && window.topologyRevision >= 0 && Number.isSafeInteger(now) && now >= 0 && Number.isSafeInteger(now + 30_000));
    const base = { poolId, sequence, topologyRevision: window.topologyRevision,
      observedAt: now, validUntil: now + 30_000 };
    const unknown = { ...base, status: 'unknown' as const };
    if (response.accountId !== profile.account.billingScope) return unknown;
    const raw = response.rateLimitsByLimitId == null ? response.rateLimits
      : object(response.rateLimitsByLimitId)[window.limitId];
    if (!raw) return unknown;
    const bucket = object(raw);
    if (bucket.limitId !== window.limitId || !bucket[window.slot]) return unknown;
    const data = object(bucket[window.slot]);
    const used = data.usedPercent;
    if (data.windowDurationMins !== window.minutes || typeof used !== 'number'
      || !Number.isFinite(used) || used < 0 || used > 100) return unknown;
    const reset = typeof data.resetsAt === 'number' ? data.resetsAt * 1000 : NaN;
    if (used === 100 && response.ordinaryUsageAllowed !== true) {
      return { ...base, status: 'limited', resetsAt: Number.isSafeInteger(reset) && reset > now ? reset : null };
    }
    if (used < 100 && response.ordinaryUsageAllowed === true && bucket.spendControlReached !== true
      && bucket.rateLimitReachedType === null) return { ...base, status: 'available' };
    return unknown;
  });
}
