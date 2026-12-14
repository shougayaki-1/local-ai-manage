import { isAbsolute, join, sep } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { isTimestamp } from '../authority.ts';
import { codexAppServerArguments, type CodexHost, type Invocation } from '../codex/adapter.ts';
import type { Pipes } from '../codex/stdio.ts';
import { matchesExecution, validLaunchIntent, type LaunchIntent } from '../launch-intent.ts';
import type { Execution } from '../lifecycle.ts';
import { parseId, type Id, type RunSpec } from '../model.ts';
import type { AgentRun, Clock, StartInput } from '../ports.ts';
import { copyData } from '../project-registry/policy.ts';
import type { ProcessHost, ProcessKey, Reconciler, RecordState, WorkerHandle } from '../supervisor/ports.ts';
import { verifyBinary, verifyHome } from './codex-files.ts';
import { pilotLabel, pinPilot, type PinnedPilot } from './plan.ts';
import { inspectGlossary, type GlossaryCandidate, type GlossaryClean, type GlossarySite } from './worker-checkout.ts';

export type WorkerPlan = Readonly<{
  pilot: PinnedPilot; site: GlossarySite; clean: GlossaryClean;
  binary: string; binaryIdentity: string; workerId: Id<'worker'>; observer: string;
}>;

// Supplied only by the local operator's independent, revocable confinement
// authority, never the Worker, browser, repository, or Codex response.
export type WorkerBinding = Readonly<{
  pilotKey: string; intent: LaunchIntent; key: ProcessKey; site: GlossarySite;
  baselineDigest: string; binary: string; invocation: Invocation;
}>;
type Attestation = Readonly<{ observer: string; witnessId: string; observedAt: number; validUntil: number }>;
export type WorkerIsolation = Attestation & Readonly<{
  binding: WorkerBinding; permission: 'single_approved_glossary'; filesystem: 'dedicated_and_fenced';
  network: 'official_only'; billing: 'included_only'; descendants: 'contained'; publication: 'disabled';
}>;

// A private, independent observer must establish whole-domain quiescence
// (including reparented processes), the launch fence and all effects. Neither
// the child's report nor a single ps sample is such an observation.
export type WorkerProof = Attestation & Readonly<{
  pilotKey: string; record: RecordState; descendants: 'sealed_empty';
  launcher: 'irrevocably_fenced'; effects: 'no_external_mutations';
  verdict: 'terminated' | 'never_started'; output: GlossaryClean | GlossaryCandidate;
}>;

export type WorkerAuthority = Readonly<{
  clock: Clock;
  permit(binding: WorkerBinding): WorkerIsolation | null;
  evidence(record: RecordState): WorkerProof | null;
}>;
export type WorkerPorts = WorkerAuthority & Readonly<{
  invocation(spec: RunSpec, owner: LaunchIntent): Invocation;
  run(connect: CodexHost['connect'], spec: RunSpec, owner: LaunchIntent,
    input: StartInput, execution: Execution, assertCurrent: () => void, beforeTurn: () => void): Promise<AgentRun>;
}>;

// Narrow synthetic machine seam. No real launch primitive is exported.
export type Parked = Pick<WorkerHandle, 'identity' | 'exited' | 'abandon'> & {
  ready: Promise<void>;
  open(): Pipes;
};
export type WorkerMachine = Pick<ProcessHost, 'boot' | 'inspect' | 'requestStop'> & {
  park(key: ProcessKey, application: { binary: string; cwd: string; home: string }): Parked;
};

function requireBinding(ok: unknown): asserts ok {
  if (!ok) throw new Error('worker_binding_unavailable');
}

function checkedPlan(value: WorkerPlan): WorkerPlan {
  const p = structuredClone(value);
  const { pilot, clean, site, binary, binaryIdentity, workerId, observer } = p;
  const { plan } = pilot;
  requireBinding(equal(pilot, pinPilot(plan, pilot.policy))
    && clean.phase === 'clean' && clean.repositoryId === plan.repositoryId
    && site.repository.repositoryId === plan.repositoryId && site.repository.fullName === plan.repository
    && clean.diff.base === site.base && equal(plan.spec.diff, clean.diff)
    && equal(plan.spec.worktree, clean.worktree)
    && parseId(workerId) && typeof observer === 'string' && pilotLabel.test(observer)
    && ![workerId, plan.actorId, plan.spec.route.agentId].includes(observer)
    && isAbsolute(binary) && !binary.startsWith(site.root + sep) && /^sha256:[0-9a-f]{64}$/.test(binaryIdentity));
  return p;
}

function checkIntent({ pilot: { plan, policy }, workerId }: WorkerPlan, intent: LaunchIntent) {
  const { spec } = plan;
  requireBinding(validLaunchIntent(intent) && intent.repositoryId === plan.repositoryId
    && intent.taskId === spec.scope.taskId && intent.attemptId === spec.attemptId && intent.workerId === workerId
    && intent.reservationId === spec.reservationId && intent.ownerEpoch === policy.repositories[0]!.ownerEpoch
    && intent.fence === spec.fence && equal(intent.worktree, spec.worktree));
}

function fresh(witness: Attestation, plan: WorkerPlan, now: number) {
  const { observer, witnessId, observedAt, validUntil } = witness;
  requireBinding(observer === plan.observer && typeof witnessId === 'string' && pilotLabel.test(witnessId)
    && isTimestamp(observedAt) && isTimestamp(validUntil) && isTimestamp(now)
    && observedAt <= now && now < validUntil && validUntil - observedAt <= 30_000);
}

function reconciler(plan: WorkerPlan, ports: WorkerAuthority): Reconciler {
  return {
    async verify(value) {
      try {
        const record = copyData(value);
        const { decision, intent } = record;
        checkIntent(plan, intent);
        if (record.terminal || !decision) return 'unknown';
        if (decision.kind === 'spent') {
          const { key, process, death } = decision;
          // Lost identity or wait status is a manual hold in this first run.
          if (!process || !death || !Number.isSafeInteger(process.pid) || process.pid < 2
            || !equal(process, { ...key, pid: process.pid, group: process.pid })
            || !key.boot || !key.supervisor || !key.nonce
            || !(death.signal === null && Number.isInteger(death.code) && death.code! >= 0 && death.code! <= 255
              || death.code === null && typeof death.signal === 'string' && /^SIG[A-Z0-9]+$/.test(death.signal))) return 'unknown';
        } else if (!equal(decision, { kind: 'revoked' })) return 'unknown';
        const read = () => structuredClone(ports.evidence(structuredClone(record)));
        const proof = read();
        requireBinding(proof && proof.pilotKey === plan.pilot.key && equal(proof.record, record)
          && proof.descendants === 'sealed_empty' && proof.launcher === 'irrevocably_fenced'
          && proof.effects === 'no_external_mutations'
          && proof.verdict === (decision.kind === 'spent' ? 'terminated' : 'never_started'));
        const initial = ports.clock.now();
        fresh(proof, plan, initial);
        if (proof.output.phase === 'candidate') {
          requireBinding(decision.kind === 'spent' && decision.death?.code === 0
            && equal(proof.output, inspectGlossary(plan.site, 'candidate'))
            && proof.output.baselineDigest === plan.clean.baselineDigest
            && equal(proof.output.clone, plan.clean.clone) && equal(proof.output.worktree, plan.clean.worktree));
        } else requireBinding(equal(proof.output, plan.clean) && equal(plan.clean, inspectGlossary(plan.site, 'clean')));
        requireBinding(equal(proof, read()));
        const final = ports.clock.now();
        requireBinding(final >= initial);
        fresh(proof, plan, final);
        return decision.kind === 'spent' ? 'terminated_and_reconciled' : 'no_effects';
      } catch { return 'unknown'; }
    },
  };
}

export function glossaryReconciler(value: WorkerPlan, ports: WorkerAuthority): Reconciler {
  return reconciler(checkedPlan(value), ports);
}

/** Only the Controller installs this adapter on Scheduler.Services. The
 * outer Scheduler and Supervisor remain sole owners of durable admission,
 * spent/identity receipts and terminal settlement. No resume, exec or retry. */
export function bindGlossaryWorker(value: WorkerPlan, ports: WorkerPorts, machine: WorkerMachine) {
  const plan = checkedPlan(value);
  let spent = false;
  const host: ProcessHost = {
    boot: machine.boot, requiresBoundContext: true,
    inspect: (key, identity) => machine.inspect(key, identity),
    requestStop: identity => machine.requestStop(identity),
    spawn(requestKey, requested, requestIntent, requestInput, context) {
      requireBinding(!spent && context && typeof context.assertCurrent === 'function');
      spent = true; // Even a pre-activation failure cannot recreate this launch.
      const key = copyData(requestKey), spec = copyData(requested), intent = copyData(requestIntent);
      const input = copyData(requestInput), execution = structuredClone(context.execution);
      const { pilot, site, clean, binary, binaryIdentity } = plan;
      checkIntent(plan, intent);
      requireBinding(key.boot === host.boot && !!key.boot && !!key.nonce && !!key.supervisor
        && equal(spec, pilot.plan.spec) && equal(input, pilot.ticket.input)
        && matchesExecution(intent, execution) && equal(execution.launchIntent, intent)
        && execution.launchClaimed === true && execution.attempt.status === 'launching'
        && execution.reservation.status === 'launching' && execution.task.status === 'reserved'
        && execution.attempt.number === 1 && execution.task.attemptCount === 1
        && execution.task.generation === pilot.plan.task.generation
        && execution.task.projectId === spec.scope.projectId && execution.task.issueId === spec.scope.issueId
        && execution.task.policyRevision === spec.scope.policyRevision
        && execution.task.sessionId === null && execution.task.checkpointId === null
        && execution.attempt.sessionId === null && execution.attempt.completion === null
        && execution.attempt.effectiveRoute === null && execution.attempt.lastSequence === 0
        && !execution.evidenceConflict && !execution.exitEvidence && !execution.exitReports?.length
        && !execution.launchReports?.length && equal(execution.attempt.spec, spec)
        && equal(execution.reservation.route, spec.route));
      const owner = intent;
      const expected = () => copyData(ports.invocation(structuredClone(spec), structuredClone(owner)));
      const invocation = expected();
      const home = invocation.env.CODEX_HOME;
      const { backend } = spec.route;
      requireBinding(backend.kind === 'remote' && backend.spend === 'included_only'
        && home === join(site.root, 'profiles', backend.profile.profileId, String(backend.profile.generation))
        && ![site.clone, site.tree].includes(join(site.root, 'profiles'))
        && invocation.binaryIdentity === binaryIdentity && invocation.purpose === 'execute'
        && invocation.isolation.includedOnly === true && invocation.cwd === site.tree
        && equal(invocation.env, { CODEX_HOME: home }) && equal(invocation.argv, codexAppServerArguments())
        && equal(invocation.owner, owner) && equal(invocation.spec, spec) && equal(invocation.route, spec.route));
      const binding: WorkerBinding = { pilotKey: pilot.key, intent, key, site, baselineDigest: clean.baselineDigest, binary, invocation };
      let lease: WorkerIsolation | undefined, prior = 0;
      const assertCurrent = () => {
        requireBinding(context.assertCurrent() === undefined);
        const current = copyData(ports.permit(structuredClone(binding)));
        requireBinding(current && current.permission === 'single_approved_glossary' && equal(current.binding, binding)
          && current.filesystem === 'dedicated_and_fenced' && current.network === 'official_only'
          && current.billing === 'included_only' && current.descendants === 'contained' && current.publication === 'disabled'
          && (!lease || equal(lease, current)) && equal(expected(), invocation));
        const now = ports.clock.now();
        fresh(current, plan, now);
        requireBinding(now >= prior && now < spec.expiresAt && now < execution.reservation.expiresAt);
        prior = now;
        lease = current;
      };
      const assertClean = () => {
        assertCurrent();
        verifyHome(home);
        verifyBinary(binary, binaryIdentity);
        requireBinding(equal(inspectGlossary(site, 'clean'), clean));
        assertCurrent();
      };
      assertClean();
      const parked = machine.park(structuredClone(key), { binary, cwd: site.tree, home });
      const identity = structuredClone(parked.identity);
      let activated = false, abandoned = false, connected = false;
      let activate!: () => void;
      let abandon!: (error: Error) => void;
      const start = new Promise<void>((resolve, reject) => { activate = resolve; abandon = reject; });
      const acknowledged = Promise.all([parked.ready, start]).then(async () => {
        requireBinding(activated && !abandoned);
        const connect: CodexHost['connect'] = async request => {
          requireBinding(!connected && !abandoned && equal(copyData(request), invocation));
          connected = true;
          assertClean();
          return { ...parked.open(), actual: structuredClone(invocation) };
        };
        const run = await ports.run(connect, structuredClone(spec), structuredClone(owner),
          structuredClone(input), structuredClone(execution), assertCurrent, assertClean);
        requireBinding(connected && !abandoned);
        return { effectiveRoute: structuredClone(spec.route), run };
      }).catch(() => {
        if (!abandoned) {
          abandoned = true;
          try { parked.abandon(); } catch { /* No retry or inferred termination. */ }
        }
        throw new Error('worker_unconfirmed');
      });
      return {
        identity, exited: parked.exited, acknowledged,
        activate() {
          requireBinding(!activated && !abandoned);
          assertCurrent();
          activated = true;
          activate();
        },
        abandon() {
          if (activated || abandoned) return;
          abandoned = true;
          abandon(new Error('worker_abandoned'));
          parked.abandon();
        },
      };
    },
  };
  return { host: Object.freeze(host), external: reconciler(plan, ports) };
}
