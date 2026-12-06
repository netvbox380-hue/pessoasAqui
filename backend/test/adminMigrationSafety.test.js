'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {runPendingMigrations,rollbackMigration,getAppliedMigrations}=require('../src/migrations');
const versions=['001_initial_schema','002_add_is_cancelled_to_e2ee_messages','003_connection_monotonic_revisions'];
function fixture({failVersion=null,initial=[],failLedger=false}={}){
  let committed=[...initial], tail=Promise.resolve(), txCount=0;
  const calls=[];
  const queryFn=async()=>{throw Error('UNPINNED_QUERY');};
  const withTransactionFn=work=>{
    const run=tail.then(async()=>{
      txCount++;
      const draft=[...committed];
      const result=await work(async(sql,args)=>{
        calls.push({sql,args});
        if(sql.includes('pg_advisory_xact_lock'))return {rows:[{}]};
        if(sql.includes('CREATE TABLE IF NOT EXISTS public.schema_migrations'))return {};
        if(sql.includes('to_regclass'))return {rows:[{present:true}]};
        if(sql.includes('SELECT version FROM public.schema_migrations')){
          if(failLedger)throw Error('LEDGER_DOWN');
          return {rows:draft.map(version=>({version}))};
        }
        if(sql.includes('INSERT INTO public.schema_migrations')){
          if(args[0]===failVersion)throw Error('LEDGER_INSERT_DOWN');
          assert.ok(versions.includes(args[0]));
          draft.push(args[0]);return {rowCount:1};
        }
        assert.doesNotMatch(sql,/^(?:BEGIN|COMMIT|ROLLBACK)\s*;/im);
        assert.doesNotMatch(sql,/CREATE TABLE(?: IF NOT EXISTS)? public\.r2_physical_retirement_intents/i);
        return {};
      });
      committed=draft;
      return result;
    });
    tail=run.catch(()=>{});
    return run;
  };
  return {queryFn,withTransactionFn,calls,get committed(){return committed;},get txCount(){return txCount;}};
}
const apply=db=>runPendingMigrations(db.queryFn,{withTransactionFn:db.withTransactionFn});
test('administrative runner executes only approved 001-003 in one pinned transaction',async()=>{
  const db=fixture();
  assert.deepEqual(await apply(db),{applied:versions});
  assert.deepEqual(db.committed,versions);
  assert.equal(db.txCount,1);
  assert.match(db.calls[0].sql,/pg_advisory_xact_lock/);
  assert.equal(db.calls.filter(c=>c.sql.includes('INSERT INTO public.schema_migrations')).length,3);
  assert.deepEqual(await apply(db),{applied:[]});
});
test('missing pinned transaction rejects before any DB call',async()=>{
  const db=fixture();
  await assert.rejects(runPendingMigrations(db.queryFn),/MIGRATION_PINNED_TRANSACTION_REQUIRED/);
  assert.equal(db.calls.length,0);
});
test('staged or traversal rollback targets are denied before SQL',async()=>{
  const db=fixture();
  for(const version of ['024_r2_physical_retirement_intents_PREPARE_ONLY','025_r2_winner_terminal_atomicity_PREPARE_ONLY','../001_initial_schema','999_future']){
    await assert.rejects(rollbackMigration(db.queryFn,version,{withTransactionFn:db.withTransactionFn}),/MIGRATION_NOT_ADMIN_APPROVED/);
  }
  assert.equal(db.txCount,0);
});
test('commented DOWN is not silently treated as executable rollback',async()=>{
  const db=fixture({initial:versions});
  await assert.rejects(rollbackMigration(db.queryFn,versions[1],{withTransactionFn:db.withTransactionFn}),/MIGRATION_NO_EXECUTABLE_DOWN/);
  assert.deepEqual(db.committed,versions);
});
test('ledger insertion failure rolls back entire simulated apply',async()=>{
  const db=fixture({failVersion:versions[2]});
  await assert.rejects(apply(db),/LEDGER_INSERT_DOWN/);
  assert.deepEqual(db.committed,[]);
});
test('ledger read failure does not become empty history and prevents writes',async()=>{
  const db=fixture({failLedger:true});
  await assert.rejects(apply(db),/LEDGER_DOWN/);
  assert.equal(db.calls.filter(c=>c.sql.includes('INSERT INTO public.schema_migrations')).length,0);
});
test('concurrent administrative calls serialize in model and apply each version once',async()=>{
  const db=fixture();
  const results=await Promise.all([apply(db),apply(db)]);
  assert.equal(results.flatMap(r=>r.applied).length,3);
  assert.deepEqual(db.committed,versions);
});
test('read-only ledger check on absent table does not issue DDL',async()=>{
  const calls=[];
  const result=await getAppliedMigrations(async sql=>{calls.push(sql);return {rows:[{present:false}]};});
  assert.equal(result.size,0);
  assert.equal(calls.length,1);
  assert.match(calls[0],/to_regclass/);
});
