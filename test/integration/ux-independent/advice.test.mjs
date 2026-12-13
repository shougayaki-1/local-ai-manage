import test from 'node:test';
import assert from 'node:assert/strict';
import {bench,panel,ordinals,task,issue,review,advice,option,intercept,changed,
  inboxRows,reviewPath,decodeActionMenu,decodeSnapshot,issueAdvice,request,createFeed,eventually,tick} from './bench.mjs';

test('human requests only: every recommendation is scoped to one committed project, issue, task and authorized option',async t=>{
  const r=await bench(t),s=r.read(),m=r.menu();
  assert.equal(m.cursor,s.cursor);
  assert.equal(m.advice.length,s.tasks.length);
  assert.equal(new Set(m.advice.map(a=>a.taskId)).size,s.tasks.length);
  const rows=inboxRows(s,m);
  assert.equal(rows[0].advice.next,'approve');
  for(const a of m.advice){
    const linked=s.tasks.find(x=>x.id===a.taskId);
    assert.equal(linked.issueId,a.issueId);assert.equal(linked.projectId,a.projectId);
    if(a.optionId){
      const o=m.actions.find(x=>x.id===a.optionId);
      assert.equal(o?.available,true);assert.equal(o.projectId,a.projectId);
      if(o.taskId)assert.equal(o.taskId,a.taskId);
      if(o.issueId)assert.equal(o.issueId,a.issueId);
      if(o.attemptId)assert.equal(o.attemptId,linked.attempt.id);
    }
  }
  assert.deepEqual(rows.map(x=>x.advice.next).sort(),['approve','auth_error','handoff','reconcile','verify']);
  assert.equal(advice(s,m,1).next,'quota_wait');
  assert.equal(advice(s,m,1).human,false);
  assert.equal(advice(s,m,4).optionId,null);
  assert.equal(rows.find(x=>x.advice.next==='auth_error').detail.kind,'account');
  assert.equal(rows.find(x=>x.advice.next==='reconcile').task.id,task(s,5).id);
  assert.ok(ordinals.every(n=>advice(s,m,n).next==='queue'&&!advice(s,m,n).human));
  assert.ok(!rows.some(x=>x.task.status==='running'||x.task.waitReason==='quota_wait'));
  assert.deepEqual(inboxRows({...s,readOnly:true},m),[]);
  assert.deepEqual(inboxRows(s,{...m,cursor:'stale'}),[]);
});

test('unprivileged view never creates a queue recommendation, review decision, or manual intervention from automated recovery',async t=>{
  const r=await bench(t),s=r.read(),m=r.menu({...r.grant,capabilities:[]});
  assert.deepEqual(m.actions,[]);
  assert.ok(m.advice.every(a=>a.optionId===null&&!a.independent));
  assert.equal(advice(s,m,5).next,'waiting');
  assert.equal(advice(s,m,5).human,false);
  for(const i of [2,5,7,18,...ordinals])assert.equal(advice(s,m,i).human,false);
  const noRoute=structuredClone(s);issue(noRoute,8).route=null;
  const allowed=r.menu().actions.filter(o=>o.kind!=='queue');
  const missing=issueAdvice(noRoute,allowed).find(a=>a.taskId===task(s,8).id);
  assert.equal(missing.next,'configure');
  assert.equal(missing.human,true);
  assert.equal(missing.optionId,null,'a human choice cannot be silently selected');
  const noAccess=issueAdvice(noRoute,[]).find(a=>a.taskId===task(s,8).id);
  assert.equal(noAccess.optionId,null);assert.notEqual(noAccess.next,'queue');
  assert.throws(()=>r.menu({...r.grant,accounts:[]}));
});

test('a single unmodified Issue default causes one authorized queue, not a second command or an implicit review',async t=>{
  const r=await bench(t),p=await panel(t,r),s=r.read(),m=p.state().menu;
  const initial=r.metrics(),action=option(s,m,8,'queue');
  assert.equal(advice(s,m,8).optionId,action.id);
  await Promise.all([p.controller.send(action),p.controller.send(action)]);
  await eventually(()=>p.state().stage==='ready');
  assert.equal(p.posts.length,1);
  assert.equal(p.posts[0].match.kind,'queue');
  assert.equal(r.metrics().spawns,initial.spawns+1);
  assert.equal(r.metrics().activations,initial.activations+1);
  assert.deepEqual(task(r.read(),8).attempt.effectiveRoute,issue(s,8).route);
  assert.deepEqual(issue(r.read(),8).plan,issue(s,8).plan);
  assert.equal(review(r.read(),18).approval,'pending');
  assert.equal(advice(r.read(),p.state().menu,8).next,'progress');
});

test('proof mismatch, disconnected advice, cross-project recommendation and incomplete menus are rejected, not actionable',async t=>{
  const r=await bench(t),s=r.read(),m=r.menu();
  for(const field of ['checkpointId','base','head','digest','verificationId','validUntil','verdict']){
    const mixed=structuredClone(m);
    const receipt=advice(s,mixed,18).independent;
    receipt[field]=field==='validUntil'?receipt[field]-1:field==='verdict'?'rejected':advice(s,m,7).independent[field];
    assert.throws(()=>decodeActionMenu(mixed,s),field);
  }
  for(const patch of [a=>a.human=false,a=>a.next='queue',a=>a.optionId=advice(s,m,8).optionId,
    a=>a.taskId=task(s,8).id,a=>a.priority=9,a=>a.independent=null]){
    const copy=structuredClone(m);
    patch(advice(s,copy,18));assert.throws(()=>decodeActionMenu(copy,s));
  }
  const removed=structuredClone(m);delete removed.advice;
  assert.throws(()=>decodeActionMenu(removed,s));
  const bad=structuredClone(s);
  review(bad,18).independent=review(bad,7).independent;
  assert.throws(()=>decodeSnapshot(bad,undefined,s.observedAt));
});

test('verification and a prepared synthetic reviewer receipt do not grant approval or permit merge',async t=>{
  const r=await bench(t),s=r.read();
  assert.equal(review(s,2).verification,'unmeasured');
  await r.choose(2,'verify');
  const current=r.read(),m=r.menu();
  for(const i of [2,18]){
    const item=review(current,i);
    assert.equal(item.verification,'passed');
    assert.equal(item.independent.verdict,'accepted');
    assert.equal(item.approval,'pending');
    assert.equal(item.draftPrId,null);
    assert.equal(advice(current,m,i).next,'approve');
    const steps=reviewPath(current,m,item,false);
    assert.equal(steps.length,6);
    assert.equal(steps[2].tone,'done');
    assert.notEqual(steps[3].tone,'done');
    assert.equal(steps.at(-1).tone,'blocked');
    assert.equal(option(current,m,i,'publish').available,false);
    assert.equal(reviewPath(current,m,item,true)[3].tone,'now');
  }
  assert.equal(review(current,7).verification,'failed');
  assert.equal(review(current,7).independent.verdict,'rejected');
  assert.equal(advice(current,m,7).next,'handoff');
  assert.notEqual(review(current,2).independent.verificationId,review(current,18).independent.verificationId);
  assert.equal(r.metrics().drafts,0);
  assert.ok(!m.actions.some(a=>a.kind==='merge'));
});

test('no matching independent record means no final decision, even if copy verification passed',async t=>{
  const r=await bench(t,{faults:{missingReview:true}});
  const s=r.read(),m=r.menu();
  assert.equal(review(s,18).verification,'passed');
  assert.ok(!review(s,18).independent);
  assert.notEqual(advice(s,m,18).next,'approve');
  assert.notEqual(reviewPath(s,m,review(s,18),true)[2].tone,'done');
  assert.equal(option(s,m,18,'approve').available,false);
  assert.equal(option(s,m,18,'publish').available,false);
  assert.equal((await r.actions.execute(r.grant,r.select(18,'approve'))).reason,'review_required');
  assert.equal(r.metrics().drafts,0);
});

test('stale, withdrawn or changed-target decisions never become approval facts at first durable write',async t=>{
  const r=await bench(t),s=r.read(),m=r.menu(),old=request(m,option(s,m,18,'approve'));
  let active=true;
  const invocation=r.actions.execute({...r.grant,authorized:()=>active},old);
  active=false;
  assert.equal((await invocation).reason,'forbidden');
  assert.equal(review(r.read(),18).approval,'pending');
  r.faults.headChanged=true;
  assert.notEqual((await r.actions.execute(r.grant,r.select(18,'approve'))).status,'applied');
  assert.equal(review(r.read(),18).approval,'pending');
  r.faults.headChanged=false;
  await r.choose(9,'set_priority',{priority:3});
  assert.equal((await r.actions.execute(r.grant,old)).reason,'stale');
  const prior=r.read();
  let during;
  const done=intercept(t,changed(prior),()=>{during=r.read();throw Error('decision commit unavailable');});
  let result;
  try{result=await r.actions.execute(r.grant,r.select(18,'approve'));}finally{done();}
  assert.notEqual(result.status,'applied');
  assert.deepEqual(during,prior);
  assert.equal(review(r.read(),18).approval,'pending');
  assert.equal(option(r.read(),r.menu(),18,'publish').available,false);
  assert.equal(r.metrics().drafts,0);
});

test('independent record expiry on an unchanged cursor retires a previously available decision',async t=>{
  const r=await bench(t),p=await panel(t,r),before=r.read();
  const old=option(before,p.state().menu,18,'approve');
  assert.equal(old.available,true);
  r.time.now=review(before,18).independent.validUntil;
  const after=r.read();
  assert.equal(after.cursor,before.cursor);
  p.show(after);
  await eventually(()=>p.state().stage==='ready');
  assert.equal(option(after,p.state().menu,18,'approve').available,false);
  assert.notEqual(advice(after,p.state().menu,18).next,'approve');
  await p.controller.send(old);
  assert.equal(p.posts.length,0);
  assert.equal(r.metrics().drafts,0);
});

test('actual feed receives a different commit, loses authentication and ignores late events and old controls',async t=>{
  const r=await bench(t),s=r.read(),streams=[];
  const feed=createFeed({fetch:async()=>Response.json(r.read()),stream:()=>{
    const handlers=new Map();
    const endpoint={addEventListener:(name,fn)=>handlers.set(name,fn),close(){},
      emit:(name,x)=>handlers.get(name)?.({data:JSON.stringify(x),lastEventId:x?.cursor})};
    streams.push(endpoint);
    return endpoint;
  }});
  t.after(()=>feed.dispose());
  await feed.refresh();
  streams[0].emit('snapshot',s);
  assert.equal(feed.get().link,'live');
  const prior=r.menu();
  await r.choose(9,'set_priority',{priority:1});
  const current=r.read();
  assert.equal(current.revision,s.revision+1);
  streams[0].emit('snapshot',current);
  assert.equal(feed.get().snapshot.cursor,current.cursor);
  assert.deepEqual(inboxRows(current,prior),[]);
  streams[0].emit('expired');
  streams[0].emit('snapshot',s);
  await tick();
  assert.equal(feed.get().link,'expired');
  assert.equal(feed.get().snapshot,undefined);
});
