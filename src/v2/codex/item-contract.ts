import { digest } from './json.ts';
import { check, object } from './stdio.ts';
import type { Obj } from './stdio.ts';

export type Stage = 'start' | 'update' | 'end';

type Field = 'text' | 'nullable' | 'late' | 'json' | 'receivers' | 'files' | 'query' | 'action' | 'duration' | 'connector';
type Contract = {
  required?: Record<string, Field>;
  optional?: Record<string, Field>;
  terminal?: readonly string[];
};

const finished = ['completed', 'failed'];
const reviewed = [...finished, 'declined'];
const collaboration = [...finished, 'interrupted'];
const mcp: Contract = {
  required: { server: 'text', tool: 'text', arguments: 'json' },
  optional: { environmentId: 'nullable', pluginId: 'late', appContext: 'connector' }, terminal: finished,
};
const search: Contract = { required: { query: 'query' }, optional: { action: 'action', call_id: 'text' } };
const files: Contract = { required: { changes: 'files' }, terminal: reviewed };

const app: Record<string, Contract> = {
  commandExecution: { required: { command: 'text', cwd: 'text' },
    optional: { source: 'text', processId: 'late', pluginId: 'late', scriptPath: 'late' }, terminal: reviewed },
  fileChange: files,
  mcpToolCall: mcp,
  dynamicToolCall: { required: { tool: 'text', arguments: 'json' },
    optional: { namespace: 'nullable' }, terminal: finished },
  collabAgentToolCall: { required: { tool: 'text', senderThreadId: 'text', receiverThreadIds: 'receivers' },
    optional: { prompt: 'nullable', model: 'late', reasoningEffort: 'late' }, terminal: collaboration },
  subAgentActivity: { required: { agentThreadId: 'text', agentPath: 'text', kind: 'text' },
    optional: { model: 'late', reasoningEffort: 'late' } },
  functionCallOutput: { required: { name: 'text' }, optional: { namespace: 'nullable' } },
  webSearch: search,
  imageView: { required: { path: 'text' } },
  imageGeneration: { optional: { generationId: 'late', inputImages: 'json' }, terminal: finished },
  sleep: { required: { durationMs: 'duration' } },
  userMessage: { optional: { clientId: 'nullable', content: 'json' } },
  hookPrompt: { optional: { fragments: 'json' } },
  agentMessage: {}, plan: {}, reasoning: {}, enteredReviewMode: {}, exitedReviewMode: {}, contextCompaction: {},
};

const jsonl: Record<string, Contract> = {
  command_execution: { required: { command: 'text' }, optional: { cwd: 'text' }, terminal: finished },
  file_change: { required: files.required, terminal: finished },
  mcp_tool_call: mcp,
  collab_tool_call: { required: { tool: 'text', sender_thread_id: 'text', receiver_thread_ids: 'receivers' },
    optional: { prompt: 'nullable' }, terminal: collaboration },
  web_search: search,
  tool_call: { required: { tool: 'text' }, optional: { arguments: 'json' } },
  function_call_output: { required: { name: 'text' } },
  sub_agent_activity: { required: { kind: 'text' }, optional: { agent_thread_id: 'text', agent_path: 'text' } },
  agent_message: {}, reasoning: {}, hook_prompt: {}, todo_list: {}, error: {},
};

function text(value: unknown) {
  check(typeof value === 'string' && value.length > 0);
  return value;
}

function targets(changes: unknown, exec: boolean) {
  check(Array.isArray(changes));
  return changes.map(raw => {
    const change = object(raw);
    const kind = exec ? { type: change.kind } : object(change.kind);
    check(['add', 'delete', 'update'].includes(text(kind.type)));
    return digest([text(change.path), kind.type, kind.move_path == null ? null : text(kind.move_path)]);
  }).sort();
}

function identity(rule: Field, value: unknown, item: Obj, exec: boolean) {
  switch (rule) {
    case 'text': return text(value);
    case 'nullable': check(value === null || typeof value === 'string'); return value;
    case 'late': return value === null ? undefined : text(value);
    case 'json': return value;
    case 'connector': {
      if (value === null) return;
      const context = object(value);
      check(context.linkId === null || typeof context.linkId === 'string');
      return [text(context.connectorId), context.linkId];
    }
    case 'duration': check(Number.isSafeInteger(value) && Number(value) >= 0); return value;
    case 'query': return value === '' ? undefined : text(value);
    case 'action': return value === null || object(value).type === 'other' ? undefined : value;
    case 'receivers':
      check(Array.isArray(value));
      if (!value.length && (item.tool === 'spawnAgent' || item.tool === 'spawn_agent')) return;
      return value.map(text).sort();
    case 'files': {
      const paths = targets(value, exec);
      return paths.length ? paths : undefined;
    }
  }
}

// One ledger per Item. A sparse update cannot erase a previous observation.
// An explicit null for an argument or namespace is an actual value.
export class Operation {
  private bound = new Map<string, string>();

  observe(type: string, item: Obj, stage: Stage, exec: boolean, notification = false) {
    const contracts = exec ? jsonl : app;
    check(Object.hasOwn(contracts, type));
    const { required, optional, terminal } = contracts[type]!;
    if (!notification) {
      if (terminal) {
        if (stage === 'end') check(terminal.includes(text(item.status)));
        else check(item.status === (exec ? 'in_progress' : 'inProgress'));
      } else check(!('status' in item));
    }
    for (const [key, rule] of Object.entries({ ...required, ...optional })) {
      if (!Object.hasOwn(item, key)) {
        check(stage === 'update' || !required || !Object.hasOwn(required, key));
        continue;
      }
      const value = identity(rule, item[key], item, exec);
      const known = this.bound.get(key);
      if (value === undefined) {
        if (rule === 'files' || rule === 'receivers') check(!known);
        continue;
      }
      const hash = digest(value);
      check(!known || known === hash, 'codex_item_identity');
      this.bound.set(key, hash);
    }
    if (type === 'commandExecution' || type === 'command_execution') {
      const exit = exec ? item.exit_code : item.exitCode;
      check(exit == null || (stage === 'end' && Number.isInteger(exit)));
    }
  }
}
