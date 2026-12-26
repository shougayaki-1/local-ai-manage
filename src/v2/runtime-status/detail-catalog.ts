import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as equal } from 'node:util';
import { isTimestamp, sameRoute } from '../authority.ts';
import type { QuotaObservation } from '../model.ts';
import { acceptQuotaObservation } from '../observations.ts';
import { position } from '../scheduler/checkpoint.ts';
import { acceptedSeal } from '../session-recovery/evidence.ts';
import { assertPreviewReader, operationFixture, transaction } from '../sqlite/database.ts';
import { routeView } from './catalog.ts';
import type { RuntimeSnapshot } from './contract.ts';
import { matchingRecord } from './synthetic-review.ts';
import { copyTarget, decodeDetail, decodeDetailRequest, detailLimit, detailRequest, summaries,
  type DetailRequest, type DetailView } from './detail-contract.ts';
import type { SavedReview } from './fixture-ledger.ts';
import { executionSummary, type Scope } from './projection.ts';

function check(value: unknown): asserts value { if (!value) throw Error('detail_unavailable'); }

// Only these references in the disposable fixtures have known presentation
// semantics. A progress marker never establishes the text or type of a tool.
const progress = new Map([
  ['codex/item/completed', summaries.progress.item], ['codex/item.completed', summaries.progress.item],
  ['canary-opencode', summaries.progress.open],
]);

// The caller obtains its authorized frame from RuntimeStatus.read(scope).
// Recheck its lineage inside the same snapshot as every private lookup.
// No raw event, diagnostic, message reference or native ID leaves this reader.
export function projectDetail(db: DatabaseSync, frame: RuntimeSnapshot, scope: Scope, request: DetailRequest): DetailView {
  try {
    assertPreviewReader(db);
    const r = decodeDetailRequest(request);
    check(scope.projects.includes(r.projectId) && scope.accounts.includes(r.accountId)
      && equal(r, detailRequest(frame, r.taskId)));
    return transaction(db, () => {
      const stamp = position(db, frame.generation);
      check(stamp.revision === frame.revision && r.cursor === [stamp.generation, stamp.revision, stamp.root].join(':'));
      const task = frame.tasks.find(t => t.id === r.taskId)!;
      const visible = task.attempt!;
      const agent = frame.agents.find(a => a.id === visible.route.agentId)?.kind;
      const project = frame.projects.find(p => p.id === r.projectId)!;
      const row = db.prepare(`SELECT c.payload,x.payload AS evidence,t.revision FROM tasks t
        JOIN changes c ON c.id=t.head JOIN attempts a ON a.task=t.id
        JOIN changes x ON x.id=a.head JOIN dispatches d ON d.attempt=a.id
        WHERE t.id=? AND a.id=? AND d.repo=?`).get(r.taskId, r.attemptId, project.repositoryId);
      check(row && row.revision === task.revision);
      const e = executionSummary(db, row);
      const { attempt } = e;
      const { spec } = attempt;
      const { backend } = spec.route;
      check(!e.evidenceConflict && attempt.id === r.attemptId && spec.attemptId === attempt.id
        && e.task.id === r.taskId && e.task.issueId === task.issueId && e.task.projectId === r.projectId
        && spec.scope.taskId === task.id && spec.scope.issueId === task.issueId && spec.scope.projectId === task.projectId
        && spec.scope.policyRevision === e.task.policyRevision && attempt.sessionId === r.sessionId && e.task.sessionId === r.sessionId
        && (spec.intent.kind !== 'native_resume' || spec.intent.sessionId === r.sessionId)
        && backend.kind === 'remote' && backend.profile.accountId === r.accountId
        && equal(routeView(spec.route), visible.route) && attempt.effectiveRoute && sameRoute(attempt.effectiveRoute, spec.route)
        && equal(visible.effectiveRoute, visible.route) && attempt.lastSequence === visible.session!.lastSequence);
      // A long suffix may omit the original session event. Check the retained
      // identity, including its account and checkout, without loading nativeId.
      const identity = db.prepare(`SELECT json_extract(binding,'$.taskId') AS task,
        json_extract(binding,'$.namespace') AS namespace,json_extract(binding,'$.route') AS route,
        json_extract(binding,'$.worktree') AS tree FROM identities WHERE kind='session' AND id=?`).get(r.sessionId);
      check(identity && identity.task === task.id && identity.namespace === spec.sessionNamespace
        && equal(JSON.parse(String(identity.route)), spec.route) && equal(JSON.parse(String(identity.tree)), spec.worktree));
      const seal = acceptedSeal(e);
      const review = frame.reviews.find(v => v.taskId === r.taskId);
      check(e.task.checkpointId === r.checkpointId && (seal?.id ?? null) === r.checkpointId
        && equal(seal?.diff ?? null, review?.diff ?? null)
        && (!seal || equal(seal.scope, spec.scope) && equal(seal.worktree, spec.worktree)));
      const saved = operationFixture(db) && db.prepare(
        'SELECT payload FROM review_facts WHERE attempt=? ORDER BY id DESC LIMIT 1').get(attempt.id);
      const record = saved ? JSON.parse(String(saved.payload)) as SavedReview : undefined;
      const fact = record ? record.verification : e.repairVerification;
      const target = record && seal && matchingRecord(spec, seal, record.verification, record.independent)
        && equal(record.independent, review?.independent) ? copyTarget(frame, task.id) : undefined;
      if (fact) check(seal && fact.checkpointId === seal.id && equal(fact.scope, spec.scope) && equal(fact.diff, seal.diff));
      const status = fact?.verdict ?? 'unmeasured';
      check(status === (review?.verification ?? 'unmeasured') && Object.hasOwn(summaries.verification, status));
      const rows = db.prepare(`SELECT position,
        json_extract(item,'$.kind') AS kind, json_extract(item,'$.sequence') AS sequence,
        json_extract(item,'$.occurredAt') AS occurredAt,
        CASE json_extract(item,'$.kind')
          WHEN 'progress' THEN CASE
            WHEN json_extract(item,'$.messageRef') IN ('codex/item/completed','codex/item.completed')
              THEN json_extract(item,'$.messageRef')
            WHEN json_extract(item,'$.messageRef') IN ('canary-opencode',
              'fixture:opencode:' || attempt || ':planning', 'fixture:opencode:' || attempt || ':editing',
              'fixture:opencode:' || attempt || ':checking') THEN 'canary-opencode' END
          WHEN 'quota' THEN json_extract(item,'$.observation')
          WHEN 'session' THEN json_extract(item,'$.session.id') END AS detail,
        (json_extract(item,'$.attemptId')=? AND json_type(item,'$.version')='integer'
          AND json_extract(item,'$.version')=1 AND json_type(item,'$.sequence')='integer'
          AND json_type(item,'$.occurredAt')='integer') AS bound
        FROM journal WHERE stream='events' AND attempt=? ORDER BY position DESC LIMIT ?`)
        .all(attempt.id, attempt.id, detailLimit);
      const omitted = attempt.lastSequence - rows.length;
      const events = rows.reverse().map((event, index) => {
        const { kind, sequence, occurredAt, detail } = event;
        check(event.bound === 1 && typeof sequence === 'number' && event.position === sequence - 1
          && sequence === omitted + index + 1 && typeof occurredAt === 'number');
        let summary: string;
        if (kind === 'session') {
          check(detail === r.sessionId);
          summary = summaries.session.active;
        } else if (kind === 'progress') {
          const label = progress.get(String(detail));
          summary = label === summaries.progress.open && agent === 'opencode'
            || label === summaries.progress.item && agent === 'codex' ? label : summaries.progress.omitted;
        } else if (kind === 'quota') {
          const q: QuotaObservation = JSON.parse(String(detail));
          check(backend.quotaPoolIds.includes(q.poolId) && isTimestamp(q.topologyRevision)
            && acceptQuotaObservation(null, q, frame.observedAt) === q && typeof q.status === 'string' && Object.hasOwn(summaries.quota, q.status)
            && (q.status !== 'limited' || q.resetsAt === null || isTimestamp(q.resetsAt)));
          summary = summaries.quota[q.status];
        } else {
          const completion = attempt.completion;
          check(kind === 'complete' && completion && completion.sequence === sequence && completion.occurredAt === occurredAt);
          const { outcome } = completion;
          const key = outcome.kind === 'failed' && outcome.error.evidence === 'structured' ? outcome.error.kind : outcome.kind;
          check(Object.hasOwn(summaries.complete, key));
          summary = summaries.complete[key];
        }
        return { kind, sequence, occurredAt, summary };
      });
      return decodeDetail({ ...r, events, omitted, conversation: 'unavailable', tools: 'unavailable',
        verification: { status, summary: summaries.verification[status], log: 'unavailable', ...target && { copyTarget: target } } }, r, frame);
    }, true);
  } catch { throw Error('detail_unavailable'); }
}
