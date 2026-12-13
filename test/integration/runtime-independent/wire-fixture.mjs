// Synthetic, self-contained wire fixtures for the read-only runtime and the browser's transport.
// All identities and clocks come from this test. There are no accounts or provider calls.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
export const root = resolve(process.env.RUNTIME_REVIEW_ROOT ?? '.');
export const load = file => import(pathToFileURL(resolve(root,file)).href);
export const id = n => '00000000-0000-4000-8000-'+String(n).padStart(12,'0');
export const cursor = (rev,generation=id(900)) => generation+':'+rev+':'+rev.toString(16).padStart(64,'0');
export const at = 1_800_000_000_000;

export function frame(rev=10,now=at) {
  const o={observedAt:at-100,validUntil:at+5000,freshness:now>=at+5000?'stale':'current'};
  const route={agentId:id(1),providerId:id(2),accountId:id(3),model:'fixture-model-v2',effort:'medium',poolIds:[id(4)]};
  return {schemaVersion:1,source:'synthetic',readOnly:true,generation:id(900),revision:rev,cursor:cursor(rev),
    observedAt:now,paused:false,
    projects:[{id:id(5),repositoryId:'10101',repository:'synthetic/forest',policyRevision:2,status:'enabled',gate:'released',
      issues:[{id:id(6),number:39,title:'合成プロジェクト',route:structuredClone(route),waitReason:null,retryAt:null}]}],
    tasks:[{id:id(7),projectId:id(5),issueId:id(6),revision:2,status:'running',waitReason:null,stopReason:null,
      recovery:'none',checkpointId:null,telemetry:{...o,heartbeatAt:at-100},
      attempt:{id:id(8),number:1,status:'running',stage:'implement',reservation:'active',gateConfirmed:false,
        route:structuredClone(route),effectiveRoute:structuredClone(route),
        session:{id:id(9),status:'active',lastSequence:7,progressEvents:4},lastSequence:7,pendingReports:0}}],
    accounts:[{id:id(3),alias:'合成A',providerId:id(2),auth:'authorized',...o,routes:[structuredClone(route)]}],
    agents:[{id:id(1),kind:'codex',availability:'available',...o}],
    quota:[{id:id(4),window:'short',status:'available',remaining:2,held:1,resetsAt:null,retryAt:null,...o}],
    reviews:[{taskId:id(7),checkpointId:null,diff:null,verification:'unmeasured',approval:'unmeasured',approvalExpiresAt:null,draftPrId:null}]};
}
// Minimal local implementation of the transport ports; only synthetic data flows.
export const delivered = (status,body=null) => ({
  status,headers:new Headers(),ok:status>=200&&status<300,text:async()=>JSON.stringify(body),
});
export function source() {
  const callbacks = new Map();
  let closed=false;
  return {
    addEventListener(type,listener) { (callbacks.get(type) ?? callbacks.set(type,[]).get(type)).push(listener); },
    close() {closed=true;},
    get closed(){return closed;},
    push(type,data,lastEventId=data?.cursor) {
      // Deliberately flush buffered events even after close; the owning
      // epoch, not the producer, must decide whether a callback can publish.
      for(const fn of callbacks.get(type)??[]) fn({type,lastEventId,data:typeof data==='string'?data:JSON.stringify(data)});
    },
  };
}
export async function tick() {await new Promise(f=>setImmediate(f));}
