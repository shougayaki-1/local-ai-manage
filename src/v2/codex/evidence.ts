import { digest } from './json.ts';
import { Items } from './items.ts';
import { effective, validateThread } from './permissions.ts';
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

function diagnostic(value: unknown) {
  const error = object(value);
  return error.misalignment == null ? error.codexErrorInfo : 'misalignmentPolicyViolation';
}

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
  private items = new Items();
  private terminal?: { status: string; hash: string };
  private retries: unknown[] = [];
  private started = false;
  private thread = '';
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

  private observeError(value: unknown, retry = false) {
    const info = diagnostic(value);
    const kind = signal(info, this.spec)?.kind ?? 'unknown_agent_error';
    // The reducer preserves these allowlisted references even for interrupted turns.
    this.progress('diagnostic/' + kind);
    if (retry && !this.items.answered && kind === 'network_error') this.retries.push(info);
    else this.errors.push(info);
    check(this.errors.length + this.retries.length < 32);
  }

  private failure(): AgentError {
    const signals = this.items.hasStop ? [] : [...this.errors, ...this.retries].map(info => signal(info, this.spec));
    return classifyAgentError(signals.every(s => s !== undefined) ? signals : [],
      'codex/turn-failed', this.spec, this.clock.now());
  }

  get reported() { return !!this.terminal; }

  private report(status: unknown, frame: Obj) {
    check(this.started && (status === 'completed' || status === 'interrupted' || status === 'failed'));
    const hash = digest(frame);
    if (this.terminal) return check(this.terminal.hash === hash);
    if (this.items.hasModeration) this.progress('diagnostic/moderation');
    if (this.items.hasStop) this.progress('diagnostic/stop');
    this.terminal = { status, hash };
    this.items.seal();
  }

  // Only the owner of a fully drained transcript may commit the provisional report.
  finish(clean: boolean) {
    try {
      check(clean && this.terminal);
      const { status } = this.terminal;
      if (status === 'failed') return this.evidence.finish({ kind: 'failed', error: this.failure() });
      if (status === 'interrupted') return this.evidence.finish({ kind: 'interrupted' });
      check(!this.errors.length);
      this.evidence.finish(this.items.candidate()
        ? { kind: 'candidate', checkpointId: this.checkpoint } : { kind: 'unknown' });
    } catch { this.evidence.finish(); }
  }

  receive(method: string, params: Obj) {
    if (method === 'thread/started') {
      const thread = object(params.thread);
      check(thread.id === this.thread);
      validateThread(thread, this.spec, this.cwd);
      return;
    }
    if (method === 'thread/environment/connected') {
      check(params.threadId === this.thread && params.environmentId === 'local');
      return;
    }
    if (method === 'thread/settings/updated') {
      check(params.threadId === this.thread);
      effective(object(params.threadSettings), this.spec, this.cwd, false);
      return;
    }
    check(this.thread && params.threadId === this.thread && this.turnId);
    if (method.startsWith('turn/')) {
      const turn = object(params.turn);
      check(turn.id === this.turnId && (!('turnId' in params) || params.turnId === this.turnId));
      this.items.reconcile(turn);
      if (method === 'turn/started') {
        check(!this.reported && turn.status === 'inProgress' && turn.error === null);
        this.started = true;
        return;
      }
      if (this.reported) return this.report(turn.status, turn);
      if (turn.status === 'failed' || (turn.status === 'interrupted' && turn.error != null)) this.observeError(turn.error);
      else check(turn.error === null);
      return this.report(turn.status, turn);
    }
    check(this.started && params.turnId === this.turnId);
    if (method === 'error') {
      check(typeof params.willRetry === 'boolean');
      this.observeError(params.error, params.willRetry);
      return;
    } else if (method === 'item/started' || method === 'item/completed') {
      if (!this.items.record(object(params.item), method === 'item/started' ? 'start' : 'end')) return;
    } else if (!this.items.update(method, params)) return;
    this.progress(method);
  }

  exec(frame: Obj) {
    check(!this.reported && !('attemptId' in frame || 'sequence' in frame || 'turnId' in frame || 'turn_id' in frame));
    const type = token(frame.type);
    check(!('threadId' in frame) && (type === 'turn.failed' || frame.error == null));
    if (type === 'thread.started') return this.bind(frame.thread_id);
    check(this.thread && (!('thread_id' in frame) || frame.thread_id === this.thread));
    if (type === 'turn.started') {
      check(!this.started);
      this.started = true;
      return;
    }
    check(this.started);
    if (type === 'turn.failed' || type === 'turn.completed') {
      this.report(type === 'turn.failed' ? 'failed' : 'completed', frame);
      return;
    }
    if (type === 'error') this.errors.push(null);
    else {
      check(['item.started', 'item.updated', 'item.completed'].includes(type));
      const stage = type === 'item.started' ? 'start' : type === 'item.updated' ? 'update' : 'end';
      if (!this.items.record(object(frame.item), stage, true)) return;
    }
    this.progress(type);
  }
}
