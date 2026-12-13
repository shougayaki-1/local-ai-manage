import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { sameLaunchIntent, type LaunchIntent } from '../../src/v2/launch-intent.ts';
import { parseId, type Checkpoint, type RunSpec, type Session } from '../../src/v2/model.ts';
import { SyntheticActions, type ProposalList } from '../../src/v2/runtime-status/actions.ts';
import {
  workbenchKinds, type ActionKind, type ActionOption, type ActionPort, type ActionReason, type Priority, type ReviewDiff,
} from '../../src/v2/runtime-status/actions-contract.ts';
import { check, routeView } from '../../src/v2/runtime-status/catalog.ts';
import { Scheduler, type Dispatch, type Services, type Ticket } from '../../src/v2/scheduler/index.ts';
import { sealed, workspace, type Row } from './control-projects.ts';
import { reviewDesk, type DemoFaults } from './control-review.ts';
import { audit, short, syntheticSources } from './scheduler.ts';

type Permit = () => void;
type Run = {
  job: Extract<Dispatch, { kind: 'committed' }>;
  spec: RunSpec;
  session: Session;
  origin: LaunchIntent;
  live: boolean;
  seal?: Checkpoint;
};
const localSetup = () => {};
type Reason = ActionReason | null;

// The only command-capable harness. No path, endpoint, auth configuration,
// repository or worker is accepted as input. The fault switches are test-only.
export async function controlScenario(clock = Date.now, faults: DemoFaults = {}, { workbench = false } = {}) {
  const slots = workbench ? 20 : 6;
  const source = await syntheticSources({ slots, providerSlots: slots, workbench }, clock, true);
  const { entries, a, b, c, controls, policy, accounts } = source;
  const projects = workspace(source);
  const recovery = new Map<string, NonNullable<Services['recovery']>>();
  const runs = new Map<Row, Run>();
  let edge = localSetup;
  const pending = entries[5]!;
  // Only this original Attempt lacks an automatic witness. An explicit
  // operator may request a fresh observation; they cannot supply its value.
  type Command = { kind: 'cancel' | 'reconcile'; intent: LaunchIntent; permit: Permit };
  let active: Command | undefined;
  function admit(kind: Command['kind'], intent: LaunchIntent) {
    if (kind === 'reconcile' && intent.attemptId !== pending.plan.attemptId) return;
    check(active && active.kind === kind && sameLaunchIntent(active.intent, intent), 'forbidden');
    active.permit();
  }
  async function command(operation: Command, action: () => Promise<unknown>) {
    check(!active, 'busy');
    operation.permit();
    active = operation;
    try { await action(); } finally { active = undefined; }
  }

  const fixture = await Scheduler.controlFixture(policy, {
    ...source.services, projects: projects.projects,
    runtime(spec) { edge(); return projects.runtime(spec); },
    host: { ...source.services.host, requestStop(identity) { edge(); source.services.host.requestStop(identity); } },
    recovery(binding) { edge(); return recovery.get(binding.spec.attemptId)?.(binding) ?? null; },
    external: { async verify(record) {
      if (record.intent.attemptId !== pending.plan.attemptId) return source.services.external.verify(record);
      if (!active) return 'unknown';
      admit('reconcile', record.intent);
      const proof = await source.services.external.verify(record);
      admit('reconcile', record.intent);
      return proof;
    } },
    feed: { async seal(channel, key) {
      const row = entries.find(e => e.plan.attemptId === channel.intent.attemptId);
      check(row);
      const { seal } = sealed(row, projects.index(row));
      check(key === seal.id);
      return { ...channel, checkpoint: seal };
    } },
  }, projects.catalog(), admit);
  const { scheduler, display, ledger } = fixture;
  const desk = reviewDesk(ledger, source, projects, faults);
  const scope = { projects: entries.map(e => e.project.id), accounts: entries.map(e => e.account.id) };
  let closed = false;
  function note() {
    const at = clock();
    return { ...audit, eventAt: at, observedAt: at };
  }

  async function close() {
    if (closed) return;
    closed = true;
    try {
      for (const run of runs.values()) if (run.live) source.finish(run.spec);
      await Promise.allSettled([...runs.values()].map(run => run.job.done));
    } finally { fixture.close(); }
  }

  async function start(entry: Row, ticket: Ticket, permit: Permit, prior?: Run) {
    const { spec } = ticket;
    const session: Session = prior && spec.intent.kind === 'native_resume'
      ? { ...prior.session, revision: prior.session.revision + 1, status: 'active' }
      : { id: parseId(randomUUID()), revision: 1, taskId: spec.scope.taskId, createdBy: spec.attemptId,
        nativeId: 'private-session-' + randomUUID(), namespace: spec.sessionNamespace,
        route: spec.route, worktree: spec.worktree, status: 'active' };
    const header = { version: 1 as const, occurredAt: clock(), attemptId: spec.attemptId };
    controls.progress = [
      { ...header, sequence: 1, kind: 'session', session },
      { ...header, sequence: 2, kind: 'progress', messageRef: 'not-for-display' },
    ];
    edge = permit;
    try {
      permit();
      const job = await scheduler.dispatch(ticket, note());
      if (job.kind === 'hold') throw new Error(job.reason);
      const launched = await Promise.race([source.waitForLaunch(spec.attemptId).promise, job.done]);
      if (launched) throw new Error(launched.kind === 'hold' ? launched.reason : 'reconciling');
      const origin = prior && spec.intent.kind === 'native_resume' ? prior.origin : job.intent;
      const run: Run = { spec, session, origin, job, live: true };
      runs.set(entry, run);
      // A successful acknowledgement does not yet prove a committed session.
      for (let i = 0; i < 200; ++i) {
        const attempt = display.read(scope).tasks.find(t => t.id === entry.task.id)?.attempt;
        if (attempt?.id === spec.attemptId && attempt.session?.id === session.id
          && attempt.session.progressEvents === 1) return run;
        await setImmediate();
      }
      throw new Error('reconciling');
    } finally {
      recovery.delete(spec.attemptId);
      edge = localSetup;
    }
  }

  async function stageReview(entry: Row) {
    const run = await start(entry, projects.seed(entry), localSetup);
    const { seal, body } = sealed(entry, projects.index(entry));
    source.finish(run.spec, { kind: 'candidate', checkpointId: seal.id });
    run.live = false;
    const settled = await run.job.done;
    if (settled.kind === 'hold') check((await scheduler.recover(run.job.intent, note())).kind === 'settled');
    projects.checkout(entry, seal);
    await ledger.retainArtifact(run.job.intent, seal, body);
    run.seal = seal;
    return run;
  }

  async function refresh(entry: Row, cursor: string, permit: Permit) {
    const binding = projects.binding(entry);
    const info = display.read(scope).accounts.find(account => account.id === binding.account.id);
    if (info?.freshness !== 'current') {
      permit();
      await accounts.refresh(binding.plan.route, binding.agent);
      ledger.catalog(cursor, projects.catalog(), permit);
    }
  }

  async function resume(entry: Row, prior: Run, handoff: boolean, cursor: string, permit: Permit) {
    await refresh(entry, cursor, permit);
    permit();
    const previous = prior.job.intent;
    const next: RunSpec = { ...prior.spec, attemptId: parseId(randomUUID()), reservationId: parseId(randomUUID()),
      fence: randomUUID() };
    const observedAt = clock();
    const proof = { observedAt, validUntil: observedAt + 20_000, evidenceRef: 'local-explicit-recovery',
      currentPolicyRevision: next.scope.policyRevision };
    const actorId = 'synthetic-owner';
    if (handoff) {
      const checkpoint = prior.seal;
      check(checkpoint, 'evidence_required');
      const verification = desk.repair(previous, prior.spec, checkpoint);
      recovery.set(next.attemptId, binding => ({ ...proof, binding, checkpoint, handoffActorId: actorId,
        reason: { kind: 'repair', verification } }));
      await start(entry, { previous, priority: 1, spec: { ...next, stage: 'repair', diff: checkpoint.diff,
        intent: { kind: 'handoff', checkpointId: checkpoint.id } },
        input: { kind: 'handoff', checkpoint, prompt: 'repair from reviewed seal' } }, permit, prior);
    } else {
      const session = prior.session;
      recovery.set(next.attemptId, binding => ({ ...proof, binding, session: { ...session, status: 'resumable' },
        reason: { kind: 'human_recovery', actorId } }));
      await start(entry, { previous, sessionOrigin: prior.origin, priority: 1,
        spec: { ...next, intent: { kind: 'native_resume', sessionId: session.id } },
        input: { kind: 'native_resume', nativeId: session.nativeId, prompt: 'continue' } }, permit, prior);
    }
  }

  async function cancel(run: Run, permit: Permit) {
    const { intent } = run.job;
    await command({ kind: 'cancel', intent, permit }, async () => {
      edge = permit;
      try { await scheduler.cancel(intent, note()); }
      finally { edge = localSetup; }
    });
    source.acknowledgeStop(run.spec);
    run.live = false;
    const settled = await run.job.done;
    if (settled.kind === 'hold') check((await scheduler.recover(run.job.intent, note())).kind === 'settled', 'reconciling');
  }

  const propose: ProposalList = (add, frame) => {
    for (const project of frame.projects) {
      const entry = entries.find(item => item.project.id === project.id);
      const task = frame.tasks.find(item => item.projectId === project.id);
      if (!entry || !task) continue;
      const run = runs.get(entry);
      const { attempt } = task;
      const { cursor } = frame;
      const paused: Reason = project.status === 'disabled' ? 'disabled'
        : project.status !== 'enabled' || frame.paused ? 'dispatch_paused' : null;
      function offer(kind: ActionKind, reason: Reason, execute: (permit: Permit) => Promise<void>,
        route: ActionOption['route'] = null, diff: ReviewDiff | null = null, priority?: Priority) {
        const projectOnly = ['pause', 'resume', 'enable', 'disable', 'select_project_route'].includes(kind);
        add({ kind, reason, ...(priority !== undefined && { priority }), projectId: project.id, issueId: projectOnly ? null : task!.issueId,
          taskId: projectOnly || kind === 'select_issue_route' ? null : task!.id,
          attemptId: projectOnly || kind === 'select_issue_route' ? null : attempt?.id ?? null, route, diff },
        async permit => {
          permit();
          check(display.read(scope).cursor === cursor, 'stale');
          await execute(permit);
        });
      }
      const toggle = project.status === 'enabled' ? 'pause' : project.status === 'paused' ? 'resume' : 'enable';
      const occupied: Reason = project.gate === 'idle' ? null : project.gate === 'reconciling' ? 'reconciling' : 'occupied';
      offer(toggle, toggle === 'pause' ? null : occupied, async permit => {
        await fixture.control(entry.repo, toggle, note(), permit);
      });
      if (project.status !== 'disabled') offer('disable', null, async permit => {
        await fixture.control(entry.repo, 'disable', note(), permit);
      });
      if (!attempt) {
        const ticket = projects.seed(entry);
        const issue = project.issues.find(i => i.id === task.issueId);
        const current = projects.choice(entry);
        const routeMatches = ticket.spec.scope.policyRevision === project.policyRevision
          && issue?.plan?.priority === ticket.priority && issue.plan.routeSource === (current.issue ? 'issue' : 'project')
          && JSON.stringify(issue.route) === JSON.stringify(routeView(ticket.spec.route));
        if (routeMatches) {
          const save = (change: Parameters<typeof projects.prepare>[1], permit: Permit) => {
            const next = projects.prepare(entry, change);
            ledger.catalog(cursor, next.catalog, permit);
            next.install();
          };
          for (const selected of [1, 2, 3] as const) {
            offer('set_priority', current.priority === selected ? 'already_selected' : null, async permit =>
              save({ layer: 'priority', selected }, permit), null, null, selected);
          }
          if (projects.configurable(entry)) for (const layer of ['project', 'issue'] as const) {
            for (const selected of [6, 7] as const) {
              const route = routeView(entries[selected]!.plan.route);
              const requested = layer === 'issue' && selected === current.project ? null : selected;
              offer(layer === 'project' ? 'select_project_route' : 'select_issue_route',
                current[layer] === requested ? 'already_selected' : null, async permit => save({ layer, selected }, permit), route);
            }
          }
        }
        offer('queue', !routeMatches ? 'stale' : paused ?? (task.waitReason as Reason), async permit => {
          await refresh(entry, cursor, permit);
          await start(entry, ticket, permit);
        });
        continue;
      }
      if (!run || run.job.intent.attemptId !== attempt.id) continue;
      if (run.live) {
        offer('cancel', attempt.status === 'running' ? null : 'reconciling', permit => cancel(run, permit));
        continue;
      }
      if (!attempt.gateConfirmed || task.recovery === 'reconciling') {
        // Other rows may pass through the same status during automatic
        // settlement. Only this known missing witness needs an operator.
        if (attempt.id !== pending.plan.attemptId || attempt.status !== 'reconcile_required') continue;
        const { intent } = run.job;
        offer('reconcile', null, permit => command({ kind: 'reconcile', intent, permit }, async () => {
          check((await scheduler.recover(intent, note())).kind === 'settled', 'reconciling');
        }));
        continue;
      }
      if (attempt.status === 'interrupted') {
        const blocked = frame.quota.some(q => attempt.route.poolIds.includes(q.id) && q.status === 'limited');
        offer('native_resume', attempt.stage === 'repair' ? 'unsupported' : paused ?? (blocked ? 'quota_wait' : null),
          permit => resume(entry, run, false, cursor, permit));
        continue;
      }
      const review = frame.reviews.find(item => item.taskId === task.id);
      const intent = run.job.intent;
      const diff = run.seal && ledger.artifact(intent);
      if (!review?.diff || !diff || review.checkpointId !== diff.checkpointId) continue;
      const unlocked: Reason = review.draftPrId ? 'already_complete' : paused;
      const complete: Reason = unlocked ?? (review.disposition ? 'decision_pending' : null);
      const verified: Reason = review.verification === 'passed' ? complete : 'verification_required';
      const reviewed: Reason = verified ?? (review.independent?.verdict === 'accepted'
        && review.independent.validUntil > frame.observedAt ? null : 'review_required');
      const approved: Reason = reviewed ?? (review.approval === 'granted' ? null
        : review.approval === 'stale' ? 'approval_expired' : 'approval_required');
      offer('verify', review.verification === 'unmeasured' ? complete : 'already_complete',
        permit => desk.verify(cursor, intent, permit), null, diff);
      const needsDecision = review.approval === 'pending' || review.approval === 'stale';
      offer('approve', reviewed ?? (needsDecision ? null : 'already_complete'),
        permit => desk.approve(cursor, intent, permit), null, diff);
      offer('publish', approved, permit => desk.publish(intent, permit), null, diff);
      if (!review.draftPrId && task.status !== 'publishing' && review.approval !== 'granted'
        && review.independent && (review.verification === 'passed' || review.verification === 'failed')) {
        const kindList = review.disposition === 'held' ? ['release_review'] as const
          : review.disposition === 'changes_requested' ? ['withdraw_changes'] as const
          : ['request_changes', 'hold_review'] as const;
        const why: Reason = unlocked ?? (review.independent.validUntil <= frame.observedAt ? 'review_required' : null);
        for (const kind of kindList) offer(kind, why, permit => desk.decide(cursor, intent, permit, kind), null, diff);
      }
      if (review.verification === 'failed') offer('handoff',
        review.disposition === 'changes_requested' ? unlocked : complete,
        permit => resume(entry, run, true, cursor, permit), null, diff);
    }
  };

  try {
    for (const observation of [...a.samples, ...c.samples]) {
      scheduler.observe({ observation, remaining: observation.poolId === short ? 1 : workbench ? 32 : 16, source: 'official' });
    }
    for (const entry of entries) if (projects.index(entry) !== 6) await scheduler.control(entry.repo, 'resume', note());
    await scheduler.setPaused(false, note());
    await start(a, projects.seed(a), localSetup);
    const wait = await scheduler.dispatch(projects.seed(b), note());
    check(wait.kind === 'hold' && wait.reason === 'capacity');
    await stageReview(c);
    await start(entries[3]!, projects.seed(entries[3]!), localSetup);
    const unresolved = await start(pending, projects.seed(pending), localSetup);
    source.finish(unresolved.spec);
    unresolved.live = false;
    check((await unresolved.job.done).kind === 'hold');
    const failed = await stageReview(entries[7]!);
    await desk.verify(display.read(scope).cursor, failed.job.intent, localSetup);
    if (workbench) {
      // A second candidate with completed checks but no human decision.
      const ready = await stageReview(entries[18]!);
      await desk.verify(display.read(scope).cursor, ready.job.intent, localSetup);
    }
    const actions: ActionPort = new SyntheticActions(display, propose);
    return { display, scope, capabilities: workbenchKinds, actions, close,
      metrics: () => ({ ...desk.counters, spawns: controls.spawn, activations: controls.activate, stops: controls.stopped }) };
  } catch (error) { await close(); throw error; }
}
