import { isTimestamp } from '../authority.ts';
import type { Clock } from '../ports.ts';
import type { AgentSignal } from '../observations.ts';
import { matchOllamaPin, type OllamaPin } from './catalog.ts';
import { checkLocalContext } from './context.ts';
import { runnerWindow } from './runner.ts';

// In-memory protocol rehearsal only. No host, live transport, user prompt or
// AgentAdapter.start. Observation is never a substitute for Supervisor admission.
type FixtureRequest = Readonly<{
  method: 'POST';
  path: '/api/chat';
  body: {
    model: string;
    stream: false;
    messages: [{ role: 'user'; content: 'Reply with OK.' }];
    options: { num_predict: number };
  };
}>;
export type SyntheticChatPort = (request: FixtureRequest) => Promise<
  | { kind: 'response'; status: number; body: unknown }
  | { kind: 'disconnected' }
>;

type Fixture = Readonly<{
  pin: OllamaPin;
  catalog: unknown;
  runners: unknown;
  renderedTokens: number;
  outputTokens: number;
}>;

type Rehearsal =
  | { status: 'unverified' | 'completed' | 'truncated' }
  | { status: 'failed'; signals: readonly AgentSignal[] };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Empty evidence is unknown_agent_error under classifyAgentError. Diagnostic
// strings and local 429 responses can never establish contract quota evidence.
function failure(kind?: 'network_error' | 'machine_overloaded'): Rehearsal {
  return { status: 'failed', signals: kind ? [{ kind, evidence: 'structured' }] : [] };
}

export async function rehearseLocalInference(fixture: Fixture, exchange: SyntheticChatPort, clock?: Clock): Promise<Rehearsal> {
  const installed = matchOllamaPin(fixture.catalog, fixture.pin);
  if (installed.status !== 'matched') return { status: 'unverified' };
  const runner = runnerWindow(fixture.runners, installed.model);
  if (!runner) return { status: 'unverified' };
  const { limit, expiresAt } = runner;
  if (expiresAt !== null) {
    try {
      const now = clock?.now();
      if (now === undefined || !isTimestamp(now) || now >= expiresAt) return { status: 'unverified' };
    } catch { return { status: 'unverified' }; }
  }
  const { renderedTokens, outputTokens } = fixture;
  const budget = checkLocalContext(limit, renderedTokens, outputTokens);
  if (budget.status === 'unknown') return { status: 'unverified' };
  if (budget.status === 'blocked') return { status: 'failed', signals: [budget.signal] };

  const model = installed.model.name;
  try {
    const result = await exchange({
      method: 'POST', path: '/api/chat',
      body: { model, stream: false, messages: [{ role: 'user', content: 'Reply with OK.' }],
        options: { num_predict: outputTokens } },
    });
    if (result.kind === 'disconnected') return failure('network_error');
    if (result.kind !== 'response') return failure();
    if (result.status === 503) return failure('machine_overloaded');
    const { body } = result;
    if (result.status !== 200 || !record(body) || 'error' in body || body.model !== model
      || 'remote_host' in body || 'remote_model' in body || body.done !== true
      || !record(body.message) || body.message.role !== 'assistant' || 'tool_calls' in body.message
      || typeof body.message.content !== 'string') return failure();
    if (body.done_reason === 'length') return { status: 'truncated' };
    if (body.done_reason !== 'stop' || body.message.content.trim() !== 'OK') return failure();
    return { status: 'completed' };
  } catch {
    return failure();
  }
}
