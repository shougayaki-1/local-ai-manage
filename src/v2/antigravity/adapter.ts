import { uniqueProofs } from '../capability-proof.ts';
import { isDeepStrictEqual as equal } from 'node:util';
import { isTimestamp, sameRoute, sameScope, sameWorktree, supports, type DispatchFacts } from '../authority.ts';
import { Evidence } from '../codex/evidence.ts';
import { matchesExecution, validLaunchIntent } from '../launch-intent.ts';
import { authorizeAgentStart, resumeSource, type Execution } from '../lifecycle.ts';
import { parseId, type Checkpoint, type ExecutionOwner, type Id, type RunSpec, type Session } from '../model.ts';
import { checkpointShape, classifyAgentError, startInputMatches, type AgentSignal } from '../observations.ts';
import type { AgentAdapter, Clock } from '../ports.ts';

// These are normalized, synthetic envelopes, not agy wire formats or CLI versions.
export type Protocol = 'headless.fixture.1' | 'acp.fixture.1';
type Address = Readonly<{ protocol: Protocol; attemptId: Id<'attempt'> }>;
export type Terminal = Address & { session?: Session } & (
  | { kind: 'failed'; diagnostics: readonly unknown[] }
  | { kind: 'interrupted' }
  | { kind: 'candidate'; checkpointId: Id<'checkpoint'> }
);

type Channel = { result: Promise<Terminal | null>; cancel(): Promise<void> };
export type FixtureHost = Clock & {
  mode: 'synthetic';
  // One trusted permit object per durable attempt, shared across all host wrappers.
  permit: Readonly<{ owner: ExecutionOwner }>;
  stopped(owner: ExecutionOwner): boolean;
  // Independent, owner-scoped reads from the synthetic Supervisor and private store.
  current(owner: ExecutionOwner): { execution: Execution; facts: DispatchFacts; autoPurchase: boolean };
  session(owner: ExecutionOwner): Session | null;
  checkpoint(owner: ExecutionOwner): Checkpoint | null;
  open(address: Address): Channel;
};

function classify(protocol: Protocol, diagnostics: readonly unknown[], spec: RunSpec, now: number) {
  const signals: AgentSignal[] = [];
  let exhausted = false;
  let malformed = !Array.isArray(diagnostics) || diagnostics.length > 32;
  if (!malformed) for (const item of diagnostics) {
    if (equal(item, { kind: 'policy', reason: 'safety' })) {
      signals.push({ kind: 'content_safety', evidence: 'structured' });
    } else if (equal(item, { kind: 'policy', reason: 'copyright' })) {
      signals.push({ kind: 'copyright_filter', evidence: 'structured' });
    } else if (protocol === 'headless.fixture.1' && equal(item, {
      kind: 'diagnostic', text: '著作物に似る可能性があるため生成内容がフィルターされた',
    })) {
      signals.push({ kind: 'copyright_filter', evidence: 'versioned_diagnostic' });
    } else if (equal(item, { kind: 'diagnostic', text: 'Output retries exhausted after 4 attempts' })) {
      exhausted = true;
    } else malformed = true;
  }
  const ref = 'fixture:agy:' + protocol + ':' + spec.attemptId + (exhausted ? ':upstream-attempts=4' : '');
  return classifyAgentError(malformed ? [] : signals, ref, spec, now);
}

function check(ok: unknown): asserts ok {
  if (!ok) throw Error('agy_unverified');
}

// Each permit represents a single isolated synthetic attempt. No automatic
// release on completion, EOF or failure; none constitutes a Supervisor receipt.
const claimed = new WeakSet<FixtureHost['permit']>();

function validateSession(session: Session, spec: RunSpec, original?: Session) {
  parseId(session.id);
  parseId(session.createdBy);
  check(session.status === 'active' && isTimestamp(session.revision)
    && typeof session.nativeId === 'string' && session.nativeId.trim() && session.taskId === spec.scope.taskId
    && session.namespace === spec.sessionNamespace);
  const expected = original ?? { id: session.id, createdBy: spec.attemptId, taskId: spec.scope.taskId,
    revision: session.revision, nativeId: session.nativeId, namespace: spec.sessionNamespace,
    worktree: spec.worktree, route: spec.route };
  check(equal(session, { ...expected, status: 'active' }));
}

/** Only a fixed address reaches the injected replay port. Never passes a prompt,
 * worktree path, credentials, write handle, or command to an executable. */
export function syntheticAntigravity(protocol: Protocol, binding: Execution, host: FixtureHost): AgentAdapter {
  const execution = structuredClone(binding);
  const { spec } = execution.attempt;
  const { route, attemptId } = spec;
  const intent = execution.launchIntent;
  check((protocol === 'headless.fixture.1' || protocol === 'acp.fixture.1')
    && execution.launchClaimed && intent && validLaunchIntent(intent) && matchesExecution(intent, execution)
    && !execution.exitEvidence && !execution.exitReports?.length && !execution.launchReports?.length
    && !execution.attempt.effectiveRoute && !execution.attempt.completion
    && route.backend.kind === 'remote' && route.backend.spend === 'included_only');
  const owner: ExecutionOwner = { attemptId, reservationId: intent.reservationId, workerId: intent.workerId,
    ownerEpoch: intent.ownerEpoch, fence: intent.fence };
  const permit = host.permit;
  check(permit && equal(permit.owner, owner));
  const original = resumeSource(execution) ?? undefined;
  const address = { protocol, attemptId };
  let active: Channel | undefined;
  let cancelling = false;

  function observe() {
    const { facts, execution: current, autoPurchase } = host.current(structuredClone(owner));
    const { agent, backend } = facts;
    const now = host.now();
    check(host.mode === 'synthetic' && equal(execution, current) && autoPurchase === false
      && isTimestamp(now) && isTimestamp(facts.now) && facts.now <= now
      && agent.kind === 'antigravity' && agent.adapterVersion === 'agy.synthetic.2'
      && agent.protocolVersion === protocol && agent.binaryIdentity === 'agy.fixture'
      && backend.kind === 'remote' && backend.extraSpendAuthorized === false);
    const capabilities = uniqueProofs(facts.capabilities, agent, spec.route, now, spec.capabilityRevision)
      .filter(c => supports(c, c.operation, agent, spec, now)
        && ['execute', 'cancel', 'native_resume'].includes(c.operation));
    return { ...facts, now, capabilities };
  }

  async function consume(channel: Channel, log: Evidence) {
    try {
      const result = structuredClone(await channel.result);
      check(result && result.protocol === protocol && result.attemptId === attemptId);
      const frame = result.session ? { ...address, session: result.session } : address;
      if (result.session) {
        check(equal(host.session(structuredClone(owner)), result.session));
        validateSession(result.session, spec, original);
        log.emit({ kind: 'session', session: result.session });
      }
      if (result.kind === 'failed') {
        check(Array.isArray(result.diagnostics) && equal(result, { ...frame, kind: 'failed', diagnostics: result.diagnostics }));
        log.finish({ kind: 'failed', error: classify(protocol, result.diagnostics, spec, host.now()) });
      } else if (result.kind === 'interrupted') {
        check(cancelling && equal(result, { ...frame, kind: 'interrupted' }));
        log.finish({ kind: 'interrupted' });
      } else {
        check(!cancelling && result.session && result.kind === 'candidate'
          && equal(result, { ...frame, kind: 'candidate', checkpointId: result.checkpointId }));
        const cp = host.checkpoint(structuredClone(owner));
        check(checkpointShape(cp) && cp.id === parseId(result.checkpointId) && cp.id !== execution.task.checkpointId
          && cp.attemptId === attemptId && sameScope(cp.scope, spec.scope) && sameWorktree(cp.worktree, spec.worktree)
          && cp.diff.base === spec.diff.base && cp.diff.head && cp.diff.digest);
        log.finish({ kind: 'candidate', checkpointId: cp.id });
      }
    } catch {
      // Preserve cancellation when the terminal report was lost or invalid.
      log.finish();
      return;
    }
    active = undefined;
  }

  return {
    async discover(requested) {
      if (!sameRoute(requested, route)) return [];
      try { return structuredClone(observe().capabilities); } catch { return []; }
    },
    async observeIdentity() { return { status: 'unknown' }; },
    async observeQuota() { return []; },
    async start(request, executionOwner, input) {
      check(host.permit === permit && equal(permit.owner, owner) && !claimed.has(permit) && equal(request, spec) && equal(executionOwner, owner));
      const saved = host.session(structuredClone(owner));
      check(equal(saved, original ?? null));
      if (original) {
        parseId(original.id);
        parseId(original.createdBy);
        check(original.createdBy !== attemptId && original.nativeId.trim());
      }
      const facts = observe();
      const source = facts.continuation.kind === 'handoff' ? facts.continuation.checkpoint : original;
      check(startInputMatches(spec, input, source) && facts.capabilities.some(c => c.operation === 'cancel'));
      authorizeAgentStart(execution, facts);
      check(host.stopped(structuredClone(owner)) === false && host.permit === permit
        && equal(permit.owner, owner) && !claimed.has(permit));
      claimed.add(permit);
      const log = new Evidence(spec, host);
      try {
        const channel = host.open({ ...address });
        check(channel && typeof channel.cancel === 'function' && channel.result instanceof Promise);
        active = channel;
        void consume(channel, log);
      } catch { log.finish(); }
      return { get events() { return log.events; }, completion: log.completion };
    },
    async cancel(requester) {
      check(active && !cancelling && equal(requester, owner) && host.stopped(structuredClone(owner)) === false);
      cancelling = true;
      try { await active.cancel(); } catch { throw Error('agy_cancel_unconfirmed'); }
    },
  };
}
