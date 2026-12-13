import {resolve} from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
const {fixture,createCodexRun}=await import(resolve('test/isolated-review-codex.ts'));
const {pilotFixture}=await import(resolve('test/fixtures/self-host-pilot.ts'));
const {pinPilot}=await import(resolve('src/v2/self-host/plan.ts'));
for(const [description,method,respond,expected] of [
 ['normal deterministic launch','-',()=>{},1],
 ['spender veto on single-use route','account/rateLimits/read',x=>{x.rateLimits.spendControlReached=true;},0],
 ['unknown ordinary usage','account/rateLimits/read',x=>{delete x.ordinaryUsageAllowed;},0],
 ['no auto-retry after lost turn','turn/start',()=> 'disconnect',1],
 ['service tier not fixed','thread/start',x=>{delete x.serviceTier;},0],
 ['other effective model','thread/start',x=>{x.model='model-a';},0],
 ['active session again missing','accountSession/list',x=>{x.activeSessionId=null;},0],
 ['secondary window 100 while primary available','account/rateLimits/read',x=>{x.rateLimits.secondary.usedPercent=100;},0]
]){
 test(description,async t=>{
  const f=fixture(t);assert.equal((await f.connect()).status,'authorized');
  const req=f.runRequest({respond(name,x){return name===method?(respond(x)??x):x;}});
  const seen=[];let outcome;
  try{const run=await createCodexRun(req);for await(const event of run.events)seen.push(event.kind); outcome=(await run.completion)?.outcome.kind;}catch(e){outcome=e.message;}
  const turns=f.calls.filter(x=>x==='turn/start').length;
  t.diagnostic(JSON.stringify({turns,outcome,events:seen}));
  assert.equal(turns,expected);
  if(description==='no auto-retry after lost turn')assert.notEqual(outcome,'candidate');
 });
}
for(const [description,change] of [
 ['one-window pilot when both are required',({plan,policy})=>{plan.spec.route.backend.quotaPoolIds=[plan.spec.route.backend.quotaPoolIds[0]];policy.quota.routes[0].route=plan.spec.route;policy.quota.pools=policy.quota.pools.slice(0,1);}],
 ['two physical IDs but both short',({policy})=>{policy.quota.pools[1].window='short';}],
 ['signing actor null',({plan})=>{plan.actorId=null;}],
 ['numeric issue external ID',({plan})=>{plan.issueExternalId=+plan.issueExternalId;}],
 ['max input string',({plan})=>{plan.spec.maxInputBytes='8192';}],
 ['explicit additional spending',({policy})=>{policy.quota.budgets[0].extraSpendAuthorized=true;}]
]){
 test(description,async t=>{
  const f=await pilotFixture(t);const next=structuredClone(f.connection.pinned);change(next);
  assert.throws(()=>pinPilot(next.plan,next.policy));
 });
}
