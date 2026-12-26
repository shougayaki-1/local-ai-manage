import { uniqueProofs } from '../capability-proof.ts';
import { isDeepStrictEqual as equal } from 'node:util';
import { matchesExecution, validLaunchIntent } from '../launch-intent.ts';
import { parseId } from '../model.ts';
import type { AccountIdentity, AgentError, Capability, Checkpoint, ExecutionOutcome, ExecutionOwner, Id, RunRoute, RunSpec, Session } from '../model.ts';
import type { AgentAdapter, AgentRun, StartInput } from '../ports.ts';
import type { DispatchFacts } from '../authority.ts';
import { authorizeAgentStart, resumeSource, type AgentEvent, type Completion, type Execution } from '../lifecycle.ts';
import { checkpointShape, snapshotStartInput, startInputMatches } from '../observations.ts';

type Identity = Extract<AccountIdentity, { status: 'verified' }>;
type Scope = { server: string; database: string };
type Profile = Scope & {
  version: string; binaryIdentity: string; protocolVersion: string; adapterVersion: string;
  route: RunRoute; identity: Identity; proofs: readonly Capability[];
};
export type Observation = Scope & {
  version: string; binaryIdentity: string; protocolVersion: string;
  autoPurchase: boolean; billing: 'included_only' | 'metered' | 'unknown';
  managed: boolean; idle: boolean; credentialSource: 'managed' | 'environment' | 'unknown';
  active: AccountIdentity; effectiveRoute: RunRoute;
  loadSession: boolean; cancel: boolean;
};
export type Result =
  | { kind: 'cancelled' }
  | { kind: 'end_turn'; checkpoint?: Checkpoint }
  | { kind: 'provider'; code: 'auth' | 'billing' | 'network' | 'context' | 'quota' | 'other';
      poolId?: Id<'quotaPool'>; resetsAt?: number | null };
export type Prepared = {
  session: Session;
  scope: RunSpec['scope'];
  origin: 'created' | 'loaded';
  previouslyKnown: boolean;
};
export type Turn = {
  progress: readonly ('planning' | 'editing' | 'checking')[];
  nativeId: string;
  /** Independent session/prompt response. No text or provider diagnostics. */
  result: Promise<Result | null>;
  /** Independent supervisor-side idle evidence, never a cancellation acknowledgement. */
  quiescent: Promise<boolean>;
  cancel(): Promise<void>;
};
export interface SyntheticPort {
  mode: 'synthetic';
  now(): number;
  inspect(): Promise<Observation>;
  /** Atomically compare the observed idle instance and switch its active account. */
  switchIdle(expected: Observation, target: RunRoute): Promise<void>;
  /** Metadata-only preparation, with no prompt or model execution. */
  prepare(expected: Observation, spec: RunSpec, source?: Session): Promise<Prepared>;
  /** Compare the entire observation at prompt admission; reject drift without sending. */
  prompt(expected: Observation, spec: RunSpec, owner: ExecutionOwner, prepared: Prepared, input: StartInput): Promise<Turn>;
  assertCurrent(owner: ExecutionOwner): { current: true; facts: DispatchFacts; execution: Execution };
}

function check(value: unknown, code = 'opencode_binding'): asserts value {
  if (!value) throw new Error(code);
}

// In-process synthetic scope only. Separate server aliases may share the same state DB.
const servers = new Set<string>();
const databases = new Set<string>();
function acquire({ server, database }: Scope) {
  check(!servers.has(server) && !databases.has(database), 'opencode_busy');
  servers.add(server);
  databases.add(database);
  return () => { servers.delete(server); databases.delete(database); };
}

function failure(value: Extract<Result, { kind: 'provider' }>, route: RunRoute): AgentError {
  const diagnosticRef = 'opencode_provider';
  const { poolId, resetsAt } = value;
  if (value.code === 'quota' && route.backend.kind === 'remote' && poolId && route.backend.quotaPoolIds.includes(poolId)
    && (resetsAt === null || (typeof resetsAt === 'number' && Number.isSafeInteger(resetsAt) && resetsAt >= 0))) {
    return { kind: 'quota_limited', evidence: 'structured', diagnosticRef, poolId, resetsAt };
  }
  const kind = value.code === 'auth' ? 'auth_error' : value.code === 'billing' ? 'billing_blocked'
    : value.code === 'network' ? 'network_error' : value.code === 'context' ? 'context_limited' : 'unknown_agent_error';
  return { kind, evidence: kind === 'unknown_agent_error' ? 'unknown' : 'structured', diagnosticRef };
}

// Progress is advisory. Bound the read before copying anything and never
// retain a partial prefix when an entry is missing, malformed or unreadable.
function progressSteps(turn: Turn): string[] | null {
  try {
    const source = turn.progress;
    if (!Array.isArray(source) || source.length > 64) return null;
    const count = source.length;
    const steps: string[] = [];
    for (let index = 0; index < count; index++) {
      const step = source[index];
      if (step !== 'planning' && step !== 'editing' && step !== 'checking') return null;
      steps.push(step);
    }
    return steps;
  } catch { return null; }
}

export class OpenCodeAdapter implements AgentAdapter {
  private readonly profile: Profile;
  private readonly port: SyntheticPort;
  private readonly execution?: Execution;
  private claimed = false;
  private active?: { owner: ExecutionOwner; turn: Turn; nativeId: string; cancelling: boolean };

  constructor(profile: Profile, port: SyntheticPort, execution?: Execution) {
    this.profile = structuredClone(profile);
    this.port = port;
    this.execution = structuredClone(execution);
    const { route, identity, server, database } = this.profile;
    check(port.mode === 'synthetic' && server.trim() && database.trim() && route.backend.kind === 'remote'
      && route.backend.spend === 'included_only' && route.backend.quotaPoolIds.length && identity.status === 'verified'
      && identity.providerId === route.providerId && identity.subject.trim() && identity.billingScope.trim());
  }

  private async inspect() {
    const p = this.profile;
    const o = structuredClone(await this.port.inspect());
    check(this.port.mode === 'synthetic' && o.billing === 'included_only' && o.autoPurchase === false
      && o.managed === true && o.server === p.server && o.database === p.database && o.version === p.version
      && o.binaryIdentity === p.binaryIdentity && o.protocolVersion === p.protocolVersion
      && o.credentialSource === 'managed', 'opencode_untrusted');
    return o;
  }

  private matches(o: Observation) {
    return equal(o.active, this.profile.identity) && equal(o.effectiveRoute, this.profile.route);
  }

  /** Separate administrative operation; the execution path never switches accounts. */
  async selectIdle() {
    check(!this.execution, 'opencode_admin_only');
    const release = acquire(this.profile);
    let unresolved = false;
    try {
      const before = await this.inspect();
      check(before.idle === true && before.active.status === 'verified'
        && before.active.providerId === this.profile.route.providerId
        && before.effectiveRoute.providerId === this.profile.route.providerId);
      if (!this.matches(before)) {
        unresolved = true;
        await this.port.switchIdle(before, structuredClone(this.profile.route));
      }
      const after = await this.inspect();
      check(after.idle === true && this.matches(after));
      unresolved = false;
    } catch { throw new Error('opencode_selection_unconfirmed'); }
    finally { if (!unresolved) release(); }
  }

  async observeIdentity(route: RunRoute): Promise<AccountIdentity> {
    if (!equal(route, this.profile.route)) return { status: 'unknown' };
    try {
      const observation = await this.inspect();
      return this.matches(observation) ? structuredClone(this.profile.identity) : { status: 'unknown' };
    } catch { return { status: 'unavailable' }; }
  }

  async observeQuota() { return []; }

  private capabilities(o: Observation, now = this.port.now()): Capability[] {
    const p = this.profile;
    if (!this.matches(o)) return [];
    return p.proofs.filter(c => equal(c.route, p.route) && c.binaryIdentity === p.binaryIdentity
      && c.adapterVersion === p.adapterVersion && c.protocolVersion === p.protocolVersion
      && c.observedAt <= now && now < c.validUntil && c.evidenceRef.trim()).map(c => {
      const flag = c.operation === 'steer' ? false : c.operation === 'native_resume' ? o.loadSession
        : c.operation === 'cancel' ? o.cancel : true;
      const copy = structuredClone(c);
      if (flag === true) return copy;
      return { ...copy, status: flag === false ? 'unsupported' : 'unknown', evidence: 'handshake' };
    });
  }

  async discover(route: RunRoute) {
    if (!equal(route, this.profile.route)) return [];
    try { return this.capabilities(await this.inspect()); } catch { return []; }
  }

  async start(spec: RunSpec, owner: ExecutionOwner, value: StartInput): Promise<AgentRun> {
    spec = structuredClone(spec);
    owner = structuredClone(owner);
    const input = snapshotStartInput(value);
    const e = this.execution;
    check(e && !e.attempt.effectiveRoute && !e.attempt.completion && !this.claimed && e.launchClaimed && !e.evidenceConflict && !e.exitEvidence
      && !e.launchReports?.length && !e.exitReports?.length && e.task.status === 'reserved'
      && e.task.id === spec.scope.taskId && e.task.attemptId === spec.attemptId && spec.version === 1);
    check(e.launchIntent && validLaunchIntent(e.launchIntent) && matchesExecution(e.launchIntent, e));
    const { attemptId, reservationId, workerId, ownerEpoch, fence } = e.launchIntent;
    check(equal(owner, e.launchIntent) || equal(owner, { attemptId, reservationId, workerId, ownerEpoch, fence }));
    const { attempt: a, reservation: r } = e;
    const source = resumeSource(e) ?? undefined;
    check(input && input.kind !== 'handoff' && startInputMatches(spec, input, source)
      && (source ? source.createdBy !== a.id && source.id === e.task.sessionId : !e.task.sessionId && !e.task.checkpointId)
      && a.status === 'launching' && r.status === 'launching' && equal(a.spec, spec)
      && a.id === spec.attemptId && r.attemptId === a.id && r.taskId === e.task.id
      && r.id === spec.reservationId && r.fence === spec.fence
      && equal(r.worktree, spec.worktree) && equal(r.route, spec.route) && equal(spec.route, this.profile.route)
      && spec.route.backend.kind === 'remote' && spec.route.backend.profile.namespace === spec.sessionNamespace);
    const release = acquire(this.profile);
    this.claimed = true;
    let admitted = false;
    try {
      const o = await this.inspect();
      const verify = (observation: Observation) => {
        const evidence = this.port.assertCurrent(structuredClone(owner));
        if (evidence instanceof Promise) {
          void evidence.catch(() => {});
          throw new Error('opencode_async_evidence');
        }
        check(evidence?.current === true && equal(evidence.execution, e));
        const { facts } = evidence;
        const now = this.port.now();
        const capabilities = this.capabilities(observation, now);
        // An empty reference cannot make an overlapping denial disappear.
        // Keep the established independent stop path for an owned turn.
        const registered = uniqueProofs(this.profile.proofs, facts.agent, spec.route, now, spec.capabilityRevision);
        const supported = (operation: Capability['operation']) => {
          const matches = capabilities.filter(c => c.operation === operation && c.revision === spec.capabilityRevision);
          return matches.length === 1 && matches[0]?.status === 'supported' && matches[0].evidence === 'runtime'
            && (operation === 'cancel' || registered.some(c => equal(c, matches[0])));
        };
        check(observation.idle === true && supported('execute') && (!source || supported('native_resume')));
        check(this.port.mode === 'synthetic' && Number.isSafeInteger(now) && facts.now === now && now < Math.min(r.expiresAt, spec.expiresAt)
          && facts.agent.kind === 'opencode' && facts.agent.binaryIdentity === this.profile.binaryIdentity
          && facts.agent.protocolVersion === this.profile.protocolVersion && facts.agent.adapterVersion === this.profile.adapterVersion
          && facts.backend.kind === 'remote' && facts.backend.extraSpendAuthorized === false
          && equal(facts.backend.identity, observation.active));
        const live = uniqueProofs(facts.capabilities, facts.agent, spec.route, now, spec.capabilityRevision);
        authorizeAgentStart(e, { ...facts, capabilities: live });
        return supported('cancel') && facts.capabilities.some(c => c.operation === 'cancel'
          && c.revision === spec.capabilityRevision && capabilities.some(proof => equal(proof, c)));
      };
      verify(o);
      const prepared = structuredClone(await this.port.prepare(structuredClone(o), structuredClone(spec), structuredClone(source)));
      const { session } = prepared;
      check(equal(prepared.scope, spec.scope) && typeof session.nativeId === 'string'
        && /^[A-Za-z0-9_-]{1,128}$/.test(session.nativeId));
      parseId(session.id);
      if (source) {
        check(prepared.origin === 'loaded' && prepared.previouslyKnown === true && equal(session, source));
      } else {
        check(prepared.origin === 'created' && prepared.previouslyKnown === false && equal(session, {
          id: session.id, createdBy: a.id, taskId: e.task.id, revision: 0, route: spec.route,
          worktree: spec.worktree, namespace: spec.sessionNamespace, nativeId: session.nativeId, status: 'active',
        }));
      }
      const current = await this.inspect();
      check(equal(current, o));
      const canCancel = verify(current);
      admitted = true;
      const turn = await this.port.prompt(current, structuredClone(spec), structuredClone(owner), structuredClone(prepared), input);
      // Always observe rejection, even when a later validation fails.
      const observed = turn.result.catch(() => null);
      void turn.quiescent.then(confirmed => {
        if (confirmed === true) {
          this.active = undefined;
          release();
        }
      }, () => {});
      check(turn.nativeId === session.nativeId, 'opencode_response_binding');
      if (canCancel) this.active = { owner, turn, nativeId: session.nativeId, cancelling: false };
      const progress = progressSteps(turn);
      const completion = progress === null ? Promise.resolve(null)
        : this.finish(turn, observed, session.nativeId, spec, progress.length + 2);
      const header = { version: 1 as const, attemptId: a.id, occurredAt: this.port.now() };
      const events: Exclude<AgentEvent, Completion>[] = [
        { ...header, kind: 'session', sequence: 1, session: { ...session, status: 'active' } },
      ];
      for (const step of progress ?? []) events.push({ ...header, kind: 'progress', sequence: events.length + 1,
        messageRef: 'fixture:opencode:' + a.id + ':' + step });
      return { events: (async function* () { yield* events; })(), completion };
    } catch {
      if (!admitted) release();
      throw new Error('opencode_start_unconfirmed');
    }
  }

  private async finish(turn: Turn, observed: Turn['result'], nativeId: string,
    spec: RunSpec, sequence: number): Promise<Completion | null> {
    try {
      const result = await observed;
      if (turn.nativeId !== nativeId || !result || !['cancelled', 'end_turn', 'provider'].includes(result.kind)) return null;
      const cp = result.kind === 'end_turn' ? result.checkpoint : undefined;
      const candidate = checkpointShape(cp) && cp.attemptId === spec.attemptId
        && equal(cp.worktree, spec.worktree) && equal(cp.scope, spec.scope)
        && cp.diff.base === spec.diff.base && cp.diff.head && cp.diff.digest;
      const outcome: ExecutionOutcome = result.kind === 'cancelled' ? { kind: 'interrupted' }
        : result.kind === 'provider' ? { kind: 'failed', error: failure(result, spec.route) } : candidate
          ? { kind: 'candidate', checkpointId: parseId<'checkpoint'>(cp.id) } : { kind: 'unknown' };
      return { version: 1, kind: 'complete', attemptId: spec.attemptId, occurredAt: this.port.now(), sequence, outcome };
    } catch { return null; }
  }

  async cancel(owner: ExecutionOwner) {
    const active = this.active;
    check(active && equal(active.owner, owner) && !active.cancelling, 'opencode_cancel_unavailable');
    active.cancelling = true;
    try {
      check(active.turn.nativeId === active.nativeId, 'opencode_cancel_unavailable');
    } catch { throw new Error('opencode_cancel_unavailable'); }
    try { await active.turn.cancel(); } catch { throw new Error('opencode_cancel_unconfirmed'); }
  }
}
