import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, intercept, startSession, scoped, account, project, positionOf, audit, tickets, sql, short,
  sample, other, repo, id, DatabaseSync } from './display-fixture.mjs';
import { load,tick } from './wire-fixture.mjs';
import { next,event } from '../scheduler-independent/fixture.mjs';

const {decodeSnapshot}=await load('src/v2/runtime-status/decode.ts');
const {SchedulerDatabase}=await load('src/v2/sqlite/database.ts');

test('41001 has its own provenance, cannot be adopted as 36001, and GET never creates or mutates a record',async t=>{
  const f=await fixture(t);
  assert.equal(sql(f.file,'PRAGMA application_id')[0].application_id,41001);
  const stamp=positionOf(f.file);
  assert.throws(()=>new SchedulerDatabase(f.file,f.pos()));
  const a=await f.read(),b=await f.read();
  assert.deepEqual(a,b);
  assert.equal(a.source,'synthetic');
  assert.equal(a.readOnly,true);
  assert.equal(a.observedAt,f.time.value);
  assert.equal(a.revision,stamp.revision);
  assert.equal(a.generation,stamp.generation);
  assert.equal(a.cursor,stamp.cursor);
  assert.deepEqual(positionOf(f.file),stamp);
  assert.equal(a.projects.length,3);
  assert.equal(a.accounts.length,3);
  assert.equal(a.agents.length,3);
  assert.equal(a.quota.length,3);
  assert.deepEqual(a.tasks,[]);
  assert.deepEqual(f.spawns,[]);
});

test('the display uses committed facts, not in-memory Project, mutable return values or Account callbacks',async t=>{
  const f=await fixture(t);
  const initial=await f.read();
  const view=await f.read();
  view.projects.splice(0,1);
  view.accounts[0].auth='denied';
  f.projects[0].project.repository.fullName='synthetic/changed';
  f.services.runtime=()=>{throw new Error('not available while displaying');};
  f.manager.forDispatch=()=>{throw new Error('no credential observation during GET');};
  assert.deepEqual(await f.read(),initial);
  f.time.value=150;
  const stale=await f.read();
  assert.equal(stale.revision,initial.revision);
  assert.equal(stale.cursor,initial.cursor);
  assert.equal(stale.observedAt,150);
  assert.ok(stale.agents.every(agent=>agent.freshness==='stale'));
  assert.ok(stale.quota.every(pool=>pool.freshness==='stale'));
  assert.deepEqual(decodeSnapshot(stale,initial,150),stale);
});

test('independent session: exact Scheduler WAL, private references stay out, unmeasured pulse and release reconcile',async t=>{
  const f=await fixture(t);
  const run=await startSession(f);
  const live=await f.read();
  const attempt=live.tasks[0].attempt;
  assert.equal(attempt.id,run.spec.attemptId);
  assert.equal(attempt.reservation,'active');
  assert.equal(attempt.session.id,run.session.id);
  assert.equal(attempt.session.progressEvents,1);
  assert.equal(attempt.session.lastSequence,2);
  assert.equal(live.tasks[0].status,'running');
  assert.equal(live.quota.find(q=>q.id===short).held,1);
  assert.equal(live.cursor,positionOf(f.file).cursor);
  assert.equal(attempt.effectiveRoute.model,run.spec.route.model);
  assert.equal(attempt.effectiveRoute.effort,run.spec.route.effort);
  const json=JSON.stringify(live);
  for(const item of ['nonpublic-native-session','nonpublic-raw-events',run.spec.fence,run.spec.worktree.identity,
    JSON.stringify(run.spec.sessionNamespace),'nativeId','messageRef','gitCommonDirIdentity','credentialRef','prompt','subject','billingScope']){
    assert.equal(json.includes(item),false,'non-display metadata: '+item);
  }
  const hiding=JSON.stringify(await f.display.publicStatus());
  for(const item of [run.spec.attemptId,run.session.id,run.spec.scope.projectId,run.spec.scope.issueId,account(0),
    'nonpublic-native-session','fixture/independent','合成アカウント','model','worktree','quota','agentId','cursor']){
    assert.equal(hiding.includes(item),false,'private value in public projection');
  }
  const scopedView=await f.read(scoped([2]));
  assert.deepEqual(scopedView.projects.map(row=>row.id),[project(2)]);
  assert.deepEqual(scopedView.accounts.map(row=>row.id),[account(2)]);
  assert.deepEqual(scopedView.tasks,[]);
  assert.deepEqual(scopedView.quota.map(q=>q.id),[other]);
  assert.equal(live.tasks[0].telemetry.freshness,'unmeasured');
  assert.equal(live.tasks[0].telemetry.heartbeatAt,null);
  assert.equal((await run.finish()).kind,'settled');
  const finished=await f.read();
  assert.equal(finished.tasks[0].attempt.reservation,'released');
  assert.equal(finished.tasks[0].attempt.gateConfirmed,true);
  assert.equal(finished.tasks[0].attempt.pendingReports,0);
  assert.equal(finished.quota.find(q=>q.id===short).held,0);
  assert.equal(finished.cursor,positionOf(f.file).cursor);
});

test('failed booking and pre-commit peek: no active job, attempt, provisional charge or launch in the projection',async t=>{
  const f=await fixture(t);
  let during,stamp;
  const done=intercept(f,'SELECT 1 FROM dispatches WHERE active=1',()=>{
    stamp=positionOf(f.file);
    during=f.read();throw new Error('uncommitted synthetic booking');
  });
  let result;
  try{result=await f.s.dispatch(tickets[0],audit);}finally{done();}
  const before=await during;
  assert.equal(result.kind,'hold');
  assert.equal(before.cursor,stamp.cursor);
  assert.deepEqual(before.tasks,[]);
  assert.equal(before.quota.find(q=>q.id===short).held,0);
  const after=await f.read();
  assert.deepEqual(after.tasks,[]);
  assert.equal(after.quota.find(q=>q.id===short).held,0);
  assert.equal(after.projects.find(p=>p.id===project(0)).gate,'idle');
  assert.equal(sql(f.file,'SELECT COUNT(*) AS n FROM dispatches')[0].n,0);
  assert.equal(f.spawns.length,0);
});

test('read-only handle has no operation port and continuity refers to an exact committed predecessor',async t=>{
  const f=await fixture(t);
  for(const key of ['dispatch','catalog','queue','review','pulse','control','setPaused','ingest','reserve','update']){
    assert.equal(typeof f.display[key],'undefined');
  }
  const before=await f.read();
  assert.equal(f.display.continuous(before.cursor,before.revision),true);
  assert.equal(f.display.continuous(before.cursor.replace(/:[0-9a-f]{64}$/,':'+('0'.repeat(64))),before.revision),false);
  await f.s.control(repo(2),'pause',audit);
  const mid=await f.read();
  assert.equal(f.display.continuous(before.cursor,mid.revision),mid.revision-before.revision===1);
  await f.s.control(repo(2),'enable',audit);
  const after=await f.read();
  assert.equal(f.display.continuous(before.cursor,after.revision),false);
  assert.equal(f.display.continuous(after.cursor,before.revision),false);
});

test('a committed queue describes shared capacity denial without inferring launch or mutating the catalog',async t=>{
  const f=await fixture(t,{rows:rows=>rows.map((entry,i)=>({...entry,initialTask:tickets[i].task}))});
  const waiting=await f.read();
  assert.deepEqual(waiting.tasks.map(x=>x.status),['queued','queued','queued']);
  assert.equal(waiting.tasks.some(x=>x.attempt),false);
  const run=await startSession(f);
  const blocked=await f.s.dispatch(tickets[1],audit);
  assert.equal(blocked.kind,'hold');
  assert.equal(f.spawns.length,1);
  const view=await f.read();
  const lost=view.tasks.find(row=>row.id===tickets[1].task.id);
  assert.ok(lost);
  assert.equal(lost.attempt,null);
  assert.equal(lost.waitReason,'quota_wait');
  assert.equal(view.tasks.filter(row=>row.attempt).length,1);
  assert.equal(view.quota.find(q=>q.id===short).held,1);
  assert.equal(sql(f.file,'SELECT COUNT(*) AS n FROM reservations')[0].n,1);
  assert.equal((await run.finish()).kind,'settled');
});

test('quota-limited completion distinguishes the stop reason from a generic failure or a local hold',async t=>{
  const f=await fixture(t);
  f.flags.outcome={kind:'failed',error:{kind:'quota_limited',poolId:short,resetsAt:125,evidence:'structured',diagnosticRef:'synthetic-limited'}};
  const run=await f.s.dispatch(tickets[0],audit);
  assert.equal(run.kind,'committed');
  assert.equal((await run.done).kind,'settled');
  const view=await f.read();
  const task=view.tasks.find(r=>r.id===tickets[0].task.id);
  assert.equal(task.status,'quota_wait');
  assert.equal(task.stopReason,'quota_limited');
  assert.equal(task.waitReason,'quota_wait');
  assert.equal(view.quota.find(q=>q.id===short).status,'limited');
  assert.equal(JSON.stringify(view).includes('synthetic-limited'),false);
});

test('a clock-skewed provisional number is not presented as usable credit',async t=>{
  const f=await fixture(t);
  f.time.value=101;
  f.s.observe({observation:sample(other,{sequence:2,observedAt:101}),source:'official',remaining:5});
  f.time.value=100;
  assert.throws(()=>f.s.observe({observation:sample(short,{sequence:2,observedAt:100}),source:'official',remaining:4}));
  f.time.value=101;
  const provisional=(await f.read()).quota.find(q=>q.id===short);
  t.diagnostic(JSON.stringify(provisional));
  assert.equal(provisional.remaining,null,'the scheduler itself cannot spend this provisional count');
  assert.notEqual(provisional.freshness,'current');
});

test('catalog entries and declared scope stay bound to the immutable synthetic installation',async t=>{
  let rows;
  const f=await fixture(t,{rows:initial=>(rows=initial)});
  await f.s.control(repo(0),'disable',audit);
  rows[0].alias='new alias';
  rows[0].project.repository.fullName='synthetic/modified';
  const view=await f.read();
  assert.equal(view.accounts.find(a=>a.id===account(0)).alias,'合成アカウント 0');
  assert.equal(view.projects.find(a=>a.id===project(0)).repository,'fixture/independent-0');
  assert.equal(view.projects.find(a=>a.id===project(0)).status,'disabled');
  const unauthorized=await f.read(scoped([1]));
  assert.equal(unauthorized.projects.some(p=>p.id===project(0)),false);
  assert.equal(unauthorized.accounts.some(a=>a.id===account(0)),false);
  assert.equal(JSON.stringify(unauthorized).includes('fixture/independent-0'),false);
  assert.equal(sql(f.file,'SELECT COUNT(*) AS n FROM holds')[0].n,0);
  const db=new DatabaseSync(f.file,{readOnly:true});
  try{assert.equal(db.prepare('PRAGMA application_id').get().application_id,41001);}finally{db.close();}
});

for(const signal of ['unknown','unmeasured'])test('quota ages safely on the same revision: '+signal,async t=>{
  const f=await fixture(t);
  const observation=sample(short,{sequence:2,observedAt:100,validUntil:121,status:signal==='unknown'?'unknown':'available'});
  f.s.observe({observation,source:'official',remaining:null});
  const first=await f.read();
  const previous=first.quota.find(q=>q.id===short);
  assert.equal(previous.remaining,null);
  assert.equal(previous.freshness,signal);
  f.time.value=121;
  const aged=await f.read();
  assert.equal(first.cursor,aged.cursor);
  assert.equal(aged.quota.find(q=>q.id===short).remaining,null);
  assert.deepEqual(decodeSnapshot(aged,first,121),aged,'normal expiry must not freeze the display');
});

test('a sealed candidate is not invented verification, approval or publication',async t=>{
  const f=await fixture(t);
  const {spec}=tickets[0];
  const checkpoint={id:id(49707),attemptId:spec.attemptId,scope:spec.scope,worktree:spec.worktree,revision:1,
    diff:{...spec.diff,head:'independent-candidate',digest:'sha256:result'},artifactDigest:'sha256:private-fixture',
    status:'sealed',remainingWork:['nonpublic-decision-record']};
  f.flags.outcome={kind:'candidate',checkpointId:checkpoint.id};
  const run=await f.s.dispatch(tickets[0],audit);
  await run.done;
  f.services.feed={async seal(binding){return {...binding,checkpoint};}};
  assert.equal((await f.s.recover(run.intent,audit)).kind,'settled');
  const view=await f.read();
  assert.equal(view.reviews.length,1);
  const review=view.reviews[0];
  assert.equal(review.checkpointId,checkpoint.id);
  const {base,head,digest}=checkpoint.diff;
  assert.deepEqual(review.diff,{base,head,digest});
  assert.equal(review.verification,'unmeasured');
  assert.equal(review.approval,'unmeasured');
  assert.equal(review.draftPrId,null);
  assert.equal(JSON.stringify(view).includes('nonpublic-'),false);
});
test('one WAL snapshot: a second writer commits between reading the scheduler stamp and quota',async t=>{
  const f=await fixture(t);
  const before=await f.read();
  const original=DatabaseSync.prototype.prepare;
  let raced=0;
  DatabaseSync.prototype.prepare=function(statement){
    if(!raced && this.location()===f.file && this.isTransaction && /SELECT gate FROM windows WHERE pool=/.test(statement)){
      raced++;
      f.s.observe({observation:sample(short,{observedAt:100,sequence:2}),remaining:8,source:'official'});
    }
    return original.call(this,statement);
  };
  let during;
  try{during=await f.read();}finally{DatabaseSync.prototype.prepare=original;}
  assert.equal(raced,1);
  const after=await f.read();
  assert.deepEqual(during,before);
  assert.ok(after.revision>before.revision);
  assert.equal(after.quota.find(q=>q.id===short).remaining,8);
  assert.equal(after.cursor,positionOf(f.file).cursor);
});

test('scope missing a required account is denied rather than projecting an unapproved route',async t=>{
  const f=await fixture(t);
  const p=f.pos();
  await assert.rejects(f.read({projects:[project(1)],accounts:[account(2)]}));
  assert.deepEqual(f.pos(),p);
});


test('absence of runtime and account observations is unavailable, not a zero sample or a current authority',async t=>{
  const f=await fixture(t,{rows:rows=>rows.map((row,n)=>n===1?{...row,account:null,runtime:null}:row)});
  const view=await f.read(scoped([1]));
  const observed=view.accounts[0];
  assert.equal(observed.auth,'unavailable');
  assert.equal(observed.freshness,'unavailable');
  assert.equal(observed.observedAt,null);
  assert.equal(view.agents[0].kind,'unknown');
  assert.equal(view.agents[0].availability,'unknown');
  assert.equal(view.agents[0].freshness,'unavailable');
  assert.equal(view.agents[0].observedAt,null);
});

test('a reader timeline holds back a backward observation even if a new WAL commit exists',async t=>{
  const f=await fixture(t);
  f.time.value=117;
  const floor=await f.read();
  f.time.value=116;
  await assert.rejects(f.read());
  f.time.value=117;
  const fresh=await f.read();
  assert.deepEqual(fresh,floor);
  f.time.value=115;
  await f.s.control(repo(1),'pause',audit);
  await assert.rejects(f.read());
  f.time.value=118;
  const committed=await f.read();
  assert.ok(committed.revision>floor.revision);
  assert.equal(committed.projects.find(p=>p.id===project(1)).status,'paused');
});

test('without termination proof the launch-authorized Gate is still occupied and the reservation stays held',async t=>{
  const f=await fixture(t,{proof:false});
  const run=await f.s.dispatch(tickets[0],audit);
  assert.equal(run.kind,'committed');
  assert.equal((await run.done).kind,'hold');
  const snapshot=await f.read();
  assert.equal(snapshot.tasks[0].recovery,'reconciling');
  assert.equal(snapshot.tasks[0].attempt.gateConfirmed,false);
  assert.notEqual(snapshot.tasks[0].attempt.reservation,'released');
  const owned=JSON.parse(sql(f.file,'SELECT state FROM ownership WHERE repo=?',repo(0))[0].state);
  assert.equal(owned.run.phase,'released','launch permission is not a Gate clear receipt');
  assert.equal(sql(f.file,'SELECT COUNT(*) AS n FROM cleared WHERE repo=?',repo(0))[0].n,0);
  assert.ok(['released','reconciling'].includes(snapshot.projects[0].gate));
  assert.equal(snapshot.quota.find(q=>q.id===short).held,1);
  assert.deepEqual(f.display.publicStatus(),{version:1,status:'reconciling'});
});

test('late contradictory evidence is visible as a repository fence, not as the current task or another session',async t=>{
  const f=await fixture(t,{shortCapacity:3});
  const initial=await f.s.dispatch(tickets[0],audit);
  assert.equal(initial.kind,'committed');
  assert.equal((await initial.done).kind,'settled');
  f.flags.live=true;
  f.services.recovery=binding=>({binding,currentPolicyRevision:2,observedAt:100,validUntil:150,
    evidenceRef:'operator-request',reason:{kind:'human_recovery',actorId:'reviewer'}});
  const active=await f.s.dispatch(next(0,1,initial.intent),audit);
  assert.equal(active.kind,'committed');
  try{
    for(let i=0;i<100 && f.s.view().activeJobs[0]?.state!=='active';i++)await tick();
    assert.equal(f.s.view().activeJobs[0]?.state,'active');
    const before=await f.read();
    const outcome={kind:'failed',error:{kind:'quota_limited',poolId:short,resetsAt:125,evidence:'structured',
      diagnosticRef:'nonpublic-previous-diagnostic'}};
    const old=event(initial.intent.attemptId,1,'complete',{outcome});
    assert.equal((await f.s.ingest(initial.intent,[old],audit)).kind,'hold');
    const after=await f.read();
    assert.ok(after.revision>before.revision);
    assert.equal(after.projects[0].gate,'reconciling');
    assert.equal(after.tasks.length,1);
    assert.deepEqual(after.tasks,before.tasks);
    assert.equal(after.tasks[0].attempt.id,active.intent.attemptId);
    assert.equal(JSON.stringify(after).includes('nonpublic-previous-diagnostic'),false);
    const held=after.quota.find(q=>q.id===short);
    assert.notEqual(held.status,'available');
    assert.equal(held.remaining,null);
    assert.equal(f.display.publicStatus().status,'reconciling');
  }finally{
    f.flags.live=false;
    f.handles.get(active.intent.attemptId)?.finish();
    await active.done;
  }
});

test('a second queued task in an occupied repo reports that hold even after the Gate permitted a launch',async t=>{
  const f=await fixture(t,{shortCapacity:3,secondIssue:true});
  f.flags.live=true;
  const run=await f.s.dispatch(tickets[0],audit);
  assert.equal(run.kind,'committed');
  try{
    for(let i=0;i<100 && f.s.view().activeJobs[0]?.state!=='active';i++)await tick();
    assert.equal(f.s.view().activeJobs[0]?.state,'active');
    const snapshot=await f.read();
    const queued=snapshot.tasks.find(row=>row.id===id(49781));
    const occupied=snapshot.tasks.find(row=>row.id===run.intent.taskId);
    assert.equal(occupied.attempt.reservation,'active');
    assert.equal(queued.status,'queued');
    assert.equal(queued.attempt,null);
    assert.equal(queued.waitReason,'occupied');
  }finally{
    f.flags.live=false;
    f.handles.get(run.intent.attemptId)?.finish();
    await run.done;
  }
});

for(const signal of ['quota_limited','billing_blocked'])test('a late '+signal+' agrees with actual sibling admission yet leaves the isolated pool available',async t=>{
  const f=await fixture(t,{shortCapacity:4,rows:rows=>rows.map((row,i)=>i===0?row:{...row,initialTask:tickets[i].task})});
  const run=await f.s.dispatch(tickets[0],audit);
  assert.equal((await run.done).kind,'settled');
  const failure={kind:signal,evidence:'structured',diagnosticRef:'nonpublic-structured-failure',
    ...(signal==='quota_limited'?{poolId:short,resetsAt:125}:{})};
  const reported=event(run.intent.attemptId,1,'complete',{outcome:{kind:'failed',error:failure}});
  assert.equal((await f.s.ingest(run.intent,[reported],audit)).kind,'hold');
  const state=await f.read();
  const sibling=state.tasks.find(row=>row.id===tickets[1].task.id);
  const pool=state.quota.find(q=>q.id===short);
  const isolated=state.tasks.find(row=>row.id===tickets[2].task.id);
  const denied=await f.s.dispatch(tickets[1],audit);
  assert.equal(denied.kind,'hold');
  assert.equal(denied.reason,signal);
  assert.equal(f.spawns.length,1);
  const progressing=await f.s.dispatch(tickets[2],audit);
  assert.equal(progressing.kind,'committed');
  assert.equal((await progressing.done).kind,'settled');
  t.diagnostic(JSON.stringify({signal,admission:denied.reason,display:sibling.waitReason,
    pool:pool.status,remaining:pool.remaining,freshness:pool.freshness,independent:progressing.kind}));
  assert.equal(isolated.waitReason,null);
  assert.equal(state.quota.find(q=>q.id===other).status,'available');
  assert.equal(JSON.stringify(state).includes(failure.diagnosticRef),false);
  if(signal==='quota_limited'){
    assert.ok(['quota_wait','quota_limited','reconciling'].includes(sibling.waitReason));
    assert.notEqual(pool.status,'available');
    assert.equal(pool.remaining,null);
  }else assert.ok(['billing_blocked','reconciling'].includes(sibling.waitReason));
});
