import { createHash } from 'node:crypto';
import { uniqueJson } from './json.ts';
import { check, object, token, updates } from './stdio.ts';
import type { Obj } from './stdio.ts';

type Stage = 'start' | 'update' | 'end';
type Entry = {
  type: string;
  start?: string;
  end?: string;
  update?: string;
  patch?: string;
  fields?: Map<string, string>;
  delta?: true;
  status?: unknown;
  command?: string;
};

const appTypes = new Set(['userMessage', 'hookPrompt', 'agentMessage', 'functionCallOutput', 'plan', 'reasoning',
  'commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall', 'subAgentActivity',
  'webSearch', 'imageView', 'sleep', 'imageGeneration', 'enteredReviewMode', 'exitedReviewMode', 'contextCompaction']);
const execTypes = new Set(['agent_message', 'reasoning', 'command_execution', 'file_change', 'mcp_tool_call',
  'tool_call', 'collab_tool_call', 'function_call_output', 'hook_prompt', 'sub_agent_activity', 'web_search',
  'todo_list', 'error']);

const terminal = new Map<string, readonly string[]>([
  ['commandExecution', ['completed', 'failed', 'declined']], ['fileChange', ['completed', 'failed', 'declined']],
  ['mcpToolCall', ['completed', 'failed']], ['dynamicToolCall', ['completed', 'failed']],
  ['collabAgentToolCall', ['completed', 'failed', 'interrupted']], ['imageGeneration', ['completed', 'failed']],
  ['command_execution', ['completed', 'failed']], ['file_change', ['completed', 'failed']],
  ['mcp_tool_call', ['completed', 'failed']], ['collab_tool_call', ['completed', 'failed', 'interrupted']],
]);

function validateState(entry: Entry, item: Obj, stage: Stage, exec: boolean) {
  const states = terminal.get(entry.type);
  if (states) {
    if (stage === 'end') check(states.includes(token(item.status)));
    else check(item.status === (exec ? 'in_progress' : 'inProgress'));
  } else check(!('status' in item));
  if (entry.type === 'commandExecution' || entry.type === 'command_execution') {
    if (item.command !== undefined) {
      check(typeof item.command === 'string');
      const command = digest({ command: item.command });
      check(!entry.command || entry.command === command);
      entry.command = command;
    }
    const exit = exec ? item.exit_code : item.exitCode;
    check(exit == null || (stage === 'end' && Number.isInteger(exit)));
  }
  if (entry.patch && stage === 'end') check(entry.patch === digest({ changes: item.changes }));
  if (!exec && stage === 'end') {
    // A summary can omit payload fields. Hash each field so every supplied value
    // can be verified without retaining command output or tool arguments.
    entry.fields = new Map(fields(item).map(key => [key, digest({ value: item[key] })]));
  }
  entry.status = item.status;
}

type Answer = { id: string; phase: unknown; text: string; moderation: unknown };

function fields(item: Obj) {
  // Snapshot timestamps can be populated after the notification.
  const keys = Object.keys(item);
  check(keys.length <= 128);
  return keys.filter(k => k !== 'startedAtMs' && k !== 'completedAtMs').sort();
}

function digest(item: Obj) {
  return createHash('sha256').update(JSON.stringify(fields(item).map(k => [k, item[k]]))).digest('hex');
}

function report(text: string) {
  const value = object(uniqueJson(text));
  check(Object.keys(value).length === 2 && typeof value.safe_to_open_pr === 'boolean'
    && (value.status === 'completed' || value.status === 'paused' || value.status === 'needs_human'));
  return value.status === 'completed' && value.safe_to_open_pr;
}

export class Items {
  private entries = new Map<string, Entry>();
  private answer?: Answer;
  private messages: string[] = [];
  private sealed = false;
  private blocked = false;

  private entry(id: string, type: string) {
    const entry = this.entries.get(id);
    if (entry) {
      check(entry.type === type);
      return entry;
    }
    check(this.entries.size < 8192);
    const created: Entry = { type };
    this.entries.set(id, created);
    return created;
  }

  update(method: string, params: Obj) {
    const type = updates.get(method);
    check(type);
    const entry = this.entry(token(params.itemId), type);
    if (method === 'item/fileChange/patchUpdated') {
      check(Array.isArray(params.changes));
      const patch = digest({ changes: params.changes });
      if (patch === entry.patch) return false;
      entry.patch = patch;
    } else if (method.endsWith('Delta') || method.endsWith('/delta')) check(typeof params.delta === 'string');
    check(!this.sealed && !this.answer && !entry.end);
    // Output chunks carry no replay id. Coalesce progress, never infer a completion.
    if (entry.delta) return false;
    entry.delta = true;
    return true;
  }

  record(item: Obj, stage: Stage, exec = false) {
    const id = token(item.id);
    const type = token(item.type);
    check((exec ? execTypes : appTypes).has(type));
    const entry = this.entry(id, type);
    const hash = digest(item);
    if (entry[stage] === hash) return false;
    check(!this.sealed && !entry.end && (stage === 'update' || !entry[stage]));
    // exec can close an existing todo list at turn end, after the assistant's answer.
    check(!this.answer || (type === 'todo_list' && stage === 'end' && entry.start));
    validateState(entry, item, stage, exec);
    entry[stage] = hash;
    if (type === 'error') this.blocked = true;
    if (type !== 'agentMessage' && type !== 'agent_message') return true;

    const { text, moderation } = item;
    const phase = exec && !('phase' in item) ? 'legacy' : item.phase;
    check(phase === 'commentary' || phase === 'partial_answer' || phase === 'final_answer'
      || phase === null || (exec && !('phase' in item)));
    if (moderation !== null && !(exec && !('moderation' in item))) {
      const info = object(moderation);
      if (info.moderated !== false || info.display !== null) this.blocked = true;
    }
    if (item.delivery != null || item.questions != null) this.blocked = true;
    check(typeof text === 'string');
    const structured = text.trimStart().startsWith('{');
    if (stage === 'end') {
      this.messages.push(id);
      // exec omits phase. Only its last message may be a structured terminal report.
      if (phase === 'final_answer' || (phase === 'legacy' && structured)) {
        this.answer = { id, text, phase, moderation };
        if (!report(text)) this.blocked = true;
        return true;
      }
    }
    // Preserve structured stops even in commentary or intermediate snapshots.
    if (structured && text.trimEnd().endsWith('}') && !report(text)) this.blocked = true;
    return true;
  }

  reconcile(turn: Obj) {
    check(Array.isArray(turn.items));
    if (turn.itemsView === 'notLoaded') return check(!turn.items.length);
    check(turn.itemsView === 'full' || turn.itemsView === 'summary');
    const ids = new Set<string>();
    let messageIndex = 0;
    let finalSeen = false;
    for (const raw of turn.items) {
      const item = object(raw);
      const id = token(item.id);
      check(!ids.has(id));
      ids.add(id);
      const entry = this.entries.get(id);
      check(entry?.end && entry.type === item.type && !finalSeen);
      if (turn.itemsView === 'full' && item.type === 'agentMessage') check(this.messages[messageIndex++] === id);
      finalSeen = id === this.answer?.id;
      if (turn.itemsView === 'full' || item.type === 'agentMessage') {
        check(entry.end === digest(item));
      } else {
        // Summaries can omit payloads, but cannot introduce or reverse an operation.
        check(item.status === entry.status);
        for (const key of fields(item)) check(entry.fields?.get(key) === digest({ value: item[key] }));
      }
    }
    if (turn.itemsView === 'full') check(ids.size === this.entries.size);
  }

  seal() {
    // No outcome, including a quota failure or interrupt, can settle an open operation.
    for (const entry of this.entries.values()) check(entry.end);
    this.sealed = true;
  }

  get answered() { return !!this.answer; }

  get hasStop() { return this.blocked; }

  candidate() {
    check(this.answer);
    return !this.blocked;
  }
}
