import { isDeepStrictEqual as equal } from 'node:util';
import type { Agent, RunRoute, RunSpec } from '../model.ts';
import { issue61OneShot } from '../quota-manager/contract.ts';
import { pinPilot, type PinnedPilot } from '../self-host/plan.ts';
import { glossaryIssue61 } from '../self-host/scope.ts';
import type { Policy } from '../scheduler/ports.ts';

// A transport pin, NOT evidence of entitlement, a paid-spend denial, a verified
// signature or execution authority. Do not infer any later patch compatibility.
const release = '0.177.4';
const binary = 'sha256:6d04966587a2a8e4673cb93d1e2ea42c750b272b30abfa03c69e70a32012dd53';
const astra = 'gpt-6.3-astra';

export function codexVersionMatches(userAgent: unknown, version: string): boolean {
  return typeof userAgent === 'string' && typeof version === 'string'
    && /^[^\s/]+\/(0\.172\.0|0\.177\.4)(?:\s|$)/.exec(userAgent)?.[1] === version;
}

// Fail both ways, including a legacy label on the pinned new binary. Keep
// unrelated providers' protocol numbers independent.
export function restrictedCodex(agent: Agent): boolean {
  return agent.binaryIdentity === binary || agent.kind === 'codex' && agent.protocolVersion === release;
}

export function pinnedCodexObservation(agent: Agent): boolean {
  return agent.kind === 'codex' && agent.adapterVersion === 'codex-v2.4'
    && agent.protocolVersion === release && agent.binaryIdentity === binary;
}

export function legacyCodexRoute(agent: Agent, route: RunRoute): boolean {
  return agent.kind === 'codex' && agent.adapterVersion === 'codex-v2.4'
    && agent.protocolVersion === '0.172.0' && !restrictedCodex(agent) && route.model !== astra;
}

// Scheduler already requires the one-shot grant bound to its DB and checks
// the exact spec at reservation/launch. Refuse this binary in every other lane,
// including local-model paths where AccountManager isn't called at all.
export function issue61Wire(agent: Agent, spec: RunSpec, policy: Policy): boolean {
  const { route } = spec;
  const rule = policy.quota?.routes[0];
  return pinnedCodexObservation(agent) && agent.id === route.agentId
    && route.model === astra && route.effort === 'low'
    && route.backend.kind === 'remote' && route.backend.spend === 'included_only'
    && spec.stage === 'implement' && spec.intent.kind === 'fresh'
    && spec.diff.base === glossaryIssue61.base && spec.diff.head === glossaryIssue61.base
    && policy.repositories.length === 1 && policy.repositories[0]?.id === glossaryIssue61.repositoryId
    && rule?.capacityMode === issue61OneShot && equal(rule.route, route);
}

// Recompute plan key, bound ticket, repository/Issue/digest, limits and base.
// Never use a supplied key or a model string alone as the opt-in.
export function exactIssue61(pilot: PinnedPilot | undefined, agent: Agent, route: RunRoute): pilot is PinnedPilot {
  return !!pilot && issue61Wire(agent, pilot.plan.spec, pilot.policy)
    && equal(route, pilot.plan.spec.route) && equal(pilot, pinPilot(pilot.plan, pilot.policy));
}
