import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import type { LaunchIntent } from '../../src/v2/launch-intent.ts';
import { parseId, type Approval, type Checkpoint, type RunSpec, type Verification } from '../../src/v2/model.ts';
import type { GitHubPublication, RemotePull, Target } from '../../src/v2/publication/ports.ts';
import type { ReviewDecision } from '../../src/v2/runtime-status/actions-contract.ts';
import { authorDraft, briefStatus, confirmDraft, subjectId, type Subject, type StoredBrief, type StoredDisposition } from '../../src/v2/runtime-status/synthetic-brief.ts';
import { matchingRecord, syntheticRecord } from '../../src/v2/runtime-status/synthetic-review.ts';
import { check } from '../../src/v2/runtime-status/catalog.ts';
import type { FixtureLedger } from '../../src/v2/runtime-status/fixture-ledger.ts';
import { verifyDiff, type Sources, type workspace } from './control-projects.ts';

type Guard = () => void;
export type DemoFaults = { loseDraftResponse?: boolean; headChanged?: boolean; denyVerification?: boolean; missingReview?: boolean;
  missingBrief?: boolean; uncheckedBrief?: boolean };

// The only remote installed here is an in-process fake. Its interface has no
// merge, overwrite, credential, process, adapter or network method.
function fakeHub(faults: DemoFaults) {
  const heads = new Map<string, Target>();
  const pulls = new Map<string, RemotePull>();
  const counters = { pushes: 0, drafts: 0 };
  const github: GitHubPublication = {
    async inspect(target) {
      const head = heads.get(target.repositoryId);
      const pull = pulls.get(target.repositoryId);
      if (head) check(equal(head, target), 'stale');
      const { repositoryId, issueExternalId, issueNumber, baseRef, headRef } = target;
      return { kind: 'complete', repositoryId, issueExternalId, issueNumber, baseRef, headRef,
        baseSha: faults.headChanged ? 'f'.repeat(64) : target.diff.base,
        head: head?.diff ?? null, pulls: pull ? [structuredClone(pull)] : [] };
    },
    async pushNewHead(target, expected) {
      check(!heads.has(target.repositoryId) && !pulls.has(target.repositoryId) && !faults.headChanged && expected === null, 'stale');
      heads.set(target.repositoryId, structuredClone(target));
      counters.pushes++;
    },
    async createDraft(target, expected) {
      check(!pulls.has(target.repositoryId) && !faults.headChanged && equal(target, heads.get(target.repositoryId))
        && expected === target.diff.head, 'stale');
      const { repositoryId, publisherId, marker, baseRef, headRef, diff } = target;
      pulls.set(repositoryId, { databaseId: String(80001 + counters.drafts), number: 1, repositoryId,
        headRepositoryId: repositoryId, authorId: publisherId,
        marker, baseRef, baseSha: diff.base, headRef, headSha: diff.head, state: 'open', draft: true });
      counters.drafts++;
      if (faults.loseDraftResponse) throw new Error('synthetic_lost_response');
    },
  };
  return { github, counters };
}

export function reviewDesk(ledger: FixtureLedger, source: Sources,
  projects: Pick<ReturnType<typeof workspace>, 'find' | 'registry'>, faults: DemoFaults,
  generate?: (subject: Subject, generation: number, now: number) => StoredBrief) {
  const { github, counters } = fakeHub(faults);
  function evidence(spec: RunSpec, seal: Checkpoint, intent: LaunchIntent): Verification {
    check(spec.attemptId === intent.attemptId && intent.taskId === spec.scope.taskId && !faults.headChanged, 'stale');
    const settings = projects.registry.verification(spec, seal.diff);
    check(!faults.denyVerification && equal(settings.checks, ['artifact-integrity', 'copy-check'])
      && settings.currentPolicyRevision === spec.scope.policyRevision, 'verification_required');
    const artifact = ledger.artifact(intent);
    check(artifact, 'evidence_required');
    return verifyDiff(seal, artifact);
  }

  return {
    counters,
    async verify(cursor: string, intent: LaunchIntent, permit: Guard) {
      await ledger.review(cursor, intent, permit, (spec, seal, prior) => {
        check(!prior, 'already_complete');
        const verification = evidence(spec, seal, intent);
        const independent = faults.missingReview ? null : syntheticRecord(spec, seal, verification);
        const subject = { repositoryId: intent.repositoryId, spec, seal, verification, independent,
          artifact: ledger.artifact(intent) };
        let brief: StoredBrief | null = null;
        if (!faults.missingBrief) {
          if (generate) {
            if (independent) brief = generate(subject, projects.find(spec).task.generation, source.clock.now());
          } else {
            const draft = authorDraft(subject);
            if (draft) brief = { draft, confirmation: confirmDraft(subject, draft) };
          }
        }
        if (brief && faults.uncheckedBrief) brief = { ...brief, confirmation: null };
        return { verification, independent, approval: null, brief, disposition: null };
      });
    },
    async decide(cursor: string, intent: LaunchIntent, permit: Guard, kind: ReviewDecision) {
      // Recording a request is NOT handoff, dispatch or a grant. Only an
      // explicit withdrawal/hold release lets a human consider it again.
      await ledger.review(cursor, intent, permit, (spec, seal, prior) => {
        const verification = evidence(spec, seal, intent);
        check(prior && equal(verification, prior.verification), 'verification_required');
        const independent = matchingRecord(spec, seal, verification, prior.independent);
        const now = source.clock.now();
        check(!faults.missingReview && independent && now < independent.validUntil, 'review_required');
        const subject = { repositoryId: intent.repositoryId, spec, seal, verification, independent,
          artifact: ledger.artifact(intent) };
        const disposition: StoredDisposition | null = kind === 'release_review' || kind === 'withdraw_changes' ? null
          : { actor: 'local-human-reviewer', target: subjectId(subject), decidedAt: now,
            state: kind === 'hold_review' ? 'held' : 'changes_requested' };
        return { ...prior, approval: null, disposition };
      }, kind);
    },
    async approve(cursor: string, intent: LaunchIntent, permit: Guard) {
      await ledger.review(cursor, intent, permit, (spec, seal, prior) => {
        const verification = evidence(spec, seal, intent);
        check(verification.verdict === 'passed' && prior && equal(prior.verification, verification), 'verification_required');
        const { requiredApprovals, now } = projects.registry.publication(spec, seal.diff);
        const independent = matchingRecord(spec, seal, verification, prior.independent);
        check(!faults.missingReview && independent?.verdict === 'accepted' && now < independent.validUntil, 'review_required');
        if (generate) check(briefStatus({ repositoryId: intent.repositoryId, spec, seal, verification,
          independent, artifact: ledger.artifact(intent) }, prior.brief, now).status === 'verified', 'review_required');
        const target = requiredApprovals[0];
        check(requiredApprovals.length === 1 && target?.category === 'permission' && target.operation === 'publish'
          && (!prior.approval || prior.approval.status === 'granted' && prior.approval.expiresAt <= now), 'stale');
        const approval: Approval = { id: parseId(randomUUID()), revision: (prior.approval?.revision ?? 0) + 1,
          scope: seal.scope, target, status: 'granted', actorId: 'local-human-reviewer', source: 'local',
          decidedAt: now, expiresAt: Math.min(now + 300_000, independent.validUntil) };
        return { ...prior, approval };
      });
    },
    async publish(intent: LaunchIntent, permit: Guard) {
      await ledger.publish(intent, github, permit, (spec, seal, saved) => {
        check(!faults.missingReview, 'review_required');
        const authorization = projects.registry.publication(spec, seal.diff);
        const verification = evidence(spec, seal, intent);
        check(saved.approval && equal(verification, saved.verification) && verification.verdict === 'passed',
          'verification_required');
        if (generate) check(briefStatus({ repositoryId: intent.repositoryId, spec, seal, verification,
          independent: saved.independent, artifact: ledger.artifact(intent) }, saved.brief, source.clock.now()).status === 'verified',
        'review_required');
        return { ...authorization, publisherId: '99123', activeGeneration: projects.find(spec).task.generation,
          verification, approvals: [saved.approval] };
      });
    },
    repair(intent: LaunchIntent, spec: RunSpec, seal: Checkpoint) {
      const current = evidence(spec, seal, intent);
      check(current.verdict === 'failed' && source.clock.now() < spec.expiresAt, 'verification_required');
      return current;
    },
  };
}
