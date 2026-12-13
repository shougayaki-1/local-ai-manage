import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, send, finish, audit, tickets, sample, short, week, other, limited, event, next, sql, count, policy,
  services } from './fixture.mjs';

const failure = (kind,poolId=short) => ({kind:'failed',
  error:{kind,evidence:'structured',diagnosticRef:'fixture',...(kind==='quota_limited' && {poolId,resetsAt:125})}});
const human=binding=>({binding,currentPolicyRevision:2,observedAt:100,validUntil:150,
  evidenceRef:'operator-request',reason:{kind:'human_recovery',actorId:'reviewer'}});

for(const kind of ['quota_limited','billing_blocked'])test('late '+kind+' after a settled attempt fences only the applicable pool or budget',async t=>{
  const f=await setup(t,{short:4});
  const intent=await finish(send(f));
  const received=await f.s.ingest(intent,[event(intent.attemptId,1,'complete',{outcome:failure(kind)})],audit);
  assert.equal(received.kind,'hold');
  f.reopen();
  const sibling=await send(f,1);
  await sibling.done;
  assert.equal(sibling.kind,'hold','stale sibling received the same held capacity');
  assert.equal(f.spawns.length,1);
  await finish(send(f,2));
});

test('foreign pool in a malformed completion cannot stop an independent project',async t=>{
  const f=await setup(t,{short:3});
  f.flags.outcome=failure('quota_limited',other);
  const a=await send(f);
  assert.equal((await a.done).kind,'hold');
  f.flags.outcome={kind:'interrupted'};
  const b=await send(f,2);
  t.diagnostic(JSON.stringify({foreignResult:b.kind,reason:b.reason}));
  await finish(b);
  assert.equal(count(f.path,"holds WHERE state='held'"),1);
});

test('time skew after a different pool updates the clock watermark never loses Received quota evidence',async t=>{
  const f=await setup(t,{short:4});
  const witness=await services();
  const b=f.open(f.path,f.s.position(),witness.services);
  f.flags.live=true;
  const a=await send(f);
  for(let n=0;n<100 && f.s.view().activeJobs[0]?.state!=='active';n++) await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.s.view().activeJobs[0].state,'active');
  witness.time.value=101;
  b.observe({observation:sample(other,{sequence:2,observedAt:101}),source:'official',remaining:5});
  // A and B sample a clock one tick apart. The observation itself is valid,
  // refers to the held physical pool and is newer than B's positive sample.
  let outcome;
  try {
    outcome=await f.s.ingest(a.intent,[event(a.intent.attemptId,1,'quota',{observation:limited()})],audit);
  } catch(error) {outcome={reason:error.message};}
  const retained=count(f.path,"deliveries WHERE json_extract(payload,'$.report.kind')='quota'");
  const sibling=await b.dispatch(tickets[1],audit);
  await sibling.done;
  f.time.value=101;
  f.flags.live=false;
  f.handles.get(a.intent.attemptId).finish(null);
  await a.done;
  t.diagnostic(JSON.stringify({receipt:outcome.reason,retained,sibling:sibling.kind,spawns:witness.spawns}));
  assert.equal(retained,1,'valid receipt vanished on local clock rollback');
  assert.equal(sibling.kind,'hold');
  assert.equal(witness.spawns.length,0);
});

test('a fresh task must not leapfrog higher-priority explicit recovery just because recovery validates more evidence',async t=>{
  const f=await setup(t,{policy:{...policy,slots:1},short:5});
  const prior=await finish(send(f));
  f.services.recovery=human;
  const retry={...next(0,1,prior),priority:0};
  f.flags.live=true;
  const batch=await f.s.step([retry,tickets[1]],audit);
  t.diagnostic(JSON.stringify(batch.map(r=>({kind:r.kind,reason:r.reason}))));
  for(const r of batch){
    if(r.kind!=='committed')continue;
    for(let i=0;i<100 && !f.handles.has(r.intent.attemptId);i++)await new Promise(resolve=>setImmediate(resolve));
    f.flags.live=false;
    f.handles.get(r.intent.attemptId).finish();
    await r.done;
  }
  assert.equal(batch[0].kind,'committed');
  assert.equal(batch[1].kind,'hold');
});

test('both short and weekly gates require explicit verified measurements; no retry through fresh task or other account',async t=>{
  const f=await setup(t,{short:5,week:5});
  f.flags.outcome=failure('quota_limited');
  const prior=await finish(send(f));
  const nextAttempt=next(0,1,prior);
  f.flags.outcome={kind:'interrupted'};
  f.services.recovery=binding=>({...human(binding),observedAt:f.time.value,reason:{kind:'quota_recovered'}});
  assert.equal((await send(f,1)).kind,'hold');
  assert.equal((await f.s.dispatch(next(0),audit)).kind,'hold');
  const status={...limited(week),resetsAt:130};
  f.s.observe({observation:status,remaining:null,source:'official'});
  f.reopen();
  f.time.value=125;
  const shortOk=sample(short,{sequence:2,observedAt:125});
  f.observations[0]=[shortOk,status];
  await f.refresh(0);
  f.s.observe({observation:shortOk,remaining:3,source:'official'});
  assert.equal((await f.s.dispatch(nextAttempt,audit)).kind,'hold');
  f.time.value=130;
  assert.equal((await f.s.dispatch(nextAttempt,audit)).kind,'hold');
  const weekOk=sample(week,{sequence:3,observedAt:130});
  f.observations[0]=[shortOk,weekOk];
  await f.refresh(0);
  assert.equal((await f.s.dispatch(nextAttempt,audit)).kind,'hold');
  assert.equal(f.spawns.length,1);
  f.s.observe({observation:weekOk,remaining:2,source:'official'});
  await f.s.setPaused(true,audit);
  assert.equal((await f.s.dispatch(nextAttempt,audit)).kind,'hold');
  await f.s.setPaused(false,audit);
  const savedDecision=f.services.recovery;
  delete f.services.recovery;
  assert.equal((await f.s.dispatch(nextAttempt,audit)).kind,'hold');
  f.services.recovery=savedDecision;
  const wrongRoute=structuredClone(nextAttempt);
  wrongRoute.spec.route=tickets[1].spec.route;
  assert.equal((await f.s.dispatch(wrongRoute,audit)).kind,'hold');
  await finish(f.s.dispatch(nextAttempt,audit));
  assert.equal(f.spawns.length,2);
  assert.deepEqual(sql(f.path,'SELECT cause FROM dispatches ORDER BY seq').map(row=>row.cause),['initial','quota_recovered']);
  assert.equal(count(f.path,'units'),4);
  assert.equal(count(f.path,'cleared'),2);
  f.reopen();
});

for(const kind of ['content_safety','copyright_filter','unknown_agent_error'])test(kind+' remains distinct from quota recovery',async t=>{
  const f=await setup(t,{short:4});
  f.flags.outcome=failure(kind);
  const prior=await finish(send(f));
  f.reopen();
  f.services.recovery=binding=>({...human(binding),reason:{kind:'quota_recovered'}});
  assert.equal((await f.s.dispatch(next(0,1,prior),audit)).kind,'hold');
  f.services.recovery=human;
  assert.equal((await f.s.dispatch(next(0,1,prior),audit)).kind,'hold');
  assert.equal((await f.s.dispatch(next(0),audit)).kind,'hold');
  assert.equal(f.spawns.length,1);
  assert.equal(sql(f.path,'SELECT stop FROM holds')[0].stop,kind);
  for (const row of sql(f.path,'SELECT gate FROM windows'))assert.equal(JSON.parse(row.gate).limit,null);
  f.flags.outcome={kind:'interrupted'};
  await finish(send(f,1));
});
