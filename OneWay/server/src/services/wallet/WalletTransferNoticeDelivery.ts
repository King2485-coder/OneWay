// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import {randomUUID} from 'node:crypto';
import type {Prisma,PrismaClient} from '@prisma/client';
import {encryptJson,decryptJson,isFieldEncryptionEnabled} from '../privacy/EncryptionService';

const kinds=['sandbox_payment_pending','sandbox_payment_unknown','sandbox_payment_settled','sandbox_payment_failed','sandbox_payment_returned'] as const;
export type WalletSettlementNoticeKind=typeof kinds[number];
export function isWalletSettlementNoticeKind(value:string):value is WalletSettlementNoticeKind{return(kinds as readonly string[]).includes(value);}
const uuid=(value:string)=>/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const LEASE=60_000,MAX_ATTEMPTS=12,MAX_AGE=7*86400_000;
type Tx=Prisma.TransactionClient;
type Intent={version:1;ownerId:string;noticeId:string;kind:WalletSettlementNoticeKind;createdAtMs:number;passwordVersion:number|null};
type Row={ownerId:string;noticeId:string;sealedIntent:string;createdAtMs:number|bigint;state:string;attempts:number;nextAttemptAtMs:number|bigint;leaseId:string|null;leaseUntilMs:number|bigint};
type Notice={id:string;kind:string;createdAt:string;read:boolean;push:string};
type Projection={version:number;ownerId:string;notifications:Notice[];pushEnabled:boolean;[key:string]:unknown};
const context=(ownerId:string,noticeId:string)=>({domain:'OneWay.WalletTransferNoticeDelivery.1',owner:ownerId,id:noticeId,field:'intent'});
const workspaceContext=(ownerId:string)=>({domain:'OneWay.WalletWorkspace.1',id:ownerId,owner:ownerId,field:'state'});
const ready=new WeakMap<PrismaClient,Promise<void>>();
const definition=`CREATE TABLE IF NOT EXISTS "WalletTransferNoticeOutboxV1" (
 "ownerId" TEXT NOT NULL,"noticeId" TEXT NOT NULL,"sealedIntent" TEXT NOT NULL,"createdAtMs" BIGINT NOT NULL,
 "state" TEXT NOT NULL CHECK("state" IN ('pending','leased','delivered','suppressed','failed')),
 "attempts" INTEGER NOT NULL,"nextAttemptAtMs" BIGINT NOT NULL,"leaseId" TEXT,"leaseUntilMs" BIGINT NOT NULL,
 "completedAtMs" BIGINT,"reason" TEXT,PRIMARY KEY("ownerId","noticeId"),
 FOREIGN KEY("ownerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE)`;

/** Call outside a caller's business transaction. Enqueue never performs DDL. */
export async function ensureWalletTransferNoticeDelivery(db:PrismaClient){
 if(!isFieldEncryptionEnabled())throw new Error('wallet_notice_encryption_required');
 let pending=ready.get(db);if(!pending){pending=(async()=>{
  await db.$executeRawUnsafe(definition);
  const rows=await db.$queryRawUnsafe<{sql:string}[]>('SELECT sql FROM sqlite_master WHERE name=?','WalletTransferNoticeOutboxV1');
  const normalize=(s:string)=>s.replace(/IF NOT EXISTS /g,'').replace(/[\s;]/g,'').toLowerCase();
  if(rows.length!==1||normalize(rows[0].sql)!==normalize(definition))throw new Error('wallet_notice_schema_conflict');
  await db.$executeRawUnsafe('CREATE INDEX IF NOT EXISTS "WalletTransferNoticeOutboxV1_due" ON "WalletTransferNoticeOutboxV1"("state","nextAttemptAtMs","leaseUntilMs")');
 })().catch(error=>{ready.delete(db);throw error;});ready.set(db,pending);}await pending;
}
function decode(row:Row):Intent {
 const value=decryptJson<Intent>(row.sealedIntent,context(row.ownerId,row.noticeId));
 if(value.version!==1||value.ownerId!==row.ownerId||value.noticeId!==row.noticeId||!uuid(value.ownerId)||!uuid(value.noticeId)||
  !isWalletSettlementNoticeKind(value.kind)||!Number.isSafeInteger(value.createdAtMs)||value.createdAtMs!==Number(row.createdAtMs)||
  (value.passwordVersion!==null&&(!Number.isSafeInteger(value.passwordVersion)||value.passwordVersion<0)))throw new Error('wallet_notice_integrity_failed');
 return value;
}
export async function queueWalletTransferNoticeInTransaction(tx:Tx,input:{ownerId:string;noticeId:string;kind:WalletSettlementNoticeKind;createdAtMs:number}){
 if(!isFieldEncryptionEnabled()||!uuid(input.ownerId)||!uuid(input.noticeId)||!isWalletSettlementNoticeKind(input.kind)||!Number.isSafeInteger(input.createdAtMs)||input.createdAtMs<0)throw new Error('wallet_notice_invalid');
 const previous=(await tx.$queryRawUnsafe<Row[]>('SELECT * FROM "WalletTransferNoticeOutboxV1" WHERE "ownerId"=? AND "noticeId"=?',input.ownerId,input.noticeId))[0];
 if(previous){const old=decode(previous);if(old.kind!==input.kind||old.createdAtMs!==input.createdAtMs)throw new Error('wallet_notice_conflict');return;}
 const user=await tx.user.findUnique({where:{id:input.ownerId},select:{passwordChangedAt:true}});
 if(!user)throw new Error('wallet_notice_owner_missing');
 const intent:Intent={version:1,...input,passwordVersion:user.passwordChangedAt?.getTime()??null};
 await tx.$executeRawUnsafe('INSERT INTO "WalletTransferNoticeOutboxV1" ("ownerId","noticeId","sealedIntent","createdAtMs","state","attempts","nextAttemptAtMs","leaseUntilMs") VALUES (?,?,?,?,\'pending\',0,?,0)',input.ownerId,input.noticeId,encryptJson(intent,context(input.ownerId,input.noticeId)),input.createdAtMs,input.createdAtMs);
}
async function transaction<T>(db:PrismaClient,work:(tx:Tx)=>Promise<T>):Promise<T>{
 for(let attempt=0;;attempt++)try{return await db.$transaction(work,{maxWait:5000,timeout:10000});}
 catch(error){if(attempt>=2||!['P2034','P1008','P2028'].includes((error as any)?.code))throw error;await new Promise(resolve=>setTimeout(resolve,10*(attempt+1)));}
}
async function eligibility(tx:Tx,intent:Intent):Promise<{reason:string|null;workspace?:Projection}> {
 const user=await tx.user.findUnique({where:{id:intent.ownerId},select:{accountStatus:true,loginDisabledAt:true,publicProfileHiddenAt:true,passwordChangedAt:true}});
 if(!user||user.accountStatus!=='active'||user.loginDisabledAt||user.publicProfileHiddenAt)return{reason:'account_unavailable'};
 if((user.passwordChangedAt?.getTime()??null)!==intent.passwordVersion)return{reason:'session_changed'};
 const rows=await tx.$queryRawUnsafe<{sealedState:string}[]>('SELECT "sealedState" FROM "WalletWorkspaceV1" WHERE "ownerId"=?',intent.ownerId);
 if(!rows[0])return{reason:'notice_unavailable'};
 const state=decryptJson<Projection>(rows[0].sealedState,workspaceContext(intent.ownerId));
 if(state.version!==1||state.ownerId!==intent.ownerId||!Array.isArray(state.notifications)||state.notifications.length>100)throw new Error('wallet_notice_workspace_invalid');
 const matches=state.notifications.filter(n=>n.id===intent.noticeId);
 if(matches.length!==1||matches[0].kind!==intent.kind||Date.parse(matches[0].createdAt)!==intent.createdAtMs)return{reason:'notice_unavailable'};
 if(state.pushEnabled!==true||matches[0].push!=='pending')return{reason:'preference_off'};
 if(matches[0].read)return{reason:'already_read'};
 return{reason:null,workspace:state};
}
async function terminal(tx:Tx,row:Row,leaseId:string,state:'delivered'|'suppressed'|'failed',reason:string|null,now:number){
 return tx.$executeRawUnsafe('UPDATE "WalletTransferNoticeOutboxV1" SET "state"=?,"reason"=?,"completedAtMs"=?,"leaseId"=NULL,"leaseUntilMs"=0 WHERE "ownerId"=? AND "noticeId"=? AND "state"=\'leased\' AND "leaseId"=?',state,reason,now,row.ownerId,row.noticeId,leaseId);
}

/** Only generic owner/notice IDs leave this module. Delivery is at-least-once
 * across an external acknowledgement loss; leases prevent competing refreshes
 * from sending concurrently, and no path here can submit a payment. */
export async function deliverWalletTransferNotices(db:PrismaClient,sendGenericPush:(ownerId:string,noticeId:string)=>Promise<void>,options:{limit?:number;clock?:()=>number;ownerId?:string;sendTimeoutMs?:number}={}){
 const counts={claimed:0,delivered:0,retried:0,suppressed:0,failed:0};
 if(!isFieldEncryptionEnabled())return counts;
 await ensureWalletTransferNoticeDelivery(db);
 const clock=options.clock??Date.now,now=clock(),limit=Math.min(50,Math.max(1,Math.floor(options.limit??20))),timeout=options.sendTimeoutMs??20000;
 if(!Number.isSafeInteger(now)||now<0||now>Number.MAX_SAFE_INTEGER-MAX_AGE-LEASE||!Number.isSafeInteger(limit)||!Number.isSafeInteger(timeout)||timeout<1||timeout>20000||options.ownerId!==undefined&&!uuid(options.ownerId))throw new Error('wallet_notice_options_invalid');
 const ownerClause=options.ownerId===undefined?'':' AND "ownerId"=?';
 const params:any[]=[now,now];if(options.ownerId!==undefined)params.push(options.ownerId);params.push(limit);
 const rows=await db.$queryRawUnsafe<Row[]>('SELECT * FROM "WalletTransferNoticeOutboxV1" WHERE "state" IN (\'pending\',\'leased\') AND "nextAttemptAtMs"<=? AND "leaseUntilMs"<=?'+ownerClause+' ORDER BY "createdAtMs" ASC LIMIT ?',...params);
 for(const candidate of rows){
  const leaseId=randomUUID();let intent:Intent|null=null;
  const claimed=await transaction(db,async tx=>{
   const changed=await tx.$executeRawUnsafe('UPDATE "WalletTransferNoticeOutboxV1" SET "state"=\'leased\',"leaseId"=?,"leaseUntilMs"=?,"attempts"="attempts"+1 WHERE "ownerId"=? AND "noticeId"=? AND "state" IN (\'pending\',\'leased\') AND "nextAttemptAtMs"<=? AND "leaseUntilMs"<=?',leaseId,clock()+LEASE,candidate.ownerId,candidate.noticeId,clock(),clock());
   if(changed!==1)return false;
   const row=(await tx.$queryRawUnsafe<Row[]>('SELECT * FROM "WalletTransferNoticeOutboxV1" WHERE "ownerId"=? AND "noticeId"=?',candidate.ownerId,candidate.noticeId))[0];
   try{intent=decode(row);}catch{await terminal(tx,row,leaseId,'failed','intent_unavailable',clock());counts.failed++;return false;}
   if(row.attempts>MAX_ATTEMPTS||clock()-intent.createdAtMs>MAX_AGE){await terminal(tx,row,leaseId,'failed','delivery_expired',clock());counts.failed++;return false;}
   let current:Awaited<ReturnType<typeof eligibility>>;
   try{current=await eligibility(tx,intent);}catch{await terminal(tx,row,leaseId,'failed','workspace_unavailable',clock());counts.failed++;return false;}
   if(current.reason){await terminal(tx,row,leaseId,'suppressed',current.reason,clock());counts.suppressed++;return false;}
   return true;
  });
  if(!claimed||!intent)continue;counts.claimed++;
  const payload=intent as Intent;
  let renewing=false;
  const heartbeat=setInterval(()=>{
   if(renewing)return;renewing=true;
   void db.$executeRawUnsafe('UPDATE "WalletTransferNoticeOutboxV1" SET "leaseUntilMs"=MAX("leaseUntilMs",?) WHERE "ownerId"=? AND "noticeId"=? AND "state"=\'leased\' AND "leaseId"=?',clock()+LEASE,payload.ownerId,payload.noticeId,leaseId).catch(()=>{}).finally(()=>{renewing=false;});
  },LEASE/3);heartbeat.unref?.();
  try{
   // Recheck after the claim transaction, immediately before external delivery.
   const ready=await transaction(db,async tx=>{
    const rows=await tx.$queryRawUnsafe<Row[]>('SELECT * FROM "WalletTransferNoticeOutboxV1" WHERE "ownerId"=? AND "noticeId"=?',payload.ownerId,payload.noticeId);
    const row=rows[0];if(!row||row.state!=='leased'||row.leaseId!==leaseId||Number(row.leaseUntilMs)<=clock())return false;
    const current=await eligibility(tx,payload);
    if(current.reason){await terminal(tx,row,leaseId,'suppressed',current.reason,clock());counts.suppressed++;return false;}return true;
   });
   if(!ready)continue;
   // APNs cannot be recalled after a timeout. Bound this worker's wait and
   // retry with backoff; an eventual acknowledgement loss can duplicate only
   // the same generic alert, never a payment or a financial payload.
   let deadline:ReturnType<typeof setTimeout>|undefined;
   try{await Promise.race([
    Promise.resolve().then(()=>sendGenericPush(payload.ownerId,payload.noticeId)),
    new Promise<never>((_,reject)=>{deadline=setTimeout(()=>reject(new Error('wallet_notice_send_timeout')),timeout);}),
   ]);}finally{if(deadline)clearTimeout(deadline);}
   const completed=await transaction(db,tx=>terminal(tx,candidate,leaseId,'delivered',null,clock()));
   if(completed===1){counts.delivered++;
    // A secondary display-state write cannot turn an acknowledged push into a
    // retry. The outbox remains authoritative for all settlement delivery.
    try{await transaction(db,async tx=>{
     const current=await eligibility(tx,payload);
     if(current.workspace){const notice=current.workspace.notifications.find(n=>n.id===payload.noticeId)!;notice.push='delivered';
      await tx.$executeRawUnsafe('UPDATE "WalletWorkspaceV1" SET "revision"="revision"+1,"sealedState"=? WHERE "ownerId"=?',encryptJson(current.workspace,workspaceContext(payload.ownerId)),payload.ownerId);}
    });}catch{}
   }
  }catch{
   await transaction(db,async tx=>{
    const row=(await tx.$queryRawUnsafe<Row[]>('SELECT * FROM "WalletTransferNoticeOutboxV1" WHERE "ownerId"=? AND "noticeId"=?',payload.ownerId,payload.noticeId))[0];
    if(!row||row.state!=='leased'||row.leaseId!==leaseId)return;
    let current:Awaited<ReturnType<typeof eligibility>>;
    try{current=await eligibility(tx,payload);}catch{await terminal(tx,row,leaseId,'failed','workspace_unavailable',clock());counts.failed++;return;}
    if(current.reason){await terminal(tx,row,leaseId,'suppressed',current.reason,clock());counts.suppressed++;return;}
    if(row.attempts>=MAX_ATTEMPTS){await terminal(tx,row,leaseId,'failed','delivery_unavailable',clock());counts.failed++;return;}
    const delay=Math.min(6*3600_000,60_000*2**Math.min(row.attempts-1,12));
    await tx.$executeRawUnsafe('UPDATE "WalletTransferNoticeOutboxV1" SET "state"=\'pending\',"leaseId"=NULL,"leaseUntilMs"=0,"nextAttemptAtMs"=?,"reason"=\'delivery_unavailable\' WHERE "ownerId"=? AND "noticeId"=? AND "leaseId"=?',clock()+delay,payload.ownerId,payload.noticeId,leaseId);counts.retried++;
   });
  }finally{clearInterval(heartbeat);}
 }
 return counts;
}
