import type { AgentItem, IssueItem, SessionItem } from './types/v2.ts';

export const agentNames: Record<AgentItem['id'], string> = {
  codex: 'Codex',
  'claude-code': 'Claude Code',
  opencode: 'OpenCode',
  antigravity: 'Antigravity',
  ollama: 'Ollama',
};

export function effectiveModel(item: IssueItem | SessionItem) {
  if (item.confirmedModel) return item.confirmedModel + '（確認済み）';
  if (item.launchedModel) return item.launchedModel + '（起動時）';
  if (item.configuredModel) return item.configuredModel + '（設定）';
  return '未設定';
}

export function issueUrl(repo: string, number: number) {
  return `https://github.com/${repo}/issues/${number}`;
}
