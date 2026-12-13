import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import type { LaunchIntent } from '../../src/v2/launch-intent.ts';
import { parseId, type Approval, type Checkpoint, type RunSpec, type Verification } from '../../src/v2/model.ts';
import type { GitHubPublication, RemotePull, Target } from '../../src/v2/publication/ports.ts';
import { check } from '../../src/v2/runtime-status/catalog.ts';
import type { FixtureLedger } from '../../src/v2/runtime-status/fixture-ledger.ts';
import { verifyDiff, type Sources, type workspace } from './control-projects.ts';

type Guard = () => void;
export type DemoFaults = { loseDraftResponse?: boolean; headChanged?: boolean; denyVerification?: boolean };

// The only remote installed here is an in-process fake. Its interface has no
// merge, overwrite, credential, process, adapter or network method.
function fakeHub(faults: DemoFaults) {
  let head: Target | null = null;
  let pull: RemotePull | null = null;
  const counters = { pushes: 0, drafts: 0 };
  const github: GitHubPublication = {
    async inspect(target) {
      if (head) check(equal(head, target), 'stale');
      const { repositoryId, issueExternalId, issueNumber, baseRef, headRef } = target;
      return { kind: 'complete', repositoryId, issueExternalId, issueNumber, baseRef, headRef,
        baseSha: faults.headChanged ? 'f'.repeat(64) : target.diff.base,
        head: head?.diff ?? null, pulls: pull ? [structuredClone(pull)] : [] };
    },
    async pushNewHead(target, expected) {
      check(!head && !pull && !faults.headChanged && expected === null, 'stale');
      head = structuredClone(target);
      counters.pushes++;
    },
    async createDraft(target, expected) {
      check(!pull && !faults.headChanged && equal(target, head) && expected === target.diff.head, 'stale');
      const { repositoryId, publisherId, marker, baseRef, headRef, diff } = target;
      pull = { databaseId: '80001', number: 1, repositoryId, headRepositoryId: repositoryId, authorId: publisherId,
        marker, baseRef, baseSha: diff.base, headRef, headSha: diff.head, state: 'open', draft: true };
      counters.drafts++;
      if (faults.loseDraftResponse) throw new Error('synthetic_lost_response');
    },
  };
  return { github, counters };
}

export function reviewDesk(ledger: FixtureLedger, source: Sources, projects: ReturnType<typeof workspace>, faults: DemoFaults) {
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
        return { verification: evidence(spec, seal, intent), approval: null };
      });
    },
    async approve(cursor: string, intent: LaunchIntent, permit: Guard) {
      await ledger.review(cursor, intent, permit, (spec, seal, prior) => {
        const verification = evidence(spec, seal, intent);
        check(verification.verdict === 'passed' && prior && equal(prior.verification, verification), 'verification_required');
        const { requiredApprovals, now } = projects.registry.publication(spec, seal.diff);
        const target = requiredApprovals[0];
        check(requiredApprovals.length === 1 && target?.category === 'permission' && target.operation === 'publish'
          && (!prior.approval || prior.approval.status === 'granted' && prior.approval.expiresAt <= now), 'stale');
        const approval: Approval = { id: parseId(randomUUID()), revision: (prior.approval?.revision ?? 0) + 1,
          scope: seal.scope, target, status: 'granted', actorId: 'local-human-reviewer', source: 'local',
          decidedAt: now, expiresAt: now + 300_000 };
        return { verification, approval };
      });
    },
    async publish(intent: LaunchIntent, permit: Guard) {
      await ledger.publish(intent, github, permit, (spec, seal, saved) => {
        const authorization = projects.registry.publication(spec, seal.diff);
        const verification = evidence(spec, seal, intent);
        check(saved.approval && equal(verification, saved.verification) && verification.verdict === 'passed',
          'verification_required');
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
