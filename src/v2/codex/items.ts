import { createHash } from 'node:crypto';
import { uniqueJson } from './json.ts';
import { check, object, token } from './stdio.ts';
import type { Obj } from './stdio.ts';

type Entry = { type: string; start?: string; end?: string; delta?: true };
type Answer = { id: string; phase: unknown; text: string; moderation: unknown };

function digest(item: Obj) {
  // Snapshot timestamps can be populated after the notification.
  const fields = Object.keys(item).filter(k => k !== 'startedAtMs' && k !== 'completedAtMs').sort();
  return createHash('sha256').update(JSON.stringify(fields.map(k => [k, item[k]]))).digest('hex');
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

  delta(id: string) {
    const entry = this.entry(id, 'agentMessage');
    check(!entry.end);
    if (entry.delta) return false;
    entry.delta = true;
    return true;
  }

  record(item: Obj, stage: 'start' | 'update' | 'end', exec = false) {
    const id = token(item.id);
    const type = token(item.type);
    const entry = this.entry(id, type);
    const message = type === (exec ? 'agent_message' : 'agentMessage');
    check(message || (type !== 'agent_message' && type !== 'agentMessage'));
    if (stage !== 'update') {
      const hash = digest(item);
      if (entry[stage] === hash) return false;
      check(!entry[stage] && !entry.end);
      entry[stage] = hash;
    } else check(!entry.end);
    // A new action after the report could change the work it describes.
    // Only identical replays (handled above) may follow the final message.
    check(!this.answer);
    if (!message) return true;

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
    for (const raw of turn.items) {
      const item = object(raw);
      const id = token(item.id);
      check(!ids.has(id));
      ids.add(id);
      if (turn.itemsView === 'full' && item.type === 'agentMessage') check(this.messages[messageIndex++] === id);
      const entry = this.entries.get(id);
      if (turn.itemsView === 'full' || item.type === 'agentMessage' || entry?.type === 'agentMessage') {
        check(entry?.end === digest(item));
      }
    }
    if (turn.itemsView === 'full') {
      for (const id of this.entries.keys()) check(ids.has(id));
    }
  }

  get hasStop() { return this.blocked; }

  candidate() {
    check(this.answer);
    for (const entry of this.entries.values()) {
      if (entry.type === 'agentMessage' || entry.type === 'agent_message') check(entry.end);
    }
    return !this.blocked;
  }
}
