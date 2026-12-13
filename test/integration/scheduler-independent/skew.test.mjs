import assert from 'node:assert/strict';
import test from 'node:test';
import { setup, send, finish, audit, sql, short, other, tickets, sample, services, count, DatabaseSync } from './fixture.mjs';

for (const [caseName,sequence,remaining] of [
  ['reduced numeric value',2,1],
  ['missing numeric value',2,null],
  ['conflicting numeric replay',1,1],
  ['more recent topology',2,4],
  ['numeric zero',2,0],
])test('skewed observer: '+caseName+' fences a stale sibling until fresh measurement',async t=>{
  const f=await setup(t,{short:3});
  f.flags.live=true;
  const current=await send(f);
  assert.equal(current.kind,'committed');
  for(let n=0;n<100&&f.s.view().activeJobs[0]?.state!=='active';n++)await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.s.view().activeJobs[0]?.state,'active');
  const peer=await services();
  const b=f.open(f.path,f.s.position(),peer.services);
  peer.time.value=101;
  b.observe({observation:sample(other,{sequence:2,observedAt:101}),source:'official',remaining:5});
  const observation=sample(short,{sequence,observedAt:sequence===1?99:100,
    topologyRevision:caseName==='more recent topology'?2:1});
  // Only the controller clocks differ; the normalized observation is at or
  // behind BOTH clocks, and newer than or conflicting with the saved reading.
  assert.throws(()=>f.s.observe({observation,remaining,source:'official'}),/quota_clock/);
  assert.equal(sql(f.path,'SELECT high FROM control')[0].high,101);
  const window=JSON.parse(sql(f.path,'SELECT gate FROM windows WHERE pool=?',short)[0].gate);
  const stale=await b.dispatch(tickets[1],audit);
  await stale.done;
  const charges=sql(f.path,'SELECT state FROM holds');
  t.diagnostic(JSON.stringify({caseName,window,stale:stale.kind,spawns:peer.spawns,charges}));
  f.time.value=101;
  f.flags.live=false;
  f.handles.get(current.intent.attemptId).finish();
  assert.equal((await current.done).kind,'settled');
  assert.equal(stale.kind,'hold','older capacity was still spendable after a restrictive or conflicting observation');
  assert.deepEqual(charges,[{state:'held'}]);
  assert.equal(peer.spawns.length,0);
  f.reopen();
  assert.equal((await send(f,1)).kind,'hold');
  if(caseName==='more recent topology')return;
  // A newer, measured, authenticated observation may recover. A mere
  // clock correction, or an unmeasured status-only read, may not.
  const fresh=sample(short,{sequence:3,observedAt:101});
  f.observations[1][0]=fresh;
  await f.refresh(1);
  assert.equal((await send(f,1)).kind,'hold');
  f.s.observe({observation:fresh,remaining:3,source:'official'});
  await finish(send(f,1));
});

for (const phase of ['spawn','activate'])test('progress before '+phase+' during continuous unrelated SQLite updates',async t=>{
  const f=await setup(t,{short:3});
  const writer=f.open(f.path,f.s.position());
  const account=f.manager.forDispatch.bind(f.manager);
  const exec=DatabaseSync.prototype.exec;
  let inTransaction=()=>true,updating=false,writes=0;
  DatabaseSync.prototype.exec=function(command) {
    const result=exec.call(this,command);
    if(!updating && command==='BEGIN IMMEDIATE' && this.location()===f.path) inTransaction=()=>this.isTransaction;
    return result;
  };
  f.manager.forDispatch=(route,agent)=>{
    const current=account(route,agent);
    if(agent.id!==f.agent[0].id || inTransaction() || (phase==='spawn')!==(!f.spawns.length)
      || !count(f.path,'launches'))return current;
    updating=true;
    try{
      // A different client with an independent physical pool makes progress
      // during every authority refresh. This must not consume our one shot.
      writer.observe({observation:sample(other,{observedAt:100,sequence:2+(writes++)}),source:'official',remaining:2});
    }finally{updating=false;}
    return current;
  };
  let d,done;
  try{d=await send(f);done=await d.done;}
  finally{DatabaseSync.prototype.exec=exec;f.manager.forDispatch=account;}
  t.diagnostic(JSON.stringify({phase,writes,done:done?.kind,reason:done?.reason,spawns:f.spawns,active:f.activations}));
  assert.ok(writes>0);
  assert.equal(done.kind,'settled','unrelated commits consumed the one-shot launch right');
  assert.equal(f.spawns.length,1);
  assert.equal(f.activations.length,1);
  assert.equal(count(f.path,"holds WHERE state='used'"),1);
  assert.equal(count(f.path,'cleared'),1);
});
