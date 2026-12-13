import type { ActionMenu, ActionOption, ActionReason } from '../../../src/v2/runtime-status/actions-contract.ts';
import type { RouteStatus, RuntimeSnapshot } from '../../../src/v2/runtime-status/contract.ts';
import { blocked } from './validate-operations.ts';

// Deliberate allow-list. Human decisions, publication, recovery and verification
// can never be queued behind someone else's action.
export const bulkKinds = ['queue', 'select_issue_route', 'select_project_route', 'set_priority',
  'pause', 'resume', 'disable', 'enable', 'cancel'] as const;
export type BulkKind = typeof bulkKinds[number];
export type BatchTarget = { id: string; label: string };
export type BatchItem = BatchTarget & { option: ActionOption | null; reason: ActionReason | null };
export type BatchResult = BatchTarget & {
  state: 'waiting' | 'sending' | 'applied' | 'held' | 'rejected' | 'skipped' | 'unknown' | 'stopped';
  reason: ActionReason | null;
};
export type BatchView = { running: boolean; kind: BulkKind; results: BatchResult[] };

export const routeKey = (r: RouteStatus | null) => r
  ? [r.providerId, r.agentId, r.accountId, r.model, r.effort, ...r.poolIds] : null;

// Two routes with equal model names but different principals are never one choice.
export function choiceKey(o: ActionOption) {
  return JSON.stringify([o.kind, o.priority ?? null, routeKey(o.route)]);
}
export function bulkKind(o: ActionOption) {
  return bulkKinds.find(k => k === o.kind);
}
export function targetId(o: ActionOption) {
  if (o.kind === 'cancel') return o.taskId;
  if (o.kind === 'queue' || o.kind === 'set_priority' || o.kind === 'select_issue_route') return o.issueId;
  return o.projectId;
}

export function preflight(s: RuntimeSnapshot, menu: ActionMenu, targets: BatchTarget[], key: string): BatchItem[] {
  const options = menu.actions.filter(o => bulkKind(o) && choiceKey(o) === key);
  const byTarget = new Map<string, ActionOption[]>();
  for (const option of options) {
    const id = targetId(option);
    if (id) byTarget.set(id, [...byTarget.get(id) ?? [], option]);
  }
  return targets.map(({ id, label }) => {
    const matches = byTarget.get(id);
    const option = matches?.length === 1 ? matches[0]! : null;
    const reason = option ? blocked(s, option) : 'unsupported';
    return { id, label, option, reason };
  });
}

// A set planned at one cursor is not transferable to a new task attempt,
// different route, changed policy or changed priority, even if the server
// still offers a command with the same localized caption.
export function binding(s: RuntimeSnapshot, menu: ActionMenu, o: ActionOption) {
  const project = s.projects.find(p => p.id === o.projectId);
  const issue = project?.issues.find(i => i.id === o.issueId);
  const task = s.tasks.find(t => t.id === o.taskId);
  const advice = menu.advice?.find(a => a.projectId === o.projectId && a.issueId === o.issueId);
  return JSON.stringify([s.generation, choiceKey(o), o.projectId, o.issueId, o.taskId, o.attemptId,
    project?.repositoryId, project?.status, project?.policyRevision, project?.gate, routeKey(issue?.route ?? null),
    task?.revision, task?.status, task?.attempt?.id, task?.attempt?.session?.id, task?.checkpointId,
    advice?.taskId, advice?.routeSource, advice?.priority, s.paused]);
}

export function planBatch(s: RuntimeSnapshot, menu: ActionMenu, requested: BatchItem[]) {
  const first = requested.find(r => r.option && !r.reason)?.option;
  if (!first || requested.length > 256 || new Set(requested.map(t => t.id)).size !== requested.length) return null;
  const kind = bulkKind(first);
  if (!kind) return null;
  const rows = preflight(s, menu, requested, choiceKey(first));
  if (rows.some((r, n) => r.option !== requested[n]!.option || r.reason !== requested[n]!.reason)) return null;
  if (kind === 'queue') {
    const priority = (r: BatchItem) => menu.advice?.find(a => a.taskId === r.option?.taskId)?.priority ?? Infinity;
    rows.sort((a, b) => priority(a) - priority(b));
  }
  return { kind, rows: rows.map(r => ({ ...r, binding: r.option ? binding(s, menu, r.option) : null })) };
}
