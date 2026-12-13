// Browser-safe, no issue text, account/session secrets or user-supplied execution settings.
import type { TaskStatus } from '../model.ts';
import { safeName } from '../runtime-status/decode.ts';
import { glossaryPath, glossaryRepository } from './scope.ts';

export const pilotPath = '/api/v2/self-host';
const phases = ['locked', 'ready', 'submitted', 'running', 'review_required', 'reconciling', 'finished'] as const;
const reasons = ['approval_required', 'plan_expired', 'repo_paused', 'observation_unknown', 'commit_unknown',
  'already_requested', 'awaiting_independent_evidence', 'awaiting_review', 'worker_unavailable', 'unavailable'] as const;
const statuses: readonly TaskStatus[] = ['queued', 'reserved', 'running', 'verifying', 'approval_required', 'publishing',
  'review', 'completed', 'quota_wait', 'paused', 'blocked', 'failed', 'reconcile_required'];

export type PilotView = Readonly<{
  schemaVersion: 1;
  source: 'self_host';
  generation: string;
  revision: number;
  observedAt: number;
  repository: typeof glossaryRepository;
  issueNumber: number;
  file: typeof glossaryPath;
  phase: typeof phases[number];
  requestAvailable: boolean;
  model: string;
  effort: string;
  task: Readonly<{
    status: TaskStatus;
    /** Domain UUIDs only, never the provider's resume handle. */
    attempt: string | null;
    session: string | null;
    checkpoint: string | null;
  }> | null;
  reason: typeof reasons[number] | null;
}>;
export type PilotRequest = Readonly<{ requestId: string; generation: string; revision: number }>;
export interface PilotController {
  /** One complete committed projection. No dispatch or external I/O on read. */
  view(): PilotView;
  /** Recheck the durable grant, cursor and session inside admission; persist once before dispatch. */
  request(input: PilotRequest, stillAuthorized: () => boolean): Promise<PilotView>;
}

function fields(raw: unknown, names: string) {
  const keys = names.split(' ');
  return !!raw && typeof raw === 'object' && Object.getPrototypeOf(raw) === Object.prototype
    && Object.keys(raw).length === keys.length && keys.every(key => Object.hasOwn(raw, key));
}
const uuid4 = (s: unknown) => typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(s);
const ref = (s: unknown) => s === null || (typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(s));
const code = (s: unknown) => safeName(s) && /^[A-Za-z0-9][A-Za-z0-9_.:+-]{0,95}$/.test(s);
const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
function check(condition: unknown): asserts condition {
  if (!condition) throw Error('invalid_pilot_frame');
}

export function isPilotRequest(raw: unknown): raw is PilotRequest {
  const value = raw as PilotRequest;
  return fields(raw, 'requestId generation revision') && uuid4(value.requestId)
    && uuid4(value.generation) && count(value.revision);
}

/** Same validation on both sides. A new authorization scope requires a fresh listener. */
export function decodePilot(raw: unknown, before?: PilotView, now = Date.now()): PilotView {
  const view = structuredClone(raw) as PilotView;
  check(fields(view, 'schemaVersion source generation revision observedAt repository issueNumber file phase requestAvailable model effort task reason'));
  const { task } = view;
  check(view.schemaVersion === 1 && view.source === 'self_host' && view.repository === glossaryRepository
    && view.file === glossaryPath && count(view.issueNumber) && view.issueNumber > 0
    && uuid4(view.generation) && count(view.revision) && count(view.observedAt) && count(now) && view.observedAt <= now
    && code(view.model) && code(view.effort) && phases.includes(view.phase)
    && (view.reason === null || reasons.includes(view.reason))
    && view.requestAvailable === (view.phase === 'ready')
    && (!view.requestAvailable || (task === null && view.reason === null)));
  check(task === null || (fields(task, 'status attempt session checkpoint') && statuses.includes(task.status)
    && ref(task.attempt) && ref(task.session) && ref(task.checkpoint)));
  if (['running', 'finished', 'review_required'].includes(view.phase)) check(task?.attempt);
  if (view.phase === 'review_required') check(task?.checkpoint);
  if (before) {
    check(before.generation === view.generation && before.issueNumber === view.issueNumber
      && before.model === view.model && before.effort === view.effort
      && before.revision <= view.revision && before.observedAt <= view.observedAt);
    if (before.phase !== 'locked' && before.phase !== 'ready') check(!view.requestAvailable);
    if (before.revision === view.revision) {
      check(before.task?.status === task?.status && before.task?.attempt === task?.attempt
        && before.task?.session === task?.session && before.task?.checkpoint === task?.checkpoint);
      // Expiry/revocation may remove a grant without a task write, never add it.
      check((before.phase === view.phase && before.reason === view.reason)
        || ((before.phase === 'ready' || before.phase === 'locked') && view.phase === 'locked')
        || (before.phase === 'submitted' && view.phase === 'reconciling' && view.reason === 'commit_unknown'));
    }
  }
  return view;
}
