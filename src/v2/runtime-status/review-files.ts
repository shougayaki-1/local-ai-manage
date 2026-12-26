import type { ActionMenu } from './actions-contract.ts';
import { cases, exactArtifact, fixtureId, sameBriefTarget } from './brief-catalog.ts';
import type { RouteStatus, RuntimeSnapshot } from './contract.ts';
import { decodeSnapshot } from './decode.ts';
import { decodeActionMenu } from './decode-actions.ts';

async function sha256(value: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('');
}

// The saved verifier checks exactly one UTF-8 line with a trailing LF.
// Never interpret a path or extract display text from an incoming patch.
const expected = { title: 'メモ一覧', link: '戻る', action: '保存' } as const;

export async function reviewFile(snapshot: RuntimeSnapshot, menu: ActionMenu, taskId: string, clock = Date.now) {
  try {
    const now = clock();
    const s = decodeSnapshot(snapshot, undefined, now);
    const checkedMenu = decodeActionMenu(menu, s);
    const { actions, advice } = checkedMenu;
    const task = s.tasks.find(t => t.id === taskId);
    const project = s.projects.find(p => p.id === task?.projectId);
    const review = s.reviews.find(r => r.taskId === taskId);
    const brief = review?.brief;
    if (!task?.attempt || !project || !review || brief?.status !== 'verified'
      || !sameBriefTarget(project, task, review, now)) return null;
    const row = cases.find(c => c.id === brief.id);
    const options = actions.filter(o => o.taskId === taskId && o.diff);
    const a = task.attempt;
    if (!row || !options.length || !options.every(o => o.reason !== 'forbidden' && exactArtifact(row, o.diff))
      || !advice?.some(x => x.taskId === taskId && x.independent?.verificationId === brief.verificationId)
      || a.status !== 'succeeded' || !a.gateConfirmed || a.reservation !== 'released'
      || a.pendingReports || task.stopReason !== null || task.recovery === 'review') return null;

    // Both fixture modes bind the Issue, declared and actual run, and
    // account to the same machine-independent route.
    const { model, effort } = a.route;
    const kind = s.agents.find(agent => agent.id === a.route.agentId)?.kind;
    const canary = model === 'synthetic-pro' && effort === 'high';
    if (!(canary || row.ordinal !== 7 && model === 'pinned-model' && effort === 'exact')
      || kind !== (canary && row.ordinal === 18 ? 'opencode' : 'codex')) return null;
    const matches = (route: RouteStatus | null | undefined) => route?.accountId === fixtureId(710 + row.serial)
      && route.agentId === fixtureId(720 + row.serial) && route.providerId === fixtureId(5)
      && route.model === model && route.effort === effort && route.poolIds.length === 1 && route.poolIds[0] === fixtureId(702);
    const issue = project.issues.find(i => i.id === task.issueId);
    if (![a.route, a.effectiveRoute, issue?.route].every(matches)
      || !s.accounts.find(account => account.id === a.route.accountId)?.routes.some(matches)) return null;

    const granted = review.approval === 'granted';
    if (granted !== (review.approvalExpiresAt !== null)
      || (row.verdict === 'rejected' ? review.approval !== 'unmeasured' : !granted && review.approval !== 'pending')
      || options.some(o => o.available && ((o.kind === 'approve' && review.approval !== 'pending')
        || (o.kind === 'publish' && !granted)))) return null;

    const name = row.id + '.txt';
    const { body, base, head, digest } = row.diff;
    const lines = body.split('\n');
    const before = lines[4]?.slice(1), after = lines[5]?.slice(1);
    if (!before || !after || body !== `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-${before}\n+${after}\n`) return null;
    const wanted = expected[row.id];
    const evidence = 'synthetic-copy-check-v1:' + await sha256(JSON.stringify([task.checkpointId, digest, wanted + '\n']));
    if (await sha256(before + '\n') !== base || await sha256(after + '\n') !== head
      || 'sha256:' + await sha256(body) !== digest || await sha256(evidence) !== brief.verificationId
      || (after === wanted) !== (review.verification === 'passed')) return null;
    const validUntil = Math.min(brief.validUntil, review.approvalExpiresAt ?? brief.validUntil);
    // Digest calls yield. An in-place menu withdrawal or frame change
    // invalidates the detached snapshot even when the cursor did not move.
    if (JSON.stringify(menu) !== JSON.stringify(checkedMenu) || JSON.stringify(snapshot) !== JSON.stringify(s)) return null;
    const end = clock();
    if (!Number.isSafeInteger(end) || end < now || end >= validUntil) return null;
    return { name, before, after, wanted, base, head, digest, validUntil,
      approval: review.approval, verification: review.verification };
  } catch { return null; }
}
