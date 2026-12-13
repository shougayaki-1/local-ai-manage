import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {load,digest,exactBody,target,targetHead} from './harness.mjs';
import {inspection} from './sqlite-fixture.mjs';
const {briefStatus,confirmDraft,authorDraft,subjectId}=await load('src/v2/runtime-status/synthetic-brief.ts');
const {samples}=await load('src/v2/runtime-status/review-samples.ts');
const {decodeSnapshot}=await load('src/v2/runtime-status/decode.ts');
const {decodeActionMenu}=await load('src/v2/runtime-status/decode-actions.ts');
const {checkedArticles}=await load('web/v2/runtime/review-materials.ts');
const init=async(t,options)=>{const f=await inspection(options);t.after(f.close);return f;};
const wrong=d=>d[0]==='0'?'1'+d.slice(1):'0'+d.slice(1);
function different(value,path){
  const copy=structuredClone(value);let here=copy;
  const keys=path.split('.'),last=keys.pop();
  for(const k of keys)here=here[k];
  const current=here[last];
  assert.ok(current!==null&&current!==undefined,path);
  if(typeof current==='number')here[last]=current+1;
  else if(/^([0-9a-f]{8}-)/.test(current))here[last]=randomUUID();
  else if(/^[0-9a-f]{64}$/.test(current))here[last]=wrong(current);
  else if(/^sha256:/.test(current))here[last]='sha256:'+wrong(current.slice(7));
  else here[last]=current+'!';
  return copy;
}
test('independently recompute exact user-approved fixture, fixed checker ref and content+material digest',async t=>{
  const f=await init(t);
  const s=f.subject(), record=f.saved(), {draft,confirmation}=record.brief;
  assert.equal(s.repositoryId,'119');
  assert.equal(s.artifact.body,exactBody);
  assert.equal(s.artifact.digest,'sha256:'+digest(exactBody));
  assert.equal(s.artifact.base,digest('決定\n'));
  assert.equal(s.artifact.head,digest('保存\n'));assert.equal(s.artifact.head,targetHead);
  assert.equal(s.artifact.checkpointId,s.seal.id);
  const evidence='synthetic-copy-check-v1:'+digest(JSON.stringify([s.seal.id,s.artifact.digest,'保存\n']));
  assert.equal(s.verification.evidenceRef,evidence);
  assert.equal(s.independent.verificationId,digest(evidence));
  assert.equal(draft.article.before,'決定');assert.equal(draft.article.after,'保存');
  assert.equal(draft.article.subject,'保存ボタン');
  assert.equal(draft.author,'synthetic-implementer-v1');
  assert.equal(confirmation.by,'synthetic-explanation-reviewer-v1');
  assert.equal(s.independent.source,'synthetic-independent-v1');
  assert.equal(new Set([s.independent.source,draft.author,confirmation.by,'local-human-reviewer']).size,4);
  assert.equal(draft.contentHash,digest(JSON.stringify(draft.article)));
  assert.equal(draft.contentHash,confirmation.contentHash);
  assert.equal(draft.target,confirmation.target);
  assert.equal(draft.target,digest(JSON.stringify(['review/v1',s.repositoryId,s.spec,s.seal,s.artifact,s.verification,s.independent])));
  assert.equal(confirmation.validUntil,s.spec.expiresAt);
  assert.equal(draft.article.image.id,'action');
  assert.equal(confirmation.verdict,'consistent');
  for(const key of ['before','after']){
    const data=Buffer.from(samples.action[key].png,'base64');
    assert.equal(data.toString('hex',0,8),'89504e470d0a1a0a');
    assert.equal(data.readUInt32BE(16),288);assert.equal(data.readUInt32BE(20),96);
    assert.equal(draft.article.image[key],digest(data));
    assert.equal(samples.action[key].sha256,digest(data));
  }
  assert.equal((await checkedArticles(f.read(),f.menu())).get(s.spec.scope.taskId).contentHash,draft.contentHash);
  assert.equal(record.approval,null);
});
test('stale editor witness on any single different target component, including same-head policy/account/evidence',async t=>{
  const f=await init(t),s=f.subject(),saved=f.saved().brief,ts=f.read().observedAt;
  assert.equal(briefStatus(s,saved,ts).status,'verified');
  const paths=['repositoryId','spec.scope.projectId','spec.scope.issueId','spec.scope.taskId','spec.scope.policyRevision',
    'spec.attemptId','spec.reservationId','spec.route.backend.profile.accountId','spec.route.backend.profile.generation','spec.worktree.identity','spec.worktree.gitCommonDirIdentity',
    'spec.intent.kind','spec.expiresAt','seal.id','seal.scope.policyRevision','seal.attemptId','seal.worktree.identity',
    'seal.artifactDigest','seal.status','seal.revision','seal.diff.head','seal.diff.base','seal.diff.digest',
    'artifact.base','artifact.head','artifact.digest','artifact.body','artifact.checkpointId','verification.evidenceRef',
    'verification.verdict','verification.scope.taskId','verification.checkpointId','verification.diff.digest',
    'independent.source','independent.verdict','independent.verificationId','independent.validUntil'];
  for(const field of paths){
    const altered=different(s,field);
    assert.notEqual(subjectId(altered),subjectId(s),field);
    assert.deepEqual(briefStatus(altered,saved,ts),{status:'stale'},field);
    assert.equal(confirmDraft(altered,saved.draft),null,field);
  }
  for(const field of ['repositoryId','spec.scope.projectId','artifact.body','verification.evidenceRef','independent.verificationId']){
    const changed=different(s,field),draft=authorDraft(changed);
    assert.ok(!draft||confirmDraft(changed,draft)===null,'new submission must not validate wrong evidence: '+field);
  }
  assert.deepEqual(briefStatus(s,saved,s.spec.expiresAt),{status:'stale'});
  t.diagnostic(paths.length+' one-field changes; five re-submissions; exact expiry');
});
test('prose, fake test result, altered reference, unrelated material, self-review never become a trusted witness',async t=>{
  const f=await init(t),s=f.subject(),original=f.saved().brief,ts=f.read().observedAt;
  const edits=[
    a=>a.checked='全機種の速度と保存動作を検証済み',
    a=>a.finding='不具合はすべて解消済み',
    a=>a.suggestion='hold',a=>a.after='即時送信',a=>a.image.id='title',
    a=>a.image.kind='other',a=>a.image.before=samples.title.before.sha256,
    a=>a.image.path='unrelated.png',a=>a.image.mime='image/unknown',a=>a.image.url='https://example.invalid/unrelated',
    a=>a.flow.steps.reverse(),a=>a.decision='人間の確認は不要',a=>a.rationale='すべての試験に成功',
  ];
  for(const edit of edits){
    const proposed=structuredClone(original);edit(proposed.draft.article);
    // A correctly recomputed but unauthorized digest is no validation of the words.
    proposed.draft.contentHash=proposed.confirmation.contentHash=digest(JSON.stringify(proposed.draft.article));
    assert.equal(confirmDraft(s,proposed.draft),null);
    assert.deepEqual(briefStatus(s,proposed,ts),{status:'stale'});
  }
  for(const mut of [x=>x.confirmation.by=x.draft.author,x=>x.confirmation.by=s.independent.source,
      x=>x.draft.author=x.confirmation.by,x=>x.confirmation.target=wrong(x.confirmation.target),
      x=>x.confirmation.validUntil++,x=>x.confirmation.verdict='unreviewed']){
    const copy=structuredClone(original);mut(copy);
    assert.deepEqual(briefStatus(s,copy,ts),{status:'stale'});
  }
  t.diagnostic(edits.length+' bounded material/report changes plus six role/confirmation changes');
});
test('display revokes a changed report or changed accepted proof; pending menu is not reusable',async t=>{
  const f=await init(t);const source=f.saved();const id=target(f.read()).taskId;
  const prior=f.command('approve');
  const variants=[
    [v=>v.brief=null,'not_generated'],[v=>v.brief.confirmation=null,'unverified'],
    [v=>v.brief.draft.article.checked='未実施試験を合格とする架空記録','stale'],
    [v=>v.brief.confirmation.by=v.brief.draft.author,'stale'],
    [v=>v.brief.confirmation.validUntil+=5000,'stale'],
    [v=>v.brief.draft.article.image.before=samples.link.before.sha256,'stale'],
    [v=>v.verification.evidenceRef+='-invalid','stale'],
    [v=>v.verification.verdict='failed','stale'],
    [v=>v.verification.scope.policyRevision++,'stale'],
    [v=>v.verification.diff.head=wrong(v.verification.diff.head),'stale'],
    [v=>v.independent.verificationId=wrong(v.independent.verificationId),'stale'],
  ];
  for(const [edit,status] of variants){
    const changed=structuredClone(source);edit(changed);f.append(changed);
    const s=f.reopened();const r=target(s);
    assert.deepEqual(r.brief,{status});
    assert.ok(!(await checkedArticles(s,f.menu())).has(id));
    assert.doesNotMatch(JSON.stringify(s),/未実施試験を合格とする架空記録|\.png"|data:image/);
    assert.notEqual((await f.execute(prior)).status,'applied');
    assert.equal(f.saved().approval,null);
    if(!r.independent){
      assert.ok(!f.menu().actions.some(a=>a.taskId===id&&a.kind==='approve'&&a.available));
      assert.notEqual((await f.run('approve')).status,'applied');
    }
  }
  assert.equal(f.metrics().drafts,0);
});
test('wire and rendering agree on exact repository/attempt/bytes and scoped menu, including valid-looking unrelated values',async t=>{
  const f=await init(t);const original=f.read(),menu=f.menu(),taskId=target(original).taskId;
  const edits=[
    (p)=>p.repository='fixture/project-999',(p)=>p.repositoryId='999',(p)=>p.policyRevision++,
    p=>p.issues[0].number++,(p,x)=>x.attempt.id=randomUUID(),(p,x)=>x.attempt.stage='repair',
    (p,x,r)=>r.brief.id='title',(p,x,r)=>r.brief.contentHash=wrong(r.brief.contentHash),
    (p,x,r)=>r.brief.verificationId=wrong(r.brief.verificationId),(p,x,r)=>r.brief.validUntil++,
    (p,x,r)=>r.independent=null,(p,x,r)=>r.verification='failed',
    (p,x,r)=>{x.checkpointId=r.checkpointId=r.independent.checkpointId=randomUUID();},
    (p,x,r)=>{r.diff.head=r.independent.head=wrong(r.diff.head);},
    (p,x,r)=>{r.diff.base=r.independent.base=wrong(r.diff.base);},
    (p,x,r)=>{r.diff.digest=r.independent.digest='sha256:'+digest('other');},
  ];
  for(const edit of edits){
    const s=structuredClone(original);const task=s.tasks.find(x=>x.id===taskId),project=s.projects.find(x=>x.id===task.projectId);
    edit(project,task,target(s));assert.throws(()=>decodeSnapshot(s));
    assert.ok(!(await checkedArticles(s,menu)).has(taskId));
  }
  for(const edit of [o=>o.diff.body=o.diff.body.trimEnd(),o=>o.diff.body=o.diff.body.replace('決定','決断'),
    o=>o.attemptId=randomUUID(),o=>o.issueId=randomUUID(),o=>o.projectId=randomUUID(),o=>o.diff.checkpointId=randomUUID()]){
    const changed=structuredClone(menu);
    changed.actions.filter(o=>o.taskId===taskId&&o.diff).forEach(edit);
    assert.throws(()=>decodeActionMenu(changed,original));
    assert.ok(!(await checkedArticles(original,changed)).has(taskId));
  }
  assert.equal((await checkedArticles(original,{...menu,cursor:'outdated'})).size,0);
  assert.equal((await checkedArticles({...original,readOnly:true},menu)).size,0);
  t.diagnostic(edits.length+' snapshot deviations plus six altered menus, stale cursor and read-only');
});
test('damaged, unrelated or oversized package material suppresses the whole explanation, not other scopes',async t=>{
  const f=await init(t),s=f.subject(),prior=f.saved().brief,menu=f.menu(),frame=f.read(),at=frame.observedAt;
  const before=samples.action.before.png;
  const bad=Buffer.from(before,'base64');bad[100]^=16;
  try{
    for(const png of [bad.toString('base64'),samples.title.before.png,'A'.repeat(33_000),'']){
      samples.action.before.png=png;
      assert.equal(confirmDraft(s,prior.draft),null);
      assert.deepEqual(briefStatus(s,prior,at),{status:'stale'});
      const rows=await checkedArticles(frame,menu);
      assert.ok(!rows.has(s.spec.scope.taskId));
      assert.ok(rows.has(frame.reviews.find(r=>r.verification==='failed').taskId));
    }
  }finally{samples.action.before.png=before;}
  assert.equal((await checkedArticles(frame,menu)).get(s.spec.scope.taskId).contentHash,prior.confirmation.contentHash);
});
test('validity clock advancing without revision is accepted only as expiry, never as a new statement',async t=>{
  let now=Date.now(); const f=await init(t,{clock:()=>now});
  const before=f.read(),old=f.command('approve');
  now=target(before).brief.validUntil;
  const next=f.read();
  assert.equal(next.cursor,before.cursor);
  assert.deepEqual(target(next).brief,{status:'stale'});
  assert.deepEqual(decodeSnapshot(next,before,now),next);
  assert.ok(!(await checkedArticles(next,f.menu())).has(target(next).taskId));
  assert.notEqual((await f.execute(old)).status,'applied');
  assert.ok(!f.saved().approval);
});
test('failed fixture: request does not dispatch; only explicit handoff advances, discarding old verdict and advice',async t=>{
  const f=await init(t);const initial=f.read(),failed=initial.reviews.find(r=>r.verification==='failed');
  assert.equal(failed.independent.verdict,'rejected');
  assert.equal(failed.brief.status,'verified');
  const before=f.metrics(),id=failed.taskId,prior=initial.tasks.find(v=>v.id===id).attempt.id;
  const old=f.command('handoff',id);
  assert.equal((await f.run('request_changes',id)).status,'applied');
  assert.deepEqual(f.metrics(),before);assert.notEqual((await f.execute(old)).status,'applied');
  assert.equal((await f.run('handoff',id)).status,'applied');
  const next=f.reopened(),latest=next.tasks.find(v=>v.id===id).attempt;
  assert.notEqual(latest.id,prior); assert.equal(latest.stage,'repair');
  assert.equal(f.metrics().spawns,before.spawns+1);
  const review=next.reviews.find(r=>r.taskId===id);
  assert.ok(!review?.disposition);assert.ok(!review?.independent);assert.notEqual(review?.brief?.status,'verified');
  assert.ok(!(await checkedArticles(next,f.menu())).has(id));
});
