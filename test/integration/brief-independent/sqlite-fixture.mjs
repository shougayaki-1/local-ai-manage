// Seed and inspect only the disposable application_id 41002 fixture created here.
// Captures the new preview's own controller at construction only. The real reader,
// Scheduler transactions, admission, commands, checkpointing and WAL remain intact.
import assert from 'node:assert/strict';
import { basename } from 'node:path';
import { load, work, target } from './harness.mjs';
const { SchedulerDatabase }=await load('src/v2/sqlite/database.ts');
const { RuntimeStatus }=await load('src/v2/runtime-status/store.ts');
export async function inspection(options={}){
  let controller,path;
  const original=SchedulerDatabase.prototype.reader;
  SchedulerDatabase.prototype.reader=function(file){
    if (this.isSynthetic&&basename(file)==='demo.sqlite'&&this.db.prepare('PRAGMA application_id').get().application_id===41002){
      assert.ok(!controller,'Only one synthetic ledger per inspection');
      controller={db:this.db,reader:original.bind(this),write:this.write.bind(this),generation:this.generation};path=file;
    }
    return original.call(this,file);
  };
  let fixture;
  try { fixture=await work(options); } finally {SchedulerDatabase.prototype.reader=original;}
  try{
    assert.ok(controller);
    const {db}=controller;
    const policy=JSON.parse(db.prepare('SELECT policy FROM scheduler').get().policy);
    const item=target(fixture.read());
    const attempt=fixture.read().tasks.find(t=>t.id===item.taskId).attempt.id;
    function reopened(){
      const reader=controller.reader(path);
      try {
        return new RuntimeStatus(reader,controller.generation,policy,{now:options.clock??Date.now}).read(fixture.scope);
      } finally {reader.close();}
    }
    const row=()=>db.prepare('SELECT id,payload,high FROM review_facts WHERE attempt=? ORDER BY id DESC LIMIT 1').get(attempt);
    const saved=()=>JSON.parse(row().payload);
    function subject() {
      const current=saved();
      const op=db.prepare('SELECT a.repo,c.payload FROM attempts a JOIN changes c ON c.id=a.head WHERE a.id=?').get(attempt);
      const spec=JSON.parse(op.payload).value.execution.attempt.spec;
      const seal=JSON.parse(db.prepare("SELECT item FROM journal WHERE attempt=? AND stream='commands' ORDER BY position DESC LIMIT 1").get(attempt).item).checkpoint;
      const artifact=JSON.parse(db.prepare('SELECT payload FROM review_assets WHERE attempt=?').get(attempt).payload);
      return {repositoryId:op.repo,spec,seal,artifact,verification:current.verification,independent:current.independent};
    }
    const count=()=>Number(db.prepare('SELECT count(*) AS n FROM review_facts WHERE attempt=?').get(attempt).n);
    const append=value=>controller.write(()=>db.prepare('INSERT INTO review_facts(attempt,payload,high) VALUES(?,?,?)')
      .run(attempt,JSON.stringify(value),(options.clock??Date.now)()));
    // Stop *only* at the next synthetic write that appends this target's review.
    function boundary(where,fn){
      const previous=count(), exec=db.exec;
      let fired=0;
      db.exec=function(sql){
        if(!fired&&sql==='COMMIT'&&count()===previous+1){
          fired++;
          if(where==='before')fn();
          const result=exec.call(this,sql);
          if(where==='after')fn();
          return result;
        }
        return exec.call(this,sql);
      };
      return ()=>{db.exec=exec;assert.equal(fired,1,'Review commit boundary not reached');};
    }
    return {...fixture,attempt,reopened,row,saved,count,append,boundary,subject};
  }catch(error){await fixture.close();throw error;}
}
