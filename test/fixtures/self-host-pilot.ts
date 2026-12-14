import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import { ProjectRegistry } from '../../src/v2/project-registry/index.ts';
import { SelfHostController, type PilotConnection, type PilotOperation } from '../../src/v2/self-host/controller.ts';
import { pinPilot } from '../../src/v2/self-host/plan.ts';
import { issue61OneShot } from '../../src/v2/quota-manager/contract.ts';
import type { NativeSpendDenial } from '../../src/v2/self-host/issue61-local-admission.ts';
import { glossaryBaseBranch, glossaryIssue61, glossaryRepository } from '../../src/v2/self-host/scope.ts';
import { inspectGlossary, type GlossaryCandidate } from '../../src/v2/self-host/worker-checkout.ts';
import { id } from './owned.ts';
import { syntheticSources } from './scheduler.ts';
import { workerSite } from './worker-site.ts';

export async function pilotFixture(t: TestContext, selectedLocalMode = false) {
  const outer = mkdtempSync(join(realpathSync(tmpdir()), 'glossary-controller-fixture-'));
  const isolatedRoot = join(outer, 'self-host-pilot');
  mkdirSync(isolatedRoot, {mode: 0o700});
  t.after(() => rmSync(outer, {recursive: true, force: true}));
  const work = workerSite(t, isolatedRoot, selectedLocalMode ? {
    repositoryId: glossaryIssue61.repositoryId, base: glossaryIssue61.base,
    source: fileURLToPath(new URL('../../', import.meta.url)),
  } : undefined);
  const clean = inspectGlossary(work.site, 'clean');
  const source = await syntheticSources({canary: true, slots: 1, providerSlots: 1});
  const { a, policy, services, controls } = source;
  const spec = {...a.plan, diff: clean.diff, worktree: clean.worktree, maxInputBytes: 8192};
  const issue = {...a.project.issues[0]!, base: work.site.base, worktree: clean.worktree,
    ...(selectedLocalMode ? { number: glossaryIssue61.issueNumber, externalId: glossaryIssue61.issueExternalId } : {})};
  const repositoryId = work.site.repository.repositoryId;
  const project = {...a.project, repository: work.site.repository, clone: clean.clone, issues: [issue]};
  const projects = new ProjectRegistry([{...a.profile, repositoryId}], {read: () => ({ ...a.observation,
    issueNumber: issue.number, issueExternalId: issue.externalId,
    clone: clean.clone, repository: work.site.repository, worktree: clean.worktree, diff: clean.diff })}, services.clock);
  projects.register(project);
  const pinned = pinPilot({version: 1, id: id(414), repository: glossaryRepository, baseBranch: glossaryBaseBranch,
    actorId: 'local-operator', repositoryId, issueNumber: issue.number, issueExternalId: issue.externalId,
    issueDigest: selectedLocalMode ? glossaryIssue61.issueDigest : 'sha256:' + 'c'.repeat(64),
    task: {...a.task, repairBudget: 0}, spec},
  {...policy, repositories: [{...policy.repositories[0]!, id: repositoryId}], quota: {
    pools: policy.quota!.pools.slice(0,2).map(p => ({...p, accountIds: [a.account.id]})),
    budgets: [{...policy.quota!.budgets[0]!, accountIds: [a.account.id]}],
    routes: [{...policy.quota!.routes[0]!, ...(selectedLocalMode ? { capacityMode: issue61OneShot } : {})}],
  }});
  const allowed = new Set<PilotOperation>(['initialize','enable','observe','execute','seal','stop']);
  let remaining: number | null = 1;
  let scopeFresh = true;
  let independentlyObserved: GlossaryCandidate | null = null;
  let archivedCandidate: GlossaryCandidate | null = null;
  const binaryIdentity = 'sha256:' + 'a'.repeat(64);
  const runtime = { ...a.runtime, agent: { ...a.runtime.agent, binaryIdentity },
    capabilities: a.runtime.capabilities.map(c => ({ ...c, binaryIdentity })) };
  const backend = spec.route.backend;
  assert.equal(backend.kind, 'remote');
  if (backend.kind !== 'remote') throw new Error('fake_setup');
  const denial: NativeSpendDenial = {
    kind: 'provider_enforced_native_paid_fallback_denied', route: 'codex_native_app_server',
    planKey: pinned.key, reportId: 'synthetic-independent-no-paid-fallback', protectedThroughPlanExpiry: true,
    accountId: a.account.id, subject: a.account.subject, billingScope: a.account.billingScope,
    profile: backend.profile, binaryIdentity, observedAt: 90, validUntil: 120,
  };
  let observation: NativeSpendDenial | null = denial;
  let creditsClear: boolean | null = true;
  let selectedAccount = services.accounts.forDispatch(spec.route, a.agent);
  let runtimeNow = runtime;
  const connection: PilotConnection = {isolatedRoot, pinned,
    services: {...services, projects,
      ...(selectedLocalMode && { runtime: () => runtimeNow, accounts: { forDispatch: () => selectedAccount } }),
      external: {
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
      actorId: pinned.plan.actorId, repositoryId, ownerEpoch: policy.repositories[0]!.ownerEpoch,
      expiresAt: 260, noExtraSpend: true, exclusivityVerified: true} : null; },
    scopeEvidence: () => !scopeFresh ? null : {repository: glossaryRepository, repositoryId,
      baseRef: glossaryBaseBranch, base: clean.diff.base, issueNumber: issue.number, issueExternalId: issue.externalId,
      issueDigest: pinned.plan.issueDigest, worktree: clean.worktree, observedAt: 90, validUntil: 150},
    ...(selectedLocalMode ? { nativeSpendDenial: () => observation, nativeCurrentCreditsClear: () => creditsClear === true } : {
      measureIncludedCapacity: async () => a.samples.map(observation => ({observation, remaining, source: 'official'})), }),
    candidateEvidence(record) {return !archivedCandidate ? null : {record, candidate: archivedCandidate,
      observer: 'fixture-independent', witnessId: 'synthetic-observation', observedAt: 100, planKey: pinned.key};},
  };
  const controller = new SelfHostController(connection, 'create');
  t.after(() => controller.close());
  return {controller, connection, controls, allowed, work, spec, source, path: join(isolatedRoot, 'scheduler.sqlite'),
    unknown() {remaining = null;}, changeScope() {scopeFresh = false;},
    selectedAccount: () => selectedAccount, updateAccount(patch: Partial<typeof selectedAccount>) { selectedAccount = { ...selectedAccount, ...patch }; },
    runtime: () => runtimeNow, updateRuntime(patch: Partial<typeof runtimeNow>) { runtimeNow = { ...runtimeNow, ...patch }; },
    denial,
    spend(value: NativeSpendDenial | null) { observation = value; },
    credits(value: boolean | null) { creditsClear = value; },
    candidate() { work.write(); independentlyObserved = inspectGlossary(work.site, 'candidate'); },
  };
}
