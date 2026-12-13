// Independent #36 fixtures. No Scheduler test helper and no external provider, credential,
// service, OS process host or project filesystem. Run from a repository checkout on Node 24.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const from = path => import(pathToFileURL(resolve(process.env.SCHED_REVIEW_ROOT ?? '.', path)).href);
const { queued, spec, id, capability } = await from('test/fixtures/owned.ts');
const { fixtureChecks } = await from('test/fixtures/execution-ownership.ts');
const { projectFixture } = await from('test/fixtures/project-registry.ts');
const { FakeCredentials } = await from('test/fixtures/account-manager.ts');
const { ProjectRegistry } = await from('src/v2/project-registry/index.ts');
const { AccountManager } = await from('src/v2/account-manager/index.ts');
const { fakeRun } = await from('src/v2/fakes.ts');
export const { Scheduler, restoreBackup } = await from('src/v2/scheduler/index.ts');
export const { SQLiteExecutionStore } = await from('src/v2/sqlite/store.ts');
export const { SQLiteSupervisorJournal } = await from('src/v2/supervisor/sqlite-journal.ts');
export const { QuotaManager } = await from('src/v2/quota-manager/index.ts');
export const { SchedulerDatabase, admissionFor } = await from('src/v2/sqlite/database.ts');
export { DatabaseSync, id };
export const short = id(36101), week = id(36102), other = id(36103);
export const audit = { actorId:'independent', requestId:id(36009), eventAt:100, observedAt:100, reason:'fixture' };
const provider = { id:id(36500), revision:1, kind:'remote', enabled:true };
const account = i => id(36010+i);
const pools = [short, week, other].map((p, i) => ({
  id:p, providerId:provider.id, revision:1, owner:'team', externalPoolId:'physical-' + i, scope:'all',
  accountIds:i===2 ? [account(2)] : [account(0), account(1)], window:i===0 ? 'short' : 'week', status:'verified',
}));
export function sample(poolId, patch={}) {
  return { poolId, topologyRevision:1, sequence:1, observedAt:99, validUntil:150, status:'available', ...patch };
}
export const limited = (poolId=short) => sample(poolId,{sequence:2, observedAt:100, status:'limited', resetsAt:125});
export const event = (attemptId, sequence, kind, attrs={}) => ({
  version:1, attemptId, sequence, occurredAt:100, kind, ...attrs,
});
const ticket = i => {
  const task={ ...queued, id:id(36020+i), projectId:id(36030+i), issueId:id(36040+i) };
  const scope={ ...spec.scope, projectId:task.projectId, issueId:task.issueId, taskId:task.id };
  const profile={ accountId:account(i), profileId:id(36050+i), generation:1, namespace:'independent-'+i };
  const route={ ...spec.route, agentId:id(36060+i), providerId:provider.id,
    backend:{ ...spec.route.backend, profile, quotaPoolIds:i===2 ? [other] : [short,week] } };
  const worktree={ identity:'work-'+i, gitCommonDirIdentity:'checkout-'+i };
  return { task, priority:1, input:{kind:'fresh',prompt:'independent synthetic only'},
    spec:{ ...spec, scope, route, worktree, attemptId:id(36070+i), reservationId:id(36080+i),
      fence:'fence-'+i, sessionNamespace:profile.namespace } };
};
export const tickets=[0,1,2].map(ticket);
export function next(i, n=1, previous=null) {
  const x=structuredClone(tickets[i]);
  x.spec.attemptId=id(37000+n*30+i);
  x.spec.reservationId=id(37010+n*30+i);
  x.spec.fence='next-'+n+'-'+i;
  if (previous) {
    delete x.task;
    x.previous=previous;
  } else {
    x.task.id=x.spec.scope.taskId=id(37020+n*30+i);
  }
  return x;
}
const budget = (billingScope, accountIds) => ({providerId:provider.id,billingScope,accountIds,capMicros:0,spentMicros:0});
export const policy={
  machineId:id(36000), slots:3, providers:[{id:provider.id,slots:3}],
  repositories:tickets.map(({task},i)=>({id:String(361+i),projectId:task.projectId,ownerEpoch:'owner-'+i})),
  quota:{pools,routes:tickets.map(({spec})=>({route:spec.route,maxCostMicros:0})),
    budgets:[budget('shared',[account(0),account(1)]),budget('isolated',[account(2)])]},
};
export const repo = i=>policy.repositories[i].id;
export function sql(path, query, ...args) {
  const db=new DatabaseSync(path,{readOnly:true,timeout:5000});
  try {return db.prepare(query).all(...args).map(row=>({...row}));}
  finally {db.close();}
}
export const count=(path, clause, ...args)=>sql(path,'SELECT COUNT(*) AS n FROM '+clause,...args)[0].n;
export function ledger(path) {
  return Object.fromEntries(['tasks','attempts','reservations','holds','units','dispatches','launches','deliveries',
    'inbox','cleared','audit','outbox','journal','ownership WHERE json_extract(state,\'$.run\') IS NOT NULL']
    .map(clause=>[clause.split(' ')[0],count(path,clause)]));
}
export function expectEmpty(path) {
  for (const [name,n] of Object.entries(ledger(path))) assert.equal(n,0,'unexpected '+name);
}
export async function services(options={}) {
  const time={value:100}, clock={now:()=>time.value};
  const agent=tickets.map(({spec})=>({id:spec.route.agentId,revision:1,kind:'codex',availability:'available',
    adapterVersion:'1',protocolVersion:'1',binaryIdentity:'binary'}));
  const projects=tickets.map(({spec},i)=>{
    const {project,profile,observation}=projectFixture(spec, repo(i),100);
    project.repository.fullName='fixture/independent-'+i;
    project.clone.identity='clone-'+i;
    project.clone.origin='https://github.com/'+project.repository.fullName+'.git';
    project.issues[0].externalId=observation.issueExternalId=String(1000+i);
    return {project,profile,observation};
  });
  const registry=new ProjectRegistry(projects.map(p=>p.profile),{
    read(id){return projects.find(p=>p.project.id===id)?.observation ?? null;},
  },clock);
  const credentials=new FakeCredentials(), manager=new AccountManager(credentials,clock);
  const observations=tickets.map(t=>t.spec.route.backend.quotaPoolIds.map(p=>sample(p)));
  const refresh=i=>manager.refresh(tickets[i].spec.route,agent[i]);
  for(const [i,t] of tickets.entries()){
    registry.register(projects[i].project);
    const {profileId,namespace}=t.spec.route.backend.profile;
    const identity={providerId:provider.id,subject:'synthetic-'+i,billingScope:i===2?'isolated':'shared'};
    manager.register({profileId,namespace,method:'official_cli',agent:agent[i],
      account:{id:account(i),revision:1,ownership:'verified',...identity}});
    credentials.responses.set(profileId,probe=>({probe,isolated:true,authorization:'authorized',
      identity:{status:'verified',...identity},observedAt:time.value,validUntil:options.expires??200,
      model:'available', effort:'supported', observations:observations[i]}));
    assert.equal((await manager.connect(t.spec.route,agent[i])).status,'authorized');
  }
  const spawns=[],activations=[],abandoned=[],handles=new Map(),stops=[];
  const flags={proof:options.proof??true,live:false,holdAck:false,unknown:false,outcome:{kind:'interrupted'},events:[]};
  const host={
    boot:'synthetic-review',
    async inspect(_key,identity){
      return flags.unknown ? {status:'unknown',members:[]} : flags.live && identity ?
        {status:'live',members:[identity.pid]}:{status:'empty',members:[]};
    },
    requestStop(identity){stops.push(identity);},
    spawn(key, spec, intent){
      const { attemptId }=intent;
      assert.equal(spec.attemptId,attemptId);
      spawns.push(attemptId);
      const pid=5000+spawns.length;
      const {run,complete}=fakeRun(flags.events);
      const ack=Promise.withResolvers(),death=Promise.withResolvers();
      const accept=()=>ack.resolve({effectiveRoute:spec.route,run});
      const finish=(outcome=flags.outcome)=>{
        complete(outcome && event(attemptId,flags.events.length+1,'complete',{outcome}));
        death.resolve({code:0,signal:null});
      };
      handles.set(attemptId,{accept,finish,ack,death});
      return {identity:{...key,pid,group:pid},acknowledged:ack.promise,exited:death.promise,
        activate(){
          activations.push(attemptId);
          if (!flags.holdAck) accept();
          if (!flags.live) finish();
        },
        abandon(){abandoned.push(attemptId);ack.reject(new Error('abandoned synthetic host'));},
      };
    },
  };
  const services={projects:registry, accounts:manager, checks:fixtureChecks().checks,host,clock,
    runtime(s){
      const i=tickets.findIndex(t=>t.spec.scope.projectId===s.scope.projectId);
      return {agent:agent[i],provider,ownerEpoch:'owner-'+i,workerId:id(36090+i),machineId:policy.machineId,
        approvals:[],capabilities:[{...capability,id:id(36200+i),route:tickets[i].spec.route}],
        observedAt:90,validUntil:150};
    },
    external:{async verify(record){
      return !flags.proof?'unknown':record.decision?.kind==='revoked'?'no_effects':
        !record.decision?.process?'bootstrap_fenced_no_effects':'terminated_and_reconciled';
    }},
  };
  return {services,clock,time,spawns,activations,abandoned,handles,stops,flags,projects,credentials,
    observations,refresh,agent,manager};
}
export async function setup(t, options={}){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'scheduler-accept-')));
  const path=join(dir,'cohort.db');
  const f=await services(options), installs=[];
  const installed=options.policy??policy;
  const open=(file,anchor,ports=f.services)=>{
    const db=new Scheduler(file,anchor,installed,ports);
    installs.push(db);
    return db;
  };
  t.after(()=>{for(const db of installs) db?.close();rmSync(dir,{recursive:true,force:true});});
  const s=open(path,'create');
  for(const [i,p] of pools.entries()){
    assert.ok(s.observe({observation:sample(p.id),remaining:[options.short??1,options.week??5,5][i],source:'official'}));
    await s.control(repo(i),'enable',audit);
  }
  await s.setPaused(false,audit);
  return {...f,dir,path,s,installed,open,close(db){
      db.close();installs[installs.indexOf(db)]=null;
    },reopen(){
      const anchor=this.s.position();
      this.close(this.s);
      return this.s=open(path,anchor);
    }};
}
export const send=(f,i=0)=>f.s.dispatch(tickets[i],audit);
export async function finish(dispatch) {
  const result=await dispatch;
  assert.equal(result.kind,'committed',JSON.stringify(result));
  const done=await result.done;
  assert.equal(done.kind,'settled',JSON.stringify(done));
  return result.intent;
}
