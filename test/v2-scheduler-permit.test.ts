import assert from 'node:assert/strict';
import test from 'node:test';
import { Scheduler } from '../src/v2/scheduler/index.ts';
import { workspace } from './fixtures/control-projects.ts';
import { audit, syntheticSources } from './fixtures/scheduler.ts';

test('synthetic scoped controls and catalog writes require the same synchronous permission as the pilot', async t => {
  const source = await syntheticSources({}, Date.now, true);
  const projects = workspace(source);
  const f = await Scheduler.controlFixture(source.policy, { ...source.services, projects: projects.projects },
    projects.catalog(), () => {});
  t.after(f.close);
  const scope = { projects: source.entries.map(e => e.project.id), accounts: source.entries.map(e => e.account.id) };
  const before = f.display.read(scope);
  const update = (permit: () => void) => f.ledger.catalog(before.cursor, projects.catalog(), permit);
  for (const permit of [() => false, async () => false, async () => {}, async () => { throw Error('revoked'); }]) {
    assert.throws(() => update(permit), /permission_changed/);
    await assert.rejects(f.control(source.a.repo, 'resume', audit, permit), /permission_changed/);
    assert.equal(f.display.read(scope).cursor, before.cursor);
  }
  update(() => {});
  await f.control(source.a.repo, 'resume', audit, () => {});
  assert.equal(f.scheduler.view().repositories.find(r => r.id === source.a.repo)?.status, 'enabled');
});
