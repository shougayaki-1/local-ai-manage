import { createHash } from 'node:crypto';
import type { AgentEvent, Completion } from '../lifecycle.ts';
import type { AgentError, ExecutionOutcome, Id, RunSpec, Session } from '../model.ts';
import { parseId } from '../model.ts';
import { classifyAgentError } from '../observations.ts';
import type { AgentSignal } from '../observations.ts';
import type { AgentRun, Clock } from '../ports.ts';
import { check, object, token } from './stdio.ts';
import type { Obj } from './stdio.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { resolve, promise };
}

type Update = Exclude<AgentEvent, Completion>;
type Payload = { kind: 'session'; session: Session } | { kind: 'progress'; messageRef: string };

// Bounded producer journal. Readers pull independently and can replay a missing prefix.
export class Evidence implements AgentRun {
  private history: Update[] = [];
  private wake = deferred<void>();
  private end = deferred<Completion | null>();
  private done = false;
  private spec: RunSpec;
  private clock: Clock;
  readonly completion = this.end.promise;

  constructor(spec: RunSpec, clock: Clock) {
    this.spec = spec;
    this.clock = clock;
  }

  get events() { return this.replay(1); }

  async *replay(sequence: number) {
    check(Number.isSafeInteger(sequence) && sequence > 0 && sequence <= this.history.length + 1);
    for (;;) {
      const update = this.history[sequence - 1];
      if (update) {
        yield structuredClone(update);
        sequence++;
      } else if (this.done) return;
      else await this.wake.promise;
    }
  }

  private header() {
    const occurredAt = this.clock.now();
    check(Number.isSafeInteger(occurredAt) && occurredAt >= 0);
    return { version: 1 as const, attemptId: this.spec.attemptId, sequence: this.history.length + 1, occurredAt };
  }

  emit(payload: Payload) {
    check(!this.done && this.history.length < 8192);
    this.history.push({ ...this.header(), ...payload });
    this.wake.resolve();
    this.wake = deferred<void>();
  }

  finish(outcome?: ExecutionOutcome) {
    if (this.done) return;
    this.end.resolve(outcome ? { ...this.header(), kind: 'complete', outcome } : null);
    this.done = true;
    this.wake.resolve();
  }
}

export const outputSchema = {
  type: 'object', additionalProperties: false, required: ['status', 'safe_to_open_pr'],
  properties: { status: { type: 'string', enum: ['completed', 'paused', 'needs_human'] },
    safe_to_open_pr: { type: 'boolean' } },
};

function signal(info: unknown, spec: RunSpec): AgentSignal | undefined {
  const evidence = 'structured';
  switch (info) {
    case 'unauthorized': return { kind: 'auth_error', evidence };
    case 'contextWindowExceeded': return { kind: 'context_limited', evidence };
    case 'apiKeySpendLimitExceeded':
    case 'projectSpendLimitExceeded':
    case 'organizationSpendLimitExceeded': return { kind: 'billing_blocked', evidence };
    case 'cyberPolicy':
    case 'bioPolicy':
    case 'misalignmentPolicyViolation': return { kind: 'content_safety', evidence };
    case 'inferenceHookDenied': return { kind: 'permission_denied', evidence };
    case 'usageLimitExceeded': {
      const backend = spec.route.backend;
      if (backend.kind === 'remote' && backend.quotaPoolIds.length === 1) {
        return { kind: 'quota_limited', poolId: backend.quotaPoolIds[0], evidence };
      }
    }
  }
  if (info && typeof info === 'object' && Object.keys(info).length === 1
    && ['httpConnectionFailed', 'responseStreamConnectionFailed', 'responseStreamDisconnected'].includes(Object.keys(info)[0]!)) {
    const status = object(Object.values(info)[0]).httpStatusCode;
    if (status === null || Number.isInteger(status)) return { kind: 'network_error', evidence };
  }
}

// Never use server text as a diagnostic, reference, Session UUID or checkpoint ID.
export class Turn {
  private spec: RunSpec;
  private session: Session;
  private cwd: string;
  private checkpoint: Id<'checkpoint'>;
  private clock: Clock;
  private errors: unknown[] = [];
  private result: unknown;
  private started = false;
  private thread = '';
  private seen = new Map<string, string>();
  readonly evidence: Evidence;
  turnId = '';

  constructor(spec: RunSpec, session: Session, checkpoint: Id<'checkpoint'>, clock: Clock, cwd: string) {
    this.cwd = cwd;
    this.spec = spec;
    this.session = session;
    this.checkpoint = parseId(checkpoint);
    this.clock = clock;
    this.evidence = new Evidence(spec, clock);
  }

  bind(nativeId: unknown) {
    const id = parseId(nativeId as string);
    check(!this.thread && (!this.session.nativeId || this.session.nativeId === id), 'codex_session');
    this.thread = id;
    this.evidence.emit({ kind: 'session', session: { ...this.session, nativeId: id, status: 'active' } });
  }

  private progress(method: string) {
    this.evidence.emit({ kind: 'progress', messageRef: 'codex/' + method });
  }

  private failure(): AgentError {
    const signals = this.errors.map(info => signal(info, this.spec));
    return classifyAgentError(signals.every(s => s !== undefined) ? signals : [],
      'codex/turn-failed', this.spec, this.clock.now());
  }

  private complete(status: unknown) {
    check(this.started);
    if (status === 'failed') return this.evidence.finish({ kind: 'failed', error: this.failure() });
    if (status === 'interrupted') return this.evidence.finish({ kind: 'interrupted' });
    check(status === 'completed' && !this.errors.length && typeof this.result === 'string');
    let result: Obj;
    try { result = object(JSON.parse(this.result)); } catch { throw new Error('codex_result'); }
    check(Object.keys(result).length === 2 && typeof result.safe_to_open_pr === 'boolean');
    this.evidence.finish(result.status === 'completed' && result.safe_to_open_pr
      ? { kind: 'candidate', checkpointId: this.checkpoint } : { kind: 'unknown' });
  }

  receive(method: string, params: Obj) {
    if ('threadId' in params) check(params.threadId === this.thread);
    if ('turnId' in params) check(params.turnId === this.turnId);
    if (method === 'thread/started') {
      const thread = object(params.thread);
      check(thread.id === this.thread && thread.cwd === this.cwd && thread.modelProvider === 'openai');
      return;
    }
    if (method === 'thread/settings/updated') {
      const settings = object(params.threadSettings);
      const sandbox = object(settings.sandboxPolicy);
      check(params.threadId === this.thread && settings.cwd === this.cwd && settings.modelProvider === 'openai'
        && settings.model === this.spec.route.model && settings.effort === this.spec.route.effort
        && settings.serviceTier === null && settings.approvalPolicy === 'never'
        && sandbox.type === (this.spec.stage === 'plan' ? 'readOnly' : 'workspaceWrite')
        && sandbox.networkAccess === false);
      return;
    }
    if (!['turn/started', 'turn/completed', 'item/started', 'item/completed', 'item/agentMessage/delta', 'error'].includes(method)) return;
    check(this.thread && params.threadId === this.thread && this.turnId);
    if (method.startsWith('turn/')) {
      const turn = object(params.turn);
      check(turn.id === this.turnId);
      if (method === 'turn/started') {
        check(turn.status === 'inProgress');
        this.started = true;
        return;
      }
      if (turn.status === 'failed') this.errors.push(object(turn.error).codexErrorInfo);
      else check(turn.error === null);
      return this.complete(turn.status);
    }
    check(this.started && params.turnId === this.turnId);
    if (method === 'error') {
      if (params.willRetry !== true) this.errors.push(object(params.error).codexErrorInfo);
      check(this.errors.length < 32);
    } else if (method !== 'item/agentMessage/delta') {
      const item = object(params.item);
      const key = method + '/' + token(item.id);
      const digest = createHash('sha256').update(JSON.stringify(item)).digest('hex');
      if (this.seen.get(key) === digest) return;
      check(!this.seen.has(key));
      this.seen.set(key, digest);
      if (method === 'item/completed' && item.type === 'agentMessage' && item.phase !== 'commentary') this.result = item.text;
    } else {
      check(typeof params.delta === 'string');
      const key = method + '/' + token(params.itemId);
      if (this.seen.has(key)) return;
      this.seen.set(key, '');
    }
    this.progress(method);
  }

  exec(frame: Obj) {
    check(!('attemptId' in frame || 'sequence' in frame));
    const type = token(frame.type);
    if (type === 'thread.started') return this.bind(frame.thread_id);
    check(this.thread && (!('thread_id' in frame) || frame.thread_id === this.thread));
    if (type === 'turn.started') {
      check(!this.started);
      this.started = true;
      return;
    }
    check(this.started);
    if (type === 'turn.failed') return this.complete('failed');
    if (type === 'turn.completed') return this.complete('completed');
    if (type === 'error') this.errors.push(null);
    else {
      check(['item.started', 'item.updated', 'item.completed'].includes(type));
      const item = object(frame.item);
      if (type === 'item.completed' && item.type === 'agent_message') this.result = item.text;
    }
    this.progress(type);
  }
}
