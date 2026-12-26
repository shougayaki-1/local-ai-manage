import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { isTimestamp, sameDiff, taskScope } from '../authority.ts';
import { matchesExecution, validLaunchIntent } from '../launch-intent.ts';
import { authorizePublication, preparePublication } from '../lifecycle.ts';
import { parseId } from '../model.ts';
import type { ApprovalTarget, Checkpoint, Task } from '../model.ts';
import type { AuditEvent } from '../ports.ts';
import type { Inspection, Intent, Publication, PublicationJob, Publisher, PullId } from './ports.ts';
import { check, checkTarget, inspect, publishKey, refs } from './remote.ts';

// A denied decision leaves no new outbox entry. Retain its observed time
// across calls sharing this writer, including calls with a new deps wrapper.
// Persisted entries still fence reads after reopening the outbox.
const observedTimes = new WeakMap<Publisher['outbox'], number>();
function publicationTime(deps: Publisher, previous: Publication | null, persist = true) {
  check(Boolean(deps.outbox.observeTime) === Boolean(deps.outbox.withSendClock), 'publication_clock_port');
  let now: number;
  try { now = deps.clock.now(); }
  catch { throw new Error('publication_time'); }
  check(isTimestamp(now) && now >= (observedTimes.get(deps.outbox) ?? 0)
    && now >= (previous?.audit.observedAt ?? 0), 'publication_time');
  observedTimes.set(deps.outbox, now);
  if (persist) deps.outbox.observeTime?.(now);
  return now;
}

function audit(reason: string, now: number): AuditEvent {
  return { actorId: 'v2-publication', reason, eventAt: now, observedAt: now, requestId: parseId(randomUUID()) };
}

function append(deps: Publisher, previous: Publication | null, intent: Intent, phase: Publication['phase'], pull?: PullId) {
  const event = { intent, audit: audit(phase, publicationTime(deps, previous)) };
  let next: Publication;
  if (phase === 'draft' || phase === 'acknowledged') {
    check(pull);
    next = { ...event, phase, pull };
  } else {
    next = { ...event, phase, pull: null };
  }
  deps.outbox.append(previous, next);
  return next;
}

async function candidate(deps: Publisher, job: PublicationJob) {
  const snapshot = await deps.store.read(job.taskId);
  check(snapshot, 'publication_task');
  const { execution: e } = snapshot;
  const { task, attempt, launchIntent: intent } = e;
  const seal = e.journal?.commands.at(-1);
  check(intent && validLaunchIntent(intent) && matchesExecution(intent, e) && intent.repositoryId === job.repositoryId
    && intent.taskId === job.taskId && intent.attemptId === job.attemptId && !e.evidenceConflict
    && e.reservation.status === 'released' && attempt.status === 'succeeded'
    && seal?.kind === 'settle' && seal.checkpoint && seal.checkpoint.id === task.checkpointId,
  'publication_candidate');
  const history = await deps.store.readAttempt(intent);
  check(history?.gateRelease === 'confirmed' && !history.execution.evidenceConflict
    && equal(history.execution.launchIntent, intent) && !(await deps.store.launchBlocked(intent)),
  'publication_unsettled');
  return { task, revision: snapshot.revision, intent, spec: attempt.spec, checkpoint: seal.checkpoint };
}

type Candidate = Awaited<ReturnType<typeof candidate>>;

function categories(targets: readonly ApprovalTarget[], checkpoint: Checkpoint) {
  const names = [];
  for (const target of targets) {
    check(target.operation === 'publish' && sameDiff(target.diff, checkpoint.diff)
      && ['db', 'auth', 'permission', 'tenant', 'security', 'retention'].includes(target.category),
    'publication_category');
    names.push(target.category);
  }
  check(new Set(names).size === names.length, 'publication_category');
  return names.sort();
}

/** Re-read the trusted decision, not the grants retained in a previous prepare command. */
function decision(deps: Publisher, job: PublicationJob, c: Candidate, previous: Publication | null) {
  const { task, checkpoint, spec } = c;
  const policy = structuredClone(deps.current(structuredClone(spec), structuredClone(checkpoint)));
  const { repositoryId, issueExternalId, issueNumber, publisherId, baseRef, requiredApprovals, approvals,
    currentPolicyRevision, currentDiff, verification } = policy;
  const owner = deps.gate.status(job.repositoryId);
  const launch = deps.gate.launchState(c.intent);
  check(owner.ok && !owner.value.paused && !owner.value.reviewRequired && !owner.value.handoff && !owner.value.run
    && owner.value.owner.engine === 'v2' && owner.value.owner.epoch === c.intent.ownerEpoch
    && launch.ok && launch.value.cleared?.launchPermitted === true && equal(launch.value.cleared.intent, c.intent),
  'publication_ownership');
  check(policy.canPublish === true && policy.draftOnly === true && policy.deploymentDisabled === true
    && policy.headPrefix === 'v2/publish/' && repositoryId === job.repositoryId
    && policy.activeGeneration === task.generation && currentPolicyRevision === task.policyRevision
    && typeof verification.evidenceRef === 'string' && !!verification.evidenceRef.trim(), 'publication_policy');
  const required = categories(requiredApprovals, checkpoint);
  const ids = new Set<string>();
  const decisions = new Set<string>();
  for (const grant of approvals) {
    const category = grant.target.category;
    check(grant.target.operation === 'publish' && required.includes(category)
      && !ids.has(parseId(grant.id)) && !decisions.has(category) && isTimestamp(grant.revision)
      && (grant.status === 'pending' || ((grant.source === 'github' || grant.source === 'local')
        && typeof grant.actorId === 'string' && !!grant.actorId.trim()
        && (grant.source !== 'github' || grant.actorId !== publisherId))), 'publication_grant');
    ids.add(grant.id);
    decisions.add(category);
  }
  const now = publicationTime(deps, previous);
  const facts = { checkpoint, verification, currentDiff, currentPolicyRevision, requiredApprovals, approvals, now };
  const key = publishKey(repositoryId, issueExternalId, task.generation);
  const target = { repositoryId, issueExternalId, issueNumber, publisherId, baseRef, ...refs(key),
    diff: { base: checkpoint.diff.base, head: checkpoint.diff.head, digest: checkpoint.diff.digest } };
  checkTarget(target, key);
  const intent: Intent = { job, scope: taskScope(task), generation: task.generation, checkpointId: checkpoint.id,
    evidenceRef: verification.evidenceRef, categories: required, key, target,
    draftPrId: previous?.intent.draftPrId ?? parseId<'pullRequest'>(randomUUID()) };
  check(!previous || equal(previous.intent, intent), 'publication_intent_changed');
  if (task.status === 'publishing') authorizePublication(task, facts);
  return { facts, intent };
}

function acknowledge(deps: Publisher, task: Task, entry: Publication | null) {
  check(entry?.pull && equal(taskScope(task), entry.intent.scope) && task.generation === entry.intent.generation
    && task.draftPrId === entry.intent.draftPrId
    && task.publication?.checkpointId === entry.intent.checkpointId
    && sameDiff(task.publication.diff, entry.intent.target.diff), 'publication_receipt');
  return entry.phase === 'draft' ? append(deps, entry, entry.intent, 'acknowledged', entry.pull) : entry;
}

async function prepare(deps: Publisher, job: PublicationJob) {
  const c = await candidate(deps, job);
  const saved = deps.outbox.read(job.taskId);
  check(!saved || equal(saved.intent.job, job));
  if (c.task.status === 'review') return acknowledge(deps, c.task, saved);
  const result = deps.withClearEvidence(c.intent, () => {
    const { facts, intent } = decision(deps, job, c, saved);
    if (c.task.status === 'publishing') {
      check(saved && saved.phase !== 'acknowledged', 'publication_missing_outbox');
      return { entry: saved };
    }
    check(!saved || saved.phase === 'intended', 'publication_task');
    const proposed = preparePublication(c.task, facts);
    const entry = proposed.status === 'approval_required' ? null
      : saved ?? append(deps, null, intent, 'intended');
    return { entry, facts };
  });
  if (result.facts) {
    await deps.store.commitTask(job.taskId, c.revision, { kind: 'prepare', facts: result.facts },
      audit('prepare', result.facts.now));
  }
  check(result.entry, 'publication_approval_required');
  return result.entry;
}

type Advancement = { entry: Publication; response?: Promise<boolean> };

function advance(deps: Publisher, c: Candidate, previous: Publication, view: Inspection): Advancement {
  const { intent, phase } = previous;
  if (view?.kind === 'unknown' && (phase === 'pushing' || phase === 'creating')) {
    throw new Error('publication_response_unknown');
  }
  const { pushed, pull } = inspect(intent.target, view);
  decision(deps, intent.job, c, previous);
  if (phase === 'intended' || phase === 'pushed') {
    check(!pull && pushed === (phase === 'pushed'), 'remote_unexpected');
    // A committed marker is irrevocable, even on a lost commit reply or local crash before sending.
    const entry = append(deps, previous, intent, phase === 'intended' ? 'pushing' : 'creating');
    const { facts } = decision(deps, intent.job, c, entry);
    const target = structuredClone(intent.target);
    // Start under admission before yielding. A mutation response alone never proves publication.
    function start(now: number) {
      authorizePublication(c.task, { ...facts, now });
      try {
        const response = phase === 'intended' ? deps.github.pushNewHead(target, null)
          : deps.github.createDraft(target, target.diff.head);
        return { entry, response: response.then(() => true, () => false) };
      } catch {
        // The port may throw after sending but before returning a promise.
        return { entry, response: Promise.resolve(false) };
      }
    }
    const tick = () => publicationTime(deps, entry, false);
    return deps.outbox.withSendClock ? deps.outbox.withSendClock(entry, tick, start) : start(tick());
  }
  if (phase === 'pushing') {
    check(pushed && !pull, 'push_reconciliation');
    return { entry: append(deps, previous, intent, 'pushed') };
  }
  check(pull && (phase === 'creating' || phase === 'draft' && equal(previous.pull, pull)), 'draft_reconciliation');
  const entry = phase === 'creating' ? append(deps, previous, intent, 'draft', pull) : previous;
  return { entry };
}

async function reconcile(deps: Publisher, prior: Publication, view: Inspection): Promise<Advancement> {
  const { job } = prior.intent;
  const c = await candidate(deps, job);
  const saved = deps.outbox.read(job.taskId);
  check(equal(prior, saved), 'publication_conflict');
  check(c.task.status === 'publishing', 'publication_task');
  const result = deps.withClearEvidence(c.intent, () => advance(deps, c, prior, view));
  const { entry } = result;
  if (entry.phase !== 'draft') return result;
  // A slow receipt commit can cross an approval deadline. Recheck before projecting review.
  const { facts } = deps.withClearEvidence(c.intent, () => decision(deps, job, c, entry));
  const { draftPrId, checkpointId, target } = entry.intent;
  const receipt = { draftPrId, taskId: job.taskId, checkpointId, diff: target.diff };
  await deps.store.commitTask(job.taskId, c.revision, { kind: 'draft', receipt }, audit('draft', facts.now));
  const confirmed = await deps.store.read(job.taskId);
  check(confirmed?.execution.task.status === 'review', 'publication_receipt');
  return { entry: acknowledge(deps, confirmed.execution.task, entry) };
}

/** Repeat this call to reconcile an interrupted delivery. Never retry a mutation on timeout/404. */
export async function publishDraft(deps: Publisher, input: PublicationJob): Promise<Publication> {
  const { repositoryId, taskId, attemptId } = input;
  const job = { repositoryId, taskId: parseId<'task'>(taskId), attemptId: parseId<'attempt'>(attemptId) };
  check(typeof repositoryId === 'string' && /^[1-9][0-9]{0,19}$/.test(repositoryId));
  let entry = await deps.withAdmission(repositoryId, () => prepare(deps, job));
  while (entry.phase !== 'acknowledged') {
    let view: Inspection;
    try {
      view = structuredClone(await deps.github.inspect(structuredClone(entry.intent.target)));
    } catch {
      view = { kind: 'unknown' };
    }
    const result = await deps.withAdmission(repositoryId, () => reconcile(deps, entry, view));
    if (result.response && !await result.response) throw new Error('publication_response_unknown');
    entry = result.entry;
  }
  return entry;
}
