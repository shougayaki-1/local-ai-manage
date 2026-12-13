// The empty slots carry no run authority. IDs and labels are from the same
// closed, non-network fixture as the signed-off workbench examples.
import { fixtureId } from './brief-catalog.ts';
import type { ActionOption } from './actions-contract.ts';
import type { ProjectStatus, RuntimeSnapshot } from './contract.ts';

export const canarySlots = [
  { ordinal: 2, description: '見出しの変更と次のIssue · Codex（合成 App Server）' },
  { ordinal: 18, description: '保存ボタンの変更 · OpenCode（合成）' },
  { ordinal: 7, description: '誤字を検出する例 · Codex（合成 exec）' },
  { ordinal: 0, description: '共有枠の競合 A · Codex（合成 App Server）' },
  { ordinal: 1, description: '共有枠の競合 B · OpenCode（合成）' },
  { ordinal: 4, description: '認証期限切れの例' },
].map(slot => {
  const { ordinal } = slot;
  const serial = ordinal === 18 ? 2000 : ordinal;
  return { ...slot, id: fixtureId(750 + serial), repositoryId: String(101 + ordinal), name: 'fixture/project-' + ordinal,
    account: fixtureId(710 + serial), agent: fixtureId(720 + serial), issue: fixtureId(760 + serial), task: fixtureId(740 + serial) };
});

export function canarySlot(project: ProjectStatus) {
  return canarySlots.find(slot => slot.id === project.id && slot.repositoryId === project.repositoryId);
}

// This is a presentation veto, never permission. The local operator can
// select one fixed option, not supply a repository, Issue, provider or route.
export function matchesCanary(s: RuntimeSnapshot, o: ActionOption, p: ProjectStatus) {
  const slot = canarySlot(p);
  if (!slot || !o.route || o.route.agentId !== slot.agent || o.route.accountId !== slot.account
      || o.route.providerId !== fixtureId(5) || o.route.model !== 'synthetic-pro' || o.route.effort !== 'high'
      || o.diff !== null || o.attemptId !== null || s.readOnly || p.gate !== 'idle' || s.paused) return false;
  const expected = (slot.ordinal < 2 ? [700, 701] : [702]).map(fixtureId);
  if (JSON.stringify(o.route.poolIds) !== JSON.stringify(expected)) return false;
  if (o.kind === 'register_project' || o.kind === 'fetch_issues') {
    return p.status === (o.kind === 'register_project' ? 'paused' : 'enabled')
      && p.repository === null && p.policyRevision === null && !p.issues.length
      && !s.tasks.some(t => t.projectId === p.id) && o.issueId === null && o.taskId === null;
  }
  const i = p.issues.find(i => i.id === o.issueId);
  const followUp = slot.ordinal === 2 && i?.id === fixtureId(8002);
  if (p.status !== 'enabled' || p.repository !== slot.name || p.policyRevision !== 2 || !i || !i.route
    || (!followUp && i.id !== slot.issue) || i.route.accountId !== slot.account || i.route.agentId !== slot.agent
    || i.route.providerId !== o.route.providerId || i.route.model !== o.route.model || i.route.effort !== o.route.effort
    || JSON.stringify(i.route.poolIds) !== JSON.stringify(o.route.poolIds)) return false;
  if (followUp && o.available && !s.reviews.some(r => r.taskId === slot.task && r.draftPrId)) return false;
  const task = s.tasks.find(t => t.projectId === p.id && t.issueId === i.id);
  if (o.kind === 'enqueue_issue') return !task && o.taskId === null && !i.plan;
  return o.kind === 'launch_issue' && !!task && task.status === 'queued' && !task.attempt && o.taskId === task.id
    && task.id === (followUp ? fixtureId(8001) : slot.task) && i.plan?.routeSource === 'project'
    && (!o.available || (!s.paused && p.status === 'enabled' && !task.waitReason));
}
