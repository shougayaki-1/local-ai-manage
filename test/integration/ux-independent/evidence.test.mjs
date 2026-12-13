// Independent replicas of content and binding. No producer helper is used
// to create the review that serves as the expected result.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {syntheticRecord,matchingRecord} from './bench.mjs';

const digest=s=>createHash('sha256').update(s).digest('hex');
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const rows=[
  [2,2,'title','メモ','メモ一覧','メモ一覧'],
  [7,7,'link','もどる','戻るる','戻る'],
  [18,2000,'action','決定','保存','保存'],
];
function material([ordinal,serial,name,before,after,expected]){
  const body='diff --git a/'+name+'.txt b/'+name+'.txt\n--- a/'+name+'.txt\n+++ b/'+name+'.txt\n@@ -1 +1 @@\n-'+before+'\n+'+after+'\n';
  const diff={base:digest(before+'\n'),head:digest(after+'\n'),digest:'sha256:'+digest(body)};
  const scope={taskId:id(740+serial),projectId:id(750+serial),issueId:id(760+serial),policyRevision:2};
  const attemptId=id(770+serial),worktree={identity:'tree-'+ordinal,gitCommonDirIdentity:'common-'+ordinal};
  const spec={scope,attemptId,worktree,stage:'implement',intent:{kind:'fresh'},expiresAt:1_825_000_000_000};
  const seal={id:id(3100+ordinal),scope:structuredClone(scope),attemptId,worktree:structuredClone(worktree),diff,
    revision:1,status:'sealed',artifactDigest:diff.digest,remainingWork:[]};
  const evidenceRef='synthetic-copy-check-v1:'+digest(JSON.stringify([seal.id,diff.digest,expected+'\n']));
  const verification={scope:structuredClone(scope),checkpointId:seal.id,diff:structuredClone(diff),
    verdict:after===expected?'passed':'failed',evidenceRef};
  const report={source:'synthetic-independent-v1',verdict:after===expected?'accepted':'rejected',
    checkpointId:seal.id,...diff,verificationId:digest(evidenceRef),validUntil:spec.expiresAt};
  return {spec,seal,verification,report,expected};
}
const actual=({spec,seal,verification})=>syntheticRecord(spec,seal,verification);
const accepted=({spec,seal,verification,report})=>matchingRecord(spec,seal,verification,report);

test('independently hashed UTF-8 copy, seal and verifier identify two different positive and one negative reviewer fixtures',()=>{
  for(const row of rows){
    const f=material(row);
    assert.deepEqual(actual(f),f.report);
    assert.deepEqual(accepted(f),f.report);
  }
});

test('an equally shaped but different verifier, verdict, approval scope or observation cannot substitute for the stored receipt',()=>{
  for(const row of rows){
    const f=material(row);
    for(const patch of [{verificationId:'a'.repeat(64)},{verdict:'unknown'},{source:'copy-verifier'},
      {head:'b'.repeat(64)},{base:'c'.repeat(64)},{digest:'sha256:'+'d'.repeat(64)},{checkpointId:id(3001)},
      {validUntil:f.spec.expiresAt-1}]){
      assert.equal(accepted({...f,report:{...f.report,...patch}}),null);
    }
    assert.equal(accepted({...f,report:null}),null);
    for(const other of rows.filter(r=>r!==row)){
      const alt=material(other);
      assert.equal(accepted({...f,report:alt.report}),null);
      assert.equal(accepted({...f,verification:alt.verification}),null);
      assert.equal(accepted({...f,seal:alt.seal}),null);
    }
  }
});

test('damaged checkpoints, changed content, expired plan identity and old-attempt evidence cannot be adopted',()=>{
  const cases=[
    x=>x.seal.status='open',
    x=>x.seal.artifactDigest='sha256:'+'d'.repeat(64),
    x=>x.seal.diff.head=x.verification.diff.head='b'.repeat(64),
    x=>x.seal.diff.base=x.verification.diff.base='b'.repeat(64),
    x=>x.seal.diff.digest=x.verification.diff.digest='sha256:'+'4'.repeat(64),
    x=>x.spec.attemptId=x.seal.attemptId=id(5001),
    x=>x.spec.scope.policyRevision=x.seal.scope.policyRevision=x.verification.scope.policyRevision=3,
    x=>x.spec.scope.taskId=x.seal.scope.taskId=x.verification.scope.taskId=id(8001),
    x=>x.spec.scope.issueId=x.seal.scope.issueId=x.verification.scope.issueId=id(8002),
    x=>x.spec.scope.projectId=x.seal.scope.projectId=x.verification.scope.projectId=id(8003),
    x=>x.spec.worktree.identity=x.seal.worktree.identity='other',
    x=>x.spec.stage='repair',
    x=>x.verification.evidenceRef='synthetic-copy-check-v1:'+digest(JSON.stringify([x.seal.id,x.seal.diff.digest,x.expected])),
    x=>x.verification.evidenceRef+=':different',
    x=>x.verification.verdict=x.verification.verdict==='passed'?'failed':'passed',
  ];
  for(const row of rows)for(const mutate of cases){
    const f=material(row);
    mutate(f);
    assert.equal(actual(f),null,mutate.toString());
    assert.equal(accepted(f),null);
  }
});
