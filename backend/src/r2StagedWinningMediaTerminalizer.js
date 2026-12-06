'use strict';

// 30Y-E3, PREPARE ONLY. Server UNMARK integration is opt-in; no storage calls or GC.
// ACK must follow durable encrypted client persistence. Expiry is trusted
// worker-only. A retirement intent is NOT physical deletion authorization.
const {executeAuthenticatedR2Action}=require('./r2ActionAuth');
const {validateOpaqueObjectKey}=require('./r2CiphertextAdapter');
const {stablePayloadDigest}=require('./messageDeliveryCoordinator');
const {recordCommittedRevocation}=require('./r2RevocationOutbox');
const crypto=require('node:crypto');
const deny=(code,statusCode=409)=>({success:false,code,statusCode});
const validMessage=id=>typeof id==='string'&&id.length>0&&id.length<=256&&!/[\u0000-\u001f\u007f]/.test(id);
const one=(r,code)=>{if(r.rowCount!==1)throw Error(code);return r.rows?.[0];};

async function terminalize(tx,{messageId,objectKey,reason,actor,peer,pairRevocation=false}){
  const p=(await tx(
    'SELECT * FROM public.message_r2_objects WHERE message_id=$1 FOR UPDATE',[messageId]
  )).rows[0];
  if(!p||p.r2_winner_attach_mode!==true||p.state!=='ATTACHED')
    return deny('R2_WINNER_PARENT_NOT_ATTACHED',404);
  if(reason==='DELIVERED'&&(actor!==p.recipient_identity||peer!==p.sender_identity)||
     reason==='CANCELLED'&&!pairRevocation&&(actor!==p.sender_identity||peer!==p.recipient_identity))
    return deny('R2_TERMINAL_NOT_OWNER',403);
  const w=(await tx(
    `SELECT w.object_key,w.generation FROM public.message_r2_winning_attempts w
      JOIN public.message_r2_upload_attempts a
        ON a.object_key=w.object_key AND a.message_id=w.message_id AND a.generation=w.generation
      JOIN public.r2_attempt_verification_claims c
        ON c.object_key=w.object_key AND c.claim_id=w.claim_id
        AND c.message_id=w.message_id AND c.generation=w.generation
      WHERE w.message_id=$1 AND w.sender_identity=$2 AND w.recipient_identity=$3
        AND a.sender_identity=$2 AND a.recipient_identity=$3 AND a.state='VERIFIED'
        AND c.state='COMPLETED' AND c.completed_at IS NOT NULL
        AND c.identity_id=$2 AND c.content_sha256=w.content_sha256 AND c.content_bytes=w.content_bytes
      FOR SHARE OF w,a,c`,[messageId,p.sender_identity,p.recipient_identity]
  )).rows[0];
  if(!w||w.object_key===p.object_key||(objectKey!==undefined&&objectKey!==w.object_key))
    return deny('R2_TERMINAL_NOT_WINNER',403);
  validateOpaqueObjectKey(w.object_key);
  const intent=(await tx(
    'SELECT reason FROM public.r2_physical_retirement_intents WHERE object_key=$1 AND message_id=$2 AND generation=$3',
    [w.object_key,messageId,w.generation]
  )).rows[0];
  if(intent){
    if(!['DELIVERED','EXPIRED','CANCELLED'].includes(intent.reason))throw Error('R2_WINNER_INVALID_TERMINAL_INTENT');
    // A concurrent expiry may have committed while pair selection waited
    // on the parent lock. Preserve the existing outcome; never overwrite it.
    if(!pairRevocation&&intent.reason!==reason)return deny(intent.reason,410);
    return {success:true,state:intent.reason,duplicate:true,acknowledged:intent.reason==='DELIVERED'};
  }
  const receipt=await tx('SELECT state FROM public.message_delivery_receipts WHERE message_id=$1',[messageId]);
  if(receipt.rowCount!==0)throw Error('R2_TERMINAL_RECEIPT_WITHOUT_INTENT');
  const m=(await tx(
    'SELECT *,expires_at>clock_timestamp() AS active FROM public.e2ee_messages WHERE id=$1 FOR UPDATE',[messageId]
  )).rows[0];
  if(!m||m.r2_winning_object_key!==w.object_key||
     m.sender_identity!==p.sender_identity||m.recipient_identity!==p.recipient_identity||
     m.delivery_state!=='PENDING'||m.is_delivered!==false||m.is_cancelled===true||
     typeof m.ciphertext_payload!=='string'||!m.ciphertext_payload.startsWith('ENC_ECDH:')||
     typeof m.active!=='boolean')return deny('R2_TERMINAL_INVALID_ENVELOPE');
  if(pairRevocation)reason=m.active?'CANCELLED':'EXPIRED';
  if(reason==='EXPIRED'?m.active:!m.active)
    return deny(reason==='EXPIRED'?'NOT_EXPIRED':'EXPIRED',reason==='EXPIRED'?409:410);
  // Winner selection already sealed PUT. Do not rewrite the immutable fence.
  one(await tx(
    'SELECT object_key FROM public.r2_put_capability_windows WHERE object_key=$1 AND sealed_at IS NOT NULL FOR UPDATE',
    [w.object_key]
  ),'R2_TERMINAL_PUT_NOT_SEALED');
  one(await tx(
    `INSERT INTO public.message_delivery_receipts
      (message_id,sender_identity,recipient_identity,payload_digest,state,terminal_at,cleanup_after)
      VALUES($1,$2,$3,$4,$5,clock_timestamp(),clock_timestamp()+interval '30 days') RETURNING message_id`,
    [messageId,p.sender_identity,p.recipient_identity,stablePayloadDigest(m),reason]
  ),'R2_TERMINAL_RECEIPT_FAILED');
  if(reason==='EXPIRED')one(await tx(
    `INSERT INTO public.message_expiration_notices
      (notice_id,message_id,sender_identity,recipient_identity,expired_at,cleanup_after)
      VALUES($1,$2,$3,$4,clock_timestamp(),clock_timestamp()+interval '90 days') RETURNING notice_id`,
    [crypto.randomUUID(),messageId,p.sender_identity,p.recipient_identity]
  ),'R2_TERMINAL_NOTICE_FAILED');
  const deadline=reason==='EXPIRED'?'expires_at<=clock_timestamp()':'expires_at>clock_timestamp()';
  one(await tx(
    `DELETE FROM public.e2ee_messages WHERE id=$1 AND r2_winning_object_key=$2
      AND delivery_state='PENDING' AND is_delivered IS FALSE AND is_cancelled IS NOT TRUE
      AND ${deadline} RETURNING id`,[messageId,w.object_key]
  ),'R2_TERMINAL_ENVELOPE_CONFLICT');
  one(await tx(
    `INSERT INTO public.r2_physical_retirement_intents(object_key,message_id,generation,reason)
      VALUES($1,$2,$3,$4) RETURNING object_key`,[w.object_key,messageId,w.generation,reason]
  ),'R2_TERMINAL_INTENT_FAILED');
  await recordCommittedRevocation({query:tx,event:{kind:'MESSAGE',messageId},assertRevocationApplied:true});
  return {success:true,state:reason,duplicate:false,acknowledged:reason==='DELIVERED'};
}
async function signedTerminal({withTransaction,identity,peerIdentity,messageId,objectKey,proof,now},reason){
  if(!validMessage(messageId))return deny('INVALID_ARGUMENT',400);
  const result=await executeAuthenticatedR2Action({
    withTransaction,identity,peerIdentity,fields:{messageId,objectKey},proof,now,
    operation:reason==='DELIVERED'?'R2_ACK':'R2_CANCEL',
    action:(tx,ctx)=>terminalize(tx,{messageId,objectKey,reason,actor:ctx.authenticatedIdentity,peer:ctx.peerIdentity})
  });
  return result.authorized?result.value:deny(result.code,result.statusCode);
}
function acknowledgeWinningR2Media(args){return signedTerminal(args,'DELIVERED');}
function cancelWinningR2Media(args){return signedTerminal(args,'CANCELLED');}
async function expireWinningR2Media({withTransaction,messageId}={}){
  if(typeof withTransaction!=='function')throw new TypeError('Trusted transaction required');
  if(!validMessage(messageId))return deny('INVALID_ARGUMENT',400);
  return withTransaction(tx=>terminalize(tx,{messageId,reason:'EXPIRED'}));
}
// Internal only: caller must have deleted the bilateral connection in this
// SAME transaction. No HTTP input may select this path.
async function retireRevokedPairWinners({tx,identityA,identityB}={}){
  if(typeof tx!=='function'||! /^[A-F0-9]{16}$/.test(identityA||'')||
     ! /^[A-F0-9]{16}$/.test(identityB||'')||identityA===identityB)
    throw new TypeError('Trusted revoked pair required');
  const pair=await tx(
    `SELECT 1 FROM public.connections
      WHERE (LOWER(from_identity)=LOWER($1) AND LOWER(to_identity)=LOWER($2))
         OR (LOWER(from_identity)=LOWER($2) AND LOWER(to_identity)=LOWER($1)) FOR SHARE`,
    [identityA,identityB]);
  if(pair.rowCount!==0)throw Error('R2_PAIR_NOT_REVOKED');
  const pending=await tx(
    `SELECT p.message_id FROM public.message_r2_objects p
      JOIN public.e2ee_messages m ON m.id=p.message_id
      WHERE p.r2_winner_attach_mode IS TRUE AND p.state='ATTACHED'
        AND ((p.sender_identity=$1 AND p.recipient_identity=$2)
          OR (p.sender_identity=$2 AND p.recipient_identity=$1))
      ORDER BY p.message_id FOR UPDATE OF p`,[identityA,identityB]);
  let retired=0;
  for(const row of pending.rows){
    const result=await terminalize(tx,{messageId:row.message_id,reason:'CANCELLED',pairRevocation:true});
    if(!result.success)throw Error('R2_PAIR_TERMINALIZATION_FAILED:'+result.code);
    if(!result.duplicate)retired++;
  }
  return retired;
}
module.exports={acknowledgeWinningR2Media,cancelWinningR2Media,expireWinningR2Media,retireRevokedPairWinners};
