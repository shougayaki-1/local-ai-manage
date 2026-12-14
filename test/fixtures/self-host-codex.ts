import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PassThrough, Writable } from 'node:stream';
import type { Invocation } from '../../src/v2/codex/adapter.ts';
import type { ObservationChannel } from '../../src/v2/self-host/codex-account.ts';
import { glossaryPrompt } from '../../src/v2/self-host/scope.ts';

type Obj = Record<string, unknown>;
export type SyntheticChannelOptions = {
  threadId?: string;
  onTurn?(): void;
  onRequest?(method: string, params: Obj): void;
  respond?(method: string, result: Obj, index: number): Obj | 'disconnect';
  cleanExit?: boolean;
};

// Two ordinary included-use windows. This is not a production capability or capacity observation.
export function syntheticCodexChannel(expected: Invocation, options: SyntheticChannelOptions = {}): ObservationChannel {
  const { route: { model, effort }, cwd, isolation: { loginSessionId, subject, billingScope } } = expected;
  const threadId = options.threadId ?? randomUUID();
  const turn = { id: 'synthetic-turn', itemsView: 'notLoaded', items: [], error: null, status: 'inProgress' };
  const runtime = { model, reasoningEffort: effort, modelProvider: 'openai', cwd };
  const bucket = { limitId: 'codex', spendControlReached: false, rateLimitReachedType: null,
    primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 4_000_000_000 },
    secondary: { usedPercent: 27, windowDurationMins: 10080, resetsAt: 4_000_000_001 } };
  const results: Record<string, Obj> = {
    initialize: { userAgent: 'codex_cli_rs/0.172.0', codexHome: expected.env.CODEX_HOME },
    'account/read': { requiresOpenaiAuth: true, userId: subject,
      account: { type: 'chatgpt', email: 'do-not-store@example.invalid', planType: 'plus' } },
    'accountSession/list': { activeSessionId: loginSessionId, sessions: [
      { isActive: true, sessionId: loginSessionId, userId: subject, selectedWorkspaceAccountId: billingScope },
    ] },
    'modelProvider/list': { defaultProviderId: 'openai', canChangeDefault: false,
      data: [{ id: 'openai', settings: { type: 'openai' }, baseUrl: null }] },
    'model/list': { nextCursor: null, data: [{ model, hidden: false, defaultServiceTier: null,
      supportedReasoningEfforts: [{ reasoningEffort: effort }] }] },
    'account/rateLimits/read': { accountId: billingScope, ordinaryUsageAllowed: true,
      rateLimitsByLimitId: { codex: bucket }, rateLimits: bucket },
    'thread/start': { ...runtime, thread: { ...runtime, id: threadId, environments: null, ephemeral: false,
      status: { type: 'idle' } }, runtimeWorkspaceRoots: [cwd], activePermissionProfile: null,
      sandbox: { type: 'workspaceWrite', networkAccess: false, writableRoots: [],
        excludeTmpdirEnvVar: true, excludeSlashTmp: true }, approvalPolicy: 'never', serviceTier: null },
    'turn/start': { turn },
  };
  const calls = new Map<string, number>();
  const stdout = new PassThrough();
  const send = (frame: unknown) => stdout.write(JSON.stringify(frame) + '\n');
  const stdin = new Writable({
    final(done) { stdout.end(); done(); },
    write(chunk, _encoding, done) {
      try {
        const { method, params, id } = JSON.parse(String(chunk));
        options.onRequest?.(method, params ?? {});
        if (method === 'initialized') return done();
        assert.ok(Object.hasOwn(results, method));
        if (method === 'account/read') assert.deepEqual(params, { refreshToken: false });
        if (method === 'accountSession/list') assert.deepEqual(params, { refreshWorkspaceMetadata: false });
        if (method === 'account/rateLimits/read') {
          assert.deepEqual(params, { supportsLunaReserve: false, excludeResetCreditDetails: true,
            ...(expected.version === '0.177.4' && calls.has('thread/start') && { threadId }) });
        }
        if (method === 'thread/start' || method === 'turn/start') {
          assert.equal(expected.purpose, 'execute');
          assert.equal(params.model, model);
        }
        if (method === 'turn/start') {
          assert.equal(params.threadId, threadId);
          assert.equal(params.effort, effort);
          assert.deepEqual(params.input, [{ type: 'text', text: glossaryPrompt, text_elements: [] }]);
          options.onTurn?.();
        }
        const index = 1 + (calls.get(method) ?? 0);
        calls.set(method, index);
        const result = options.respond?.(method, structuredClone(results[method]!), index) ?? results[method];
        if (result === 'disconnect') { stdout.end(); done(); return; }
        send({ id, result });
        if (method === 'turn/start') {
          send({ method: 'turn/started', params: { threadId, turn } });
          send({ method: 'item/completed', params: { threadId, turnId: turn.id,
            item: { type: 'agentMessage', moderation: null, id: 'result', phase: 'final_answer',
              text: '{"status":"completed","safe_to_open_pr":true}' } } });
          send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } });
        }
        done();
      } catch { done(new Error('synthetic_protocol_error')); }
    },
  });
  return { stdin, stdout, actual: structuredClone(expected), closed: Promise.resolve(options.cleanExit !== false),
    abort() { stdin.destroy(); stdout.destroy(); } };
}
