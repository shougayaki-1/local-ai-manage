// Run from repository root: node --test path/to/project-independent.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const load = file => import(pathToFileURL(resolve(file)));
const { id, ownedFixture, spec, finalDiff } = await load('test/fixtures/owned.ts');
const { projectFixture } = await load('test/fixtures/project-registry.ts');
const { ProjectRegistry } = await load('src/v2/project-registry/index.ts');

test('Approved launch is still subject to the final authorization check inside the real Gate',async t=>{
  const f=ownedFixture(t);
  const p=projectFixture(spec);
  let check=0;
  f.deps.repositoryIdFor=key=>p.registry.repositoryIdFor(key);
  f.deps.dispatchFacts=()=>{
    if(++check===3) p.update({ canLaunch:false });
    return {...f.goodFacts, ...p.registry.launch(spec)};
  };
  await assert.rejects(f.start());assert.equal(check,3);
  assert.equal(f.adapter.calls.length,0);
  assert.equal((await f.store.read(f.intent.taskId)).execution.attempt.status,'launching');
  assert.equal(f.gate.status(f.intent.repositoryId).value.run.phase,'reserved');
});

test('A saved route cannot be used for a different worktree, profile generation, Issue, policy, or repository',()=>{
  const p=projectFixture(spec);
  assert.deepEqual(p.registry.launch(spec).approvedRoute,spec.route);
  for(const mutate of [
    value=>value.worktree.identity='other',value=>value.worktree.gitCommonDirIdentity='other',
    value=>value.route.backend.profile.generation+=1, value=>value.scope.projectId=id(7000),
    value=>value.scope.issueId=id(6000), value=>value.route.backend.spend='explicit_budget',
    value=>value.route.effort='other',value=>value.scope.policyRevision+=1]){
    const next=structuredClone(spec);mutate(next);assert.throws(()=>p.registry.launch(next));
  }
});

test('Regenerated project config with an unknown verification profile, unknown check or foreign repo is rejected',()=>{
  const p=projectFixture(spec);
  for(const mutate of [
    project=>project.profileId='unknown', project=>project.checks.push('not-enrolled'),
    project=>project.repository.repositoryId='1111',project=>project.issues[0].worktree.gitCommonDirIdentity='other',
    project=>project.issues[0].override={routeId:'not-enrolled',actorId:'admin'},
    project=>project.routes.push('not-enrolled'),
  ]) {
    const registry=new ProjectRegistry([p.profile],{read:()=>p.observation},{now:()=>100});
    const next=structuredClone(p.project);mutate(next);assert.throws(()=>registry.register(next));
  }
});

test('Publication must observe its own current permissions and exact candidate, not prior approval or launch-time diff',()=>{
  const p=projectFixture(spec);p.registry.launch(spec);
  p.update({diff:finalDiff});assert.deepEqual(p.registry.publication(spec,finalDiff).currentDiff,finalDiff);
  assert.throws(()=>p.registry.publication(spec,spec.diff));
  p.update({canPublish:false});assert.throws(()=>p.registry.publication(spec,finalDiff));
});

test('A contradictory grant or clock rollback must not revive an expired launch/publication snapshot',()=>{
  for(const change of ['rollback','same','newer']) {
    const p=projectFixture(spec);
    assert.equal(p.registry.launch(spec).projectEnabled,true);
    assert.equal(p.registry.publication(spec,spec.diff).canPublish,true);
    if(change==='rollback') p.setNow(151);
    else p.update({canLaunch:false,canPublish:false,revision:change==='same'?1:2,observedAt:change==='same'?100:99});
    assert.throws(()=>p.registry.launch(spec));
    if(change==='rollback') p.setNow(120); else p.update(p.observation);
    assert.throws(()=>p.registry.launch(spec),change);
    assert.throws(()=>p.registry.publication(spec,spec.diff),change);
    p.setNow(155);p.update({revision:3,observedAt:155,validUntil:250});
    assert.equal(p.registry.launch(spec).projectEnabled,true);
  }
});
