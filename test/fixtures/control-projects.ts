import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { sameDiff, sameRoute } from '../../src/v2/authority.ts';
import type { Checkpoint, Diff, RunSpec, Verification } from '../../src/v2/model.ts';
import { ProjectRegistry, type Profile, type Project, type ProjectObservation } from '../../src/v2/project-registry/index.ts';
import type { Runtime, Services, Ticket } from '../../src/v2/scheduler/index.ts';
import { check, type CatalogEntry } from '../../src/v2/runtime-status/catalog.ts';
import { previewDiffs, type ReviewDiff } from '../../src/v2/runtime-status/actions-contract.ts';
import { checkpoint, id } from './owned.ts';
import type { syntheticSources } from './scheduler.ts';

export type Sources = Awaited<ReturnType<typeof syntheticSources>>;
export type Row = Sources['entries'][number];
export type Choice = { project: 6 | 7; issue: 6 | 7 | null; revision: number };
export const initial: Choice = { project: 6, issue: null, revision: 2 };
const titles = ['検索結果の並び順', '一覧の余白', '見出しの修正', '日付の表記', '入力欄の改善', 'ページ移動', 'メモの絞り込み', 'リンクの文言'];
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function fixtureDiff(index: number) {
  return index === 2 ? previewDiffs[0] : index === 7 ? previewDiffs[1] : null;
}

export function sealed(entry: Row, index: number) {
  const item = fixtureDiff(index);
  check(item);
  const { body, ...diff } = item;
  const seal: Checkpoint = { ...checkpoint, id: id<'checkpoint'>(3100 + index), attemptId: entry.plan.attemptId,
    scope: entry.plan.scope, worktree: entry.plan.worktree, diff, artifactDigest: 'sha256:' + hash(body) };
  return { seal, body };
}

/** This verifier evaluates the artifact, not a success flag from the presentation.
 * One fixture contains a reproducible typo to exercise failure and handoff. */
export function verifyDiff(seal: Checkpoint, diff: ReviewDiff): Verification {
  check(seal.status === 'sealed' && seal.id === diff.checkpointId && sameDiff(seal.diff, diff)
    && previewDiffs.some(item => item.body === diff.body && sameDiff(item, diff)), 'stale');
  const lines = diff.body.split('\n');
  const before = lines[4]!.slice(1) + '\n';
  const after = lines[5]!.slice(1) + '\n';
  check(lines.length === 7 && lines[4]!.startsWith('-') && lines[5]!.startsWith('+')
    && hash(before) === diff.base && hash(after) === diff.head && diff.digest === 'sha256:' + hash(diff.body)
    && seal.artifactDigest === diff.digest, 'stale');
  const expected = lines[0] === 'diff --git a/title.txt b/title.txt' ? 'メモ一覧\n' : '戻る\n';
  return { scope: seal.scope, checkpointId: seal.id, diff: seal.diff, verdict: after === expected ? 'passed' : 'failed',
    evidenceRef: 'synthetic-copy-check-v1:' + hash(JSON.stringify([seal.id, diff.digest, expected])) };
}

export function workspace(source: Sources) {
  const { entries, accounts, clock } = source;
  const index = (entry: Row) => entries.indexOf(entry);
  const routeName = (i: number) => i === 7 ? 'alternative' : 'primary';
  const selected = (entry: Row, value: Choice) => index(entry) === 6 ? entries[value.issue ?? value.project]! : entry;
  const candidate = new Map<string, Diff>();
  let choice = initial;
  const find = (spec: RunSpec) => {
    const entry = entries.find(e => e.project.id === spec.scope.projectId);
    check(entry && entry.task.id === spec.scope.taskId && entry.task.issueId === spec.scope.issueId, 'stale');
    return entry;
  };
  function bound(entry: Row, value: Choice) {
    const i = index(entry);
    const binding = selected(entry, value);
    const revision = i === 6 ? value.revision : entry.task.policyRevision;
    const { route, sessionNamespace } = binding.plan;
    const artifact = fixtureDiff(i);
    const diff = artifact ? { base: artifact.base, head: artifact.base, digest: 'sha256:' + artifact.base } : entry.plan.diff;
    const spec: RunSpec = { ...entry.plan, scope: { ...entry.plan.scope, policyRevision: revision }, sessionNamespace, diff, route };
    const options = i === 6 ? [entries[6]!, entries[7]!] : [entry];
    const checks = ['artifact-integrity', 'copy-check'];
    const profile: Profile = { ...entry.profile, checks, revision, publish: ['permission'],
      routes: options.map(row => ({ id: routeName(index(row)), route: row.plan.route })) };
    const override = i === 6 && value.issue !== null ? { actorId: 'synthetic-owner', routeId: routeName(value.issue) } : null;
    const issue = { ...entry.project.issues[0]!, base: diff.base, override };
    const project: Project = { ...entry.project, checks, policyRevision: revision, issues: [issue],
      routes: profile.routes.map(r => r.id), defaultRoute: routeName(i === 6 ? value.project : i) };
    const current = candidate.get(entry.project.id);
    const observation: ProjectObservation = { ...entry.observation, checks, policyRevision: revision, authorizedOverride: override,
      revision: revision + (current ? 1 : 0), diff: current ?? diff, permittedRoutes: project.routes };
    const runtime: Runtime = { ...entry.runtime, agent: binding.agent, capabilities: binding.runtime.capabilities };
    const task = { ...entry.task, policyRevision: revision };
    return { project, binding, spec, runtime, profile, observation, task };
  }

  function build(value: Choice, previous?: Choice) {
    const before = previous && bound(entries[6]!, previous);
    const models = entries.map(entry => bound(entry, value));
    const registry = new ProjectRegistry([...models.map(item => item.profile), ...(before ? [before.profile] : [])], {
      read(projectId, issueId) {
        const row = entries.find(entry => entry.project.id === projectId && entry.task.issueId === issueId);
        return row ? bound(row, value).observation : null;
      },
    }, clock);
    if (before) registry.register(before.project);
    for (const item of models) {
      registry.register(item.project, before?.project.id === item.project.id ? before.project.policyRevision : null);
      check(sameRoute(registry.routeFor(item.spec.scope, item.spec.stage), item.spec.route), 'route_denied');
    }
    return registry;
  }
  let registry = build(choice);
  const projects: Services['projects'] = {
    routeFor: (scope, stage) => registry.routeFor(scope, stage),
    repositoryIdFor: projectId => registry.repositoryIdFor(projectId),
    launch: (spec) => registry.launch(spec),
  };
  function catalog(value = choice): CatalogEntry[] {
    return entries.map(entry => {
      const model = bound(entry, value);
      const { project, spec, binding, runtime, task } = model;
      return { project, spec, account: accounts.snapshot(binding.profileId), runtime, initialTask: task,
        title: titles[index(entry)]!, alias: '合成 ' + String.fromCharCode(65 + index(binding)) };
    });
  }

  return {
    projects, catalog, find, index,
    get registry() { return registry; },
    get choice() { return structuredClone(choice); },
    prepare(scope: 'project' | 'issue', selected: 6 | 7) {
      const next = { ...choice, revision: choice.revision + 1 };
      if (scope === 'project') next.project = selected;
      else next.issue = selected === choice.project ? null : selected;
      const proposed = build(next, choice);
      return { catalog: catalog(next), install() { registry = proposed; choice = next; } };
    },
    seed(entry: Row): Ticket {
      const { spec, task } = bound(entry, choice);
      return { task, spec, priority: entry.ticket.priority, input: entry.ticket.input };
    },
    binding(entry: Row) { return selected(entry, choice); },
    runtime(spec: RunSpec) {
      const model = bound(find(spec), choice);
      check(sameRoute(model.spec.route, spec.route), 'route_denied');
      return model.runtime;
    },
    checkout(entry: Row, seal: Checkpoint) {
      check(equal(seal, sealed(entry, index(entry)).seal), 'stale');
      candidate.set(entry.project.id, structuredClone(seal.diff));
    },
  };
}
