// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import {randomUUID} from 'node:crypto';
import type {Prisma,PrismaClient} from '@prisma/client';
import {encryptJson,decryptJson,isFieldEncryptionEnabled} from '../privacy/EncryptionService';
import {CommerceError,CommerceService,ensureCommerceTables} from './Commerce';

type Tx=Prisma.TransactionClient;
export type CommerceNoticeResult='delivered'|'suppressed';
export type CommerceRefundPush=(sellerId:string,orderId:string,noticeId:string)=>Promise<CommerceNoticeResult>;
type Intent={version:1;noticeId:string;ownerId:string;buyerId:string;orderId:string;createdAtMs:number};
type Row=Intent&{sealedIntent:string;state:string;attempts:number;nextAttemptAtMs:number|bigint;leaseId:string|null;leaseUntilMs:number|bigint};
const uuid=(v:string)=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const context=(owner:string,id:string)=>({domain:'OneWay.CommerceRefundNotice.1',owner,id,field:'intent'});
const LEASE=60000,MAX_AGE=7*86400000,MAX_ATTEMPTS=12;
const ready=new WeakMap<PrismaClient,Promise<void>>();
const writers=new WeakMap<PrismaClient,Promise<void>>();
const definition=`CREATE TABLE IF NOT EXISTS "CommerceRefundNoticeV1" (
 "noticeId" TEXT PRIMARY KEY,"ownerId" TEXT NOT NULL,"buyerId" TEXT NOT NULL,"orderId" TEXT NOT NULL,"sealedIntent" TEXT NOT NULL,
 "createdAtMs" BIGINT NOT NULL,"state" TEXT NOT NULL CHECK("state" IN ('pending','leased','delivered','suppressed','failed')),
 "attempts" INTEGER NOT NULL DEFAULT 0,"nextAttemptAtMs" BIGINT NOT NULL,"leaseId" TEXT,"leaseUntilMs" BIGINT NOT NULL DEFAULT 0,
 FOREIGN KEY("ownerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
 FOREIGN KEY("buyerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
 FOREIGN KEY("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE)`;

export async function ensureCommerceRefundNotices(db:PrismaClient){
 if(!isFieldEncryptionEnabled())throw new CommerceError('secure_storage_unavailable',503);
 let pending=ready.get(db);if(!pending){pending=(async()=>{
  await ensureCommerceTables(db);await db.$executeRawUnsafe(definition);
  const rows=await db.$queryRawUnsafe<{sql:string}[]>('SELECT sql FROM sqlite_master WHERE name=?','CommerceRefundNoticeV1');
  const normalized=(s:string)=>s.replace(/IF NOT EXISTS /g,'').replace(/[\s;]/g,'').toLowerCase();
  if(rows.length!==1||normalized(rows[0].sql)!==normalized(definition))throw new Error('commerce_notice_schema_conflict');
  await db.$executeRawUnsafe('CREATE INDEX IF NOT EXISTS "CommerceRefundNoticeV1_due" ON "CommerceRefundNoticeV1"("state","nextAttemptAtMs","leaseUntilMs")');
 })().catch(error=>{ready.delete(db);throw error;});ready.set(db,pending);}await pending;
}
async function transaction<T>(db:PrismaClient,work:(tx:Tx)=>Promise<T>):Promise<T>{
 // SQLite has one writer. Do not let this client's competing interactive
 // transactions block each other's follow-up reads in Prisma's engine queue.
 // Database predicates still authorize/claim across processes, independently.
 const next=(writers.get(db)??Promise.resolve()).catch(()=>{}).then(async()=>{
  for(let attempt=0;;attempt++)try{return await db.$transaction(work,{maxWait:5000,timeout:10000});}
  catch(error){if(attempt>=2||!['P2034','P1008','P2028'].includes((error as any)?.code))throw error;await new Promise(r=>setTimeout(r,10*(attempt+1)));}
 });writers.set(db,next.then(()=>{},()=>{}));return next;
}
function decode(row:Row):Intent{
 const i=decryptJson<Intent>(row.sealedIntent,context(row.ownerId,row.noticeId));
 if(i.version!==1||i.noticeId!==row.noticeId||i.ownerId!==row.ownerId||i.buyerId!==row.buyerId||i.orderId!==row.orderId||
  ![i.noticeId,i.ownerId,i.buyerId,i.orderId].every(uuid)||!Number.isSafeInteger(i.createdAtMs)||i.createdAtMs!==Number(row.createdAtMs))throw new Error('commerce_notice_integrity_failed');
 return i;
}
/** A request has no refund/payment capability. State and its sole notice commit together. */
export async function requestCommerceRefund(db:PrismaClient,buyerId:string,orderId:string,clock=Date.now){
 await ensureCommerceRefundNotices(db);
 return transaction(db,async tx=>{
  // Obtain the SQLite writer lock before reading state, including concurrent taps.
  if(await tx.$executeRawUnsafe('UPDATE "Order" SET "id"="id" WHERE "id"=? AND "userId"=?',orderId,buyerId)!==1)throw new CommerceError('not_found',404);
  const service=new CommerceService(tx as PrismaClient,clock),order=await service.ownerOrder(buyerId,orderId);
  if(!await tx.user.findFirst({where:{id:buyerId,accountStatus:'active',loginDisabledAt:null}}))throw new CommerceError('account_not_active',401);
  if(!['paid','captured','refunded'].includes(order.paymentStatus))throw new CommerceError('payment_required');
  // Never reroute a historical order to a later storefront owner.
  if(!order.sellerId||!await tx.user.findFirst({where:{id:order.sellerId,accountStatus:'active',loginDisabledAt:null}}))throw new CommerceError('merchant_unavailable');
  const state=await service.orderState(order);
  if(state.refundStatus==='requested'&&uuid(state.refundRequestId))return {state,noticeId:state.refundRequestId as string};
  const noticeId=randomUUID(),createdAtMs=clock();
  const next=await service.write(buyerId,'state',{...state,refundStatus:'requested',refundRequestId:noticeId},order.id,order.storeId,order.id);
  const intent:Intent={version:1,noticeId,ownerId:order.sellerId,buyerId,orderId:order.id,createdAtMs};
  await tx.$executeRawUnsafe('INSERT INTO "CommerceRefundNoticeV1" ("noticeId","ownerId","buyerId","orderId","sealedIntent","createdAtMs","state","nextAttemptAtMs") VALUES (?,?,?,?,?,?,\'pending\',?)',noticeId,order.sellerId,buyerId,order.id,encryptJson(intent,context(order.sellerId,noticeId)),createdAtMs,createdAtMs);
  return {state:next,noticeId};
 });
}
async function eligible(tx:Tx,i:Intent){
 const parties=await tx.user.count({where:{id:{in:[i.ownerId,i.buyerId]},accountStatus:'active',loginDisabledAt:null}});
 if(parties!==(i.ownerId===i.buyerId?1:2))return false;
 const order=await tx.order.findFirst({where:{id:i.orderId,userId:i.buyerId,sellerId:i.ownerId}});if(!order)return false;
 const state=await new CommerceService(tx as PrismaClient).orderState(order);
 return state.refundStatus==='requested'&&state.refundRequestId===i.noticeId;
}

/** Leases stop competing refreshes; acknowledgement loss can repeat the same
 * generic navigation alert, never a refund. No content/amount/address is sent. */
export async function deliverCommerceRefundNotices(db:PrismaClient,send:CommerceRefundPush,options:{clock?:()=>number;noticeId?:string;limit?:number}={}){
 const counts={delivered:0,suppressed:0,retried:0,failed:0};
 if(!isFieldEncryptionEnabled())return counts;await ensureCommerceRefundNotices(db);
 const clock=options.clock??Date.now,now=clock(),limit=options.limit??20;
 if(!Number.isSafeInteger(now)||now<0||now>Number.MAX_SAFE_INTEGER-MAX_AGE-LEASE||!Number.isInteger(limit)||limit<1||limit>50||options.noticeId!==undefined&&!uuid(options.noticeId))throw new Error('commerce_notice_options_invalid');
 const rows=await db.$queryRawUnsafe<Row[]>('SELECT * FROM "CommerceRefundNoticeV1" WHERE "state" IN (\'pending\',\'leased\') AND "nextAttemptAtMs"<=? AND "leaseUntilMs"<=?'+(options.noticeId?' AND "noticeId"=?':'')+' ORDER BY "createdAtMs" LIMIT ?',now,now,...(options.noticeId?[options.noticeId]:[]),limit);
 for(const row of rows){
  const leaseId=randomUUID();
  const intent=await transaction(db,async tx=>{
   const claimed=await tx.$executeRawUnsafe('UPDATE "CommerceRefundNoticeV1" SET "state"=\'leased\',"leaseId"=?,"leaseUntilMs"=?,"attempts"="attempts"+1 WHERE "noticeId"=? AND "state" IN (\'pending\',\'leased\') AND "nextAttemptAtMs"<=? AND "leaseUntilMs"<=?',leaseId,clock()+LEASE,row.noticeId,clock(),clock());if(claimed!==1)return null;
   let i:Intent;try{i=decode(row);}catch{await finish(tx,row.noticeId,leaseId,'failed');counts.failed++;return null;}
   if(row.attempts>=MAX_ATTEMPTS||clock()-i.createdAtMs>MAX_AGE){await finish(tx,row.noticeId,leaseId,'failed');counts.failed++;return null;}
   if(!await eligible(tx,i)){await finish(tx,row.noticeId,leaseId,'suppressed');counts.suppressed++;return null;}return i;
  });if(!intent)continue;
  let renewing=false;const heartbeat=setInterval(()=>{if(renewing)return;renewing=true;void db.$executeRawUnsafe('UPDATE "CommerceRefundNoticeV1" SET "leaseUntilMs"=MAX("leaseUntilMs",?) WHERE "noticeId"=? AND "leaseId"=? AND "state"=\'leased\'',clock()+LEASE,row.noticeId,leaseId).catch(()=>{}).finally(()=>{renewing=false;});},LEASE/3);heartbeat.unref?.();
  try{
   const current=await transaction(db,async tx=>{
    const owned=await tx.$queryRawUnsafe<Row[]>('SELECT * FROM "CommerceRefundNoticeV1" WHERE "noticeId"=? AND "state"=\'leased\' AND "leaseId"=? AND "leaseUntilMs">?',row.noticeId,leaseId,clock());if(!owned[0])return false;
    if(!await eligible(tx,intent)){await finish(tx,row.noticeId,leaseId,'suppressed');counts.suppressed++;return false;}return true;
   });if(!current)continue;
   let timer:ReturnType<typeof setTimeout>|undefined;let result:CommerceNoticeResult;
   try{result=await Promise.race([send(intent.ownerId,intent.orderId,intent.noticeId),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('commerce_notice_timeout')),20000);})]);}finally{if(timer)clearTimeout(timer);}
   if(result!=='delivered'&&result!=='suppressed')throw new Error('commerce_notice_delivery_unconfirmed');
   if(await transaction(db,tx=>finish(tx,row.noticeId,leaseId,result))===1)counts[result]++;
  }catch{
   await transaction(db,async tx=>{
    const changed=await tx.$executeRawUnsafe('UPDATE "CommerceRefundNoticeV1" SET "state"=\'pending\',"leaseId"=NULL,"leaseUntilMs"=0,"nextAttemptAtMs"=? WHERE "noticeId"=? AND "state"=\'leased\' AND "leaseId"=?',clock()+Math.min(21600000,60000*2**Math.min(row.attempts,12)),row.noticeId,leaseId);if(changed===1)counts.retried++;
   });
  }finally{clearInterval(heartbeat);}
 }
 return counts;
}
function finish(tx:Tx,id:string,leaseId:string,state:CommerceNoticeResult|'failed'){
 return tx.$executeRawUnsafe('UPDATE "CommerceRefundNoticeV1" SET "state"=?,"leaseId"=NULL,"leaseUntilMs"=0 WHERE "noticeId"=? AND "state"=\'leased\' AND "leaseId"=?',state,id,leaseId);
}
