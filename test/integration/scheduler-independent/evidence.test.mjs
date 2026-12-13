import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { setup, send, finish, audit, repo, tickets, limited, short, sql, event, next, count, admissionFor } from './fixture.mjs';

test('restore: the same generation with more commits on a different branch is not the anchored cohort',async t=>{
  const f=await setup(t);
  const replica=join(f.dir,'fork.db');
  const backup=await f.s.backup(replica);
  const detached=f.open(replica,backup.position);
  await f.s.control(repo(0),'disable',audit);
  const mustContain=f.s.position();
  await detached.control(repo(1),'pause',audit);
  await detached.control(repo(1),'resume',audit);
  const latest=detached.position();
  assert.equal(latest.generation,mustContain.generation);
  assert.ok(latest.revision>mustContain.revision);
  assert.equal(detached.view().repositories[0].status,'enabled');
  f.close(detached);
  t.diagnostic('disabled at revision '+mustContain.revision+', enabled on divergent revision '+latest.revision);
  assert.throws(()=>f.open(replica,mustContain),'accepted unrelated longer history without the disable operation');
});

test('shared pool: normalized limit first observed after waiting for the repo lane survives denied booking',async t=>{
  const f=await setup(t,{short:3});
  const reader=f.open(f.path,f.s.position());
  const entered=Promise.withResolvers(),unblock=Promise.withResolvers(),observed=Promise.withResolvers();
  const writer=admissionFor(f.path)(repo(0),async()=>{entered.resolve();await unblock.promise;});
  await entered.promise;
  const original=f.manager.forDispatch.bind(f.manager);
  let reads=0;
  f.manager.forDispatch=(route,who)=>{
    const sample=original(route,who);
    if (who.id===f.agent[0].id) {reads++;observed.resolve();}
    return sample;
  };
  const booking=send(f);
  try {
    await observed.promise;
    // Before A takes its repo lock, its current official backend reports a
    // provider-level limit. B still has the previous, unexpired positive reading.
    f.observations[0][0]=limited();
    await f.refresh(0);
  } finally {unblock.resolve();await writer;}
  const a=await booking;
  assert.equal(a.kind,'hold');
  assert.ok(reads>=2);
  const gate=JSON.parse(sql(f.path,'SELECT gate FROM windows WHERE pool=?',short)[0].gate);
  const b=await reader.dispatch(tickets[1],audit);
  await b.done;
  t.diagnostic(JSON.stringify({reads,a,b:b.kind,window:gate.sample.observation,spawns:f.spawns}));
  assert.equal(b.kind,'hold','shared pool was not fenced when A saw a new limit in admission');
  assert.equal(f.spawns.length,0);
  await finish(send(f,2));
});

test('shared pool: a late contradictory quota signal does not let a sibling use obsolete authority',async t=>{
  const f=await setup(t,{short:3});
  const intent=await finish(send(f));
  const result=await f.s.ingest(intent,[event(intent.attemptId,1,'quota',{observation:limited()})],audit);
  const gate=JSON.parse(sql(f.path,'SELECT gate FROM windows WHERE pool=?',short)[0].gate);
  const b=await send(f,1);
  await b.done;
  t.diagnostic(JSON.stringify({ingest:result.kind,status:f.s.view().repositories[0],b:b.kind,window:gate.sample.observation,spawns:f.spawns}));
  assert.equal(result.kind,'hold');
  assert.equal(b.kind,'hold','late current-topology negative was ignored after its sender settled');
  await finish(send(f,2));
});

test('shared pool: new negative when launch is re-authorized blocks a stale sibling even after cancellation',async t=>{
  const f=await setup(t,{short:3});
  const original=f.manager.forDispatch.bind(f.manager);
  let beforeLaunch=false;
  f.manager.forDispatch=(route,who)=>{
    const sample=original(route,who);
    if (who.id===f.agent[0].id && f.s.view().activeJobs.length){
      beforeLaunch=true;
      sample.observations[0]=limited();
    }
    return sample;
  };
  const a=await send(f);
  assert.equal(a.kind,'committed');
  assert.equal((await a.done).kind,'hold');
  assert.equal(beforeLaunch,true);
  assert.deepEqual(f.spawns,[]);
  const cancellation=await f.s.cancel(a.intent,audit);
  assert.equal(cancellation.kind,'settled',JSON.stringify(cancellation));
  const b=await send(f,1);
  await b.done;
  t.diagnostic(JSON.stringify({b:b.kind,spawns:f.spawns}));
  assert.equal(b.kind,'hold','provider limit was rolled back on launch denial');
});

test('manual review of a settled attempt must not corrupt the current attempt across restore',async t=>{
  const f=await setup(t,{short:3});
  const prior=await finish(send(f));
  f.flags.live=true;
  f.services.recovery=binding=>({binding,currentPolicyRevision:2,observedAt:100,validUntil:150,
    evidenceRef:'operator-request',reason:{kind:'human_recovery',actorId:'reviewer'}});
  const active=await f.s.dispatch(next(0,1,prior),audit);
  assert.equal(active.kind,'committed',JSON.stringify(active));
  for(let n=0;n<100 && f.s.view().activeJobs[0]?.state!=='active';n++) await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.s.view().activeJobs[0]?.state,'active');
  const current=sql(f.path,'SELECT * FROM tasks WHERE id=?',active.intent.taskId);
  const outcome={kind:'failed',error:{kind:'quota_limited',poolId:short,resetsAt:125,evidence:'structured',diagnosticRef:'synthetic'}};
  const result=await f.s.ingest(prior,[event(prior.attemptId,1,'complete',{outcome})],audit);
  assert.equal(result.kind,'hold');
  assert.equal(f.s.view().repositories[0].review,true);
  assert.deepEqual(sql(f.path,'SELECT * FROM tasks WHERE id=?',active.intent.taskId),current);
  assert.equal(count(f.path,'cleared WHERE repo=?',repo(0)),1);
  const restored=f.open(f.path,f.s.position());
  assert.equal(restored.view().repositories[0].review,true);
  assert.equal(restored.view().activeJobs[0].intent.attemptId,active.intent.attemptId);
  f.flags.live=false;
  f.handles.get(active.intent.attemptId).finish();
  await active.done;
  assert.equal((await f.s.dispatch(next(0,2),audit)).kind,'hold');
  assert.equal(f.spawns.length,2);
});
