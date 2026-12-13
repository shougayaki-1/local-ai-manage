// Crash the standalone test process (no close()/cleanup) and query its independent, newly opened WAL.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {targetHead} from './harness.mjs';
for(const operation of ['approve','hold_review','request_changes'])for(const when of ['before','after']){
  test('process exit '+when+' '+operation+' COMMIT: new connection sees exactly one side',()=>{
    const dir=mkdtempSync(join(tmpdir(),'independent-reopen-'));
    try{
      const child=spawnSync(process.execPath,[fileURLToPath(new URL('./power-cut.mjs',import.meta.url)),when,operation],{
        shell:false,encoding:'utf8',timeout:45_000,env:{...process.env,TMPDIR:dir,TEMP:dir,TMP:dir},
      });
      assert.equal(child.status,when==='before'?81:82,child.stderr);
      const meta=JSON.parse(child.stdout);
      const own=readdirSync(dir).filter(n=>n.startsWith('lam-synthetic-status-'));
      assert.equal(own.length,1);
      const db=new DatabaseSync(join(dir,own[0],'demo.sqlite'),{readOnly:true});
      try{
        assert.equal(db.prepare('PRAGMA application_id').get().application_id,41002);
        assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
        assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
        const delta=Number(when==='after');
        assert.equal(db.prepare('SELECT revision FROM scheduler_stamp').get().revision,meta.revision+delta);
        const facts=db.prepare('SELECT payload FROM review_facts WHERE attempt=? ORDER BY id DESC').all(meta.attempt);
        assert.equal(facts.length,meta.count+delta);
        const saved=JSON.parse(facts[0].payload);
        assert.equal(saved.verification.diff.head,targetHead);assert.equal(saved.verification.verdict,'passed');
        if(!delta){assert.ok(!saved.approval&&!saved.disposition);return;}
        if(operation==='approve'){
          assert.equal(saved.approval?.actorId,'local-human-reviewer');
          assert.ok(!saved.disposition);
        }else{
          assert.ok(!saved.approval);
          const state=typeof saved.disposition==='string'?saved.disposition:saved.disposition?.state;
          assert.equal(state,operation==='hold_review'?'held':'changes_requested');
        }
      }finally{db.close();}
    }finally{rmSync(dir,{force:true,recursive:true});}
  });
}
