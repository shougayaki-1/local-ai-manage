// Run from repository root: node --test path/to/account-independent.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const load = file => import(pathToFileURL(resolve(file)));
const { id, ownedFixture } = await load('test/fixtures/owned.ts');
const { AccountManager } = await load('src/v2/account-manager/index.ts');
function setup(t) {
  const f=ownedFixture(t);
  const clock={value:100,now(){return this.value;}};
  const backend={
    registrations:new Map(), responses:new Map(), calls:[], now:()=>clock.now(),
    invalidate(profileId){this.responses.delete(profileId);},
    async login(probe){this.calls.push(['login',probe]);},
    async observe(probe) {
      this.calls.push(['observe',probe]);
      const key=probe.route.backend.profile.profileId;
      this.responses.set(key,probe.requestId);
      const current=this.registrations.get(key);
      return {probe,isolated:true,authorization:'authorized',
        identity:{providerId:current.providerId,billingScope:current.billingScope,subject:current.subject,status:'verified'},
        observedAt:this.now(),validUntil:this.now()+100, model:'available',effort:'supported',
        observations:[...f.goodFacts.backend.observations]};
    },
    isCurrent(probe){return this.responses.get(probe.route.backend.profile.profileId)===probe.requestId;},
  };
  const manager=new AccountManager(backend,clock);
  const {agent,approvedRoute:route}=f.goodFacts;
  const {profile,account}=f.goodFacts.backend;
  backend.registrations.set(profile.id,account);
  manager.register({account,agent,profileId:profile.id,namespace:profile.namespace,method:'official_cli'});
  return {manager,backend,f,clock,agent,route:structuredClone(route),profile,account};
}
test('No implicit login or cross-scope cache; route, agent, generation, identity and discovery stay bound',async t=>{
  const {manager,agent,route,account}=setup(t);
  assert.throws(()=>manager.forDispatch(route,agent));
  await manager.connect(route,agent);
  const original=manager.forDispatch(route,agent);assert.deepEqual(original.account,account);
  for (const mutate of [
    r=>r.providerId=id(800),r=>r.backend.profile.generation++,r=>r.backend.profile.profileId=id(802),
    r=>r.backend.profile.accountId=id(803),r=>r.backend.profile.namespace='other',r=>r.model='absent',
    r=>r.effort='unsupported',r=>r.agentId=id(804),r=>r.backend.quotaPoolIds.push(id(805)),
  ]) {
    const copy=structuredClone(route);mutate(copy);assert.throws(()=>manager.forDispatch(copy,agent));
  }
  for (const mutate of [a=>a.adapterVersion='new', a=>a.protocolVersion='new',a=>a.binaryIdentity='other']){
    const other=structuredClone(agent);mutate(other);assert.throws(()=>manager.forDispatch(route,other));
  }
  try { original.identity.subject='other'; original.observations.length=0; } catch{}
  const current=manager.forDispatch(route,agent);assert.equal(current.identity.subject,account.subject);assert.ok(current.observations.length);
});

test('Retiring the profile during login or refresh cannot resurrect a stale binding',async t=>{
  for (const op of ['connect','refresh']) {
    const {manager,agent,route,profile}=setup(t);
    if(op==='refresh') await manager.connect(route,agent);
    const response=manager[op](route,agent);
    manager.invalidate(profile.id,profile.generation);
    await Promise.allSettled([response]);
    assert.throws(()=>manager.forDispatch(route,agent));
    await Promise.allSettled([manager.refresh(route,agent)]);assert.throws(()=>manager.forDispatch(route,agent));
  }
});

test('Expiry invalidates an already issued launch decision on the final Gate callback',async t=>{
  const {manager,backend,f,agent,route,profile}=setup(t);
  await manager.connect(route,agent);
  let reads=0;
  f.deps.dispatchFacts=()=>{
    if(++reads===3)backend.invalidate(profile.id);
    const {identity,profile:auth,account}=manager.forDispatch(route,agent);
    return {...f.goodFacts,backend:{...f.goodFacts.backend,identity,profile:auth,account}};
  };
  await assert.rejects(f.start());assert.equal(reads,3);assert.equal(f.adapter.calls.length,0);
  assert.equal(f.gate.status(f.intent.repositoryId).value.run.phase,'reserved');
});

test('Same-provider account registration cannot share an isolated namespace/profile identity',t=>{
  const {manager,account,agent,profile}=setup(t);
  const registration={method:'official_cli',agent,account:{...account,id:id(700),subject:'subject-B'},profileId:id(701),namespace:profile.namespace};
  assert.throws(()=>manager.register(registration));
  assert.throws(()=>manager.register({...registration,profileId:profile.id,namespace:'new-ns'}));
});

test('Concurrent same-provider profiles never share cached evidence, alias account or fall back after billing drift',async t=>{
  const {manager,backend,agent,route,profile,account}=setup(t);
  const b={...account,id:id(700),subject:'subject-B'};
  const rp=structuredClone(route);Object.assign(rp.backend.profile,{accountId:b.id,profileId:id(701),namespace:'second'});
  const reg={agent,account:b,profileId:id(701),namespace:'second',method:'official_cli'};
  manager.register(reg);backend.registrations.set(id(701),b);
  await Promise.all([manager.connect(route,agent),manager.connect(rp,agent)]);
  assert.equal(manager.forDispatch(route,agent).identity.subject,account.subject);
  assert.equal(manager.forDispatch(rp,agent).identity.subject,b.subject);
  backend.registrations.set(profile.id,{...account,billingScope:'other'});
  await manager.refresh(route,agent);
  assert.throws(()=>manager.forDispatch(route,agent));
  assert.equal(manager.forDispatch(rp,agent).identity.subject,b.subject);
  assert.equal(backend.calls.filter(([action])=>action==='login').length,2);
  const replay=new AccountManager(backend,{now:()=>100},manager.history());
  await assert.rejects(replay.connect(route,agent));
  assert.throws(()=>replay.forDispatch(rp,agent));
});

test('Old in-flight refresh cannot replace a new, explicitly registered generation',async t=>{
  const {manager,agent,route,profile,account}=setup(t);await manager.connect(route,agent);
  const old=manager.refresh(route,agent);
  const next=manager.replace({agent,account,profileId:profile.id,namespace:'next',method:'official_cli'},profile.generation);
  const updated=structuredClone(route);Object.assign(updated.backend.profile,{generation:next.generation,namespace:next.namespace});
  await Promise.allSettled([old]);
  assert.throws(()=>manager.forDispatch(updated,agent));assert.throws(()=>manager.forDispatch(route,agent));
  await manager.connect(updated,agent);assert.equal(manager.forDispatch(updated,agent).profile.generation,2);
  assert.throws(()=>manager.forDispatch(route,agent));
});

test('No backend exception, unsolicited field or stale login proof survives into state',async t=>{
  for (const change of ['exception','unknownField','old','staleTime']) {
    const {manager,backend,agent,route,profile}=setup(t);
    await manager.connect(route,agent);
    const observe=backend.observe.bind(backend);
    const marker='synthetic-private-marker';
    backend.observe=async probe=>{
      const reading=await observe(probe);
      if(change==='exception') throw new Error(marker);
      if(change==='unknownField') reading.debug=marker;
      if(change==='old') reading.probe.requestId='previous';
      if(change==='staleTime') reading.observedAt=0;
      return reading;
    };
    const result=await manager.refresh(route,agent);
    assert.throws(()=>manager.forDispatch(route,agent));
    assert.equal(JSON.stringify([result,manager.history(),manager.snapshot(profile.id)]).includes(marker),false);
  }
});
