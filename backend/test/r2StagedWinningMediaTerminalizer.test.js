'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {canonicalR2Action}=require('../src/r2ActionAuth');
const {acknowledgeWinningR2Media:ack,cancelWinningR2Media:cancel,expireWinningR2Media:expire,retireRevokedPairWinners:retirePair}=require('../src/r2StagedWinningMediaTerminalizer');
const sender='AAAABBBBCCCCDDDD',recipient='1111222233334444';
const messageId='winner-terminal-test';
const objectKey='pending/12/34/12345678-1234-4234-8234-123456789abc';
const parentKey='pending/ab/cd/abcdef12-1234-4234-8234-123456789abc';
const now=1794823200000;
const kp=crypto.generateKeyPairSync('ec',{namedCurve:'prime256v1'});
const publicKey=kp.publicKey.export({type:'spki',format:'der'}).toString('base64');
function signed(operation,identity,peerIdentity,key=objectKey){
  const nonce=crypto.randomUUID();
  const fields={messageId,objectKey:key};
  const signature=crypto.sign('sha256',Buffer.from(canonicalR2Action(operation,identity,peerIdentity,fields,now,nonce)),kp.privateKey).toString('base64');
  return {identity,peerIdentity,messageId,objectKey:key,now,proof:{v:1,publicKey,timestamp:now,nonce,signature}};
}
function fixture(opts={}){
  let committed={receipt:null,intent:null,envelope:true,notice:0,events:0,nonces:[]};
  let tail=Promise.resolve();
  const calls=[];
  const withTransaction=fn=>{
    const run=tail.then(async()=>{
      const draft=structuredClone(committed);
      const result=await fn(async(sql,p)=>{
        calls.push({sql,p});
        const rows=(...v)=>({rowCount:v.length,rows:v});
        if(sql.includes('FROM public.identity_key_bindings'))return rows({public_key_spki:publicKey});
        if(sql.includes('FROM public.connections')&&opts.revoked)return rows();
        if(sql.includes('FROM public.connections'))return rows({from_identity:sender,to_identity:recipient,is_mutual:true},{from_identity:recipient,to_identity:sender,is_mutual:true});
        if(sql.includes('INSERT INTO public.r2_action_nonces')){
          if(draft.nonces.includes(p.join(':')))return rows();
          draft.nonces.push(p.join(':'));return rows({nonce:p[1]});
        }
        if(sql.includes('SELECT p.message_id FROM public.message_r2_objects'))return draft.envelope?rows({message_id:messageId}):rows();
        if(sql.includes('FROM public.message_r2_objects'))return rows({object_key:parentKey,state:'ATTACHED',r2_winner_attach_mode:true,sender_identity:sender,recipient_identity:recipient});
        if(sql.includes('FROM public.message_r2_winning_attempts'))return rows({object_key:objectKey,generation:2});
        if(sql.includes('FROM public.r2_physical_retirement_intents'))return draft.intent?rows({reason:draft.intent}):rows();
        if(sql.includes('FROM public.message_delivery_receipts'))return draft.receipt?rows({state:draft.receipt}):rows();
        if(sql.includes('FROM public.e2ee_messages')&&sql.startsWith('SELECT'))return draft.envelope?rows({id:messageId,r2_winning_object_key:objectKey,sender_identity:sender,recipient_identity:recipient,delivery_state:'PENDING',is_delivered:false,is_cancelled:false,ciphertext_payload:'ENC_ECDH:encrypted',iv_nonce:'iv',active:opts.active!==false}):rows();
        if(sql.includes('FROM public.r2_put_capability_windows'))return opts.unsealed?rows():rows({object_key:objectKey});
        if(sql.includes('INSERT INTO public.message_delivery_receipts')){draft.receipt=p[4];return rows({message_id:messageId});}
        if(sql.includes('INSERT INTO public.message_expiration_notices')){draft.notice++;return rows({notice_id:p[0]});}
        if(sql.includes('DELETE FROM public.e2ee_messages')){if(opts.deadlineConflict)return rows();draft.envelope=false;return rows({id:messageId});}
        if(sql.includes('INSERT INTO public.r2_physical_retirement_intents')){
          assert.equal(draft.envelope,false);assert.equal(p[0],objectKey);assert.equal(p[2],2);assert.equal(p[3],draft.receipt);
          if(opts.failIntent)throw Error('INTENT_DOWN');
          draft.intent=p[3];return rows({object_key:p[0]});
        }
        if(sql.includes('INSERT INTO public.r2_stream_revocation_events')){draft.events++;return rows({event_id:p[0]});}
        if(sql.includes('pg_notify')){if(opts.failNotify)throw Error('NOTIFY_DOWN');return rows({});}
        throw Error('Unexpected SQL: '+sql);
      });
      committed=draft;return result;
    });
    tail=run.catch(()=>{});return run;
  };
  return {withTransaction,calls,get state(){return committed;}};
}
const ackArgs=()=>signed('R2_ACK',recipient,sender);
const cancelArgs=()=>signed('R2_CANCEL',sender,recipient);
test('ACK atomically retires exact physical winner and emits revocation without legacy GC',async()=>{
  const db=fixture();const r=await ack({...ackArgs(),withTransaction:db.withTransaction});
  assert.equal(r.acknowledged,true);assert.equal(db.state.intent,'DELIVERED');assert.equal(db.state.events,1);assert.equal(db.state.envelope,false);
  assert.ok(!db.calls.some(x=>/UPDATE public.message_r2_objects|message_r2_delete_outbox/.test(x.sql)));
  assert.ok(db.calls.findIndex(x=>x.sql.includes('DELETE FROM public.e2ee_messages'))<db.calls.findIndex(x=>x.sql.includes('INSERT INTO public.r2_physical_retirement_intents')));
});
test('cancel by sender succeeds and recipient cannot cancel',async()=>{
  const db=fixture();
  assert.equal((await cancel({...signed('R2_CANCEL',recipient,sender),withTransaction:db.withTransaction})).statusCode,403);
  assert.equal(db.state.envelope,true);
  assert.equal((await cancel({...cancelArgs(),withTransaction:db.withTransaction})).state,'CANCELLED');
});
test('ACK by sender and wrong physical key are rejected',async()=>{
  const db=fixture();
  for(const args of [signed('R2_ACK',sender,recipient),signed('R2_ACK',recipient,sender,parentKey)])
    assert.equal((await ack({...args,withTransaction:db.withTransaction})).statusCode,403);
  assert.equal(db.state.intent,null);
});
test('signed domains cannot be substituted and nonce replay is rejected',async()=>{
  const db=fixture();
  assert.equal((await ack({...signed('R2_CANCEL',recipient,sender),withTransaction:db.withTransaction})).statusCode,401);
  const args=ackArgs();await ack({...args,withTransaction:db.withTransaction});
  assert.equal((await ack({...args,withTransaction:db.withTransaction})).code,'R2_PROOF_REPLAY');
});
test('fresh signed retry is idempotent; competing terminal reason cannot overwrite',async()=>{
  const db=fixture();await ack({...ackArgs(),withTransaction:db.withTransaction});
  assert.equal((await ack({...ackArgs(),withTransaction:db.withTransaction})).duplicate,true);
  assert.equal((await cancel({...cancelArgs(),withTransaction:db.withTransaction})).statusCode,410);
  assert.equal(db.state.events,1);
});
test('expiry uses database clock, generates exactly one notice and rejects late ACK',async()=>{
  const live=fixture();assert.equal((await expire({messageId,withTransaction:live.withTransaction})).code,'NOT_EXPIRED');
  const db=fixture({active:false});
  assert.equal((await ack({...ackArgs(),withTransaction:db.withTransaction})).code,'EXPIRED');
  assert.equal((await expire({messageId,withTransaction:db.withTransaction})).state,'EXPIRED');
  assert.equal((await expire({messageId,withTransaction:db.withTransaction})).duplicate,true);
  assert.equal(db.state.notice,1);assert.equal(db.state.events,1);
});
test('failures roll back all writes in transaction model',async()=>{
  for(const opts of [{unsealed:true},{deadlineConflict:true},{failIntent:true},{failNotify:true}]){
    const db=fixture(opts);await assert.rejects(ack({...ackArgs(),withTransaction:db.withTransaction}));
    assert.deepEqual(db.state,{receipt:null,intent:null,envelope:true,notice:0,events:0,nonces:[]});
  }
});
test('serialized ACK and cancel model commits just one terminal outcome',async()=>{
  const db=fixture();
  const result=await Promise.all([ack({...ackArgs(),withTransaction:db.withTransaction}),cancel({...cancelArgs(),withTransaction:db.withTransaction})]);
  assert.equal(result.filter(x=>x.success).length,1);assert.equal(db.state.events,1);
});

const revokePair=db=>db.withTransaction(tx=>retirePair({tx,identityA:sender,identityB:recipient}));
test('pair retirement refuses an existing connection before any media mutation',async()=>{
  const db=fixture();
  await assert.rejects(revokePair(db),/R2_PAIR_NOT_REVOKED/);
  assert.equal(db.state.envelope,true);
  assert.equal(db.calls.length,1);
});
test('revoked pair retires active and expired winners with exact terminal reason',async()=>{
  for(const active of [true,false]){
    const db=fixture({revoked:true,active});
    assert.equal(await revokePair(db),1);
    assert.equal(db.state.intent,active?'CANCELLED':'EXPIRED');
    assert.equal(db.state.receipt,db.state.intent);
    assert.equal(db.state.notice,active?0:1);
    assert.equal(db.state.events,1);
    assert.equal(await revokePair(db),0);
    assert.equal(db.state.events,1);
  }
});
test('pair retirement failure propagates and rolls back simulated transaction',async()=>{
  const db=fixture({revoked:true,failIntent:true});
  await assert.rejects(revokePair(db),/INTENT_DOWN/);
  assert.equal(db.state.envelope,true);
  assert.equal(db.state.receipt,null);
  assert.equal(db.state.events,0);
});
