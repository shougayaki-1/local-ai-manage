import assert from 'node:assert/strict';
import test from 'node:test';
import { realpathSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { setup, send, finish, audit, repo, tickets, count, expectEmpty, sql, ledger, DatabaseSync,
  SQLiteExecutionStore, QuotaManager, admissionFor, sample, short } from './fixture.mjs';

// Faults are transient wrappers in this isolated Node test process, scoped to
// the fresh on-disk fixture only. No product hooks or permanent SQL changes.
function onCommit(f, select, when, fn) {
  const path=realpathSync(f.path);
  const original=DatabaseSync.prototype.exec;
  let hit=0;
  DatabaseSync.prototype.exec=function(command){
    if (hit || command!=='COMMIT' || this.location()!==path || !this.prepare(select).get()) {
      return original.call(this,command);
    }
    hit++;
    if(when==='before') fn();
    const result=original.call(this,command);
    if(when==='after') fn();
    return result;
  };
  return ()=>{DatabaseSync.prototype.exec=original;assert.equal(hit,1,'did not reach cut '+select);};
}

for(const cut of ['quota','domain','outer-commit'])test('rollback of '+cut+' after writes: committed reader never exposes partial state',async t=>{
  const f=await setup(t);
  const standby=f.open(f.path,f.s.position());
  let snapshot;
  function stop(){
    snapshot=[f.s.view(),standby.view(),ledger(f.path)];
    throw new Error('synthetic write failure');
  }
  let reset;
  if(cut==='outer-commit') reset=onCommit(f,'SELECT 1 FROM dispatches','before',stop);
  else {
    const [C,method]=cut==='quota'?[QuotaManager,'bind']:[SQLiteExecutionStore,'reserveBound'];
    const original=C.prototype[method];
    C.prototype[method]=function(...args) { original.apply(this,args);stop(); };
    reset=()=>{C.prototype[method]=original;};
  }
  let result;
  try { result=await send(f); } finally {reset();}
  assert.ok(snapshot);
  assert.equal(result.kind,'hold');
  assert.deepEqual(f.spawns,[]);
  assert.deepEqual(snapshot,[f.s.view(),standby.view(),ledger(f.path)]);
  assert.equal(snapshot[0].status,'idle');
  expectEmpty(f.path);
  f.reopen();
  expectEmpty(f.path);
  await finish(send(f,1));
  assert.equal(f.spawns.length,1);
});

test('acknowledgement lost after outer booking commit: rediscover exact pending attempt, explicit verified compensation',async t=>{
  const f=await setup(t);
  const standby=f.open(f.path,f.s.position());
  let after;
  const release=onCommit(f,'SELECT 1 FROM dispatches','after',()=>{
    after=[standby.view(),ledger(f.path)];
    throw new Error('synthetic missing commit response');
  });
  let lost;
  try { lost=await send(f); } finally { release(); }
  assert.equal(lost.kind,'hold');
  assert.equal(after[0].activeJobs.length,1);
  assert.equal(after[1].units,2);
  assert.equal(after[1].holds,1);
  assert.equal(after[1].attempts,1);
  assert.equal(after[1].ownership,1);
  assert.equal(after[1].launches,0);
  const intent=after[0].activeJobs[0].intent;
  assert.deepEqual(lost.intent,intent);
  assert.equal(f.spawns.length,0);
  f.reopen();
  assert.deepEqual((await send(f)).intent,intent);
  assert.equal((await send(f,1)).kind,'hold');
  assert.equal((await f.s.recover(intent,audit)).kind,'hold');
  assert.equal(count(f.path,'holds'),1);
  assert.equal(f.spawns.length,0);
  f.flags.proof=false;
  assert.equal((await f.s.cancel(intent,audit)).kind,'hold');
  f.reopen();
  assert.equal((await send(f,1)).kind,'hold');
  assert.equal(count(f.path,"holds WHERE state='held'"),1);
  assert.equal(f.spawns.length,0);
  f.flags.proof=true;
  assert.equal((await f.s.recover(intent,audit)).kind,'settled');
  assert.equal(count(f.path,"holds WHERE state='unused'"),1);
  assert.equal(count(f.path,'cleared'),1);
  await finish(send(f,1));
  assert.equal(f.spawns.length,1);
});

test('lost spent-journal COMMIT after gate release: quarantine until independent no-effects fence',async t=>{
  const f=await setup(t,{proof:false});
  const release=onCommit(f,"SELECT 1 FROM launches WHERE json_extract(state,'$.decision.kind')='spent'",'after',
    ()=>{throw new Error('synthetic missing spend response');});
  let d;
  try { d=await send(f);assert.equal(d.kind,'committed');assert.equal((await d.done).kind,'hold'); }
  finally { release(); }
  assert.deepEqual(f.spawns,[]);
  f.reopen();
  const {intent}=d;
  assert.equal((await f.s.recover(intent,audit)).kind,'hold');
  assert.equal((await send(f,1)).kind,'hold');
  assert.equal((await send(f)).kind,'hold');
  assert.equal(count(f.path,'dispatches WHERE active=1'),1);
  f.flags.proof=true;
  const done=await f.s.recover(intent,audit);
  assert.equal(done.kind,'settled',JSON.stringify(done));
  assert.equal(count(f.path,"holds WHERE state='unused'"),1);
  assert.equal(f.spawns.length,0);
  f.reopen();
  await finish(send(f,1));
});

test('lost activation response: independent proof and exact archived events, no second invocation',async t=>{
  const f=await setup(t,{proof:false});
  f.flags.holdAck=true;
  const d=await send(f);
  assert.equal(d.kind,'committed');
  for(let n=0;n<200 && !f.activations.length;n++)await new Promise(r=>setImmediate(r));
  assert.equal(f.activations.length,1);
  const {intent}=d;
  f.handles.get(intent.attemptId).ack.reject(new Error('fixture response loss'));
  assert.equal((await d.done).kind,'hold');
  f.reopen();
  assert.equal((await f.s.recover(intent,audit)).kind,'hold');
  assert.equal((await send(f)).kind,'hold');
  assert.equal((await send(f,1)).kind,'hold');
  assert.equal(count(f.path,'dispatches WHERE active=1'),1);
  assert.equal(f.spawns.length,1);
  const {workerId,ownerEpoch,reservationId,fence,attemptId}=intent;
  f.services.feed={
    async launch(channel){return {...channel,receipt:{workerId,ownerEpoch,reservationId,fence,attemptId,
      launchIntent:intent,effectiveRoute:tickets[0].spec.route,kind:'started'}};},
    async event(channel,seq){return {...channel,event:{version:1,attemptId,sequence:seq,occurredAt:100,
      kind:'complete',outcome:{kind:'interrupted'}}};},
  };
  f.flags.proof=true;
  const r=await f.s.recover(intent,audit);
  assert.equal(r.kind,'settled',JSON.stringify(r));
  f.reopen();
  assert.equal(count(f.path,'cleared'),1);
  assert.equal(count(f.path,"holds WHERE state='used'"),1);
  assert.equal(count(f.path,'deliveries WHERE ack=0'),0);
  assert.equal(f.spawns.length,1);
});

test('lost settlement response after COMMIT: repeated recovery settles once, no refund',async t=>{
  const f=await setup(t);
  const release=onCommit(f,'SELECT 1 FROM dispatches WHERE active=0','after',
    ()=>{throw new Error('synthetic settlement response loss');});
  let d;
  try {d=await send(f);assert.equal(d.kind,'committed');await d.done;}finally{release();}
  f.reopen();
  for(let n=0;n<2;n++) assert.equal((await f.s.recover(d.intent,audit)).kind,'settled');
  assert.equal((await send(f,1)).kind,'hold');
  assert.equal(count(f.path,'cleared'),1);
  assert.equal(count(f.path,'attempts WHERE confirmed=1'),1);
  assert.equal(count(f.path,"holds WHERE state='used'"),1);
  assert.equal(f.spawns.length,1);
});

for(const change of ['credential','project','owner','expiration','quota'])test('recheck '+change+' after commit, before irreversible launch',async t=>{
  const f=await setup(t,{expires:110});
  const release=onCommit(f,'SELECT 1 FROM dispatches','after',()=>{
    if(change==='credential') f.credentials.invalidate(tickets[0].spec.route.backend.profile.profileId);
    if(change==='project') f.projects[0].observation.state='disabled';
    if(change==='owner'){
      const runtime=f.services.runtime;
      f.services.runtime=s=>({...runtime(s),ownerEpoch:'rotated'});
    }
    if(change==='expiration') f.time.value=110;
    if(change==='quota') f.s.observe({observation:sample(short,{status:'unknown',sequence:2,observedAt:100}),
      remaining:null,source:'official'});
  });
  let d;
  try {d=await send(f);assert.equal(d.kind,'committed');assert.equal((await d.done).kind,'hold');}
  finally{release();}
  assert.deepEqual(f.spawns,[]);
  assert.deepEqual(f.activations,[]);
  assert.equal(count(f.path,"holds WHERE state='held'"),1);
  assert.equal(count(f.path,'cleared'),0);
  assert.equal(count(f.path,'dispatches WHERE active=1'),1);
});

test('preflight and unresolved ACK do not pin SQLite or admission: disable takes effect; pause is not kill',async t=>{
  const f=await setup(t,{short:4});
  const standby=f.open(f.path,f.s.position());
  const preflight=Promise.withResolvers(),entered=Promise.withResolvers();
  f.services.preflight=async spec=>{
    if (spec.attemptId===tickets[0].spec.attemptId) {entered.resolve();await preflight.promise;}
  };
  const a=send(f);
  await entered.promise;
  try {
    await standby.control(repo(0),'disable',audit);
    await finish(send(f,2));
    await assert.rejects(standby.control(repo(0),'resume',audit));
  } finally {preflight.resolve();}
  assert.equal((await a).kind,'hold');
  f.flags.live=true;
  f.flags.holdAck=true;
  const b=await send(f,1);
  assert.equal(b.kind,'committed');
  for(let n=0;n<200 && !f.handles.has(b.intent.attemptId);n++) await new Promise(r=>setImmediate(r));
  const pending=await standby.drain(repo(1),audit);
  assert.equal(pending[0].kind,'hold');
  assert.equal(count(f.path,'dispatches WHERE active=1'),1);
  assert.equal(f.stops.length,0);
  const h=f.handles.get(b.intent.attemptId);
  f.flags.live=false;
  h.accept();h.finish();
  assert.equal((await b.done).kind,'settled');
  assert.equal(f.s.view().repositories[1].status,'paused');
  assert.equal(f.spawns.length,2);
});

test('credential valid on first read, expires while waiting for lane: zero writes and no spawn',async t=>{
  const f=await setup(t,{expires:105});
  const held=Promise.withResolvers(),release=Promise.withResolvers();
  const blocker=admissionFor(f.path)(repo(0),async()=>{held.resolve();await release.promise;});
  await held.promise;
  const first=Promise.withResolvers();
  const read=f.manager.forDispatch.bind(f.manager);
  f.manager.forDispatch=(route,agent)=>{const r=read(route,agent);first.resolve();return r;};
  const d=send(f);
  try {await first.promise;await delay(10);f.time.value=105;}finally{release.resolve();await blocker;}
  assert.equal((await d).kind,'hold');
  assert.equal(f.spawns.length,0);
  expectEmpty(f.path);
});

test('elapsed time between journal commit and invocation cannot grant expired credentials',async t=>{
  const f=await setup(t,{expires:110});
  const release=onCommit(f,"SELECT 1 FROM launches WHERE json_extract(state,'$.decision.kind')='spent'",'after',
    ()=>{f.time.value=110;});
  let result;
  try{result=await send(f);assert.equal((await result.done).kind,'hold');}finally{release();}
  assert.equal(f.spawns.length,0);
  assert.equal(f.activations.length,0);
  const [row]=sql(f.path,'SELECT state FROM launches');
  assert.ok(!JSON.parse(row.state).decision.process);
});
