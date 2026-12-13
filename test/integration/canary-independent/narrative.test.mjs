import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {load} from './fixture.mjs';
const {resultId,planFor,narrativeView,explain}=await load('src/v2/review-narrative/contract.ts');
const {spec,checkpoint}=await load('test/fixtures/owned.ts');
const sha=s=>createHash('sha256').update(s).digest('hex');
function independentSource(){
  const body='--- a/title.txt\n+++ b/title.txt\n@@ -1 +1 @@\n-旧見出し\n+新見出し\n';
  const diff={base:'1'.repeat(40),head:'2'.repeat(40),digest:'sha256:'+sha(body)};
  const result={repositoryId:'5712',generation:1,spec:{...structuredClone(spec),diff:{...spec.diff,base:diff.base}},
    seal:{...structuredClone(checkpoint),diff,artifactDigest:diff.digest},
    artifact:{checkpointId:checkpoint.id,...diff,body},
    verification:{scope:structuredClone(spec.scope),checkpointId:checkpoint.id,diff,verdict:'passed',evidenceRef:'fixture/private/5712'}};
  return {result,roles:{author:'synth-author',editor:'synth-editor',revision:11},evidence:{
    forResult:resultId(result),reviewer:'synth-code-review',verdict:'accepted',observedAt:115,validUntil:189,
    purpose:'見出しを更新',before:'旧見出し',after:'新見出し',checked:'表示差分を確認',finding:'指摘なし',
    material:{kind:'pair',before:sha('first'),after:sha('last')},
  }};
}
// Two independent connections and a third role writing an exact attestation.
// Local temporary example for the interface, NOT an implementation in the product.
function dbFixture(t,mutations={}){
  const dir=mkdtempSync(join(tmpdir(),'lam7-narrative-'));
  const path=join(dir,'accept.sqlite');
  let writer=new DatabaseSync(path);
  writer.exec('PRAGMA journal_mode=WAL;CREATE TABLE material(source TEXT NOT NULL, now INTEGER NOT NULL);CREATE TABLE witnesses(value TEXT NOT NULL);CREATE TABLE copies(value TEXT NOT NULL);');
  writer.prepare('INSERT INTO material VALUES (?,?)').run(JSON.stringify(independentSource()),120);
  let reader=new DatabaseSync(path,{readOnly:true});
  let certifier=new DatabaseSync(path);
  const reopen=()=>{writer.close();reader.close();certifier.close();writer=new DatabaseSync(path);reader=new DatabaseSync(path,{readOnly:true});certifier=new DatabaseSync(path);};
  t.after(()=>{reader.close();writer.close();certifier.close();rmSync(dir,{recursive:true,force:true});});
  const snapshot=db=>{
    const row=db.prepare('SELECT source,now,(SELECT value FROM witnesses ORDER BY rowid DESC LIMIT 1) AS witness,(SELECT value FROM copies ORDER BY rowid DESC LIMIT 1) AS saved FROM material').get();
    return {source:JSON.parse(row.source),now:row.now,witness:JSON.parse(row.witness),saved:JSON.parse(row.saved)};
  };
  const calls={author:0,editor:0,writer:0};
  const store={read:()=>snapshot(reader),write(derive){
    ++calls.writer;
    const prior=snapshot(reader);
    mutations.beforeLock?.(writer,prior);
    writer.exec('BEGIN IMMEDIATE');
    try {
      const result=derive(snapshot(writer));
      writer.prepare('INSERT INTO copies VALUES (?)').run(JSON.stringify(result));
      assert.equal(snapshot(reader).saved,null,'a separate reader must not see tentative output');
      if(mutations.fail==='before')throw Error('injected_rollback');
      writer.exec('COMMIT');
      if(mutations.fail==='after')throw Error('injected_reply_loss');
    }catch(e){if(writer.isTransaction)writer.exec('ROLLBACK');throw e;}
  }};
  const author={identity:'synth-author',async generate(plan){
    calls.author++;
    assert.equal(JSON.stringify(plan).includes('fixture/private'),false);
    assert.equal('result' in plan,false);
    const draft={target:plan.target,references:plan.references,copy:{subject:'見出しの変更',reason:'表記を合わせる',effect:'一覧で区別できる',risk:'端末ごとの折り返し',outstanding:'実機は未検証',decision:'文言の確認',suggestion:'approve',rationale:'合成結果は一致'}};
    mutations.author?.(draft); return draft;
  }};
  const editor={identity:'synth-editor',async check(plan,draft){
    ++calls.editor;
    assert.equal(draft.target,planFor(snapshot(certifier).source,120).target);
    assert.equal(draft.copy.subject,'見出しの変更');
    const reply={target:plan.target,contentHash:draft.contentHash,verdict:'consistent'};
    const witness={editor:'synth-editor',...reply};
    mutations.witness?.(witness);
    if(!mutations.noWitness)certifier.prepare('INSERT INTO witnesses VALUES (?)').run(JSON.stringify(witness));
    return reply;
  }};
  return {store,reopen,calls,source:()=>snapshot(reader).source,view:()=>narrativeView(snapshot(reader)),count:()=>reader.prepare('SELECT count(*) AS n FROM copies').get().n,
    generate:()=>explain(store,author,editor)};
}
test('WAL: COMMIT reply dropped, process handles closed and reopened; a verified explanation replays with no new writer, editor or recommendation side effect',async t=>{
  const f=dbFixture(t,{fail:'after'});
  await assert.rejects(f.generate(),/injected_reply_loss/);
  f.reopen();
  assert.equal(f.count(),1);
  const view=await f.generate();
  assert.deepEqual(view,f.view());
  assert.equal(view.status,'verified');
  assert.equal(view.copy.suggestion,'approve');
  assert.equal('approval' in view,false);
  assert.equal('permission' in view,false);
  assert.deepEqual(f.calls,{author:1,editor:1,writer:1});
});
test('WAL: independent receipt may survive a failed pair transaction but it cannot replace a committed explanation',async t=>{
  const inject={fail:'before'}, f=dbFixture(t,inject);
  await assert.rejects(f.generate(),/injected_rollback/);
  f.reopen();
  assert.ok(f.store.read().witness);
  assert.deepEqual(f.view(),{status:'not_generated'});
  inject.fail=null;
  assert.equal((await f.generate()).status,'verified');
  assert.equal(f.count(),1);
});
test('WAL: plausible reply alone, old witness or witness from author cannot attest',async t=>{
  for(const change of [{noWitness:true},{witness:w=>w.editor='synth-author'},{witness:w=>w.contentHash=sha('old')},{witness:w=>w.target=sha('other')}]){
    const f=dbFixture(t,change);
    await assert.rejects(f.generate(),/invalid_narrative/);
    assert.equal(f.count(),0);
    assert.deepEqual(f.view(),{status:'not_generated'});
  }
});
test('WAL: independent observations must still be current under the final writer, including target generation, reviewer roles and expiry',async t=>{
  for(const change of [(s)=>s.result.generation++,(s)=>s.roles.revision++,(s)=>s.evidence.before='別の見出し',(s)=>s.result.verification.evidenceRef='other',null]){
    const f=dbFixture(t,{beforeLock:(writer,{source})=>{
      if(!change)writer.exec('UPDATE material SET now=189');
      else {change(source);source.evidence.forResult=resultId(source.result);writer.prepare('UPDATE material SET source=?').run(JSON.stringify(source));}
    }});
    await assert.rejects(f.generate(),/invalid_narrative/);
    assert.equal(f.count(),0);
  }
});
test('Independent reader: recomputed hashes cannot hide stale authorization, seal, test scope, body or evidence; no unverified text leaks',async t=>{
  const f=dbFixture(t); await f.generate();
  for(const change of [
    s=>s.source.result.generation++,s=>s.source.result.repositoryId='5709',s=>s.source.result.spec.route.backend.profile.generation++,
    s=>s.source.result.spec.worktree.identity='other',s=>s.source.result.spec.fence='new',s=>s.source.result.spec.scope.policyRevision++,
    s=>s.source.result.seal.status='pending',s=>s.source.result.seal.attemptId=spec.scope.taskId,
    s=>s.source.result.artifact.body+=' ',s=>s.source.result.artifact.head='e'.repeat(40),
    s=>s.source.result.verification.verdict='blocked',s=>s.source.result.verification.evidenceRef='new',s=>s.source.result.verification.scope.issueId=spec.scope.taskId,
    s=>s.source.evidence.material.after=sha('replacement'),s=>s.source.evidence.reviewer=s.source.roles.editor,s=>s.source.evidence.verdict='rejected',
    s=>s.source.evidence.observedAt=s.now+1,s=>s.source.evidence.validUntil=s.now,
    s=>s.saved.draft.copy.reason='実機確認済み',s=>s.saved.confirmation.editor=s.source.roles.author,
  ]){
    const snapshot=f.store.read();
    change(snapshot);snapshot.source.evidence.forResult=resultId(snapshot.source.result);
    assert.deepEqual(narrativeView(snapshot),{status:'stale'},String(change));
  }
  assert.deepEqual(narrativeView({...f.store.read(),witness:null}),{status:'unverified'});
  assert.deepEqual(narrativeView({...f.store.read(),source:null}),{status:'stale'});
});
test('A candidate with a grant field or unapproved extra evidence is rejected before confirmation',async t=>{
  for(const author of [d=>d.approval='granted',d=>d.references.verification=sha('other'),d=>d.copy.raw='ignored']){
    const f=dbFixture(t,{author});
    await assert.rejects(f.generate(),/invalid_narrative/);
    assert.deepEqual(f.calls,{author:1,editor:0,writer:0});
  }
});
