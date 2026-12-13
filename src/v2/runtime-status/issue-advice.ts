import type { ActionKind, ActionOption, IssueAdvice, NextStep } from './actions-contract.ts';
import type { RuntimeSnapshot } from './contract.ts';

/**
 * Derive the operator's one next step from a single committed view *after*
 * filtering by the authenticated grant. No transition or permission is
 * inferred from an Inbox entry. The browser also uses this to veto a menu
 * bound to the wrong observation. A missing action is not an invitation to
 * invent one (particularly for an automatic recovery, approval or merge).
 */
export function issueAdvice(frame: RuntimeSnapshot, actions: readonly ActionOption[]): IssueAdvice[] {
  return frame.tasks.map(task => {
    const { projectId, issueId, attempt } = task;
    const project = frame.projects.find(p => p.id === projectId)!;
    const issue = project.issues.find(i => i.id === issueId)!;
    const review = frame.reviews.find(r => r.taskId === task.id);
    const options = actions.filter(a => a.projectId === projectId
      && (!a.issueId || a.issueId === issueId) && (!a.taskId || a.taskId === task.id));
    const option = (kind: ActionKind) => options.find(o => o.kind === kind);
    const available = (kind: ActionKind) => options.find(o => o.kind === kind && o.available);
    const record = review?.independent;
    const independent = record && options.some(o => o.diff) ? record : null;
    const result = (next: NextStep, human = false, selected?: ActionOption): IssueAdvice => ({
      projectId, issueId, taskId: task.id, next, optionId: selected?.id ?? null, human,
      priority: issue.plan?.priority ?? null, routeSource: issue.plan?.routeSource ?? 'unknown', independent,
    });
    const choose = (kind: ActionKind, step: NextStep, human: boolean) => {
      const selected = available(kind);
      return selected ? result(step, human, selected) : result('blocked');
    };
    if (task.status === 'completed') return result('done');
    if (review?.draftPrId) return result('published');
    if (task.recovery === 'review') return result('blocked', true);
    // Only the explicit evidence-recheck port signals a human decision.
    // A transient "reconciling" status alone must not generate an Inbox item.
    if (available('reconcile') || task.recovery === 'reconciling' || task.status === 'reconcile_required') {
      return available('reconcile') ? choose('reconcile', 'reconcile', true) : result('waiting');
    }
    if (attempt && ['reserved', 'launching', 'running'].includes(attempt.status)) return result('progress');
    if (project.status === 'disabled') return choose('enable', 'enable_project', false);
    if (frame.paused) return result('waiting');
    if (project.status === 'paused') return choose('resume', 'resume_project', false);
    if (task.waitReason === 'auth_error') return result('auth_error', true);
    if (task.waitReason === 'quota_wait' || task.status === 'quota_wait'
      || option('native_resume')?.reason === 'quota_wait') return result('quota_wait');
    if (!attempt) {
      if (!issue.route || option('queue')?.reason === 'route_denied') {
        // Let the operator choose the route, never choose an account on their behalf.
        return available('select_issue_route') ? result('configure', true) : result('blocked');
      }
      if (task.waitReason === 'occupied' || task.waitReason === 'reconciling') return result('waiting');
      return option('launch_issue') ? choose('launch_issue', 'launch_issue', false) : choose('queue', 'queue', false);
    }
    if (!attempt.gateConfirmed) return result('waiting');
    if (attempt.status === 'interrupted') {
      if (attempt.stage === 'repair' && option('native_resume')?.reason === 'unsupported') return result('blocked', true);
      return choose('native_resume', 'native_resume', true);
    }
    if (review?.disposition === 'held') return choose('release_review', 'review_held', false);
    if (review?.disposition === 'changes_requested') return choose('withdraw_changes', 'changes_requested', false);
    if (review?.verification === 'failed') return !option('handoff') && available('request_changes')
      ? choose('request_changes', 'request_changes', true) : choose('handoff', 'handoff', true);
    if (review?.verification === 'unmeasured') return choose('verify', 'verify', true);
    if (review?.verification === 'passed') {
      if (independent?.verdict !== 'accepted' || independent.validUntil <= frame.observedAt) return result('blocked');
      if (review.approval === 'granted') return choose('publish', 'publish', true);
      if (review.approval === 'pending' || review.approval === 'stale') return choose('approve', 'approve', true);
    }
    return result('blocked');
  });
}
