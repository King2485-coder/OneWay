// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import {createHmac,randomBytes,randomUUID} from 'node:crypto';
import type {PrismaClient,Prisma} from '@prisma/client';
import {mayCommunicate} from './AccountVisibility';
import {encryptIfEnabled,decryptIfEncrypted} from './privacy/EncryptionService';
import {encodePayload,mapMessage,resolveMessageExpiration} from '../routes/messages';
import {logger} from '../lib/logger';

type Tx=Prisma.TransactionClient;
type Mode='inherit'|'off'|'after_read';
export type ScheduleInput={id?:string;peerId:string;body:string;scheduledFor:string;expirationMode?:Mode;expirationDurationSeconds?:number|null};
type Row={id:string;version:number;ownerId:string;peerId:string;conversationId:string;body:string;retryKey:string;requestDigest:string;scheduledForMs:bigint|number;createdAtMs:bigint|number;passwordVersionMs:bigint|number|null;completedAtMs:bigint|number|null;expirationMode:Mode;expirationDurationSeconds:number|null;status:'scheduled'|'sent'|'canceled'|'failed';reason:string|null};
export class ChatScheduleError extends Error{constructor(readonly status:number,readonly code:string){super(code);}}
const fail=(status:number,code:string):never=>{throw new ChatScheduleError(status,code);};
const uuid=(s:string)=>/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
const definition=`CREATE TABLE IF NOT EXISTS "ChatScheduledDeliveryV1" (
  "id" TEXT NOT NULL PRIMARY KEY,"version" INTEGER NOT NULL CHECK("version"=1),
  "ownerId" TEXT NOT NULL,"peerId" TEXT NOT NULL,"conversationId" TEXT NOT NULL,
  "body" TEXT NOT NULL,"retryKey" TEXT NOT NULL,"requestDigest" TEXT NOT NULL,
  "scheduledForMs" BIGINT NOT NULL,"createdAtMs" BIGINT NOT NULL,"passwordVersionMs" BIGINT,"completedAtMs" BIGINT,
  "expirationMode" TEXT NOT NULL CHECK("expirationMode" IN ('inherit','off','after_read')),
  "expirationDurationSeconds" INTEGER,"status" TEXT NOT NULL CHECK("status" IN ('scheduled','sent','canceled','failed')),"reason" TEXT,
  FOREIGN KEY("ownerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  FOREIGN KEY("peerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  FOREIGN KEY("conversationId") REFERENCES "Conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE
)`;
const ready=new WeakMap<PrismaClient,Promise<void>>();
export function ensureChatScheduledDelivery(db:PrismaClient):Promise<void>{
 let promise=ready.get(db);if(promise)return promise;
 promise=(async()=>{
  await db.$executeRawUnsafe(definition);
  const actual=await db.$queryRawUnsafe<{sql:string}[]>('SELECT sql FROM sqlite_master WHERE name=?','ChatScheduledDeliveryV1');
  const normalize=(s:string)=>s.replace(/IF NOT EXISTS /g,'').replace(/[\s;]/g,'').toLowerCase();
  if(actual.length!==1||normalize(actual[0].sql)!==normalize(definition))throw new Error('chat_schedule_schema_conflict');
  await db.$executeRawUnsafe('CREATE INDEX IF NOT EXISTS "ChatScheduledDeliveryV1_due" ON "ChatScheduledDeliveryV1"("status","scheduledForMs")');
  await db.$executeRawUnsafe('CREATE INDEX IF NOT EXISTS "ChatScheduledDeliveryV1_owner" ON "ChatScheduledDeliveryV1"("ownerId","status","scheduledForMs")');
 })().catch(error=>{ready.delete(db);throw error;});ready.set(db,promise);return promise;
}
async function transaction<T>(db:PrismaClient,work:(tx:Tx)=>Promise<T>):Promise<T>{
 for(let attempt=0;;attempt++)try{return await db.$transaction(work,{maxWait:5000,timeout:10000});}
 catch(error){if(attempt>=2||!['P2034','P1008','P2028'].includes((error as any)?.code))throw error;await new Promise(r=>setTimeout(r,5*(attempt+1)));}
}
function context(id:string,owner:string,field:string){return{domain:'OneWay.ChatSchedule.1',id,owner,field};}
const seal=(value:string,id:string,owner:string,field:string)=>encryptIfEnabled(value,context(id,owner,field));
const unseal=(value:string,id:string,owner:string,field:string)=>decryptIfEncrypted(value,context(id,owner,field));
function fingerprint(key:string,peerId:string,body:string,time:number,mode:Mode,duration:number|null,conversationId:string,createdAtMs:number,passwordVersionMs:number|null){
 const bytes=Buffer.from(key,'base64');if(bytes.length!==32)return fail(409,'schedule_content_unavailable');
 return createHmac('sha256',bytes).update(JSON.stringify(['OneWay.ChatSchedule.Intent.1',peerId,body,time,mode,duration,conversationId,createdAtMs,passwordVersionMs])).digest('hex');
}
function summary(row:Row){return{id:row.id,peerId:row.peerId,scheduledFor:new Date(Number(row.scheduledForMs)).toISOString(),status:row.status,reason:row.reason,body:row.status==='scheduled'?unseal(row.body,row.id,row.ownerId,'body'):'',messageId:row.status==='sent'?row.id:null};}
async function permissions(tx:Tx,owner:string,peer:string){
 if(owner===peer)return fail(400,'self_conversation_forbidden');
 if(await tx.user.count({where:{id:{in:[owner,peer]},accountStatus:'active',loginDisabledAt:null,publicProfileHiddenAt:null}})!==2)return fail(403,'account_not_active');
 if(!await mayCommunicate(tx,owner,peer))return fail(403,'contact_approval_required');
}
const pair=(owner:string,peer:string)=>({type:'direct',AND:[{participants:{some:{userId:owner}}},{participants:{some:{userId:peer}}}]});
async function direct(tx:Tx,owner:string,peer:string){
 const where=pair(owner,peer);
 // Never pick a second legacy conversation as an escape around encryption.
 if(await tx.conversation.findFirst({where:{...where,nativeE2EERequired:true},select:{id:true}}))return fail(409,'native_e2ee_required');
 const existing=await tx.conversation.findFirst({where,include:{participants:true},orderBy:{updatedAt:'desc'}});
 if(existing){if(existing.participants.length!==2)return fail(409,'invalid_direct_conversation');return existing;}
 return tx.conversation.create({data:{type:'direct',expirationMode:'after_read',expirationDurationSeconds:86400,participants:{create:[{userId:owner,role:'member'},{userId:peer,role:'member'}]}},include:{participants:true}});
}
export async function enqueueChatSchedule(db:PrismaClient,owner:string,input:ScheduleInput,now=Date.now(),validatedPasswordVersion?:number|null){
 const id=(input.id||randomUUID()).toLowerCase(),peer=input.peerId.toLowerCase(),body=input.body.trim(),time=Date.parse(input.scheduledFor),mode=input.expirationMode||'inherit',duration=input.expirationDurationSeconds??null;
 if(!uuid(id)||!uuid(peer)||!body||body.length>4000||!Number.isSafeInteger(time)||!['inherit','off','after_read'].includes(mode)||(duration!==null&&(!Number.isSafeInteger(duration)||duration<0||duration>30*86400))||(mode==='after_read'&&duration===null))return fail(400,'invalid_schedule');
 await ensureChatScheduledDelivery(db);
 return transaction(db,async tx=>{
  const sender=await tx.user.findUnique({where:{id:owner},select:{passwordChangedAt:true}});
  if(!sender)return fail(403,'account_not_active');
  const passwordVersionMs=sender.passwordChangedAt?.getTime()??null;
  if(validatedPasswordVersion!==undefined&&passwordVersionMs!==validatedPasswordVersion)return fail(401,'session_expired');
  const previous=(await tx.$queryRawUnsafe<Row[]>('SELECT * FROM "ChatScheduledDeliveryV1" WHERE "id"=?',id))[0];
  if(previous){
   if(previous.ownerId!==owner)return fail(409,'schedule_id_conflict');
   const key=unseal(previous.retryKey,id,owner,'retryKey');
   if(previous.requestDigest!==fingerprint(key,peer,body,time,mode,duration,previous.conversationId,Number(previous.createdAtMs),previous.passwordVersionMs===null?null:Number(previous.passwordVersionMs)))return fail(409,'schedule_retry_conflict');
   return summary(previous);
  }
  if(time<now+30000||time>now+30*86400000)return fail(400,'schedule_time_out_of_range');
  await permissions(tx,owner,peer);const conversation=await direct(tx,owner,peer);
  const counts=await tx.$queryRawUnsafe<{active:bigint;total:bigint}[]>('SELECT SUM(CASE WHEN "status"=\'scheduled\' THEN 1 ELSE 0 END) AS active,COUNT(*) AS total FROM "ChatScheduledDeliveryV1" WHERE "ownerId"=?',owner);
  if(Number(counts[0].active||0)>=100||Number(counts[0].total)>=10000)return fail(429,'schedule_limit');
  const key=randomBytes(32).toString('base64'),digest=fingerprint(key,peer,body,time,mode,duration,conversation.id,now,passwordVersionMs);
  await tx.$executeRawUnsafe('INSERT INTO "ChatScheduledDeliveryV1" ("id","version","ownerId","peerId","conversationId","body","retryKey","requestDigest","scheduledForMs","createdAtMs","passwordVersionMs","expirationMode","expirationDurationSeconds","status") VALUES (?,1,?,?,?,?,?,?,?,?,?,?,?,\'scheduled\')',id,owner,peer,conversation.id,seal(body,id,owner,'body'),seal(key,id,owner,'retryKey'),digest,time,now,passwordVersionMs,mode,duration);
  return summary((await tx.$queryRawUnsafe<Row[]>('SELECT * FROM "ChatScheduledDeliveryV1" WHERE "id"=?',id))[0]);
 });
}
export async function listChatSchedules(db:PrismaClient,owner:string,peer?:string){
 await ensureChatScheduledDelivery(db);
 if(peer&&!uuid(peer))return fail(400,'invalid_peer');
 const rows=peer?await db.$queryRawUnsafe<Row[]>('SELECT * FROM "ChatScheduledDeliveryV1" WHERE "ownerId"=? AND "peerId"=? ORDER BY CASE "status" WHEN \'scheduled\' THEN 0 ELSE 1 END,CASE WHEN "status"=\'scheduled\' THEN "scheduledForMs" END ASC,"completedAtMs" DESC LIMIT 200',owner,peer.toLowerCase()):await db.$queryRawUnsafe<Row[]>('SELECT * FROM "ChatScheduledDeliveryV1" WHERE "ownerId"=? ORDER BY CASE "status" WHEN \'scheduled\' THEN 0 ELSE 1 END,CASE WHEN "status"=\'scheduled\' THEN "scheduledForMs" END ASC,"completedAtMs" DESC LIMIT 200',owner);
 return rows.map(summary);
}
export async function cancelChatSchedule(db:PrismaClient,owner:string,id:string,now=Date.now()){
 if(!uuid(id))return fail(400,'invalid_schedule_id');await ensureChatScheduledDelivery(db);
 return transaction(db,async tx=>{
  let row=(await tx.$queryRawUnsafe<Row[]>('SELECT * FROM "ChatScheduledDeliveryV1" WHERE "id"=? AND "ownerId"=?',id.toLowerCase(),owner))[0];
  if(!row)return fail(404,'schedule_not_found');if(row.status==='sent')return fail(409,'schedule_already_sent');
  if(row.status==='scheduled')await tx.$executeRawUnsafe('UPDATE "ChatScheduledDeliveryV1" SET "status"=\'canceled\',"body"=\'\',"completedAtMs"=? WHERE "id"=? AND "status"=\'scheduled\'',now,row.id);
  row=(await tx.$queryRawUnsafe<Row[]>('SELECT * FROM "ChatScheduledDeliveryV1" WHERE "id"=?',row.id))[0];return summary(row);
 });
}
export type ScheduledDeliveryNotice={participants:string[];recipientIds:string[];message:ReturnType<typeof mapMessage>};
export async function dispatchChatSchedules(db:PrismaClient,onSent?:(notice:ScheduledDeliveryNotice)=>Promise<void>|void,now=Date.now()){
 await ensureChatScheduledDelivery(db);
 const due=await db.$queryRawUnsafe<{id:string}[]>('SELECT "id" FROM "ChatScheduledDeliveryV1" WHERE "status"=\'scheduled\' AND "scheduledForMs"<=? ORDER BY "scheduledForMs" ASC LIMIT 20',now);let sent=0;
 for(const {id}of due){
  const notice=await transaction(db,async tx=>{
   const row=(await tx.$queryRawUnsafe<Row[]>('SELECT * FROM "ChatScheduledDeliveryV1" WHERE "id"=?',id))[0];
   if(!row||row.status!=='scheduled'||Number(row.scheduledForMs)>now)return null;
   let conversation:Awaited<ReturnType<typeof direct>>;let body:string;
   try{
    if(now-Number(row.scheduledForMs)>86400000)return fail(409,'schedule_expired');
    await permissions(tx,row.ownerId,row.peerId);
    const sender=await tx.user.findUnique({where:{id:row.ownerId},select:{passwordChangedAt:true}});
    const passwordVersionMs=sender?.passwordChangedAt?.getTime()??null;
    if(!sender||passwordVersionMs!==(row.passwordVersionMs===null?null:Number(row.passwordVersionMs)))return fail(403,'sign_in_changed');
    conversation=await direct(tx,row.ownerId,row.peerId);
    if(conversation.id!==row.conversationId)return fail(409,'conversation_changed');
    try{body=unseal(row.body,row.id,row.ownerId,'body');}catch{return fail(409,'schedule_content_unavailable');}
    if(!body)return fail(409,'schedule_content_unavailable');
    // Bind every delivery choice to the explicit original intent. A queue
    // metadata change must never retarget, advance, or weaken a saved send.
    let key:string;try{key=unseal(row.retryKey,row.id,row.ownerId,'retryKey');}catch{return fail(409,'schedule_content_unavailable');}
    if(row.requestDigest!==fingerprint(key,row.peerId,body,Number(row.scheduledForMs),row.expirationMode,row.expirationDurationSeconds,row.conversationId,Number(row.createdAtMs),row.passwordVersionMs===null?null:Number(row.passwordVersionMs)))return fail(409,'schedule_content_unavailable');
   }catch(error){
    if(!(error instanceof ChatScheduleError))throw error;
    await tx.$executeRawUnsafe('UPDATE "ChatScheduledDeliveryV1" SET "status"=\'failed\',"body"=\'\',"reason"=?,"completedAtMs"=? WHERE "id"=? AND "status"=\'scheduled\'',error.code,now,id);return null;
   }
   const previous=await tx.message.findUnique({where:{id}});
   if(previous){
    // An unrelated message ID must never be treated as successful dispatch.
    await tx.$executeRawUnsafe('UPDATE "ChatScheduledDeliveryV1" SET "status"=\'failed\',"body"=\'\',"reason"=\'message_id_conflict\',"completedAtMs"=? WHERE "id"=? AND "status"=\'scheduled\'',now,id);return null;
   }
   let expiration=resolveMessageExpiration(conversation,{disappearing:row.expirationMode==='off'?'keep':row.expirationMode,expirationDurationSeconds:row.expirationDurationSeconds});
   if(conversation.expirationMode==='after_read')expiration={mode:'after_read',durationSeconds:Math.min(conversation.expirationDurationSeconds??0,expiration.mode==='after_read'?expiration.durationSeconds??0:conversation.expirationDurationSeconds??0)};
   const message=await tx.message.create({data:{id,conversationId:row.conversationId,senderId:row.ownerId,ciphertext:encodePayload({body,attachment:null,replyToMessageId:null},row.conversationId),expirationMode:expiration.mode,expirationDurationSeconds:expiration.durationSeconds,attachmentExpirationState:'none',createdAt:new Date(now)}});
   const recipients=conversation.participants.map(p=>p.userId).filter(p=>p!==row.ownerId);
   await tx.messageReceipt.createMany({data:recipients.map(userId=>({messageId:id,userId,status:'delivered'}))});
   await tx.conversation.update({where:{id:row.conversationId},data:{updatedAt:new Date(now)}});
   const changed=await tx.$executeRawUnsafe('UPDATE "ChatScheduledDeliveryV1" SET "status"=\'sent\',"body"=\'\',"completedAtMs"=? WHERE "id"=? AND "status"=\'scheduled\'',now,id);if(changed!==1)throw new Error('schedule_commit_conflict');
   return{participants:conversation.participants.map(p=>p.userId),recipientIds:recipients,message:mapMessage(message)};
  });
  if(notice){sent++;try{await onSent?.(notice);}catch{logger.warn({},'[chat:schedule] notification unavailable; saved message remains delivered');}}
 }
 return sent;
}
export function startChatScheduleWorker(db:PrismaClient,onSent:(notice:ScheduledDeliveryNotice)=>Promise<void>|void){
 let running=false;const run=async()=>{if(running)return;running=true;try{await dispatchChatSchedules(db,onSent);}catch{logger.error({},'[chat:schedule] dispatch deferred; retrying safely');}finally{running=false;}};
 void run();setInterval(()=>void run(),5000).unref();
}
