// A local simulation starts after a *test-only* synthetic user has decided.
// We inspect rejection paths, never any actual external approval or GitHub.
import test from 'node:test';
import assert from 'node:assert/strict';
import {bench,panel,advice,task,review,option,reviewPath,eventually} from './bench.mjs';

test('two accepted test reports, one clicked decision: expiry re-opens that decision without inheriting permission',async t=>{
  const r=await bench(t);
  await r.choose(2,'verify');
  await r.choose(18,'approve');
  const before=r.read(),m=r.menu();
  assert.equal(review(before,18).approval,'granted');
  assert.equal(review(before,2).approval,'pending');
  assert.notEqual(review(before,18).diff.head,review(before,2).diff.head);
  assert.equal(advice(before,m,18).next,'publish');
  assert.equal(advice(before,m,2).next,'approve');
  const p=await panel(t,r),old=option(before,p.state().menu,18,'publish');
  const request=r.select(18,'publish');
  r.time.now=review(before,18).approvalExpiresAt;
  const after=r.read();
  assert.equal(after.cursor,before.cursor);
  assert.equal(review(after,18).approval,'stale');
  p.show(after);
  await eventually(()=>p.state().stage==='ready');
  const fresh=p.state().menu;
  assert.equal(advice(after,fresh,18).next,'approve');
  assert.equal(advice(after,fresh,2).next,'approve');
  assert.match(reviewPath(after,fresh,review(after,18),false)[3].text,/確認待ち|再承認/);
  assert.equal(option(after,fresh,18,'publish').available,false);
  await p.controller.send(old);
  assert.equal(p.posts.length,0);
  assert.notEqual((await r.actions.execute(r.grant,request)).status,'applied');
  assert.equal(task(r.read(),18).id,task(before,18).id);
  assert.equal(r.metrics().pushes,0);assert.equal(r.metrics().drafts,0);
});

test('withdrawing operator or independent evidence after a synthetic decision stops the next effect',async t=>{
  const r=await bench(t);
  await r.choose(18,'approve');
  const s=r.read();
  const denied={...r.grant,capabilities:r.capabilities.filter(x=>x!=='publish')};
  assert.ok(!r.menu(denied).actions.some(o=>o.kind==='publish'));
  assert.notEqual(advice(s,r.menu(denied),18).next,'publish');
  const selection=r.select(18,'publish');
  assert.notEqual((await r.actions.execute(denied,selection)).status,'applied');
  r.faults.missingReview=true;
  assert.notEqual((await r.actions.execute(r.grant,r.select(18,'publish'))).status,'applied');
  assert.equal(review(r.read(),18).draftPrId,null);
  assert.equal(r.metrics().pushes,0);assert.equal(r.metrics().drafts,0);
});

test('a different current HEAD cannot consume an earlier synthetic decision as authority to publish',async t=>{
  const r=await bench(t);
  await r.choose(18,'approve');
  const current=r.read(),intent=r.select(18,'publish');
  assert.equal(review(current,18).approval,'granted');
  r.faults.headChanged=true;
  const result=await r.actions.execute(r.grant,intent);
  assert.notEqual(result.status,'applied');
  assert.equal(review(r.read(),18).draftPrId,null);
  assert.equal(r.metrics().pushes,0);assert.equal(r.metrics().drafts,0);
});
