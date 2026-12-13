import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, send, finish, audit, event, next, count, sql, id, tickets, repo, short } from './fixture.mjs';

const initial=tickets[0].spec;
const checkpoint={id:id(38500),attemptId:initial.attemptId,scope:initial.scope,worktree:initial.worktree,revision:1,
  diff:{...initial.diff,head:'accepted-candidate',digest:'sha256:result'},artifactDigest:'sha256:synthetic-art',
  status:'sealed',remainingWork:['independent verification']};
const verdict={checkpointId:checkpoint.id,diff:checkpoint.diff,scope:checkpoint.scope,verdict:'failed',
  evidenceRef:'independent-check'};
const human=binding=>({binding,currentPolicyRevision:2,observedAt:100,validUntil:150,
  evidenceRef:'operator-request',reason:{kind:'human_recovery',actorId:'reviewer'}});

test('unsealed candidate remains held; exact producer seal, failed verification and explicit scoped repair handoff only',async t=>{
  const f=await setup(t,{short:3});
  f.flags.outcome={kind:'candidate',checkpointId:checkpoint.id};
  const first=await send(f);
  assert.equal((await first.done).kind,'hold');
  assert.equal(count(f.path,'cleared'),0);
  f.reopen();
  f.services.feed={async seal(channel){return {...channel,checkpoint:{...checkpoint,attemptId:id(1111)}};}};
  assert.equal((await f.s.recover(first.intent,audit)).kind,'hold');
  f.services.feed={async seal(channel){return {...channel,checkpoint};}};
  const result=await f.s.recover(first.intent,audit);
  assert.equal(result.kind,'settled',JSON.stringify(result));
  assert.equal(count(f.path,'cleared'),1);
  assert.equal(count(f.path,'inbox WHERE processed=0'),0);
  assert.equal(count(f.path,'deliveries WHERE ack=0'),0);
  f.reopen();
  const retry=next(0,1,first.intent);
  retry.spec.diff=checkpoint.diff;
  retry.spec.stage='repair';
  retry.spec.intent={kind:'handoff',checkpointId:checkpoint.id};
  retry.input={kind:'handoff',prompt:'verify',checkpoint};
  f.projects[0].observation.diff=checkpoint.diff;
  f.projects[0].observation.revision++;
  const recovery=binding=>({...human(binding),reason:{kind:'repair',verification:verdict},
    checkpoint,handoffActorId:'controller'});
  for(const change of [{checkpoint:{...checkpoint,artifactDigest:'changed'}},{handoffActorId:''},
    {reason:{kind:'repair',verification:{...verdict,verdict:'passed'}}}]){
    f.services.recovery=binding=>({...recovery(binding),...change});
    assert.equal((await f.s.dispatch(retry,audit)).kind,'hold');
  }
  f.services.recovery=recovery;
  const override=structuredClone(retry);
  override.input.checkpoint.remainingWork=['changed'];
  assert.equal((await f.s.dispatch(override,audit)).kind,'hold');
  assert.equal(f.spawns.length,1);
  f.flags.outcome={kind:'interrupted'};
  await finish(f.s.dispatch(retry,audit));
  assert.equal(f.spawns.length,2);
  assert.equal(count(f.path,"dispatches WHERE cause='repair'"),1);
  assert.equal(count(f.path,'cleared'),2);
  f.reopen();
});

test('native resume binds verified owner, worktree, session ID, profile generation and explicit budget, not a fresh retry',async t=>{
  const f=await setup(t,{short:4});
  const session={id:id(38600),revision:1,taskId:initial.scope.taskId,createdBy:initial.attemptId,
    nativeId:'independent-synthetic',namespace:initial.sessionNamespace,route:initial.route,
    worktree:initial.worktree,status:'active'};
  f.flags.events=[event(initial.attemptId,1,'session',{session})];
  const first=await finish(send(f));
  f.flags.events=[];
  f.reopen();
  const runtime=f.services.runtime;
  f.services.runtime=spec=>{
    const rt=runtime(spec);
    rt.capabilities.push({...rt.capabilities[0],id:id(38511),operation:'native_resume'});
    return rt;
  };
  f.services.recovery=binding=>({...human(binding),session:{...session,status:'resumable'}});
  const retry=next(0,1,first);
  assert.equal((await f.s.dispatch(retry,audit)).kind,'hold');
  retry.spec.intent={kind:'native_resume',sessionId:session.id};
  retry.input={kind:'native_resume',nativeId:session.nativeId,prompt:'continue'};
  for(const replace of [r=>{r.input.nativeId='unknown';},r=>{r.previous.ownerEpoch='old';},
    r=>{r.spec.worktree.identity='different';},r=>{r.spec.route.backend.profile.generation++;},
    r=>{r.spec.intent.sessionId=id(39999);}]){
    const changed=structuredClone(retry);replace(changed);
    assert.equal((await f.s.dispatch(changed,audit)).kind,'hold');
  }
  assert.equal(f.spawns.length,1);
  await finish(f.s.dispatch(retry,audit));
  assert.equal(f.spawns.length,2);
  assert.equal(count(f.path,'cleared'),2);
  f.reopen();
});

test('missing event cannot be inferred; recovery feed waits outside the repo lane and cross-channel response is rejected',async t=>{
  const f=await setup(t,{short:4});
  f.flags.outcome=null;
  const d=await send(f);
  assert.equal((await d.done).kind,'hold');
  const {intent}=d;
  const terminal=event(intent.attemptId,2,'complete',{outcome:{kind:'interrupted'}});
  const missing=event(intent.attemptId,1,'progress',{messageRef:'event-1'});
  const r=await f.s.ingest(intent,[terminal],audit);
  assert.equal(r.kind,'hold');
  assert.equal(count(f.path,'cleared'),0);
  f.reopen();
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  f.services.feed={async event(channel,cursor){
    assert.equal(cursor,1);entered.resolve();await release.promise;
    return {...channel,process:{...channel.process,pid:channel.process.pid+1},event:missing};
  }};
  const repair=f.s.recover(intent,audit);
  await entered.promise;
  try {
    await f.s.control(repo(0),'pause',audit);
    f.flags.outcome={kind:'interrupted'};
    await finish(send(f,2));
  } finally {release.resolve();}
  assert.equal((await repair).kind,'hold');
  assert.equal(count(f.path,'cleared WHERE repo=?',repo(0)),0);
  f.services.feed={async event(channel,cursor){assert.equal(cursor,1);return {...channel,event:missing};}};
  const fixed=await f.s.recover(intent,audit);
  assert.equal(fixed.kind,'settled',JSON.stringify(fixed));
  assert.equal(count(f.path,'cleared WHERE repo=?',repo(0)),1);
  assert.equal(count(f.path,'inbox WHERE processed=0'),0);
  assert.equal(count(f.path,'deliveries WHERE ack=0'),0);
  assert.equal(count(f.path,"units WHERE pool=?",short),1);
  const sequence=sql(f.path,"SELECT item FROM journal WHERE attempt=? AND stream='events' ORDER BY position",intent.attemptId);
  assert.deepEqual(sequence.map(r=>JSON.parse(r.item)),[missing,terminal]);
  assert.equal(f.spawns.length,2);
  f.reopen();
});

test('unacknowledged independent exit evidence never makes a reservation eligible again',async t=>{
  const f=await setup(t,{proof:false});
  const d=await send(f);
  assert.equal((await d.done).kind,'hold');
  const intent=d.intent;
  const terminal=event(intent.attemptId,1,'complete',{outcome:{kind:'interrupted'}});
  await f.s.ingest(intent,[terminal],audit);
  for(let i=0;i<2;i++){
    f.reopen();
    assert.equal((await f.s.sweep(audit))[0].kind,'hold');
    assert.equal((await send(f,1)).kind,'hold');
    assert.equal(count(f.path,'cleared'),0);
  }
  f.flags.proof=true;
  assert.equal((await f.s.sweep(audit))[0].kind,'settled');
  assert.equal(count(f.path,'cleared'),1);
  assert.equal(count(f.path,'attempts WHERE confirmed=1'),1);
  assert.equal(count(f.path,'deliveries WHERE ack=0'),0);
  assert.equal(count(f.path,"journal WHERE stream='events'"),1);
  assert.equal(f.spawns.length,1);
});
