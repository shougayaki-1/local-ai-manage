import { isDeepStrictEqual as equal } from 'node:util';
import { parseControl } from '../../controller.ts';
import { parseHandoff, type HandoffDocument } from '../../handoff.ts';
import { parseRegistry } from '../../registry.ts';
import type { ControlAck, ControlRequest, ControllerView, Registry } from '../../types.ts';
import { isTimestamp } from '../authority.ts';
import { copyData, unique } from '../project-registry/policy.ts';
import { glossaryIssue61, glossaryRepository } from './scope.ts';

const target = glossaryRepository.replace('/', '--');
type Observation = Readonly<{
  registry: Registry;
  enrolled: HandoffDocument; // Unchanged, retained before any maintenance.
  persisted: HandoffDocument;
  live: ControllerView | null; // From the running controller, never reconstructed from JSON.
  // Retain the exact submitted command. Read its CURRENT application via
  // Controller.ack after each drain/reload; the original HTTP ACK goes stale.
  pause: { command: ControlRequest; ack: ControlAck } | null;
  observedAt: number;
}>;

type Step = 'unknown' | 'controller_unverified' | 'target_mismatch' | 'pause_target' | 'verify_target_pause' | 'drain_target' | 'preserve_other_jobs'
  | 'maintenance_required' | 'exclude_target_and_reload' | 'reload_required'
  | 'independent_proof_required';

/** Read-only planning aid. Even removing this repo from BOTH handoffs says
 * nothing about standalone starts, process descendants, effects, restore or
 * owner epoch. Never expose an OwnershipChecks, LocalPermit or WorkerProof. */
export function planIssue61Legacy(input: Observation, now: number) {
  const hold = (next: Step) => Object.freeze({
    repositoryId: glossaryIssue61.repositoryId, target, next, launch: 'blocked' as const,
    standalone: 'unverified' as const, effects: 'unverified' as const,
  });
  try {
    const { registry: raw, enrolled, persisted, live, pause, observedAt } = copyData(input);
    const registry = parseRegistry(raw);
    const before = parseHandoff(enrolled, registry);
    const saved = parseHandoff(persisted, registry);
    const others = before.filter(h => h.repositoryId !== target);
    const ids = registry.repositories.map(r => r.id);
    if (!registry.repositories.some(r => r.id === target && r.repo.toLowerCase() === glossaryRepository)
      || !before.some(h => h.repositoryId === target && h.profile === 'local-ai-manage-v1')) return hold('target_mismatch');
    if (!(equal(saved, before) || equal(saved, others))) return hold('unknown');
    if (!live || !isTimestamp(now) || !isTimestamp(observedAt) || observedAt > now || now - observedAt >= 30_000
      || live.execution !== 'managed' || live.controls !== 'dispatch-intent'
      || live.globalConcurrency !== registry.globalConcurrency || typeof live.paused !== 'boolean'
      || !Number.isSafeInteger(live.revision) || live.revision! < 0
      || !live.scheduler || live.scheduler.status !== live.status || !['running','idle','paused','draining'].includes(live.status)
      || !['running','draining','idle','paused','shared_quota_wait','worker_state_unavailable','queue_unverified','needs_human']
        .includes(live.scheduler.reason)) {
      return hold('controller_unverified');
    }
    const { scheduler, repositories } = live;
    if (!Array.isArray(repositories) || repositories.length !== ids.length
      || !unique(repositories.map(r => r.id))
      || repositories.some(r => !ids.includes(r.id) || typeof r.enabled !== 'boolean' || typeof r.paused !== 'boolean')) {
      return hold('unknown');
    }
    const { managedRepositoryIds: loaded, activeJobs: jobs } = scheduler;
    if (!Array.isArray(loaded) || !unique(loaded) || !loaded.length
      || !equal(loaded.filter(id => id !== target).sort(), others.map(h => h.repositoryId).sort())
      || !Array.isArray(jobs) || !equal(scheduler.active, jobs[0] ?? null)
      || jobs.length > registry.globalConcurrency || !unique(jobs.map(j => j.repositoryId))
      || jobs.some(j => !loaded.includes(j.repositoryId) || !Number.isSafeInteger(j.issue) || j.issue <= 0)
      || !!jobs.length !== (live.status === 'running' || live.status === 'draining')
      || (!jobs.length && live.paused !== (live.status === 'paused'))) return hold('unknown');

    const cached = loaded.includes(target);
    const enrolledOnDisk = saved.some(h => h.repositoryId === target);
    if (enrolledOnDisk && !cached) return hold('unknown'); // Reintroduction on restart.
    if (!repositories.find(r => r.id === target)?.paused) return hold('pause_target');
    const draining = jobs.some(j => j.repositoryId === target);
    const expected = !cached ? 'not-managed' : draining ? 'draining' : 'applied';
    const reason = !cached ? 'observe_only' : draining ? 'draining' : 'paused';
    if (!pause) return hold('verify_target_pause');
    const command = parseControl(pause.command, ids), {ack} = pause;
    if (command.target !== target || command.action !== 'pause' || ack.requestId !== command.requestId
      || ack.status !== 'applied' || ack.scope !== 'dispatch-intent' || ack.revision !== command.expectedRevision + 1
      || ack.revision > live.revision! || ack.application?.status !== expected || ack.application.reason !== reason) {
      return hold('verify_target_pause');
    }
    if (draining) return hold('drain_target');
    if (!cached) return hold('independent_proof_required');
    if (jobs.length) return hold('preserve_other_jobs'); // Never suggest a controller restart during another job.
    if (!others.length) return hold('maintenance_required'); // v1 rejects empty handoff.
    return hold(enrolledOnDisk ? 'exclude_target_and_reload' : 'reload_required');
  } catch {
    return hold('unknown');
  }
}
