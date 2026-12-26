import { uniqueProofs } from '../capability-proof.ts';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { sameRoute, supports, type DispatchFacts } from '../authority.ts';
import { Evidence } from '../codex/evidence.ts';
import { matchesExecution, validLaunchIntent } from '../launch-intent.ts';
import { authorizeAgentStart, resumeSource, type Execution } from '../lifecycle.ts';
import { parseId, type AccountIdentity, type Agent, type Capability, type ExecutionOutcome,
  type ExecutionOwner, type Id, type RunRoute, type RunSpec, type Session } from '../model.ts';
import { snapshotStartInput, startInputMatches } from '../observations.ts';
import type { AgentAdapter, AgentRun, Clock, StartInput } from '../ports.ts';

export const claudeSupport = {
  cli: { execute: 'unsupported', identity: 'observe_only' },
  sdk: { effort: 'unsupported', quota: 'unsupported', steer: 'unsupported' },
} as const;

type Verified = Extract<AccountIdentity, { status: 'verified' }>;
type Target = {
  transport: 'cli' | 'sdk';
  env: { CLAUDE_CONFIG_DIR: string };
  agent: Agent;
  route: RunRoute;
};
export type ClaudeProfile = {
  transport: Target['transport'];
  agent: Agent;
  route: RunRoute;
  identity: Verified;
  proofs: readonly Capability[];
};

// A normalized, synthetic subset, not untrusted CLI JSON or a vendor SDK object.
export type ClaudeFrame = { session_id: string } & (
  | { type: 'system'; subtype: 'init'; model: string }
  | { type: 'assistant' }
  | { type: 'result'; subtype: 'success' | 'error' | 'interrupted'; is_error: boolean }
  | { type: 'rate_limit_event'; errorCode: 'credits_required' | 'unknown' }
);
export type ClaudeRequest = {
  model: string;
  resume?: string;
  prompt: string;
  owner: ExecutionOwner;
  worktree: RunSpec['worktree'];
  permissionMode: 'dontAsk';
  tools: [];
  settingSources: [];
};
export type SyntheticConnection = {
  actual: Target;
  method: 'claude_ai' | 'console' | 'api_key' | 'unknown';
  identity: AccountIdentity;
  billing: 'included_only' | 'metered' | 'unknown';
  autoPurchase: boolean;
  models: readonly string[];
  // A trusted lookup in this connection's isolated session store, before prompt delivery.
  savedSession: Session | null;
  query(request: ClaudeRequest): AsyncIterable<ClaudeFrame>;
  interrupt(): Promise<void>;
};

export type ClaudeFixtureHost = Clock & {
  mode: 'synthetic';
  inspect(target: Target): Promise<SyntheticConnection>;
  // Synchronous owner-scoped admission snapshot from the trusted supervisor.
  current(owner: ExecutionOwner): DispatchFacts;
};
type Binding = { execution: Execution; checkpointId: Id<'checkpoint'> };

function requireFact(value: unknown): asserts value {
  if (!value) throw new Error('claude_unverified');
}

export class SyntheticClaudeAdapter implements AgentAdapter {
  private host: ClaudeFixtureHost;
  private profile: ClaudeProfile;
  private binding?: Binding;
  private claimed = false;
  private active?: { owner: ExecutionOwner; channel: SyntheticConnection; cancelling: boolean };

  constructor(host: ClaudeFixtureHost, profile: ClaudeProfile, binding?: Binding) {
    this.host = host;
    this.profile = structuredClone(profile);
    this.binding = structuredClone(binding);
    const { agent, identity, route } = this.profile;
    requireFact(host.mode === 'synthetic' && (profile.transport === 'sdk' || profile.transport === 'cli')
      && agent.kind === 'claude_code' && agent.id === route.agentId
      && agent.availability === 'available' && agent.protocolVersion && agent.adapterVersion && agent.binaryIdentity
      && route.backend.kind === 'remote' && route.backend.spend === 'included_only' && route.model
      && route.backend.profile.namespace && Number.isSafeInteger(route.backend.profile.generation)
      && route.backend.profile.generation > 0 && identity.status === 'verified'
      && identity.providerId === route.providerId && identity.subject && identity.billingScope);
  }

  private target(route: RunRoute) {
    const { agent, transport } = this.profile;
    requireFact(this.host.mode === 'synthetic' && sameRoute(route, this.profile.route) && route.backend.kind === 'remote');
    const { profileId, generation } = route.backend.profile;
    const directory = '/synthetic/claude/' + parseId(route.backend.profile.accountId) + '/' + parseId(profileId) + '/' + generation;
    return { transport, agent, route, env: { CLAUDE_CONFIG_DIR: directory } };
  }

  private verified(route: RunRoute, channel: SyntheticConnection) {
    return equal(this.target(route), channel.actual) && channel.method === 'claude_ai'
      && equal(this.profile.identity, channel.identity)
      && Array.isArray(channel.models) && channel.models.every(m => typeof m === 'string' && m.length > 0);
  }

  private ready(route: RunRoute, channel: SyntheticConnection) {
    return this.verified(route, channel) && channel.models.includes(route.model)
      && channel.billing === 'included_only' && channel.autoPurchase === false
      && typeof channel.query === 'function' && typeof channel.interrupt === 'function';
  }

  private async open(route: RunRoute) {
    return this.host.inspect(structuredClone(this.target(route)));
  }

  async observeIdentity(route: RunRoute): Promise<AccountIdentity> {
    try {
      route = structuredClone(route);
      const channel = await this.open(route);
      requireFact(this.verified(route, channel));
      return structuredClone(this.profile.identity);
    } catch { return { status: 'unknown' }; }
  }

  async observeQuota(route: RunRoute) {
    requireFact(sameRoute(route, this.profile.route));
    return [];
  }

  async discover(route: RunRoute): Promise<Capability[]> {
    route = structuredClone(route);
    const { agent, transport, proofs } = this.profile;
    const channel = await this.open(route).catch(() => null);
    const now = this.host.now();
    requireFact(Number.isSafeInteger(now) && now >= 0 && Number.isSafeInteger(now + 30_000));
    const observed = channel && this.verified(route, channel);
    const rows = uniqueProofs(proofs, agent, route, now, this.binding?.execution.attempt.spec.capabilityRevision);
    return (['execute', 'native_resume', 'cancel', 'steer'] as const).map((operation): Capability => {
      const unsupported = transport !== 'sdk' || operation === 'steer' || route.effort !== null
        || (observed && !channel.models.includes(route.model));
      const proof = rows.find(p => p.operation === operation && p.status === 'supported'
        && p.evidence === 'runtime' && p.evidenceRef);
      if (!unsupported && channel && this.ready(route, channel) && proof)
        return structuredClone(proof);
      return { id: parseId(randomUUID()), route, operation, revision: agent.revision, adapterVersion: agent.adapterVersion,
        protocolVersion: agent.protocolVersion, binaryIdentity: agent.binaryIdentity, evidence: 'handshake',
        evidenceRef: 'claude/synthetic', status: unsupported ? 'unsupported' : 'unknown', observedAt: now, validUntil: now + 30_000 };
    });
  }

  private admit(spec: RunSpec, owner: ExecutionOwner, execution: Execution) {
    const facts = this.host.current(structuredClone(owner));
    const { agent, proofs, identity } = this.profile;
    const now = this.host.now();
    requireFact(this.host.mode === 'synthetic' && Number.isSafeInteger(facts.now) && facts.now >= 0 && facts.now <= now && equal(agent, facts.agent) && facts.backend.kind === 'remote'
      && equal(identity, facts.backend.identity) && facts.backend.extraSpendAuthorized === false);
    const registered = uniqueProofs(proofs, agent, spec.route, now, spec.capabilityRevision);
    const capabilities = uniqueProofs(facts.capabilities, agent, spec.route, now, spec.capabilityRevision)
      .filter(c => registered.some(p => equal(p, c)));
    authorizeAgentStart(execution, { ...facts, capabilities, now });
    requireFact(capabilities.some(c => supports(c, 'cancel', agent, spec, now)));
  }

  async start(spec: RunSpec, owner: ExecutionOwner, value: StartInput): Promise<AgentRun> {
    const input = snapshotStartInput(value);
    spec = structuredClone(spec);
    owner = structuredClone(owner);
    const binding = this.binding;
    requireFact(binding && !this.claimed && this.profile.transport === 'sdk' && spec.route.effort === null
      && sameRoute(spec.route, this.profile.route) && input && input.kind !== 'handoff');
    const { execution, checkpointId } = binding;
    const intent = execution.launchIntent;
    const source = resumeSource(execution) ?? undefined;
    requireFact(execution.launchClaimed && intent && validLaunchIntent(intent) && matchesExecution(intent, execution));
    const { attemptId, reservationId, workerId, ownerEpoch, fence } = intent;
    requireFact((equal(owner, intent) || equal(owner, { attemptId, reservationId, workerId, ownerEpoch, fence }))
      && !execution.exitEvidence && !execution.exitReports?.length && !execution.launchReports?.length
      && equal(spec, execution.attempt.spec) && startInputMatches(spec, input, source));
    parseId(checkpointId);
    requireFact(!execution.attempt.effectiveRoute && !execution.attempt.completion);
    if (source) {
      requireFact(source.createdBy !== spec.attemptId);
      parseId(source.nativeId);
    }
    this.admit(spec, owner, execution);
    this.claimed = true;
    try {
      const channel = await this.open(spec.route);
      this.admit(spec, owner, execution);
      requireFact(this.ready(spec.route, channel) && equal(channel.savedSession, source ?? null));
      const stream = channel.query({ model: spec.route.model, prompt: input.prompt, owner: structuredClone(owner),
        worktree: structuredClone(spec.worktree), permissionMode: 'dontAsk', tools: [], settingSources: [],
        ...(source ? { resume: source.nativeId } : {}) });
      const log = new Evidence(spec, this.host);
      this.active = { owner, channel, cancelling: false };
      void this.consume(stream, log, spec, source, checkpointId);
      return { get events() { return log.events; }, completion: log.completion };
    } catch { throw new Error('claude_start_unverified'); }
  }

  private boundChannel() {
    const active = this.active;
    const execution = this.binding!.execution;
    requireFact(active && this.verified(execution.attempt.spec.route, active.channel)
      && equal(active.channel.savedSession, resumeSource(execution) ?? null));
    return active;
  }

  private async consume(stream: AsyncIterable<ClaudeFrame>, log: Evidence, spec: RunSpec,
    source: Session | undefined, checkpointId: Id<'checkpoint'>) {
    let nativeId: string | undefined;
    let result: ExecutionOutcome | undefined;
    let awaitingCreditError = false;
    try {
      for await (const frame of stream) {
        this.boundChannel();
        if (awaitingCreditError) {
          requireFact(frame.session_id === nativeId && frame.type === 'result' && frame.subtype === 'error' && frame.is_error === true);
          awaitingCreditError = false;
          continue;
        }
        requireFact(!result);
        if (frame.type === 'system') {
          requireFact(!nativeId && frame.subtype === 'init' && frame.model === spec.route.model
            && (!source || source.nativeId === frame.session_id));
          nativeId = parseId(frame.session_id);
          const session = source ?? { id: parseId<'session'>(randomUUID()), createdBy: spec.attemptId,
            taskId: spec.scope.taskId, revision: 0, route: spec.route, worktree: spec.worktree,
            nativeId, namespace: spec.sessionNamespace };
          log.emit({ kind: 'session', session: { ...session, status: 'active' } });
          continue;
        }
        requireFact(nativeId && frame.session_id === nativeId);
        if (frame.type === 'assistant') log.emit({ kind: 'progress', messageRef: 'claude/assistant' });
        else if (frame.type === 'rate_limit_event') {
          requireFact(frame.errorCode === 'credits_required');
          awaitingCreditError = true;
          result = { kind: 'failed', error: { kind: 'billing_blocked', evidence: 'structured', diagnosticRef: 'claude/credits-required' } };
        } else {
          requireFact(frame.type === 'result');
          if (frame.subtype === 'success' && frame.is_error === false) result = { kind: 'candidate', checkpointId };
          else if (frame.subtype === 'interrupted' && frame.is_error === true) result = { kind: 'interrupted' };
          else result = { kind: 'unknown' };
        }
      }
      this.boundChannel();
      log.finish(result);
    } catch { log.finish(); }
    finally { this.active = undefined; }
  }

  async cancel(owner: ExecutionOwner) {
    requireFact(this.active && equal(owner, this.active.owner));
    requireFact(!this.active.cancelling);
    this.active.cancelling = true;
    try { await this.boundChannel().channel.interrupt(); }
    catch { throw new Error('claude_interrupt_unverified'); }
  }
}
