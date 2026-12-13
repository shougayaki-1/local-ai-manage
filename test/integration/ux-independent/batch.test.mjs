import test from 'node:test';
import assert from 'node:assert/strict';
import {bench,panel,ordinals,task,issue,project,review,option,advice,intercept,changed,choiceKey,
  preflight,planBatch,bulkKinds,binding,tick,eventually} from './bench.mjs';
const states=items=>items.map(i=>i.state);
const queued=(r,idx)=>idx.filter(i=>task(r.read(),i).attempt);

test('ten real defaults with scarce siblings: priority, one new menu per commit, no implicit settings or duplicates',async t=>{
  const r=await bench(t);
  await r.choose(8,'set_priority',{priority:3});
  await r.choose(16,'set_priority',{priority:1});
  const s=r.read(),before=r.metrics();
  const p=await panel(t,r),m=p.state().menu;
  const rows=p.rows([...ordinals,1,4,6]);
  assert.equal(rows.filter(item=>item.reason===null).length,10);
  assert.deepEqual(rows.slice(-3).map(x=>x.reason),['quota_wait','auth_error','dispatch_paused']);
  assert.ok(ordinals.every(n=>advice(s,m,n).routeSource==='project'));
  await Promise.all([p.controller.sendBatch(rows),p.controller.sendBatch(rows)]);
  assert.equal(p.state().batch.running,false);
  assert.equal(states(p.state().batch.results).filter(x=>x==='applied').length,10);
  assert.equal(states(p.state().batch.results).filter(x=>x==='skipped').length,3);
  assert.equal(p.posts.length,10);
  assert.equal(p.gets.length,11);
  assert.equal(new Set(p.posts.map(x=>x.cmd.requestId)).size,10);
  assert.equal(new Set(p.posts.map(x=>x.cmd.cursor)).size,10);
  assert.ok(p.posts.every(({match,cmd},i)=>match.kind==='queue'&&match.available&&cmd.cursor===p.gets[i]));
  assert.equal(p.posts[0].match.issueId,issue(s,16).id);
  assert.equal(p.posts.at(-1).match.issueId,issue(s,8).id);
  const after=r.read(),jobs=ordinals.map(n=>task(after,n));
  assert.equal(new Set(jobs.map(j=>j.attempt.id)).size,10);
  assert.ok(jobs.every(j=>j.status==='running'&&j.attempt.number===1&&j.attempt.session.progressEvents===1));
  for(const i of ordinals)assert.deepEqual(task(after,i).attempt.effectiveRoute,issue(s,i).route);
  assert.equal(r.metrics().spawns,before.spawns+10);
  assert.equal(r.metrics().activations,before.activations+10);
  assert.equal(r.metrics().stops,before.stops);
  assert.equal(r.metrics().drafts,0);
  assert.equal(queued(r,[1,4,6]).length,0);
  assert.equal(review(after,18).approval,'pending');
  await p.controller.sendBatch(rows);
  assert.equal(p.posts.length,10);
});

test('losing only the second committed response: display unknown, not failure or success; no blind replay or tail spawn',async t=>{
  const r=await bench(t),before=r.metrics();
  const p=await panel(t,r,{after(n){if(n===2)throw Error('simulated local response loss');}});
  const rows=p.rows([8,9,10,11]);
  const batch=await p.send([8,9,10,11]);
  assert.deepEqual(states(batch),['applied','unknown','stopped','stopped']);
  assert.equal(batch[1].reason,'storage_unknown');
  assert.deepEqual(queued(r,[8,9,10,11]),[8,9]);
  assert.equal(r.metrics().spawns,before.spawns+2);
  await p.feed.refresh();await eventually(()=>p.state().stage==='ready');
  await p.controller.sendBatch(rows);await tick();
  assert.equal(p.posts.length,2);
  assert.equal(r.metrics().spawns,before.spawns+2);
});

test('second rollback cannot erase the first result or authorize the third',async t=>{
  const r=await bench(t);
  let beforeSecond,seen,finish;
  const p=await panel(t,r,{before(n){
    if(n!==2)return;
    beforeSecond=r.read();
    finish=intercept(t,changed(beforeSecond),()=>{seen=r.read();throw Error('synthetic rollback');});
  }});
  let items;
  try{items=await p.send([8,9,10],'set_priority',{priority:1});}finally{finish?.();}
  assert.deepEqual(states(items),['applied','unknown','stopped']);
  assert.equal(p.posts.length,2);
  assert.deepEqual(seen,beforeSecond);
  assert.deepEqual(r.read(),beforeSecond);
  assert.deepEqual([8,9,10].map(i=>issue(r.read(),i).plan.priority),[1,2,2]);
  assert.equal(queued(r,ordinals).length,0);
});

test('401 between items clears privileged rows and aborts unsent intents, even if another live frame follows',async t=>{
  const r=await bench(t);
  const p=await panel(t,r,{get(n,a){if(n===2)return a.response(null,401);}});
  await p.send([8,9,10],'pause');
  assert.equal(p.posts.length,1);
  assert.equal(p.state().stage,'hidden');
  assert.equal(p.state().menu,undefined);
  assert.equal(p.state().batch,undefined);
  assert.equal(p.state().notice,undefined);
  assert.equal(p.feed.get().link,'expired');
  assert.deepEqual([8,9,10].map(i=>project(r.read(),i).status),['paused','enabled','enabled']);
});

test('role narrows after first choice, so no second or third Issue inherits the earlier authority',async t=>{
  const r=await bench(t),before=r.metrics();
  const p=await panel(t,r,{refresh(n){if(n===1)r.grant.capabilities=r.grant.capabilities.filter(c=>c!=='queue');}});
  const result=await p.send([8,9,10]);
  assert.equal(result[0].state,'applied');
  assert.ok(['skipped','stopped'].includes(result[1].state));
  assert.equal(result[2].state,'stopped');
  assert.equal(p.posts.length,1);
  assert.equal(r.metrics().spawns,before.spawns+1);
  assert.deepEqual(queued(r,[8,9,10]),[8]);
});

test('concurrent change to another selected policy between receipt and refresh stops the old batch',async t=>{
  const r=await bench(t);
  const p=await panel(t,r,{refresh:async n=>{if(n===1)await r.choose(9,'select_issue_route',{model:'synthetic-pro'});}});
  const result=await p.send([8,9,10]);
  assert.equal(p.posts.length,1);
  assert.deepEqual(states(result),['unknown','stopped','stopped']);
  assert.deepEqual(queued(r,[8,9,10]),[8]);
  assert.equal(issue(r.read(),9).route.model,'synthetic-pro');
});

test('operator stops a running sequence: already committed change stays visible, the rest are never submitted',async t=>{
  const r=await bench(t);
  const p=await panel(t,r,{after(n,a){if(n===1)a.controller.stopBatch();}});
  const result=await p.send([8,9,10],'disable');
  assert.deepEqual(states(result),['applied','stopped','stopped']);
  assert.equal(p.posts.length,1);
  assert.equal(project(r.read(),8).status,'disabled');
  assert.equal(project(r.read(),9).status,'enabled');
});

test('queue preflight and binding are per target; duplicate rows and a changed principal or session are not equivalent',async t=>{
  const r=await bench(t),p=await panel(t,r),s=r.read(),m=p.state().menu;
  const rows=p.rows([8,9,10]);
  assert.equal(planBatch(s,m,[rows[0],rows[0]]),null);
  assert.equal(planBatch(s,m,[{...rows[0],option:rows[1].option}]),null);
  const a=option(s,m,8,'select_issue_route',{model:'pinned-model'});
  const alt={...a,route:{...a.route,accountId:issue(s,7).route.accountId}};
  assert.notEqual(choiceKey(a),choiceKey(alt));
  const pause=option(s,m,0,'cancel'),prior=binding(s,m,pause);
  for(const field of ['session','attempt','policy','generation']){
    const fresh=structuredClone(s);
    if(field==='session')task(fresh,0).attempt.session.id=task(s,3).attempt.session.id;
    if(field==='attempt')task(fresh,0).attempt.id=task(s,3).attempt.id;
    if(field==='policy')project(fresh,0).policyRevision++;
    if(field==='generation')fresh.generation='different-synthetic-generation';
    assert.notEqual(binding(fresh,m,pause),prior);
  }
  assert.equal(p.posts.length,0);
});

test('independent decisions, handoff, reconciliation, publication and any merge are outside the batch allow-list',async t=>{
  const r=await bench(t),p=await panel(t,r),s=r.read(),m=p.state().menu;
  for(const k of ['approve','publish','verify','reconcile','native_resume','handoff','merge']){
    assert.ok(!bulkKinds.includes(k));
    for(const o of m.actions.filter(a=>a.kind===k)){
      const targets=[{id:o.taskId,label:k}];
      const intended=preflight(s,m,targets,choiceKey(o));
      assert.equal(intended[0].option,null);
      assert.equal(planBatch(s,m,[{...targets[0],option:o,reason:null}]),null);
    }
  }
  assert.equal(p.posts.length,0);
  assert.equal(r.metrics().drafts,0);
  assert.equal(review(r.read(),18).approval,'pending');
});

test('configuration changes keep Account, Agent, model and effort on the exact approved route, outside rows untouched',async t=>{
  const r=await bench(t),s=r.read(),p=await panel(t,r);
  const altered=[8,9,11];
  const route=issue(s,7).route;
  assert.deepEqual(states(await p.send(altered,'select_project_route',{model:'synthetic-pro'})),altered.map(()=>'applied'));
  for(const i of ordinals){
    assert.deepEqual(issue(r.read(),i).route,altered.includes(i)?route:issue(s,i).route);
    assert.equal(issue(r.read(),i).plan.routeSource,'project');
  }
  assert.deepEqual(states(await p.send([8,11],'select_issue_route',{model:'pinned-model'})),['applied','applied']);
  assert.equal(issue(r.read(),8).plan.routeSource,'issue');
  assert.equal(issue(r.read(),9).plan.routeSource,'project');
  assert.deepEqual(issue(r.read(),9).route,route);
  assert.deepEqual(issue(r.read(),11).route,issue(s,11).route);
  assert.deepEqual(queued(r,ordinals),[]);
});

test('selected running sessions alone receive stop requests; nonmatching and already settled rows do not spawn',async t=>{
  const r=await bench(t),p=await panel(t,r),before=r.metrics();
  const result=await p.send([0,2,3],'cancel');
  assert.deepEqual(states(result),['applied','skipped','applied']);
  assert.equal(r.metrics().stops,before.stops+2);
  assert.equal(r.metrics().spawns,before.spawns);
  for(const n of [0,3]){
    assert.equal(task(r.read(),n).attempt.reservation,'released');
    assert.equal(task(r.read(),n).attempt.gateConfirmed,true);
  }
  assert.equal(review(r.read(),2).approval,'unmeasured');
});
