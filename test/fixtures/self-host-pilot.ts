import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { ProjectRegistry } from '../../src/v2/project-registry/index.ts';
import { SelfHostController, type PilotConnection, type PilotOperation } from '../../src/v2/self-host/controller.ts';
import { pinPilot } from '../../src/v2/self-host/plan.ts';
import { glossaryBaseBranch, glossaryRepository } from '../../src/v2/self-host/scope.ts';
import { inspectGlossary, type GlossaryCandidate } from '../../src/v2/self-host/worker-checkout.ts';
import { id } from './owned.ts';
import { syntheticSources } from './scheduler.ts';
import { workerSite } from './worker-site.ts';

export async function pilotFixture(t: TestContext) {
  const outer = mkdtempSync(join(realpathSync(tmpdir()), 'glossary-controller-fixture-'));
  const isolatedRoot = join(outer, 'self-host-pilot');
  mkdirSync(isolatedRoot, {mode: 0o700});
  t.after(() => rmSync(outer, {recursive: true, force: true}));
  const work = workerSite(t, isolatedRoot);
  const clean = inspectGlossary(work.site, 'clean');
  const source = await syntheticSources({canary: true, slots: 1, providerSlots: 1});
  const { a, policy, services, controls } = source;
  const spec = {...a.plan, diff: clean.diff, worktree: clean.worktree, maxInputBytes: 8192};
  const issue = {...a.project.issues[0]!, base: work.site.base, worktree: clean.worktree};
  const project = {...a.project, repository: work.site.repository, clone: clean.clone, issues: [issue]};
  const projects = new ProjectRegistry([a.profile], {read: () => ({ ...a.observation,
    clone: clean.clone, repository: work.site.repository, worktree: clean.worktree, diff: clean.diff })}, services.clock);
  projects.register(project);
  const pinned = pinPilot({version: 1, id: id(414), repository: glossaryRepository, baseBranch: glossaryBaseBranch,
    actorId: 'local-operator', repositoryId: a.repo, issueNumber: issue.number, issueExternalId: issue.externalId,
    issueDigest: 'sha256:' + 'c'.repeat(64), task: {...a.task, repairBudget: 0}, spec},
  {...policy, repositories: [policy.repositories[0]!], quota: {
    pools: policy.quota!.pools.slice(0,2).map(p => ({...p, accountIds: [a.account.id]})),
    budgets: [{...policy.quota!.budgets[0]!, accountIds: [a.account.id]}], routes: [policy.quota!.routes[0]!],
  }});
  const allowed = new Set<PilotOperation>(['initialize','enable','observe','execute','seal','stop']);
  let remaining: number | null = 1;
  let scopeFresh = true;
  let independentlyObserved: GlossaryCandidate | null = null;
  let archivedCandidate: GlossaryCandidate | null = null;
  const connection: PilotConnection = {isolatedRoot, pinned,
    services: {...services, projects, external: {
      verify(record) {
        if (record.decision?.kind === 'spent' && controls.proof) {
          try {
            assert.deepEqual(inspectGlossary(work.site, 'candidate'), independentlyObserved);
            archivedCandidate = independentlyObserved;
          } catch { /* Interrupted with no candidate. */ }
        }
        return services.external.verify(record);
      },
    }, host: {...services.host, requiresBoundContext: true, spawn(key, requested, intent, input, context) {
      assert.equal(context?.execution.launchClaimed, true);
      assert.deepEqual(context?.execution.launchIntent, intent);
      context?.assertCurrent();
      return services.host.spawn(key, requested, intent, input);
    }}},
    permit(operation) { return allowed.has(operation) ? {operation, isolatedRoot, planKey: pinned.key,
      actorId: pinned.plan.actorId, repositoryId: a.repo, ownerEpoch: policy.repositories[0]!.ownerEpoch,
      expiresAt: 260, noExtraSpend: true, exclusivityVerified: true} : null; },
    scopeEvidence: () => !scopeFresh ? null : {repository: glossaryRepository, repositoryId: a.repo,
      baseRef: glossaryBaseBranch, base: clean.diff.base, issueNumber: issue.number, issueExternalId: issue.externalId,
      issueDigest: pinned.plan.issueDigest, worktree: clean.worktree, observedAt: 90, validUntil: 150},
    measureIncludedCapacity: async () => a.samples.map(observation => ({observation, remaining, source: 'official'})),
    candidateEvidence(record) {return !archivedCandidate ? null : {record, candidate: archivedCandidate,
      observer: 'fixture-independent', witnessId: 'synthetic-observation', observedAt: 100, planKey: pinned.key};},
  };
  const controller = new SelfHostController(connection, 'create');
  t.after(() => controller.close());
  return {controller, connection, controls, allowed, work, spec, source, path: join(isolatedRoot, 'scheduler.sqlite'),
    unknown() {remaining = null;}, changeScope() {scopeFresh = false;},
    candidate() { work.write(); independentlyObserved = inspectGlossary(work.site, 'candidate'); },
  };
}
