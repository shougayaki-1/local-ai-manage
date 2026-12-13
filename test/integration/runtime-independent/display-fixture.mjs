// Uses the #36 independent seeds, not the implementation's runtime fixtures.
// Only the new create-only SQLite catalog is admitted; no controller path input.
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Scheduler, audit, event, tickets, id, policy, repo, services, sample, short, week, other, sql }
  from '../scheduler-independent/fixture.mjs';
import { load, tick } from './wire-fixture.mjs';
const {ProjectRegistry}=await load('src/v2/project-registry/index.ts');
const {decodeSnapshot}=await load('src/v2/runtime-status/decode.ts');
export {audit,event,tickets,policy,repo,short,week,other,id,sql,DatabaseSync,sample};
export const account=i=>tickets[i].spec.route.backend.profile.accountId;
export const project=i=>tickets[i].spec.scope.projectId;
export const scoped=(indices=[0,1,2])=>({projects:indices.map(project),accounts:indices.map(account)});
export function catalog(f){
  return tickets.map(({spec},i)=>({
    project:structuredClone(f.projects[i].project),spec:structuredClone(spec),
    runtime:f.services.runtime(spec),account:f.manager.snapshot(spec.route.backend.profile.profileId),
    title:'独立実行 '+i,alias:'合成アカウント '+i,
  }));
}
export async function fixture(t,options={}){
  const f=await services(options);
  const original=DatabaseSync.prototype.exec;
  let file;
  let runtime;
  DatabaseSync.prototype.exec=function(command){
    if(!file && command==='COMMIT' && this.location() && this.prepare('PRAGMA application_id').get()?.application_id===41001)
      file=realpathSync(this.location());
    return original.call(this,command);
  };
  const rows=options.rows ? options.rows(catalog(f)) : catalog(f);
  if(options.secondIssue){
    const later=structuredClone(rows[0]);
    const secondId=id(49780),taskId=id(49781);
    const worktree={...later.spec.worktree,identity:'work-secondary'};
    const issue={...later.project.issues[0],id:secondId,number:2,externalId:'9002',worktree};
    rows[0].project.issues.push(issue);
    later.project=structuredClone(rows[0].project);
    later.spec={...later.spec,scope:{...later.spec.scope,taskId,issueId:secondId},worktree,
      attemptId:id(49782),reservationId:id(49783),fence:'independent-fence'};
    later.initialTask={...tickets[0].task,id:taskId,issueId:secondId};
    rows.push(later);
    const registry=new ProjectRegistry(f.projects.map(x=>x.profile),{
      read(projectId,issueId){
        const original=f.projects.find(x=>x.project.id===projectId)?.observation;
        return issueId===secondId ? {...original,issueId,issueNumber:2,issueExternalId:'9002',worktree} : original;
      },
    },f.clock);
    rows.slice(0,3).forEach(x=>registry.register(x.project));
    f.services.projects=registry;
  }
  try{runtime=Scheduler.synthetic(policy,f.services,rows);}
  finally{DatabaseSync.prototype.exec=original;}
  t.after(()=>runtime.close());
  assert.ok(file);
  const {scheduler:s,display}=runtime;
  const pos=()=>s.position();
  const read=async(scope=scoped())=>{
    const snapshot=await display.read(scope);
    return decodeSnapshot(snapshot,undefined,f.time.value);
  };
  const seed={...f,...runtime,s,pos,file,read};
  if (options.boot===false)return seed;
  for(const p of [short,week,other])s.observe({observation:sample(p),remaining:p===short?(options.shortCapacity??1):5,source:'official'});
  for(let i=0;i<3;i++)await s.control(repo(i),'enable',audit);
  await s.setPaused(false,audit);
  return seed;
}
export async function startSession(f,index=0) {
  const {spec}=tickets[index],session={id:id(49001+index),revision:1,taskId:spec.scope.taskId,createdBy:spec.attemptId,
    nativeId:'nonpublic-native-session',namespace:spec.sessionNamespace,route:spec.route,worktree:spec.worktree,status:'active'};
  f.flags.live=true;
  f.flags.events=[event(spec.attemptId,1,'session',{session}),
    event(spec.attemptId,2,'progress',{messageRef:'nonpublic-raw-events'})];
  const dispatch=await f.s.dispatch(tickets[index],audit);
  assert.equal(dispatch.kind,'committed',JSON.stringify(dispatch));
  for(let n=0;n<200;n++){
    const task=(await f.read()).tasks.find(row=>row.id===spec.scope.taskId);
    if(task?.attempt?.session?.progressEvents===1){
      return {dispatch,session,task,spec,async finish(){
        f.flags.live=false;f.handles.get(spec.attemptId).finish();
        return dispatch.done;
      }};
    }
    await tick();
  }
  throw new Error('No committed progress in the runtime snapshot.');
}
export function intercept(f,query,callback){
  const original=DatabaseSync.prototype.exec;
  let triggered=0;
  DatabaseSync.prototype.exec=function(command){
    if(command==='COMMIT' && !triggered && this.location() && realpathSync(this.location())===f.file && this.prepare(query).get()){
      triggered++;callback();
    }
    return original.call(this,command);
  };
  return ()=>{DatabaseSync.prototype.exec=original;assert.equal(triggered,1,'expected one pre-commit cut');};
}
export function positionOf(file){
  const row=sql(file,'SELECT generation,revision,root FROM scheduler_stamp')[0];
  return {...row,cursor:row.generation+':'+row.revision+':'+row.root};
}
