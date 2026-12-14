import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Controller } from '../src/controller.ts';
import { parseHandoff, registryFingerprint, type HandoffDocument } from '../src/handoff.ts';
import { Scheduler } from '../src/scheduler.ts';
import { projectState } from '../src/snapshot.ts';
import type { ControlRequest, ControllerView, Registry, Snapshot } from '../src/types.ts';
import { OwnershipGate } from '../src/v2/execution-ownership/gate.ts';
import { deferred } from '../src/v2/fakes.ts';
import { planIssue61Legacy } from '../src/v2/self-host/issue61-legacy.ts';
import { glossaryIssue61, glossaryRepository } from '../src/v2/self-host/scope.ts';
import { SQLiteExecutionStore } from '../src/v2/sqlite/store.ts';
import { clear, fixtureChecks, v1 } from './fixtures/execution-ownership.ts';

const target = glossaryRepository.replace('/', '--'), other = 'example--other';
const now = 100_000;
function sample(root: string) {
  const registry: Registry = {version: 1, globalConcurrency: 2,
    repositories: [glossaryRepository, 'example/other'].map((repo, i) => ({
      id: repo.replace('/', '--'), repo, clonePath: join(root, 'clone-' + i),
      stateDirectory: join(root, 'state-' + i), enabled: true, ownership: 'observe-only',
      defaultModel: 'gpt-6.1-sol', defaultEffort: 'medium', maximumConcurrency: 1,
    }))};
  const enrolled: HandoffDocument = {
    version: 1, registryFingerprint: registryFingerprint(registry), standaloneStopped: true, scope: 'all-registered-workers',
    repositories: [{repositoryId: target, profile: 'local-ai-manage-v1'}, {repositoryId: other, profile: 'care-record-v1'}],
  };
  const excluded = {...enrolled, repositories: enrolled.repositories.slice(1)};
  const observation = {registry, enrolled, persisted: enrolled, observedAt: now, pause: null};
  return {registry, enrolled, excluded, observation};
}

test('#61 v1: missing dashboard, different target or collateral handoff changes never imply a safe restart', () => {
  const {observation, enrolled, excluded} = sample('/synthetic');
  const live: ControllerView = {status: 'idle', execution: 'managed', controls: 'dispatch-intent', revision: 2,
    paused: false, globalConcurrency: 2, repositories: [target, other].map(id => ({id, enabled: true, paused: true})),
    scheduler: {status: 'idle', reason: 'idle', active: null, activeJobs: [], nextRetryAt: null,
      managedRepositoryIds: [target, other]}};
  const requestId = randomUUID();
  const pause = {command: {requestId, target, action: 'pause', expectedRevision: 1},
    ack: {requestId, revision: 2, status: 'applied', scope: 'dispatch-intent',
      application: {status: 'applied', reason: 'paused'}}} as const;
  const input = {...observation, live, pause};
  const check = (overrides: Partial<Parameters<typeof planIssue61Legacy>[0]>) => {
    const result = planIssue61Legacy({...input, ...overrides}, now);
    assert.equal(result.launch, 'blocked');
    return result.next;
  };
  for (const overrides of [{live: null}, {observedAt: now + 1}, {observedAt: now - 30_000},
    {live: {...live, status: 'blocked' as const}},
    {live: {...live, scheduler: {...live.scheduler!, reason: 'stopping' as const}}}]) {
    assert.equal(check(overrides), 'controller_unverified');
  }
  assert.equal(check({pause: null}), 'verify_target_pause');
  assert.equal(check({pause: {...pause, command: {...pause.command, target: other}}}), 'verify_target_pause');
  assert.equal(check({pause: {...pause, ack: {...pause.ack, revision: 3}}}), 'verify_target_pause');
  assert.equal(check({pause: {...pause, ack: {...pause.ack, application: {status: 'superseded', reason: 'superseded'}}}}),
    'verify_target_pause');
  const single = {...enrolled, repositories: enrolled.repositories.slice(0, 1)};
  assert.equal(check({enrolled: excluded, persisted: excluded}), 'target_mismatch');
  assert.equal(check({persisted: single}), 'unknown');
  assert.equal(check({live: {...live, scheduler: {...live.scheduler!, managedRepositoryIds: [other]}}}), 'unknown');
  assert.equal(check({enrolled: single, persisted: single,
    live: {...live, scheduler: {...live.scheduler!, managedRepositoryIds: [target]}}}), 'maintenance_required');
  assert.equal(check({live: {...live, scheduler: {...live.scheduler!, active: {repositoryId: target, issue: 61}}}}), 'unknown');
  assert.equal(check({persisted: {...enrolled, registryFingerprint: 'different'}}), 'unknown');
  assert.equal(check({live: {...live, repositories: [live.repositories![0]!, live.repositories![0]!]}}), 'unknown');
});

test('#61 v1: actual controller serializes Pause, drains the target, preserves other work and caches handoff until reload', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'issue61-controller-')));
  const {registry, enrolled, excluded, observation} = sample(root);
  const directory = join(root, 'controller');
  let controller = await Controller.create(registry, directory);
  const pausedTask = deferred<void>(), unrelated = deferred<void>(), calls: string[] = [];
  const snapshot: Snapshot = {
    schemaVersion: 1, generatedAt: new Date(now).toISOString(), mode: 'observe-only', controller: controller.view(),
    repositories: registry.repositories.map(r => projectState({version: 1, repo: r.repo, status: 'idle', paused: false,
      current: null, nextRetryAt: null, quotaWaitStarted: null}, r, now, now)),
    queue: {status: 'observed', reason: 'observed', items: [], repositories: registry.repositories.map(r => ({
      repositoryId: r.id, repo: r.repo, status: 'observed', reason: 'observed', updatedAt: new Date(now).toISOString(),
      items: [{repositoryId: r.id, repo: r.repo, issue: 61, priority: 'p0', prioritySource: 'metadata',
        dependencies: [], status: 'ready', reason: 'eligible'}],
    }))},
  };
  let clock = now;
  const create = (saved: HandoffDocument) => Scheduler.create({
    registry, controller, handoffs: parseHandoff(saved, registry), snapshot: async () => snapshot, now: () => clock,
    dispatch: async (id, issue) => {
      calls.push(id);
      await (id === target ? pausedTask : unrelated).promise;
      return {version: 1, issue, status: 'idle', paused: false, currentIssue: null, nextRetryAt: null};
    },
  });
  let scheduler = await create(enrolled);
  t.after(async () => {
    pausedTask.resolve(); unrelated.resolve();
    await scheduler.close(); await controller.close(); await rm(root, {recursive: true, force: true});
  });
  const command = (id: string, action: 'pause' | 'resume') => controller.apply({
    target: id, action, requestId: randomUUID(), expectedRevision: controller.view().revision!,
  });
  let pauseCommand: ControlRequest | null = null;
  const step = (persisted = enrolled) => planIssue61Legacy({
    ...observation, live: controller.view(), persisted, observedAt: clock,
    pause: pauseCommand && {command: pauseCommand, ack: controller.ack(pauseCommand.requestId)!},
  }, clock);
  for (const id of [target, other, 'global']) await command(id, 'resume');
  assert.equal(step().next, 'pause_target');
  await scheduler.tick();
  pauseCommand = {target, action: 'pause', requestId: randomUUID(), expectedRevision: controller.view().revision!};
  const pause = await controller.apply(pauseCommand);
  assert.equal(pause.application?.status, 'draining');
  assert.equal(step().next, 'drain_target');
  pausedTask.resolve();
  await scheduler.settled();
  assert.equal(controller.ack(pause.requestId)?.application?.status, 'applied');
  await scheduler.tick();
  assert.deepEqual(calls, [target, other]);
  assert.equal(step().next, 'preserve_other_jobs');
  unrelated.resolve();
  await scheduler.settled();
  assert.equal(step().next, 'exclude_target_and_reload');
  assert.equal(step(excluded).next, 'reload_required');
  await scheduler.close(); await controller.close();
  controller = await Controller.openExisting(registry, directory);
  scheduler = await create(excluded);
  assert.equal(controller.view().repositories!.find(r => r.id === target)?.paused, true);
  assert.equal(controller.view().repositories!.find(r => r.id === other)?.paused, false);
  assert.equal(controller.view().paused, false);
  assert.deepEqual(step(excluded), {target, repositoryId: glossaryIssue61.repositoryId,
    next: 'independent_proof_required', launch: 'blocked', standalone: 'unverified', effects: 'unverified'});
  assert.equal((await command(target, 'resume')).application?.status, 'not-managed');
  clock += 30_000;
  await scheduler.tick(); await scheduler.settled();
  assert.deepEqual(calls, [target, other, other]);
});

test('#61 v2: v1 handoff exclusion alone never opens the Gate; exact witness and human transfer stay mandatory', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'issue61-handoff-')));
  const db = new SQLiteExecutionStore(join(root, 'gate.sqlite'));
  t.after(async () => { db.close(); await rm(root, {recursive: true, force: true}); });
  const repo = glossaryIssue61.repositoryId;
  const checks = fixtureChecks(), gate = new OwnershipGate(db.ledger, checks.checks);
  db.ledger.initialize(repo, v1);
  const start = gate.beginHandoff(repo, v1);
  assert.ok(start.ok);
  const id = start.value;
  for (const evidence of [{...clear, fenced: ['v2'] as const}, {...clear, processes: 'unknown' as const},
    {...clear, processes: [{supervisor: 'absent' as const}]}, {...clear, externalState: 'unknown' as const},
    {...clear, handoffWitness: undefined}]) {
    checks.observe(evidence);
    assert.equal(gate.reconcile(repo, id).ok, false);
  }
  checks.observe(clear);
  const proposal = gate.reconcile(repo, id);
  assert.ok(proposal.ok);
  assert.deepEqual(gate.commitHandoff(repo, id, 'human'), {ok: false, reason: 'approval_required'});
  checks.approve('human', proposal.value);
  checks.observe({...clear, handoffWitness: 'different-snapshot'});
  assert.deepEqual(gate.commitHandoff(repo, id, 'human'), {ok: false, reason: 'unreconciled'});
  checks.observe(clear);
  const transfer = gate.commitHandoff(repo, id, 'human');
  assert.ok(transfer.ok);
  assert.equal(transfer.value.engine, 'v2');
  assert.notEqual(transfer.value.epoch, v1.epoch);
  assert.deepEqual(gate.reserve(repo, v1), {ok: false, reason: 'stale_owner'});
  assert.deepEqual(gate.reserve(repo, transfer.value), {ok: false, reason: 'paused'});
  checks.observe({...clear, fenced: []});
  assert.deepEqual(gate.resume(repo, transfer.value), {ok: false, reason: 'unfenced'});
  db.verify();
});
