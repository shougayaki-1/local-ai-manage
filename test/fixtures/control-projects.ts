import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { sameDiff, sameRoute } from '../../src/v2/authority.ts';
import type { Checkpoint, Diff, RunSpec, Verification } from '../../src/v2/model.ts';
import { ProjectRegistry, type Profile, type Project, type ProjectObservation } from '../../src/v2/project-registry/index.ts';
import type { Runtime, Services, Ticket } from '../../src/v2/scheduler/index.ts';
import { check, type CatalogEntry } from '../../src/v2/runtime-status/catalog.ts';
import { previewDiffs, type Priority, type ReviewDiff } from '../../src/v2/runtime-status/actions-contract.ts';
import { checkpoint, id } from './owned.ts';
import type { syntheticSources } from './scheduler.ts';

export type Sources = Awaited<ReturnType<typeof syntheticSources>>;
export type Row = Sources['entries'][number];
type Choice = { project: 6 | 7; issue: 6 | 7 | null; revision: number; priority: Priority };
type Change = { layer: 'project' | 'issue'; selected: 6 | 7 } | { layer: 'priority'; selected: Priority };
const initial: Choice = { project: 6, issue: null, revision: 2, priority: 2 };
const titles = ['検索結果の並び順', '一覧の余白', '見出しの修正', '日付の表記', '入力欄の改善', 'ページ移動', 'メモの絞り込み', 'リンクの文言',
  ...['検索の並び替え', 'フォームの余白', 'フッターの整列', '日付の表示', '見出しの改行',
    '通知の文言', '履歴の絞り込み', '保存後の案内', '画像の説明', '一覧のページ送り'].map(t => '一括テスト：' + t),
  '保存ボタンの文言'];
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function fixtureDiff(index: number) {
  return index === 2 ? previewDiffs[0] : index === 7 ? previewDiffs[1] : index === 18 ? previewDiffs[2] : null;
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
  const expected = lines[0] === 'diff --git a/title.txt b/title.txt' ? 'メモ一覧\n'
    : lines[0] === 'diff --git a/action.txt b/action.txt' ? '保存\n' : '戻る\n';
  return { scope: seal.scope, checkpointId: seal.id, diff: seal.diff, verdict: after === expected ? 'passed' : 'failed',
    evidenceRef: 'synthetic-copy-check-v1:' + hash(JSON.stringify([seal.id, diff.digest, expected])) };
}

export function workspace(source: Sources) {
  const { entries, accounts, clock } = source;
  const index = (entry: Row) => entries.indexOf(entry);
  const routeName = (i: number) => i === 7 ? 'alternative' : 'primary';
  const configurable = (entry: Row) => index(entry) === 6 || index(entry) >= 8 && index(entry) < 18;
  const selected = (entry: Row, value: Choice) => configurable(entry) ? entries[value.issue ?? value.project]! : entry;
  const candidate = new Map<string, Diff>();
  let choices = new Map(entries.map(entry => [entry, initial] as const));
  const find = (spec: RunSpec) => {
    const entry = entries.find(e => e.project.id === spec.scope.projectId);
    check(entry && entry.task.id === spec.scope.taskId && entry.task.issueId === spec.scope.issueId, 'stale');
    return entry;
  };
  function bound(entry: Row, value: Choice) {
    const i = index(entry);
    const binding = selected(entry, value);
    const revision = configurable(entry) ? value.revision : entry.task.policyRevision;
    const { route, sessionNamespace } = binding.plan;
    const artifact = fixtureDiff(i);
    const diff = artifact ? { base: artifact.base, head: artifact.base, digest: 'sha256:' + artifact.base } : entry.plan.diff;
    const spec: RunSpec = { ...entry.plan, scope: { ...entry.plan.scope, policyRevision: revision }, sessionNamespace, diff, route };
    const options = configurable(entry) ? [entries[6]!, entries[7]!] : [entry];
    const checks = ['artifact-integrity', 'copy-check'];
    const profile: Profile = { ...entry.profile, checks, revision, publish: ['permission'],
      routes: options.map(row => ({ id: routeName(index(row)), route: row.plan.route })) };
    const override = configurable(entry) && value.issue !== null ? { actorId: 'synthetic-owner', routeId: routeName(value.issue) } : null;
    const issue = { ...entry.project.issues[0]!, base: diff.base, override };
    const project: Project = { ...entry.project, checks, policyRevision: revision, issues: [issue],
      routes: profile.routes.map(r => r.id), defaultRoute: routeName(configurable(entry) ? value.project : i) };
    const current = candidate.get(entry.project.id);
    const observation: ProjectObservation = { ...entry.observation, checks, policyRevision: revision, authorizedOverride: override,
      revision: revision + (current ? 1 : 0), diff: current ?? diff, permittedRoutes: project.routes };
    const runtime: Runtime = { ...entry.runtime, agent: binding.agent, capabilities: binding.runtime.capabilities };
    const task = { ...entry.task, policyRevision: revision };
    return { project, binding, spec, runtime, profile, observation, task };
  }

  function build(values: Map<Row, Choice>, changed?: Row) {
    const before = changed && bound(changed, choices.get(changed)!);
    const models = entries.map(entry => bound(entry, values.get(entry)!));
    const registry = new ProjectRegistry([...models.map(item => item.profile), ...(before ? [before.profile] : [])], {
      read(projectId, issueId) {
        const row = entries.find(entry => entry.project.id === projectId && entry.task.issueId === issueId);
        return row ? bound(row, values.get(row)!).observation : null;
      },
    }, clock);
    if (before) registry.register(before.project);
    for (const item of models) {
      registry.register(item.project, before?.project.id === item.project.id ? before.project.policyRevision : null);
      check(sameRoute(registry.routeFor(item.spec.scope, item.spec.stage), item.spec.route), 'route_denied');
    }
    return registry;
  }
  let registry = build(choices);
  const projects: Services['projects'] = {
    routeFor: (scope, stage) => registry.routeFor(scope, stage),
    repositoryIdFor: projectId => registry.repositoryIdFor(projectId),
    launch: (spec) => registry.launch(spec),
  };
  function catalog(values = choices): CatalogEntry[] {
    return entries.map(entry => {
      const value = values.get(entry)!;
      const model = bound(entry, value);
      const { project, spec, binding, runtime, task } = model;
      return { project, spec, account: accounts.snapshot(binding.profileId), runtime, initialTask: task, priority: value.priority,
        title: titles[index(entry)]!, alias: '合成 ' + String.fromCharCode(65 + index(binding)) };
    });
  }

  return {
    projects, catalog, find, index, configurable,
    get registry() { return registry; },
    choice(entry: Row) { return structuredClone(choices.get(entry)!); },
    prepare(entry: Row, change: Change) {
      const prior = choices.get(entry);
      check(prior && (change.layer === 'priority' || configurable(entry)), 'unsupported');
      const next = { ...prior };
      if (change.layer === 'priority') next.priority = change.selected;
      else {
        next.revision++;
        if (change.layer === 'project') next.project = change.selected;
        else next.issue = change.selected === next.project ? null : change.selected;
      }
      const updated = new Map(choices).set(entry, next);
      const proposed = change.layer === 'priority' ? registry : build(updated, entry);
      return { catalog: catalog(updated), install() { registry = proposed; choices = updated; } };
    },
    seed(entry: Row): Ticket {
      const choice = choices.get(entry)!;
      const { spec, task } = bound(entry, choice);
      return { task, spec, priority: choice.priority, input: entry.ticket.input };
    },
    binding(entry: Row) { return selected(entry, choices.get(entry)!); },
    runtime(spec: RunSpec) {
      const entry = find(spec);
      const model = bound(entry, choices.get(entry)!);
      check(sameRoute(model.spec.route, spec.route), 'route_denied');
      return model.runtime;
    },
    checkout(entry: Row, seal: Checkpoint) {
      check(equal(seal, sealed(entry, index(entry)).seal), 'stale');
      candidate.set(entry.project.id, structuredClone(seal.diff));
    },
  };
}
