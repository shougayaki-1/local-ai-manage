import { isDeepStrictEqual as equal } from 'node:util';
import type { Checkpoint, RunSpec } from '../../src/v2/model.ts';
import { ProjectRegistry, type Profile, type Project } from '../../src/v2/project-registry/index.ts';
import type { Priority } from '../../src/v2/runtime-status/actions-contract.ts';
import { canarySlots } from '../../src/v2/runtime-status/canary-catalog.ts';
import { cases } from '../../src/v2/runtime-status/brief-catalog.ts';
import { check, type CatalogEntry } from '../../src/v2/runtime-status/catalog.ts';
import type { FixtureLedger } from '../../src/v2/runtime-status/fixture-ledger.ts';
import type { Services, Ticket } from '../../src/v2/scheduler/ports.ts';
import { sealed, type Row, type Sources } from './control-projects.ts';
import { id } from './owned.ts';

export type ImportFaults = { incomplete?: boolean; differentRepository?: boolean; differentIssue?: boolean };
type Slot = typeof canarySlots[number];
type Guard = () => void;
type Phase = 'registered' | 'imported';

// New work on the SAME Project, Git common directory, Agent, Account and
// physical quota pool, but not a retry: it must own an entirely new lineage.
function nextIssue(first: Row): Row {
  const task = { ...first.task, id: id<'task'>(8001), issueId: id<'issue'>(8002) };
  const worktree = { ...first.plan.worktree, identity: 'tree-2-issue-2' };
  const issue = { ...first.project.issues[0]!, number: 2, id: task.issueId, externalId: '99002', worktree };
  const observation = { ...first.observation, issueNumber: issue.number, issueId: issue.id, issueExternalId: issue.externalId, worktree };
  const plan = { ...first.plan, scope: { ...first.plan.scope, taskId: task.id, issueId: task.issueId },
    attemptId: id<'attempt'>(8003), reservationId: id<'reservation'>(8004), fence: 'issue-2-fence', worktree };
  return { ...first, task, plan, ticket: { priority: first.ticket.priority, input: first.ticket.input, task, spec: plan },
    observation, project: { ...first.project, issues: [issue] } };
}

function proposal(slot: Slot, row: Row, followUp = false) {
  const report = !followUp && cases.find(r => r.ordinal === slot.ordinal);
  const title = followUp ? '次のIssue：保存ボタンの文言' : report ? report.title
    : slot.ordinal === 4 ? '認証の確認' : '共有枠の確認 ' + (slot.ordinal === 0 ? 'A' : 'B');
  const material = sealed(row, report ? report.ordinal : followUp ? 18 : 2);
  // Reusing example bytes never confers another project's independent verdict.
  const seal = report ? material.seal : { ...material.seal, id: id<'checkpoint'>(followUp ? 8005 : 8100 + slot.ordinal) };
  const { base } = seal.diff;
  const spec = { ...row.plan, diff: { base, head: base, digest: 'sha256:' + base } };
  const issue = { ...row.project.issues[0]!, base };
  return { slot, row, issue, spec, seal, title, followUp, body: material.body };
}
export type CanaryWork = ReturnType<typeof proposal>;

function manifest(slot: Slot, row: Row) {
  check(slot.name === row.project.repository.fullName && slot.repositoryId === row.repo && slot.id === row.project.id
    && row.task.id === slot.task && row.task.issueId === slot.issue && slot.agent === row.agent.id
    && row.account.id === slot.account && row.task.policyRevision === 2, 'stale');
  const items = [proposal(slot, row)];
  if (slot.ordinal === 2) items.push(proposal(slot, nextIssue(row), true));
  const checks = ['artifact-integrity', 'copy-check'];
  const profile: Profile = { ...row.profile, checks, publish: ['permission'] };
  const project: Project = { ...row.project, checks, issues: items.map(i => i.issue) };
  const expected = { complete: true, repository: project.repository, baseRef: project.baseRef, policyRevision: project.policyRevision,
    issues: items.map(({ issue, title }) => ({ number: issue.number, title, externalId: issue.externalId, base: issue.base })) };
  return { items, slot, profile, project, expected };
}
type Manifest = ReturnType<typeof manifest>;

// Remote metadata is observation only. Even the fixture must match the
// pre-authorized identities, issue set and bases before exposing queue choices.
async function fakeFetch(expected: Manifest['expected'], faults: ImportFaults) {
  const result = structuredClone(expected);
  if (faults.incomplete) result.complete = false;
  if (faults.differentRepository) result.repository = { ...result.repository, repositoryId: '70000' };
  if (faults.differentIssue) result.issues[0]!.externalId = '12345';
  return result;
}

export function canaryProjects(source: Sources, faults: ImportFaults) {
  const manifests = canarySlots.map(slot => manifest(slot, source.entries.find(row => row.repo === slot.repositoryId)!));
  const items = manifests.flatMap(m => m.items);
  const find = (spec: RunSpec) => {
    const work = items.find(i => i.spec.attemptId === spec.attemptId);
    check(work && equal(work.spec, spec), 'stale');
    return work;
  };
  const staged = new Map<string, Priority>();
  const candidates = new Map<string, Checkpoint>();
  let phases = new Map<string, Phase>();
  const profiles = manifests.flatMap(m => [{ ...m.profile, revision: 1 }, m.profile]);
  function build(values: Map<string, Phase>) {
    const next = new ProjectRegistry(profiles, {
      read(projectId, issueId) {
        const work = items.find(w => w.slot.id === projectId && w.issue.id === issueId);
        if (!work || values.get(projectId) !== 'imported') return null;
        const revision = 2 + items.filter(w => w.slot.id === projectId && candidates.has(w.row.task.id)).length;
        return { ...work.row.observation, revision, checks: ['artifact-integrity', 'copy-check'],
          diff: candidates.get(work.row.task.id)?.diff ?? work.spec.diff };
      },
    }, source.clock);
    for (const { project } of manifests) {
      if (!values.has(project.id)) continue;
      next.register({ ...project, issues: [], policyRevision: 1 });
      if (values.get(project.id) === 'imported') next.register(project, 1);
    }
    return next;
  }
  let registry = build(phases);
  const projects: Services['projects'] = {
    // Empty slots must be fenced at Scheduler construction. Identity is
    // already allowlisted, but routeFor and launch require actual registration.
    repositoryIdFor: projectId => manifests.find(m => m.slot.id === projectId)?.slot.repositoryId ?? null,
    routeFor: (scope, stage) => registry.routeFor(scope, stage),
    launch(spec) {
      const item = find(spec);
      check(phases.get(item.slot.id) === 'imported' && staged.has(item.row.task.id), 'forbidden');
      return registry.launch(spec);
    },
  };
  function catalog(values = phases, queue = staged): CatalogEntry[] {
    return manifests.filter(m => values.get(m.slot.id) === 'imported').flatMap(({ items, project }) =>
      items.map(({ spec, row, title }) => {
        const priority = queue.get(row.task.id);
        return { project, spec, title, alias: '合成 ' + row.repo, runtime: row.runtime,
          account: source.accounts.snapshot(row.profileId),
          ...(priority && { initialTask: row.task, priority }) };
      }));
  }
  return {
    manifests, projects, catalog, find: (spec: RunSpec) => find(spec).row, resolve: find,
    get registry() { return registry; },
    async register(m: Manifest, commit: () => Promise<void>) {
      check(!phases.has(m.slot.id), 'stale');
      const next = new Map(phases).set(m.slot.id, 'registered');
      const prepared = build(next);
      await commit();
      registry = prepared;
      phases = next;
    },
    async fetch(m: Manifest, ledger: FixtureLedger, cursor: string, permit: Guard) {
      check(phases.get(m.slot.id) === 'registered', 'stale');
      permit();
      const received = await fakeFetch(m.expected, faults);
      check(equal(received, m.expected), 'stale');
      const next = new Map(phases).set(m.slot.id, 'imported');
      const prepared = build(next);
      ledger.catalog(cursor, catalog(next), permit);
      registry = prepared;
      phases = next;
    },
    stage(work: CanaryWork, ledger: FixtureLedger, cursor: string, permit: Guard, priority?: Priority) {
      check(phases.get(work.slot.id) === 'imported' && staged.has(work.row.task.id) === !!priority, 'stale');
      const selected = priority ?? 2;
      const next = new Map(staged).set(work.row.task.id, selected);
      ledger.catalog(cursor, catalog(phases, next), permit);
      staged.set(work.row.task.id, selected);
    },
    ticket(work: CanaryWork, priority: Priority): Ticket {
      check(staged.get(work.row.task.id) === priority && !candidates.has(work.row.task.id), 'stale');
      return { priority, spec: work.spec, task: work.row.task, input: work.row.ticket.input };
    },
    checkout(work: CanaryWork, seal: Checkpoint) {
      const current = candidates.get(work.row.task.id);
      check(equal(seal, work.seal) && (!current || equal(current, seal)), 'stale');
      candidates.set(work.row.task.id, structuredClone(seal));
    },
  };
}
