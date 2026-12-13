import {
  actionKinds, actionReasons, previewDiffs, type ActionMenu, type ActionOption, type ActionResult, type ReviewDiff,
} from './actions-contract.ts';
import type { RouteStatus, RuntimeSnapshot } from './contract.ts';
import { cursorPattern, maxSnapshotBytes } from './decode.ts';

// Shared by the loopback API and GUI. This rejects malformed presentation
// data; only the controller can decide whether an operation may actually run.
function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('invalid_preview_action');
}

function exact(value: unknown, keys: string) {
  check(value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype);
  const wanted = keys.split(' ');
  check(Object.keys(value).length === wanted.length && wanted.every(key => Object.hasOwn(value, key)));
}

const id = (x: unknown) => typeof x === 'string'
  && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(x);

function checkRoute(route: RouteStatus) {
  exact(route, 'accountId agentId providerId poolIds model effort');
  // The unselected alternative need not appear in the current account
  // projection. Its account must still be in the trusted server-side grant.
  check(id(route.accountId) && id(route.agentId) && id(route.providerId));
  check((route.model === 'pinned-model' && route.effort === 'exact')
    || (route.model === 'synthetic-pro' && route.effort === 'high'));
  const pools = route.poolIds;
  check(Array.isArray(pools) && pools.length > 0 && pools.length <= 32 && Object.keys(pools).length === pools.length
    && new Set(pools).size === pools.length && pools.every(id));
}

/** Only the two fixed synthetic diffs are safe to present, not arbitrary logs. */
export function exactDiff(frame: RuntimeSnapshot, option: ActionOption): ReviewDiff | null {
  const d = option.diff;
  const review = frame.reviews.find(r => r.taskId === option.taskId);
  if (!d || !review?.diff || !id(d.checkpointId) || d.checkpointId !== review.checkpointId
    || d.base !== review.diff.base || d.head !== review.diff.head || d.digest !== review.diff.digest) return null;
  return previewDiffs.some(known => known.base === d.base && known.head === d.head
    && known.digest === d.digest && known.body === d.body) ? d : null;
}

function checkOption(o: ActionOption, frame: RuntimeSnapshot) {
  exact(o, 'id kind projectId issueId taskId attemptId route diff available reason');
  check(typeof o.id === 'string' && /^[a-f0-9]{64}$/.test(o.id) && actionKinds.includes(o.kind));
  check(typeof o.available === 'boolean' && (o.available ? o.reason === null : o.reason && actionReasons.includes(o.reason)));
  const project = frame.projects.find(p => p.id === o.projectId);
  check(project);
  const projectOnly = ['pause', 'resume', 'disable', 'enable', 'select_project_route'].includes(o.kind);
  if (projectOnly) check(o.issueId === null);
  else check(project.issues.some(i => i.id === o.issueId));
  if (projectOnly || o.kind === 'select_issue_route') check(o.taskId === null && o.attemptId === null);
  else {
    const task = frame.tasks.find(t => t.id === o.taskId);
    check(task && task.projectId === project.id && task.issueId === o.issueId);
    if (o.kind === 'queue') check(o.attemptId === null && !task.attempt);
    else check(task.attempt && task.attempt.id === o.attemptId);
  }
  if (o.kind === 'select_issue_route' || o.kind === 'select_project_route') {
    check(o.route);
    checkRoute(o.route);
  } else check(o.route === null);
  if (['verify', 'approve', 'publish', 'handoff'].includes(o.kind)) {
    exact(o.diff, 'base head digest body checkpointId');
    check(exactDiff(frame, o));
  } else check(o.diff === null);
}

export function decodeActionMenu(raw: unknown, frame: RuntimeSnapshot): ActionMenu {
  const menu = structuredClone(raw) as ActionMenu;
  exact(menu, 'cursor actions');
  check(!frame.readOnly && menu.cursor === frame.cursor && Array.isArray(menu.actions)
    && menu.actions.length <= 512 && Object.keys(menu.actions).length === menu.actions.length);
  for (const option of menu.actions) checkOption(option, frame);
  check(new Set(menu.actions.map(o => o.id)).size === menu.actions.length);
  check(new TextEncoder().encode(JSON.stringify(menu)).length <= maxSnapshotBytes);
  return menu;
}

/** The supplied frame is the one against which the operator submitted. */
export function decodeActionResult(raw: unknown, frame: RuntimeSnapshot): ActionResult {
  const result = structuredClone(raw) as ActionResult;
  exact(result, 'cursor status reason');
  const applied = result.status === 'applied';
  check(!frame.readOnly && (applied || result.status === 'held' || result.status === 'rejected'));
  check(applied ? result.reason === null : result.reason && actionReasons.includes(result.reason));
  if (result.cursor === null) check(!applied);
  else {
    check(typeof result.cursor === 'string');
    const fields = cursorPattern.exec(result.cursor);
    check(fields && fields[1] === frame.generation && Number.isSafeInteger(Number(fields[2]))
      && (Number(fields[2]) > frame.revision || (!applied && result.cursor === frame.cursor)));
  }
  return result;
}
