import { digest, uniqueJson } from './json.ts';
import type { Readable, Writable } from 'node:stream';

export type Pipes = { stdin: Writable; stdout: Readable };
export type Obj = Record<string, unknown>;

export function check(value: unknown, code = 'codex_protocol'): asserts value {
  if (!value) throw new Error(code);
}

export function object(value: unknown): Obj {
  check(value && typeof value === 'object' && !Array.isArray(value));
  return value as Obj;
}

export function token(value: unknown) {
  check(typeof value === 'string' && /^[a-zA-Z0-9_.-]{1,160}$/.test(value));
  return value;
}

// One dedicated connection. Only half-close its input, never destroy process streams.
const consumed = new WeakSet<Readable | Writable>();
export function claimPipes({ stdin, stdout }: Pipes) {
  check(!consumed.has(stdin) && stdin.writable && !consumed.has(stdout) && stdout.readable && !stdout.readableEncoding, 'codex_pipe_reused');
  consumed.add(stdout);
  consumed.add(stdin);
}

export async function readLines({ stdout }: Pipes, receive: (frame: Obj) => void, signal: AbortSignal) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let line = '';
  const iterator = stdout.iterator({ destroyOnReturn: false });
  const stop = () => { void iterator.return?.().catch(() => {}); };
  signal.addEventListener('abort', stop, { once: true });
  try {
    for await (const chunk of iterator) {
      const parts = (line + decoder.decode(chunk, { stream: true })).split('\n');
      line = parts.pop()!;
      check(line.length <= 4_194_304);
      for (const part of parts) {
        if (signal.aborted) return;
        check(part.length <= 4_194_304);
        receive(object(uniqueJson(part)));
        // Let the request continuation bind IDs before the next notification.
        await Promise.resolve();
      }
    }
    check(!line && !decoder.decode());
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

export const updates = new Map([
  ['item/agentMessage/delta', 'agentMessage'], ['item/plan/delta', 'plan'],
  ['item/commandExecution/outputDelta', 'commandExecution'], ['item/commandExecution/terminalInteraction', 'commandExecution'],
  ['item/fileChange/outputDelta', 'fileChange'], ['item/fileChange/patchUpdated', 'fileChange'],
  ['item/mcpToolCall/progress', 'mcpToolCall'], ['item/reasoning/summaryTextDelta', 'reasoning'],
  ['item/reasoning/summaryPartAdded', 'reasoning'], ['item/reasoning/textDelta', 'reasoning'],
]);

// Only these notifications carry evidence or authority for this dedicated connection.
// Ignore advisory traffic before it can consume the early-notification buffer.
const tracked = new Set(['thread/started', 'thread/settings/updated', 'thread/environment/connected',
  'turn/started', 'turn/completed', 'item/started', 'item/completed', ...updates.keys(), 'error']);

const invalidating = new Set(['model/rerouted', 'account/login/completed', 'account/gatewayOAuth/changed',
  'modelProvider/authRecoveryStarted', 'modelProvider/authRecoveryCompleted', 'thread/reverted', 'thread/deleted',
  'thread/closed', 'thread/archived', 'guardianWarning', 'autoApprovalReview/strictReviewRequired',
  'item/autoApprovalReview/started', 'item/autoApprovalReview/completed', 'thread/environment/disconnected',
  'turn/moderationMetadata']);

export class Rpc {
  private pipes: Pipes;
  private next = 0;
  private pending = new Map<number, { resolve: (value: Obj) => void; reject: (error: Error) => void }>();
  private seen = new Map<number, string>();
  private controller = new AbortController();
  notification: (method: string, params: Obj) => void = () => { throw new Error('codex_unbound'); };
  private end!: (clean: boolean) => void;
  private draining?: NodeJS.Timeout;
  private eof = false;
  readonly closed = new Promise<boolean>(resolve => { this.end = resolve; });

  constructor(pipes: Pipes) {
    this.pipes = pipes;
    pipes.stdin.on('error', this.close);
    pipes.stdin.once('close', () => {
      if (!this.draining || !pipes.stdin.writableFinished) this.close();
    });
    void readLines(pipes, frame => this.receive(frame), this.controller.signal).then(() => {
      this.eof = true;
      if (!this.draining || this.pending.size) this.close();
      else this.tryFinish();
    }, this.close);
  }

  // A single turn owns this stdio connection. End requests, then keep reading
  // every remaining response/notification up to a clean, newline-aligned EOF.
  drain() {
    if (this.draining || this.controller.signal.aborted) return;
    this.draining = setTimeout(this.close, 15_000);
    this.pipes.stdin.end((error?: Error | null) => {
      if (error) this.close();
      else this.tryFinish();
    });
  }

  private tryFinish() {
    if (this.eof && this.pipes.stdin.writableFinished) this.finish(true);
  }

  close = () => this.finish(false);

  private finish(clean: boolean) {
    if (this.controller.signal.aborted) return;
    clearTimeout(this.draining);
    this.controller.abort();
    for (const request of this.pending.values()) request.reject(new Error('codex_response_lost'));
    this.pending.clear();
    this.end(clean);
  }

  private receive(frame: Obj) {
    check(!('attemptId' in frame) && !('sequence' in frame) && !('jsonrpc' in frame));
    if ('method' in frame) {
      check(typeof frame.method === 'string' && !('id' in frame || 'result' in frame || 'error' in frame));
      check(!invalidating.has(frame.method));
      const params = object(frame.params);
      check(!('attemptId' in params) && !('sequence' in params));
      if (frame.method === 'account/updated') {
        check(params.reason === 'workspaceRoutingReady' && params.authMode === 'chatgpt');
        return;
      }
      if (frame.method === 'thread/status/changed') check(object(params.status).type !== 'systemError');
      if (tracked.has(frame.method)) this.notification(frame.method, params);
      return;
    }
    const id = frame.id;
    check(typeof id === 'number');
    if ('error' in frame) {
      const pending = this.pending.get(id);
      check(pending && !('result' in frame));
      const code = object(frame.error).code;
      this.pending.delete(id);
      pending.reject(new Error(code === -32601 ? 'codex_unsupported' : 'codex_rpc_error'));
      this.close();
      return;
    }
    check('result' in frame);
    const hash = digest(frame);
    if (this.seen.get(id) === hash) return;
    const request = this.pending.get(id);
    check(request);
    const result = object(frame.result);
    this.seen.set(id, hash);
    this.pending.delete(id);
    request.resolve(result);
  }

  send(frame: Obj) {
    check(!this.draining && !this.controller.signal.aborted, 'codex_disconnected');
    this.pipes.stdin.write(JSON.stringify(frame) + '\n');
  }

  request(method: string, params: Obj = {}): Promise<Obj> {
    return new Promise((resolve, reject) => {
      // An unsent control during half-close must not abort the reader or pending ACKs.
      check(!this.draining && !this.controller.signal.aborted, 'codex_disconnected');
      const id = ++this.next;
      check(id <= 1024 && this.pending.size < 8);
      const timer = setTimeout(this.close, 15_000);
      this.pending.set(id, {
        resolve(value) { clearTimeout(timer); resolve(value); },
        reject(error) { clearTimeout(timer); reject(error); },
      });
      try { this.send({ method, id, params }); }
      catch { clearTimeout(timer); this.pending.delete(id); this.close(); reject(new Error('codex_disconnected')); }
    });
  }
}
