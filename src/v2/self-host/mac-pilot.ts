import { isDeepStrictEqual as equal } from 'node:util';
import { restrictedCodex } from '../codex/protocol-version.ts';
import { issue61OneShot } from '../quota-manager/contract.ts';
import { nativeLocalEvidence } from './issue61-local-admission.ts';
import { inspectIssue61Start } from './issue61-start.ts';
import { pinPilot } from './plan.ts';
import { isTimestamp } from '../authority.ts';
import { copyData } from '../project-registry/policy.ts';
import type { Position, Services } from '../scheduler/index.ts';
import { SelfHostController, type LocalPermit, type PilotConnection, type PilotOperation,
  type PilotScopeEvidence } from './controller.ts';
import { GlossaryGitHub, type GitHubPort, type GitHubScope } from './github-rest.ts';
import { openPilotServer } from './gui-server.ts';
import { glossaryBaseBranch, glossaryRepository } from './scope.ts';
import { inspectGlossary } from './worker-checkout.ts';
import { macGlossaryWorker, type MacWorkerPorts } from './worker-macos.ts';
import type { WorkerPlan } from './worker-host.ts';

type MacOptions = Readonly<{
  isolatedRoot: string;
  start: 'create' | Position;
  worker: WorkerPlan;
  authority: MacWorkerPorts;
  scope: GitHubScope;
  github: GitHubPort;
  services: Omit<Services, 'host' | 'external' | 'preflight' | 'recovery' | 'feed' | 'accounts'>;
  permit(operation: PilotOperation): LocalPermit | null;
  measureIncludedCapacity?: PilotConnection['measureIncludedCapacity'];
  nativeSpendDenial?: PilotConnection['nativeSpendDenial'];
}>;
function requireMac(ok: unknown): asserts ok { if (!ok) throw new Error('unverified_mac_pilot'); }

/** Explicit composition. Creating a GUI is not a launch, approval or login.
 * There are intentionally no real credentials, observer, plan or allowances
 * supplied by default. No installation, migrations or services are started. */
export function assembleMacPilot(options: MacOptions) {
  const {isolatedRoot, services, authority} = options;
  const worker = copyData(options.worker);
  const githubScope = copyData(options.scope);
  const {pilot, site} = worker;
  const {plan, policy, key} = pilot;
  requireMac(site.root === isolatedRoot + '/worker' && site.repository.repositoryId === plan.repositoryId
    && site.base === plan.spec.diff.base && githubScope.repositoryId === plan.repositoryId
    && githubScope.issueNumber === plan.issueNumber && githubScope.issueExternalId === plan.issueExternalId
    && githubScope.issueDigest === plan.issueDigest && githubScope.baseSha === site.base
    && authority.clock === services.clock);
  const github = new GlossaryGitHub(githubScope, options.github);
  let scope: PilotScopeEvidence | null = null;
  const authorize = (operation: PilotOperation) => {
    const p = options.permit(operation), now = services.clock.now();
    requireMac(p?.operation === operation && p.planKey === key && p.isolatedRoot === isolatedRoot
      && p.actorId === plan.actorId && p.repositoryId === plan.repositoryId
      && p.ownerEpoch === policy.repositories[0]?.ownerEpoch && p.noExtraSpend === true
      && p.exclusivityVerified === true && isTimestamp(now) && isTimestamp(p.expiresAt)
      && now < p.expiresAt && now < plan.spec.expiresAt);
    return p;
  };
  const refresh = async () => {
    const grant = authorize('observe');
    scope = null;
    const remote = await github.readIssue();
    requireMac(equal(remote, githubScope) && equal(authorize('observe'), grant)
      && equal(inspectGlossary(site, 'clean'), worker.clean));
    const now = services.clock.now();
    const validUntil = Math.min(now + 20_000, grant.expiresAt, plan.spec.expiresAt);
    requireMac(isTimestamp(validUntil) && now < validUntil);
    scope = {repository: glossaryRepository, repositoryId: remote.repositoryId, baseRef: glossaryBaseBranch,
      base: remote.baseSha, issueNumber: remote.issueNumber, issueExternalId: remote.issueExternalId,
      issueDigest: remote.issueDigest, worktree: worker.clean.worktree, observedAt: now, validUntil};
  };
  const start = copyData(options.start);
  if (start === 'create') authorize('initialize');
  const {accountManager, credential} = authority.codex;
  const profile = copyData(authority.codex.profile);
  // Do not grant general use of a diagnostic or pilot credential. The
  // Scheduler and the pre-DB check share this same closed-over exact pilot.
  const accounts: Services['accounts'] = restrictedCodex(profile.agent)
    ? { forDispatch(route, agent) {
      requireMac(equal(route, plan.spec.route) && equal(agent, profile.agent));
      credential.assertObserved(accountManager, profile, route, true);
      return accountManager.forIssue61(pilot, agent, credential);
    } } : accountManager;
  if (start === 'create' && policy.quota?.routes[0]?.capacityMode === issue61OneShot) {
    // Before constructing the Mac machine or opening ANY database. This
    // supplements, never substitutes for, the controller's later checks.
    requireMac(equal(pilot, pinPilot(plan, policy)) && !options.measureIncludedCapacity
      && typeof options.nativeSpendDenial === 'function');
    const local = inspectIssue61Start(isolatedRoot);
    requireMac(equal(local.site, site) && equal(local.clean, worker.clean)
      && equal(plan.spec.worktree, local.clean.worktree) && equal(plan.spec.diff, local.clean.diff));
    const runtime = copyData(services.runtime(copyData(plan.spec)));
    requireMac(runtime && runtime.agent.binaryIdentity === worker.binaryIdentity
      && profile.agent.binaryIdentity === worker.binaryIdentity);
    credential.assertObserved(accountManager, profile, plan.spec.route, true);
    const account = accounts.forDispatch(copyData(plan.spec.route), copyData(runtime.agent));
    nativeLocalEvidence(pilot, runtime, account, options.nativeSpendDenial(), services.clock.now());
    authorize('initialize');
  }
  const {host, external} = macGlossaryWorker(worker, authority);
  const controller = new SelfHostController({isolatedRoot, pinned: pilot, permit: p => options.permit(p),
    scopeEvidence: () => scope && copyData(scope),
    services: {...services, host, external, accounts, preflight: refresh},
    measureIncludedCapacity: options.measureIncludedCapacity ? () => options.measureIncludedCapacity!() : undefined,
    nativeSpendDenial: options.nativeSpendDenial ? () => options.nativeSpendDenial!() : undefined,
    nativeCurrentCreditsClear() {
      try { credential.assertObserved(accountManager, profile, plan.spec.route, true); return true; }
      catch { return false; }
    },
    candidateEvidence(record) {
      // Use the same independent retained witness source checked by the
      // Worker reconciler. Do not let a second authority reinterpret Git bytes.
      const proof = authority.evidence(copyData(record));
      return proof?.output.phase === 'candidate' && proof.pilotKey === key && proof.observer === worker.observer
        && proof.verdict === 'terminated' && proof.descendants === 'sealed_empty'
        && proof.launcher === 'irrevocably_fenced' && proof.effects === 'no_external_mutations'
        && equal(proof.record, record) && proof.output.baselineDigest === worker.clean.baselineDigest
        ? {record: proof.record, planKey: key, observer: proof.observer, witnessId: proof.witnessId,
          observedAt: proof.observedAt, candidate: proof.output} : null;
    },
  }, start);
  let serverOpened = false;
  return Object.freeze({
    controller,
    refresh,
    async openPreview(webRoot: string) {
      requireMac(!serverOpened);
      serverOpened = true;
      return openPilotServer(controller, {webRoot});
    },
    // Trusted offline caller only. GitHub port itself refuses missing
    // immutable source, fence or exact separately human-approved outbox job.
    github,
  });
}
