import { drainDispatch } from '../src/lifecycle.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, mkdir, rm, writeFile, readFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Controller } from '../src/controller.ts';
import { Scheduler } from '../src/scheduler.ts';
import { registryFingerprint, parseHandoff, loadHandoff } from '../src/handoff.ts';
import { projectState } from '../src/snapshot.ts';
import { startServer } from '../src/server.ts';
import type { Registry, Snapshot, ControlRequest } from '../src/types.ts';
import type { Handoff, DispatchOutcome } from '../src/worker-adapter.ts';
async function fixture() {
 const root=await realpath(await mkdtemp(join(tmpdir(),'scheduler-')));const clock={now:100_000};
 const registry:Registry={version:1,globalConcurrency:1,repositories:[]};
 for(const name of ['a','b']){await mkdir(join(root,'clone-'+name));await mkdir(join(root,'state-'+name));registry.repositories.push({id:'example--'+name,repo:'example/'+name,clonePath:join(root,'clone-'+name),stateDirectory:join(root,'state-'+name),enabled:true,ownership:'observe-only',defaultModel:'gpt-6.1-sol',defaultEffort:'medium',maximumConcurrency:1});}
 const controller=await Controller.create(registry,join(root,'controller'));
 const handoffs:Handoff[]=registry.repositories.map(repo=>({repositoryId:repo.id,profile:'care-record-v1',standaloneStopped:true,scope:'all-registered-workers'}));
 const snapshot:Snapshot={schemaVersion:1,generatedAt:new Date(clock.now).toISOString(),mode:'observe-only',controller:controller.view(),repositories:registry.repositories.map(repo=>projectState({version:1,repo:repo.repo,status:'idle',paused:false,current:null,nextRetryAt:null,quotaWaitStarted:null},repo,clock.now,clock.now)),queue:{status:'observed',reason:'observed',items:[],repositories:registry.repositories.map(repo=>({repositoryId:repo.id,repo:repo.repo,status:'observed',reason:'observed',updatedAt:new Date(clock.now).toISOString(),items:[{repositoryId:repo.id,repo:repo.repo,issue:11,priority:'p2',prioritySource:'default',dependencies:[],status:'ready',reason:'eligible'},{repositoryId:repo.id,repo:repo.repo,issue:10,priority:'p0',prioritySource:'metadata',dependencies:[],status:'ready',reason:'eligible'}]}))}};
 const request=(target:string,action:ControlRequest['action']):ControlRequest=>({requestId:randomUUID(),expectedRevision:controller.view().revision!,target,action});
 const resume=async()=>{for(const repo of registry.repositories)await controller.apply(request(repo.id,'resume'));await controller.apply(request('global','resume'));};
 return {root,clock,registry,controller,handoffs,snapshot,request,resume};
}
const outcome=(issue:number):DispatchOutcome=>({version:1,issue,status:'idle',paused:false,currentIssue:null,nextRetryAt:null});
function deferred<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(done=>{resolve=done;});return {promise,resolve};}
async function waitUntil(predicate:()=>boolean,timeoutMs=5000){const deadline=Date.now()+timeoutMs;while(!predicate()){if(Date.now()>=deadline)throw new Error('wait_timeout');await new Promise(resolve=>setTimeout(resolve,5));}}
test('round-robin, priority, global slot and durable cursor survive restart',async t=>{
 const f=await fixture();const calls:string[]=[];let scheduler=await Scheduler.create({...f,snapshot:async()=>f.snapshot,now:()=>f.clock.now,dispatch:async(id,issue)=>{calls.push(id+':'+issue);return outcome(issue);}});
 t.after(async()=>{await scheduler.close();await f.controller.close();await rm(f.root,{recursive:true,force:true});});
 await scheduler.tick();assert.equal(calls.length,0);await f.resume();
 await scheduler.tick();await scheduler.settled();assert.deepEqual(calls,['example--a:10']);
 f.clock.now+=30_000;await scheduler.tick();await scheduler.settled();assert.deepEqual(calls,['example--a:10','example--b:10']);
 await scheduler.close();await f.controller.close();
 const controller=await Controller.create(f.registry,join(f.root,'controller'));f.controller=controller;
 scheduler=await Scheduler.create({...f,controller,snapshot:async()=>f.snapshot,now:()=>f.clock.now,dispatch:async(id,issue)=>{calls.push(id+':'+issue);return outcome(issue);}});
 f.clock.now+=30_000;await scheduler.tick();await scheduler.settled();assert.equal(calls.at(-1),'example--a:10');
});
test('Pause acknowledges drain, prevents new jobs and becomes applied at safe boundary',async t=>{
 const f=await fixture();const pending=deferred<DispatchOutcome>();let count=0;
 const scheduler=await Scheduler.create({...f,snapshot:async()=>f.snapshot,now:()=>f.clock.now,dispatch:async()=>{count++;return pending.promise;}});
 t.after(async()=>{pending.resolve(outcome(10));await scheduler.close();await f.controller.close();await rm(f.root,{recursive:true,force:true});});
 await f.resume();await Promise.all([scheduler.tick(),scheduler.tick()]);assert.equal(count,1);assert.equal(scheduler.view().status,'running');
 const pause=f.request('global','pause');const ack=await f.controller.apply(pause);assert.equal(ack.application?.status,'draining');assert.equal(scheduler.view().status,'draining');
 await scheduler.tick();assert.equal(count,1);pending.resolve(outcome(10));await scheduler.settled();assert.equal(f.controller.ack(pause.requestId)?.application?.status,'applied');assert.equal(scheduler.view().status,'paused');
 f.clock.now+=30_000;await scheduler.tick();assert.equal(count,1);
 await f.controller.apply(f.request('global','resume'));assert.equal(f.controller.ack(pause.requestId)?.application?.status,'superseded');
});
test('Disable drains selected repository; human protection and saved current precedence remain',async t=>{
 const f=await fixture();const pending=deferred<DispatchOutcome>();const calls:string[]=[];
 f.snapshot.repositories[0]!.current={issue:55,stage:'publish',failures:1,quotaWaits:2,model:null,effort:null,reasonCategories:[],check:null,prUrl:null};
 const scheduler=await Scheduler.create({...f,snapshot:async()=>f.snapshot,now:()=>f.clock.now,dispatch:async(id,issue)=>{calls.push(id+':'+issue);return id==='example--a'?pending.promise:outcome(issue);}});
 t.after(async()=>{pending.resolve(outcome(55));await scheduler.close();await f.controller.close();await rm(f.root,{recursive:true,force:true});});
 await f.resume();await scheduler.tick();assert.equal(calls[0],'example--a:55');
 const disable=f.request('example--a','disable');assert.equal((await f.controller.apply(disable)).application?.status,'draining');
 pending.resolve(outcome(55));await scheduler.settled();f.clock.now+=30_000;
 f.snapshot.repositories[1]!.status='needs-human';f.snapshot.repositories[1]!.paused=true;
 await f.controller.apply(f.request('example--b','resume'));await scheduler.tick();assert.equal(calls.length,1);assert.equal(scheduler.view().reason,'needs_human');assert.equal(f.snapshot.repositories[1]!.paused,true);
 f.snapshot.repositories[1]!.status='idle';f.snapshot.repositories[1]!.paused=false;await scheduler.tick();await scheduler.settled();assert.equal(calls.at(-1),'example--b:10');
});
test('shared quota survives restart; stale/partial queues and unavailable worker state never dispatch',async t=>{
 const f=await fixture();let calls=0;let scheduler=await Scheduler.create({...f,snapshot:async()=>f.snapshot,now:()=>f.clock.now,dispatch:async(_id,issue)=>{calls++;return {...outcome(issue),status:'quota-wait',currentIssue:issue,nextRetryAt:200_000};}});
 t.after(async()=>{await scheduler.close();await f.controller.close();await rm(f.root,{recursive:true,force:true});});
 await f.resume();await scheduler.tick();await scheduler.settled();assert.equal(calls,1);await scheduler.close();await f.controller.close();
 f.controller=await Controller.create(f.registry,join(f.root,'controller'));
 scheduler=await Scheduler.create({...f,snapshot:async()=>f.snapshot,now:()=>f.clock.now,dispatch:async(_id,issue)=>{calls++;return outcome(issue);}});
 f.clock.now=150_000;await scheduler.tick();assert.equal(calls,1);assert.equal(scheduler.view().reason,'shared_quota_wait');
 f.clock.now=200_000;f.snapshot.queue.repositories.forEach(queue=>{queue.status='partial';queue.items.forEach(item=>{item.status='waiting';item.reason='association_unknown';});});await scheduler.tick();assert.equal(calls,1);
 f.snapshot.queue.repositories.forEach(queue=>{queue.status='observed';queue.updatedAt=new Date(0).toISOString();});f.clock.now=400_000;await scheduler.tick();assert.equal(calls,1);
 f.snapshot.queue.repositories.forEach(queue=>{queue.updatedAt=new Date(f.clock.now).toISOString();});f.snapshot.repositories[1]!.freshness='unavailable';await scheduler.tick();assert.equal(calls,1);assert.equal(scheduler.view().reason,'worker_state_unavailable');
});
test('unknown execution completion blocks; restart retains orphan reservation even without a lock',async t=>{
 const f=await fixture();let scheduler=await Scheduler.create({...f,snapshot:async()=>f.snapshot,now:()=>f.clock.now,dispatch:async()=>{throw new Error('PRIVATE_ERROR');}});
 t.after(async()=>{await scheduler.close();await f.controller.close();await rm(f.root,{recursive:true,force:true});});
 await f.resume();await scheduler.tick();await scheduler.settled();assert.equal(scheduler.view().status,'blocked');assert.ok(!JSON.stringify(scheduler.view()).includes('PRIVATE_ERROR'));
 await scheduler.close();await f.controller.close();
 const saved=JSON.parse(await readFile(join(f.root,'controller/scheduler.json'),'utf8'));saved.phase='reserved';saved.reason='running';await writeFile(join(f.root,'controller/scheduler.json'),JSON.stringify(saved));
 f.controller=await Controller.create(f.registry,join(f.root,'controller'));
 scheduler=await Scheduler.create({...f,snapshot:async()=>f.snapshot,dispatch:async()=>assert.fail('orphan executed')});await scheduler.tick();assert.equal(scheduler.view().reason,'reconciliation_required');
});
test('Pause accepted while reading queue wins dispatch race; shutdown drains without killing',async t=>{
 const f=await fixture();const reading=deferred<Snapshot>();const pending=deferred<DispatchOutcome>();let calls=0;
 const scheduler=await Scheduler.create({...f,snapshot:async()=>reading.promise,now:()=>f.clock.now,dispatch:async()=>{calls++;return pending.promise;}});
 t.after(async()=>{reading.resolve(f.snapshot);pending.resolve(outcome(10));await scheduler.close();await f.controller.close();await rm(f.root,{recursive:true,force:true});});
 await f.resume();const tick=scheduler.tick();await f.controller.apply(f.request('global','pause'));reading.resolve(f.snapshot);await tick;assert.equal(calls,0);
 await f.controller.apply(f.request('global','resume'));await scheduler.tick();assert.equal(calls,1);
 let closed=false;const closing=scheduler.close().then(()=>{closed=true;});assert.equal(scheduler.view().status,'draining');assert.equal(closed,false);pending.resolve(outcome(10));await closing;assert.equal(closed,true);await scheduler.tick();assert.equal(calls,1);
});
test('handoff binds full registry and private file; no hidden enablement',async t=>{
 const f=await fixture();t.after(async()=>{await f.controller.close();await rm(f.root,{recursive:true,force:true});});
 const doc={version:1,registryFingerprint:registryFingerprint(f.registry),standaloneStopped:true,scope:'all-registered-workers',repositories:[{repositoryId:'example--a',profile:'care-record-v1'}]};
 assert.equal(parseHandoff(doc,f.registry).length,1);
 for(const bad of [{...doc,shell:'id'},{...doc,standaloneStopped:false},{...doc,registryFingerprint:'wrong'},{...doc,repositories:[...doc.repositories,...doc.repositories]}])assert.throws(()=>parseHandoff(bad,f.registry));
 const changed={...f.registry,repositories:f.registry.repositories.map(repo=>({...repo,stateDirectory:repo.stateDirectory+'-changed'}))};assert.throws(()=>parseHandoff(doc,changed));
 const file=join(f.root,'controller/handoff.json');await writeFile(file,JSON.stringify(doc),{mode:0o600});assert.equal((await loadHandoff(file,f.registry)).length,1);await chmod(file,0o644);await assert.rejects(loadHandoff(file,f.registry),/unsafe_handoff/);
});
test('authenticated HTTP Pause returns draining and receipt updates after job completion',async t=>{
 const f=await fixture();const pending=deferred<DispatchOutcome>();const scheduler=await Scheduler.create({...f,snapshot:async()=>f.snapshot,now:()=>f.clock.now,dispatch:async()=>pending.promise});
 await writeFile(join(f.root,'index.html'),'shell');const server=await startServer({snapshot:async()=>f.controller.project(f.snapshot),webDirectory:f.root,controller:f.controller});
 t.after(async()=>{pending.resolve(outcome(10));await scheduler.close();await server.close();await f.controller.close();await rm(f.root,{recursive:true,force:true});});
 await f.resume();await scheduler.tick();
 const login=await fetch(server.origin+'/api/session',{method:'POST',headers:{Origin:server.origin,'Content-Type':'application/json','X-Local-Bootstrap':'1'},body:JSON.stringify({nonce:new URL(server.launchUrl).hash.slice(1)})});
 const cookie=login.headers.get('set-cookie')!.split(';')[0]!;const {csrf}=await login.json() as {csrf:string};const command=f.request('global','pause');
 const response=await fetch(server.origin+'/api/controls',{method:'POST',headers:{Cookie:cookie,Origin:server.origin,'Content-Type':'application/json','X-Local-CSRF':csrf},body:JSON.stringify(command)});
 const ack=await response.json();assert.equal(response.status,200);assert.equal(ack.application.status,'draining');
 pending.resolve(outcome(10));await scheduler.settled();const applied=await (await fetch(server.origin+'/api/requests/'+command.requestId,{headers:{Cookie:cookie}})).json();assert.equal(applied.application.status,'applied');
});

test('reservation storage failure never starts worker or acknowledges applied controls',async t=>{
 const f=await fixture();let calls=0;const scheduler=await Scheduler.create({...f,snapshot:async()=>f.snapshot,now:()=>f.clock.now,dispatch:async(_id,issue)=>{calls++;return outcome(issue);}});
 t.after(async()=>{await scheduler.close();await f.controller.close();await rm(f.root,{recursive:true,force:true});});
 await f.resume();await rm(join(f.root,'controller/scheduler.json'));await mkdir(join(f.root,'controller/scheduler.json'));
 await scheduler.tick();assert.equal(calls,0);assert.equal(scheduler.view().status,'blocked');assert.equal(scheduler.view().reason,'storage_uncertain');
 const ack=await f.controller.apply(f.request('global','pause'));assert.equal(ack.application?.status,'blocked');
});

test('a human stop retains its job while independent ready issues continue; waiting jobs never redispatch',async t=>{
 const f=await fixture();const first=f.snapshot.repositories[0]!;
 first.status='needs-human';first.paused=true;first.current={issue:55,stage:'implement',failures:1,quotaWaits:2,model:null,effort:null,reasonCategories:['external_service'],check:null,prUrl:null};
 first.humanWaiting=[{job:{...first.current,issue:10},reason:'needs_human',since:new Date(0).toISOString()}];
 const retained=JSON.stringify(first);const calls:string[]=[];
 const scheduler=await Scheduler.create({...f,snapshot:async()=>f.snapshot,now:()=>f.clock.now,dispatch:async(id,issue)=>{calls.push(id+':'+issue);return outcome(issue);}});
 t.after(async()=>{await scheduler.close();await f.controller.close();await rm(f.root,{recursive:true,force:true});});
 await f.resume();await scheduler.tick();await scheduler.settled();assert.deepEqual(calls,['example--a:11']);assert.equal(JSON.stringify(first),retained);
});

test('all matching approvals select the saved human job before fresh queue; missing/stale and pause still block',async t=>{
 const f=await fixture();const repo=f.snapshot.repositories[0]!;
 repo.status='needs-human';repo.paused=true;repo.current={issue:57,stage:'publish',failures:0,quotaWaits:0,model:null,effort:null,reasonCategories:['auth','security'],check:null,prUrl:null,approvals:[{reason:'auth',status:'approved',approvable:true},{reason:'security',status:'missing',approvable:true}]};
 // Remove independent work so a missing approval cannot mask itself as queue progress.
 f.snapshot.queue.repositories[0]!.items=[];f.snapshot.repositories[1]!.paused=true;
 const calls:number[]=[];const scheduler=await Scheduler.create({...f,snapshot:async()=>f.snapshot,now:()=>f.clock.now,dispatch:async(_id,issue)=>{calls.push(issue);return outcome(issue);}});
 t.after(async()=>{await scheduler.close();await f.controller.close();await rm(f.root,{recursive:true,force:true});});
 await f.resume();await scheduler.tick();assert.deepEqual(calls,[]);
 repo.current.approvals![1]!.status='stale';await scheduler.tick();assert.deepEqual(calls,[]);
 repo.current.approvals![1]!.status='approved';await f.controller.apply(f.request('global','pause'));await scheduler.tick();assert.deepEqual(calls,[]);
 await f.controller.apply(f.request('global','resume'));await f.controller.apply(f.request(repo.id,'disable'));await scheduler.tick();assert.deepEqual(calls,[]);
 await f.controller.apply(f.request(repo.id,'enable'));await scheduler.tick();await scheduler.settled();assert.deepEqual(calls,[57]);
 assert.equal(repo.paused,true);assert.equal(repo.current.issue,57);
});

test('approved parked jobs keep manual worker pause and active current precedence',async t=>{
 const f=await fixture();const repo=f.snapshot.repositories[0]!;repo.humanWaiting=[{job:{issue:48,stage:'prepare',failures:0,quotaWaits:0,model:null,effort:null,reasonCategories:['manual_e2e'],check:null,prUrl:null,approvals:[{reason:'manual_e2e',status:'approved',approvable:true}]},reason:'manual_e2e_required',since:new Date(0).toISOString()}];
 f.snapshot.repositories[1]!.paused=true;f.snapshot.queue.repositories[0]!.items=[];repo.paused=true;
 const calls:number[]=[];const scheduler=await Scheduler.create({...f,snapshot:async()=>f.snapshot,now:()=>f.clock.now,dispatch:async(_id,issue)=>{calls.push(issue);return outcome(issue);}});
 t.after(async()=>{await scheduler.close();await f.controller.close();await rm(f.root,{recursive:true,force:true});});
 await f.resume();await scheduler.tick();assert.deepEqual(calls,[]);
 repo.paused=false;repo.current={...repo.humanWaiting[0]!.job,issue:58,stage:'implement',approvals:[]};await scheduler.tick();await scheduler.settled();assert.deepEqual(calls,[58]);
 repo.current=null;f.clock.now+=30000;await scheduler.tick();await scheduler.settled();assert.deepEqual(calls,[58,48]);
});

test('operational retry is scheduled without a ready queue or manual Resume; investigation and missing/stale human reviews block',async t=>{
 const f=await fixture();f.snapshot.queue.items=[];f.snapshot.queue.repositories.forEach(q=>q.items=[]);
 const repo=f.snapshot.repositories[0]!;repo.status='needs-human';repo.paused=true;repo.current={issue:59,stage:'implement',failures:0,quotaWaits:0,model:null,effort:null,reasonCategories:['local_verification','sandbox_capability','db','auth','permission','tenant','manual_e2e','security'],check:'test:ui',prUrl:null,recovery:'automatic_retry_pending',approvals:['db','auth','permission','tenant','manual_e2e','security'].map(reason=>({reason,status:'approved',approvable:true}))};
 let count=0;const scheduler=await Scheduler.create({...f,snapshot:async()=>f.snapshot,now:()=>f.clock.now,dispatch:async(_id,issue)=>{count++;return outcome(issue);}});
 t.after(async()=>{await scheduler.close();await f.controller.close();await rm(f.root,{recursive:true,force:true});});
 await f.resume();repo.current.approvals![0]!.status='stale';await scheduler.tick();assert.equal(count,0);
 repo.current.approvals![0]!.status='approved';repo.current.recovery='human_investigation_required';await scheduler.tick();assert.equal(count,0);
 repo.current.recovery='automatic_retry_pending';await scheduler.tick();await scheduler.settled();assert.equal(count,1);
});

test('independent repositories overlap, keep one job per repo and drain all slots',async t=>{
 const f=await fixture();f.registry.globalConcurrency=2;
 const a=deferred<DispatchOutcome>(),b=deferred<DispatchOutcome>();const calls:string[]=[];
 const scheduler=await Scheduler.create({...f,snapshot:async()=>f.snapshot,now:()=>f.clock.now,dispatch:async(id)=>{calls.push(id);return id==='example--a'?a.promise:b.promise;}});
 t.after(async()=>{a.resolve(outcome(10));b.resolve(outcome(10));await scheduler.close();await f.controller.close();await rm(f.root,{recursive:true,force:true});});
 await f.resume();await scheduler.tick();await scheduler.tick();await scheduler.tick();
 assert.deepEqual(calls,['example--a','example--b']);assert.equal(scheduler.view().activeJobs?.length,2);
 const pause=f.request('example--b','pause');assert.equal((await f.controller.apply(pause)).application?.status,'draining');
 a.resolve(outcome(10));await waitUntil(()=>{const active=scheduler.view().activeJobs??[];return active.length===1&&active[0]?.repositoryId==='example--b';});
 const saved=JSON.parse(await readFile(join(f.root,'controller/scheduler.json'),'utf8'));assert.deepEqual(saved.active,[{repositoryId:'example--b',issue:10}]);
 let closed=false;const closing=scheduler.close().then(()=>{closed=true;});assert.equal(scheduler.view().status,'draining');await f.controller.dispatchGate(async()=>{});await new Promise<void>(resolve=>setImmediate(resolve));assert.equal(closed,false);assert.equal(scheduler.view().status,'draining');
 b.resolve(outcome(10));await closing;assert.equal(closed,true);assert.equal(f.controller.ack(pause.requestId)?.application?.status,'applied');assert.deepEqual(scheduler.view().activeJobs,[]);
});

test('partial queue permits only individually verified candidates',async t=>{
 const f=await fixture();f.snapshot.queue.repositories[0]!.status='partial';f.snapshot.queue.repositories[0]!.items[1]!.status='waiting';f.snapshot.queue.repositories[0]!.items[1]!.reason='dependency_unknown';
 const calls:number[]=[];const scheduler=await Scheduler.create({...f,snapshot:async()=>f.snapshot,now:()=>f.clock.now,dispatch:async(_id,issue)=>{calls.push(issue);return outcome(issue);}});
 t.after(async()=>{await scheduler.close();await f.controller.close();await rm(f.root,{recursive:true,force:true});});
 await f.resume();await scheduler.tick();await scheduler.settled();assert.deepEqual(calls,[11]);
});

test('concurrent completions cannot erase shared quota or an unknown outcome',async()=>{
 for(const unknown of [false,true]){
  const f=await fixture();f.registry.globalConcurrency=2;const a=deferred<DispatchOutcome>(),b=deferred<DispatchOutcome>();
  const scheduler=await Scheduler.create({...f,snapshot:async()=>f.snapshot,now:()=>f.clock.now,dispatch:async(id)=>{if(id==='example--a'){await a.promise;if(unknown)throw new Error('unknown');return {...outcome(10),status:'quota-wait',nextRetryAt:200000};}return b.promise;}});
  await f.resume();await scheduler.tick();await scheduler.tick();a.resolve(outcome(10));b.resolve(outcome(10));await scheduler.settled();
  if(unknown)assert.equal(scheduler.view().status,'blocked');else assert.equal(scheduler.view().nextRetryAt,new Date(200000).toISOString());
  await scheduler.close();await f.controller.close();await rm(f.root,{recursive:true,force:true});
 }
});

test('mechanical branch suppression stop retries publication; other deploy gates do not',async t=>{
 const f=await fixture();const repo=f.snapshot.repositories[0]!;repo.status='needs-human';repo.paused=true;repo.reason='branch_deployment_not_disabled';repo.current={issue:74,stage:'publish',failures:0,quotaWaits:0,model:null,effort:null,reasonCategories:['deploy'],check:null,prUrl:null};f.snapshot.repositories[1]!.paused=true;f.snapshot.queue.repositories[0]!.items=[];
 const calls:number[]=[];const scheduler=await Scheduler.create({...f,snapshot:async()=>f.snapshot,now:()=>f.clock.now,dispatch:async(_id,issue)=>{calls.push(issue);return outcome(issue);}});
 t.after(async()=>{await scheduler.close();await f.controller.close();await rm(f.root,{recursive:true,force:true});});
 await f.resume();repo.reason='publication_failed';await scheduler.tick();assert.deepEqual(calls,[]);repo.reason='branch_deployment_not_disabled';repo.current.reasonCategories.push('production');await scheduler.tick();assert.deepEqual(calls,[]);repo.current.reasonCategories=['deploy'];await scheduler.tick();await scheduler.settled();assert.deepEqual(calls,[74]);
});


test('local automatic policy selects saved code review jobs but never failed verification or production stops',async t=>{
 const f=await fixture();f.registry.repositories[0]!.reviewPolicy='local-automatic';f.snapshot.repositories[0]!.status='needs-human';f.snapshot.repositories[0]!.paused=true;
 f.snapshot.repositories[0]!.current={issue:47,stage:'implement',failures:0,quotaWaits:0,model:null,effort:null,reasonCategories:['db','permission','security'],approvals:['db','permission','security'].map(reason=>({reason,status:'automatic' as const,approvable:false})),check:null,prUrl:null};
 const calls:number[]=[];const scheduler=await Scheduler.create({...f,snapshot:async()=>f.snapshot,now:()=>f.clock.now,dispatch:async(_id,issue)=>{calls.push(issue);return outcome(issue);}});
 t.after(async()=>{await scheduler.close();await f.controller.close();await rm(f.root,{recursive:true,force:true});});await f.resume();await scheduler.tick();await scheduler.settled();assert.equal(calls[0],47);
 f.clock.now+=30000;f.snapshot.repositories[0]!.reason='automatic_verification_failed';f.snapshot.queue.repositories.forEach(queue=>{queue.items=[];});await f.controller.apply(f.request('example--b','disable'));await scheduler.tick();assert.equal(calls.length,1);
 f.snapshot.repositories[0]!.reason='needs_human';f.snapshot.repositories[0]!.current!.reasonCategories=['credential'];f.clock.now+=30000;await scheduler.tick();assert.equal(calls.length,1);
});


test('shutdown cancels an in-flight GitHub observation before awaiting scheduler drain and lock release',async t=>{
 const f=await fixture();const abort=new AbortController();let observed=false;let dispatched=false;
 const scheduler=await Scheduler.create({...f,snapshot:()=>new Promise<Snapshot>((_resolve,reject)=>{observed=true;abort.signal.addEventListener('abort',()=>reject(new Error('stopped')),{once:true});}),now:()=>f.clock.now,dispatch:async(_id,issue)=>{dispatched=true;return outcome(issue);}});
 t.after(async()=>{abort.abort();await scheduler.close();await f.controller.close();await rm(f.root,{recursive:true,force:true});});await f.resume();void scheduler.tick();assert.equal(observed,true);
 const drained=drainDispatch(scheduler,{close:()=>abort.abort()});let timer:ReturnType<typeof setTimeout>|undefined;try{await Promise.race([drained,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('drain hung')),500);})]);}finally{clearTimeout(timer);}assert.equal(dispatched,false);await f.controller.close();await assert.rejects(readFile(join(f.root,'controller/controller.lock')),error=>(error as NodeJS.ErrnoException).code==='ENOENT');
});

test('a reviewed parked job is selected while the current job needs investigation',async t=>{
 const f=await fixture();const repo=f.snapshot.repositories[0]!;repo.status='needs-human';repo.paused=true;repo.reason='automatic_verification_failed';repo.current={issue:59,stage:'implement',failures:3,quotaWaits:0,model:null,effort:null,reasonCategories:['local_verification'],recovery:'human_investigation_required',check:'test:ui',prUrl:null};
 repo.humanWaiting=[{job:{issue:47,stage:'publish',failures:0,quotaWaits:0,model:null,effort:null,reasonCategories:['db'],approvals:[{reason:'db',status:'approved',approvable:true}],check:null,prUrl:null},reason:'needs_human',since:new Date(0).toISOString()}];
 const calls:number[]=[];const scheduler=await Scheduler.create({...f,snapshot:async()=>f.snapshot,now:()=>f.clock.now,dispatch:async(_id,issue)=>{calls.push(issue);return outcome(issue);}});
 t.after(async()=>{await scheduler.close();await f.controller.close();await rm(f.root,{recursive:true,force:true});});await f.resume();await scheduler.tick();await scheduler.settled();assert.deepEqual(calls,[47]);assert.equal(repo.current.issue,59);
});
