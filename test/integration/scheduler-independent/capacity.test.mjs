import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { setup, send, finish, audit, policy, tickets, id, count, repo, Scheduler, DatabaseSync, expectEmpty,
  sample, limited, other, services } from './fixture.mjs';

test('writer lock contention has a finite outcome; readers remain on the previous snapshot, no launch before a successful retry', {timeout:20000},async t=>{
  const f=await setup(t);
  const writer=new DatabaseSync(f.path);
  const start=performance.now();
  let result;
  try {
    writer.exec('BEGIN IMMEDIATE');
    assert.equal(f.s.view().status,'idle');
    result=await send(f);
  } finally {writer.close();}
  const elapsed=performance.now()-start;
  t.diagnostic('SQLite busy rejection '+Math.round(elapsed)+' ms; '+result.reason);
  assert.equal(result.kind,'hold');
  assert.ok(elapsed<15000);
  assert.equal(f.spawns.length,0);
  expectEmpty(f.path);
  await finish(send(f));
});

test('negative account warning while this client clock trails another client is not a fresh grant elsewhere',async t=>{
  const f=await setup(t,{short:3});
  const runner=await services();
  const sibling=f.open(f.path,f.s.position(),runner.services);
  runner.time.value=101;
  sibling.observe({observation:sample(other,{observedAt:101,sequence:2}),remaining:5,source:'official'});
  f.observations[0][0]=limited();
  await f.refresh(0);
  const a=await send(f);
  const b=await sibling.dispatch(tickets[1],audit);
  await b.done;
  t.diagnostic(JSON.stringify({sender:a.reason,staleSibling:b.kind,spawns:runner.spawns}));
  assert.equal(a.kind,'hold');
  assert.equal(b.kind,'hold');
  assert.equal(runner.spawns.length,0);
});

test('two synthetic local backends on one machine share a single durable capacity slot; no remote quota or credential operations',async t=>{
  const f=await setup(t);
  const localTickets=structuredClone(tickets);
  const localProvider=id(39012),machineId=policy.machineId,capacityId=id(39013);
  const p={...policy,providers:[{id:localProvider,slots:3}],quota:null};
  for(const [i,candidate] of localTickets.entries()){
    const route=candidate.spec.route;
    route.providerId=localProvider;
    route.backend={kind:'local',capacityId,modelDigest:'sha256:local-example',effectiveContextTokens:4096};
    f.projects[i].profile.routes[0].route=route;
  }
  const Registry=f.services.projects.constructor;
  const projects=new Registry(f.projects.map(p=>p.profile),{
    read(id){return f.projects.find(p=>p.project.id===id)?.observation??null;},
  },f.clock);
  for(const item of f.projects)projects.register(item.project);
  let calls=0;
  const ports={...f.services,projects,accounts:{forDispatch(){calls++;throw new Error('there is no remote account');}},
    runtime(s){
      const rt=f.services.runtime(s);
      return {...rt,provider:{...rt.provider,id:localProvider,kind:'local'},
        capabilities:[{...rt.capabilities[0],route:s.route}],
        local:{kind:'local',machine:{id:capacityId,machineId,revision:1,status:'available',localInferenceSlots:4},
          localOnlyVerified:true,modelDigest:'sha256:local-example',effectiveContextTokens:4096}};
    }};
  const path=join(f.dir,'synthetic-local.db');
  const db=new Scheduler(path,'create',p,ports);
  t.after(()=>db.close());
  for(const i of [0,1,2])await db.control(repo(i),'enable',audit);
  await db.setPaused(false,audit);
  const second=new Scheduler(path,db.position(),p,ports);
  t.after(()=>second.close());
  f.flags.live=true;
  const a=await db.dispatch(localTickets[0],audit);
  assert.equal(a.kind,'committed',JSON.stringify(a));
  const b=await second.dispatch(localTickets[1],audit);
  assert.equal(b.kind,'hold');
  assert.equal(count(path,'dispatches WHERE active=1'),1);
  for(let n=0;n<100&&!f.handles.has(a.intent.attemptId);n++)await new Promise(r=>setImmediate(r));
  f.flags.live=false;
  f.handles.get(a.intent.attemptId).finish();
  assert.equal((await a.done).kind,'settled');
  await finish(second.dispatch(localTickets[1],audit));
  assert.equal(count(path,'holds'),0);
  assert.equal(count(path,'dispatches WHERE local=1 AND active=0'),2);
  assert.equal(count(path,'cleared'),2);
  assert.equal(calls,0);
});
