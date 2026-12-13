import assert from 'node:assert/strict';
import test from 'node:test';
import { chmodSync, copyFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup, send, finish, audit, repo, tickets, count, sql, ledger, DatabaseSync, SchedulerDatabase,
  SQLiteExecutionStore, SQLiteSupervisorJournal, QuotaManager, restoreBackup, Scheduler } from './fixture.mjs';

test('all four application formats retain distinct catalogs and ownership',async t=>{
  const f=await setup(t);
  const anchor=f.s.position(), domain=join(f.dir,'domain'),journal=join(f.dir,'supervisor'),quota=join(f.dir,'quota');
  new SQLiteExecutionStore(domain).close();
  new SQLiteSupervisorJournal(journal,'create').close();
  new QuotaManager(quota,f.clock).close();
  for(const [path,app] of [[domain,25001],[journal,32001],[quota,34001],[f.path,36001]]){
    chmodSync(path,0o600);
    assert.equal(sql(path,'PRAGMA application_id')[0].application_id,app);
    if(app!==36001)assert.throws(()=>f.open(path,anchor));
    if(app!==25001)assert.throws(()=>new SQLiteExecutionStore(path));
    if(app!==32001)assert.throws(()=>new SQLiteSupervisorJournal(path));
    if(app!==34001)assert.throws(()=>new QuotaManager(path,f.clock));
    assert.equal(sql(path,'PRAGMA application_id')[0].application_id,app);
  }
  const old=new SQLiteExecutionStore(domain);
  const oldCopy=join(f.dir,'old-archive');
  try {
    const checksum=await old.backup(oldCopy);
    const system=new SchedulerDatabase(f.path,anchor);
    try{
      const inner=new SQLiteExecutionStore(system);
      await assert.rejects(inner.restore(oldCopy,checksum));
      await assert.rejects(inner.backup(join(f.dir,'forbidden-domain-export')));
      assert.throws(()=>inner.importSnapshot(old.verify()));
      assert.throws(()=>system.write(()=>Promise.resolve('asynchronous')));
    } finally {system.db.close();}
    const standalone=new SQLiteExecutionStore(join(f.dir,'legacy-rebuilt'));
    try{await standalone.restore(oldCopy,checksum);assert.deepEqual(standalone.verify(),old.verify());}
    finally{standalone.close();}
  } finally {old.close();}
  f.reopen();
  await finish(send(f));
});

test('in-flight backup remains charged until matching independent proof; no cross-generation or stale restore',async t=>{
  const f=await setup(t,{proof:false});
  const prior=join(f.dir,'before.db');
  const previous=await f.s.backup(prior);
  const r=await send(f);
  assert.equal((await r.done).kind,'hold');
  const archive=join(f.dir,'in-flight.db'),target=join(f.dir,'restored.db');
  const receipt=await f.s.backup(archive);
  const position=f.s.position();
  assert.deepEqual(position,receipt.position);
  f.close(f.s);
  await assert.rejects(restoreBackup(prior,target,previous,position));
  assert.equal(existsSync(target),false);
  assert.throws(()=>f.open(prior,position));
  assert.throws(()=>f.open(archive,{...position,generation:'wrong-generation'}));
  assert.throws(()=>f.open(archive,{...position,root:'0'.repeat(64)}));
  const restored=await restoreBackup(archive,target,receipt,position);
  await assert.rejects(restoreBackup(archive,target,receipt,position));
  f.s=f.open(target,restored);
  assert.equal(f.s.view().activeJobs.length,1);
  assert.equal((await send(f,1)).kind,'hold');
  assert.equal((await send(f,0)).kind,'hold');
  assert.equal((await f.s.recover(r.intent,audit)).kind,'hold');
  assert.equal(count(target,"holds WHERE state='held'"),1);
  assert.equal(f.spawns.length,1);
  f.flags.proof=true;
  assert.equal((await f.s.recover(r.intent,audit)).kind,'settled');
  assert.equal(count(target,"holds WHERE state='used'"),1);
  assert.equal(count(target,'deliveries WHERE ack=0'),0);
  assert.equal(count(target,'inbox WHERE processed=0'),0);
  assert.equal(count(target,'cleared'),1);
  assert.equal((await send(f,1)).kind,'hold');
  assert.equal(f.spawns.length,1);
  await finish(send(f,2));
  assert.equal(f.spawns.length,2);
});

test('incomplete cold cohorts are not empty capacity, not repaired from unrelated tables',async t=>{
  const f=await setup(t);
  await finish(send(f));
  const source=join(f.dir,'valid-backup.db');
  const receipt=await f.s.backup(source);
  const variants=[
    ['quota-window','DELETE FROM units WHERE rowid=(SELECT MIN(rowid) FROM units)'],
    ['hold',"UPDATE holds SET state='unused'"],
    ['gate','DELETE FROM cleared'],
    ['journal','DELETE FROM deliveries'],
    ['confirmation','UPDATE attempts SET confirmed=0'],
    ['inbox','UPDATE inbox SET processed=0'],
    ['projection','UPDATE dispatches SET active=1'],
    ['schema','DROP INDEX dispatch_fair'],
  ];
  for(const [name,statement] of variants){
    const file=join(f.dir,name);
    copyFileSync(source,file);
    const db=new DatabaseSync(file);
    try {db.exec(statement);}finally{db.close();}
    assert.throws(()=>f.open(file,receipt.position),name);
    await assert.rejects(restoreBackup(file,join(f.dir,'unusable-'+name),receipt,receipt.position));
  }
  const absent=join(f.dir,'absent.db');
  assert.throws(()=>f.open(absent,receipt.position));
  assert.equal(existsSync(absent),false);
  assert.equal(readFileSync(source).includes(Buffer.from(tickets[0].input.prompt)),false);
  assert.equal(readFileSync(source).includes(Buffer.from('credentialRef')),false);
  const changed=structuredClone(f.installed);
  changed.repositories[0].ownerEpoch='other-epoch';
  assert.throws(()=>new Scheduler(source,receipt.position,changed,f.services));
  assert.equal(f.spawns.length,1);
  assert.equal(f.s.view().status,'idle');
});

test('archive digest remains bound to exact controller position, including disabled repo and all receipts',async t=>{
  const f=await setup(t);
  await finish(send(f));
  await f.s.control(repo(2),'disable',audit);
  const before=f.s.view(),totals=ledger(f.path);
  const path=join(f.dir,'full.db'),target=join(f.dir,'second.db');
  const receipt=await f.s.backup(path),anchor=f.s.position();
  f.close(f.s);
  await restoreBackup(path,target,receipt,anchor);
  f.s=f.open(target,anchor);
  assert.deepEqual(f.s.view(),before);
  assert.deepEqual(ledger(target),totals);
  assert.equal((await send(f,1)).kind,'hold');
  assert.equal((await send(f,2)).kind,'hold');
  assert.equal(f.spawns.length,1);
});
