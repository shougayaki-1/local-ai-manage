import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import type { LaunchIntent } from '../../src/v2/launch-intent.ts';
import { parseId } from '../../src/v2/model.ts';
import { canaryBrief } from '../../src/v2/review-narrative/index.ts';
import { SyntheticActions, type ProposalList } from '../../src/v2/runtime-status/actions.ts';
import {
  canaryKinds, reviewDecisions, type ActionKind, type ActionOption, type ActionReason, type Priority, type ReviewDiff,
} from '../../src/v2/runtime-status/actions-contract.ts';
import { check, routeView } from '../../src/v2/runtime-status/catalog.ts';
import { Scheduler } from '../../src/v2/scheduler/index.ts';
import { canaryProjects, type CanaryWork, type ImportFaults } from './canary-projects.ts';
import { isolatedWorkers, type WorkerFaults } from './canary-worker.ts';
import { reviewDesk, type DemoFaults } from './control-review.ts';
import { audit, short, syntheticSources } from './scheduler.ts';

type Guard = () => void;
type Faults = ImportFaults & WorkerFaults & DemoFaults & { revokeBeforeStart?: boolean };
const capabilities = [...canaryKinds, 'set_priority', 'verify', 'approve', 'publish', 'reconcile', ...reviewDecisions] as const;

// Disposable, loopback-only. No credential, path, login, URI, model, text,
// Worker, publisher or remote provider can be injected by the preview user.
export async function canaryScenario(clock = Date.now, faults: Faults = { loseDraftResponse: true }) {
  const source = await syntheticSources({ canary: true }, clock, true);
  const projects = canaryProjects(source, faults);
  const { manifests } = projects;
  const scope = { projects: manifests.map(m => m.slot.id), accounts: manifests.map(m => m.slot.account) };
  const intents = new Map<string, LaunchIntent>();
  const held = new Set<string>();
  let guard: Guard | undefined;
  const authorized = () => { check(guard, 'forbidden'); guard(); };
  const processes = isolatedWorkers(source, projects.resolve, () => fixture.ledger, faults, authorized);
  let recovery: { intent: LaunchIntent; permit: Guard } | undefined;
  const fixture = await Scheduler.controlFixture(source.policy, {
    ...source.services, host: processes.host, projects: projects.projects,
    external: { async verify(record) {
      const command = recovery;
      if (command) {
        check(equal(command.intent, record.intent), 'forbidden');
        command.permit();
      }
      const proof = await processes.external.verify(record);
      command?.permit();
      return proof;
    } },
    runtime(spec) { authorized(); return projects.find(spec).runtime; },
    feed: { async seal(channel, key) {
      const work = manifests.flatMap(m => m.items).find(w => w.spec.attemptId === channel.intent.attemptId);
      check(work && key === work.seal.id && channel.intent.repositoryId === work.slot.repositoryId
        && channel.intent.taskId === work.row.task.id, 'evidence_required');
      return { ...channel, checkpoint: processes.material(work, channel.intent).seal };
    } },
  }, [], (kind, intent) => {
    // There is no stop or launch API on the Agent. Automatic settlement can
    // record a witnessed exit even after the requesting browser disconnects.
    if (recovery) { check(equal(recovery.intent, intent), 'forbidden'); recovery.permit(); }
    check(kind === 'reconcile' && manifests.some(m => m.slot.repositoryId === intent.repositoryId
      && m.items.some(w => w.spec.attemptId === intent.attemptId && w.row.task.id === intent.taskId)), 'forbidden');
  });
  const { display, scheduler, ledger } = fixture;
  const desk = reviewDesk(ledger, source, projects, faults, canaryBrief);
  const note = () => ({ ...audit, requestId: parseId<'request'>(randomUUID()), eventAt: clock(), observedAt: clock() });

  async function observe(work: CanaryWork, cursor: string, permit: Guard) {
    const { plan, agent, profileId } = work.row;
    permit();
    if (faults.revokeBeforeStart) source.accounts.invalidate(profileId, 1);
    const current = source.accounts.snapshot(profileId);
    if (!current.sample) {
      if (current.profile.status === 'unknown') await source.accounts.refresh(plan.route, agent);
      ledger.catalog(cursor, projects.catalog(), permit);
    }
    permit();
    source.accounts.forDispatch(plan.route, agent);
  }

  async function retain(work: CanaryWork, intent: LaunchIntent) {
    const task = display.read(scope).tasks.find(t => t.id === work.row.task.id);
    const { seal, body } = processes.material(work, intent);
    if (task?.attempt?.id !== intent.attemptId || task.checkpointId !== seal.id
      || task.attempt.status !== 'succeeded' || !task.attempt.gateConfirmed
      || task.attempt.pendingReports || task.attempt.reservation !== 'released') return false;
    const expected = { ...seal.diff, body, checkpointId: seal.id };
    if (!ledger.artifact(intent)) await ledger.retainArtifact(intent, seal, body);
    check(equal(ledger.artifact(intent), expected), 'evidence_required');
    projects.checkout(work, seal);
    return true;
  }

  async function launch(work: CanaryWork, priority: Priority, cursor: string, permit: Guard) {
    await observe(work, cursor, permit);
    const ticket = projects.ticket(work, priority);
    check(!guard && !intents.has(ticket.spec.attemptId), 'busy');
    guard = permit;
    try {
      permit();
      const job = await scheduler.dispatch(ticket, note());
      if (job.kind === 'hold') {
        // A lost reservation COMMIT reply can only establish a hold. The
        // scheduler deliberately never reconstructs a launch permit.
        if (job.reason === 'pending' && job.intent && job.intent.attemptId === ticket.spec.attemptId
          && job.intent.repositoryId === work.slot.repositoryId && job.intent.taskId === work.row.task.id
          && scheduler.view().activeJobs.some(row => equal(row.intent, job.intent))) {
          intents.set(job.intent.attemptId, job.intent);
          held.add(job.intent.attemptId);
        }
        throw Error(job.reason);
      }
      const { intent } = job;
      intents.set(intent.attemptId, intent);
      let result = await job.done;
      if (result.kind === 'hold') result = await scheduler.recover(intent, note());
      held.add(intent.attemptId);
      check(result.kind === 'settled', 'reconciling');
      check(await retain(work, intent), 'evidence_required');
      held.delete(intent.attemptId);
    } finally { guard = undefined; }
  }

  const propose: ProposalList = (add, frame) => {
    const { cursor } = frame;
    for (const project of frame.projects) {
      const m = manifests.find(item => item.slot.id === project.id && item.slot.repositoryId === project.repositoryId);
      check(m, 'forbidden');
      const [first] = m.items;
      check(first);
      function offer(kind: ActionKind, reason: ActionReason | null, run: (permit: Guard) => Promise<void>,
        work?: CanaryWork, diff: ReviewDiff | null = null, priority?: Priority) {
        const task = work && frame.tasks.find(t => t.id === work.row.task.id);
        const route = canaryKinds.some(k => kind === k) ? routeView((work ?? first!).spec.route) : null;
        const option: Omit<ActionOption, 'id' | 'available'> = {
          kind, reason, projectId: project.id, issueId: work?.issue.id ?? null, taskId: task?.id ?? null,
          attemptId: task?.attempt?.id ?? null, route, diff, ...(priority && { priority }),
        };
        add(option, async permit => {
          permit();
          check(display.read(scope).cursor === cursor, 'stale');
          await run(permit);
        });
      }
      if (!project.repository && !project.issues.length && project.gate === 'idle') {
        if (project.status === 'paused') offer('register_project', null, permit =>
          projects.register(m, async () => {
            const event = note();
            try { await fixture.control(project.repositoryId, 'resume', event, permit); }
            catch (error) {
              if (!ledger.registrationCommitted(project.repositoryId, event, cursor)) throw error;
            }
          }));
        if (project.status === 'enabled') offer('fetch_issues', null, permit => projects.fetch(m, ledger, cursor, permit));
        continue;
      }
      if (project.status !== 'enabled' || project.repository !== m.slot.name || project.policyRevision !== 2 || frame.paused) continue;
      for (const work of m.items) {
        const issue = project.issues.find(i => i.id === work.issue.id);
        check(issue?.number === work.issue.number && issue.title === work.title
          && equal(issue.route, routeView(work.spec.route)), 'stale');
        const task = frame.tasks.find(t => t.id === work.row.task.id);
        const dependency = work.followUp && !frame.reviews.some(r => r.taskId === m.slot.task && r.draftPrId);
        if (!task) {
          if (project.gate === 'idle') offer('enqueue_issue', dependency ? 'decision_pending' : null,
            async permit => projects.stage(work, ledger, cursor, permit), work);
          continue;
        }
        check(!dependency && task.projectId === project.id && task.issueId === work.issue.id
          && issue.plan?.routeSource === 'project', 'stale');
        const { attempt } = task;
        if (!attempt && project.gate === 'idle') {
          const { priority } = issue.plan;
          for (const selected of [1, 2, 3] as const) {
            offer('set_priority', priority === selected ? 'already_selected' : null,
              async permit => projects.stage(work, ledger, cursor, permit, selected), work, null, selected);
          }
          offer('launch_issue', task.waitReason as ActionReason | null, permit => launch(work, priority, cursor, permit), work);
          continue;
        }
        if (!attempt) continue;
        const intent = intents.get(attempt.id);
        if (!intent || intent.taskId !== task.id || intent.repositoryId !== project.repositoryId) continue;
        if (held.has(attempt.id)) {
          offer('reconcile', null, async permit => {
            permit();
            check(!recovery, 'busy');
            recovery = { intent, permit };
            try { check((await scheduler.recover(intent, note())).kind === 'settled', 'reconciling'); }
            finally { recovery = undefined; }
            check(await retain(work, intent), 'evidence_required');
            held.delete(attempt.id);
          }, work);
          continue;
        }
        if (project.gate !== 'idle' || !attempt.gateConfirmed || attempt.pendingReports || attempt.reservation !== 'released') continue;
        const review = frame.reviews.find(r => r.taskId === task.id);
        const diff = ledger.artifact(intent);
        if (!review?.diff || !diff || review.checkpointId !== diff.checkpointId) continue;
        if (review.draftPrId) {
          // Keep evidence inspectable; this disabled choice cannot re-run verification.
          offer('verify', 'already_complete', async () => { throw Error('already_complete'); }, work, diff);
          continue;
        }
        if (review.verification === 'unmeasured') {
          offer('verify', null, permit => desk.verify(cursor, intent, permit), work, diff);
          continue;
        }
        const decided = review.independent && review.independent.validUntil > frame.observedAt;
        const ready = decided && review.independent?.verdict === 'accepted'
          && review.verification === 'passed' && review.brief?.status === 'verified';
        if (decided && task.status !== 'publishing' && review.approval !== 'granted') {
          const choices = review.disposition === 'held' ? ['release_review'] as const
            : review.disposition === 'changes_requested' ? ['withdraw_changes'] as const
            : ['request_changes', 'hold_review'] as const;
          for (const kind of choices) offer(kind, null, permit => desk.decide(cursor, intent, permit, kind), work, diff);
        }
        if (review.disposition) continue;
        if (review.approval !== 'granted') {
          offer('approve', ready && ['pending', 'stale'].includes(review.approval) ? null : 'review_required',
            permit => desk.approve(cursor, intent, permit), work, diff);
        } else {
          offer('publish', ready ? null : 'review_required', async permit => {
            await observe(work, cursor, permit);
            await desk.publish(intent, () => { permit(); source.accounts.forDispatch(work.spec.route, work.row.agent); });
          }, work, diff);
        }
      }
    }
  };

  try {
    for (const observation of [...source.a.samples, ...source.c.samples]) {
      scheduler.observe({ observation, remaining: observation.poolId === short ? 1 : 16, source: 'official' });
    }
    await scheduler.setPaused(false, note());
    return { display, scope, capabilities, actions: new SyntheticActions(display, propose), close: fixture.close,
      metrics: () => ({ ...desk.counters, processes: processes.trace() }) };
  } catch (error) { fixture.close(); throw error; }
}
