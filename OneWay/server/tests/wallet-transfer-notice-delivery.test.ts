// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import {before,after,test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {PrismaClient} from '@prisma/client';

const folder=mkdtempSync(join(tmpdir(),'oneway-wallet-notice-')),url='file:'+join(folder,'synthetic.db');
process.env.NODE_ENV='test';process.env.FIELD_ENCRYPTION_ENABLED='true';process.env.FIELD_ENCRYPTION_MASTER_KEY_BASE64=randomBytes(32).toString('base64');
const db=new PrismaClient({datasources:{db:{url}}});
let noticeModule:typeof import('../src/services/wallet/WalletTransferNoticeDelivery');
let workspace:typeof import('../src/services/wallet/WalletWorkspace');
let encryption:typeof import('../src/services/privacy/EncryptionService');
const context=(owner:string)=>({domain:'OneWay.WalletWorkspace.1',id:owner,owner,field:'state'});
const start=1_800_000_000_000;
before(async()=>{
 await db.$executeRawUnsafe('CREATE TABLE "User" ("id" TEXT PRIMARY KEY NOT NULL,"accountStatus" TEXT NOT NULL DEFAULT \'active\',"loginDisabledAt" DATETIME,"publicProfileHiddenAt" DATETIME,"passwordChangedAt" DATETIME)');
 noticeModule=await import('../src/services/wallet/WalletTransferNoticeDelivery');
 workspace=await import('../src/services/wallet/WalletWorkspace');encryption=await import('../src/services/privacy/EncryptionService');
 await workspace.ensureWalletWorkspace(db);
});
after(async()=>{await db.$disconnect();rmSync(folder,{recursive:true,force:true});});
async function scenario(){
 const owner=randomUUID(),transfer=randomUUID();
 await db.$executeRawUnsafe('INSERT INTO "User" ("id") VALUES (?)',owner);
 const state={version:1,ownerId:owner,customerId:null,verification:'not_started',banks:[],operations:[],approvals:[],notifications:[],pushEnabled:true,approvalFailures:0,approvalBlockedUntil:0};
 await db.$executeRawUnsafe('INSERT INTO "WalletWorkspaceV1" ("ownerId","revision","sealedState") VALUES (?,0,?)',owner,encryption.encryptJson(state,context(owner)));
 await db.$transaction(tx=>workspace.enqueueWalletTransferNoticeInTransaction(tx,owner,transfer,'sandbox_payment_settled',start));
 const row=(await db.$queryRawUnsafe<any[]>('SELECT * FROM "WalletTransferNoticeOutboxV1" WHERE "ownerId"=?',owner))[0];
 return{owner,transfer,notice:row.noticeId as string};
}
async function state(owner:string){
 const row=(await db.$queryRawUnsafe<any[]>('SELECT * FROM "WalletWorkspaceV1" WHERE "ownerId"=?',owner))[0];
 return encryption.decryptJson<any>(row.sealedState,context(owner));
}
async function edit(owner:string,change:(value:any)=>void){
 const value=await state(owner);change(value);
 await db.$executeRawUnsafe('UPDATE "WalletWorkspaceV1" SET "sealedState"=? WHERE "ownerId"=?',encryption.encryptJson(value,context(owner)),owner);
}
async function row(owner:string){return(await db.$queryRawUnsafe<any[]>('SELECT * FROM "WalletTransferNoticeOutboxV1" WHERE "ownerId"=?',owner))[0];}

test('settlement enqueue is private, atomic, deterministic across later retries and durable after restart',async()=>{
 const item=await scenario();
 await db.$transaction(tx=>workspace.enqueueWalletTransferNoticeInTransaction(tx,item.owner,item.transfer,'sandbox_payment_settled',start+5000));
 const rows=await db.$queryRawUnsafe<any[]>('SELECT * FROM "WalletTransferNoticeOutboxV1" WHERE "ownerId"=?',item.owner);
 assert.equal(rows.length,1);assert.equal(Number(rows[0].createdAtMs),start);
 assert.equal(rows[0].sealedIntent.includes('sandbox_payment_settled'),false);
 assert.equal((await state(item.owner)).notifications.length,1);
 const restarted=new PrismaClient({datasources:{db:{url}}}),sent:string[][]=[];
 try{
  const result=await noticeModule.deliverWalletTransferNotices(restarted,async(...args)=>{sent.push(args);},{ownerId:item.owner,clock:()=>start});
  assert.equal(result.delivered,1);assert.deepEqual(sent,[[item.owner,item.notice]]);
  assert.equal((await state(item.owner)).notifications[0].push,'delivered');
  await noticeModule.deliverWalletTransferNotices(db,async()=>{throw Error('duplicate');},{ownerId:item.owner,clock:()=>start+60000});
  assert.equal((await row(item.owner)).state,'delivered');
 }finally{await restarted.$disconnect();}
});
test('manual refresh and automatic delivery share the same durable lease',async()=>{
 const item=await scenario();let calls=0,release!:()=>void,started!:()=>void;
 const began=new Promise<void>(resolve=>{started=resolve;}),wait=new Promise<void>(resolve=>{release=resolve;});
 const send=async()=>{calls++;started();await wait;};
 const service=new workspace.WalletWorkspaceService(db,()=>null,()=>start,send);
 const manual=service.deliver(item.owner,null);await began;
 const second=new PrismaClient({datasources:{db:{url}}});
 try{
  const other=await noticeModule.deliverWalletTransferNotices(second,send,{ownerId:item.owner,clock:()=>start});
  assert.equal(other.claimed,0);assert.equal(calls,1);
 }finally{release();await manual;await second.$disconnect();}
 assert.equal((await row(item.owner)).state,'delivered');assert.equal(calls,1);
});
test('callback timeout releases the worker with backoff and does not permit an immediate competing send',async()=>{
 const item=await scenario();let calls=0,now=start;
 const first=await noticeModule.deliverWalletTransferNotices(db,async()=>{calls++;await new Promise<void>(()=>{});},{ownerId:item.owner,clock:()=>now,sendTimeoutMs:5});
 assert.equal(first.retried,1);assert.equal(calls,1);
 const second=new PrismaClient({datasources:{db:{url}}});
 try{
  await noticeModule.deliverWalletTransferNotices(second,async()=>{calls++;},{ownerId:item.owner,clock:()=>now});
  assert.equal(calls,1);
  now+=60000;
  assert.equal((await noticeModule.deliverWalletTransferNotices(second,async()=>{calls++;},{ownerId:item.owner,clock:()=>now})).delivered,1);
  assert.equal(calls,2);
 }finally{await second.$disconnect();}
});
test('a rejected push is retried without storing provider exception text',async()=>{
 const item=await scenario();let now=start;
 const first=await noticeModule.deliverWalletTransferNotices(db,async()=>{throw Error('PRIVATE_SYNTHETIC_PROVIDER_DETAIL');},{ownerId:item.owner,clock:()=>now});
 assert.equal(first.retried,1);const failed=await row(item.owner);
 assert.equal(failed.reason,'delivery_unavailable');assert.equal(JSON.stringify(failed,(_key,value)=>typeof value==='bigint'?String(value):value).includes('PRIVATE_SYNTHETIC'),false);
 now+=60000;
 assert.equal((await noticeModule.deliverWalletTransferNotices(db,async()=>{},{ownerId:item.owner,clock:()=>now})).delivered,1);
});
test('opt-out, read state, inactive account and password changes suppress unsent alerts',async()=>{
 for(const mode of ['off','read','inactive','password']){
  const item=await scenario();
  if(mode==='off')await edit(item.owner,s=>{s.pushEnabled=false;s.notifications[0].push='off';});
  if(mode==='read')await edit(item.owner,s=>{s.notifications[0].read=true;});
  if(mode==='inactive')await db.$executeRawUnsafe('UPDATE "User" SET "loginDisabledAt"=? WHERE "id"=?',new Date(start),item.owner);
  if(mode==='password')await db.$executeRawUnsafe('UPDATE "User" SET "passwordChangedAt"=? WHERE "id"=?',new Date(start),item.owner);
  let sent=0;const result=await noticeModule.deliverWalletTransferNotices(db,async()=>{sent++;},{ownerId:item.owner,clock:()=>start});
  assert.equal(sent,0,mode);assert.equal(result.suppressed,1,mode);assert.equal((await row(item.owner)).state,'suppressed');
 }
});
test('corrupt workspace or retargeted encrypted intent fails closed without a push',async()=>{
 const corrupt=await scenario();await db.$executeRawUnsafe('UPDATE "WalletWorkspaceV1" SET "sealedState"=? WHERE "ownerId"=?','invalid-synthetic-state',corrupt.owner);
 let calls=0;assert.equal((await noticeModule.deliverWalletTransferNotices(db,async()=>{calls++;},{ownerId:corrupt.owner,clock:()=>start})).failed,1);
 const other=await scenario();await db.$executeRawUnsafe('UPDATE "WalletTransferNoticeOutboxV1" SET "createdAtMs"="createdAtMs"+1 WHERE "ownerId"=?',other.owner);
 assert.equal((await noticeModule.deliverWalletTransferNotices(db,async()=>{calls++;},{ownerId:other.owner,clock:()=>start+1})).failed,1);
 assert.equal(calls,0);
});
test('expired leases recover, while retry limits and stale alerts terminate without infinite sends',async()=>{
 const recovered=await scenario();
 await db.$executeRawUnsafe('UPDATE "WalletTransferNoticeOutboxV1" SET "state"=\'leased\',"leaseId"=?,"leaseUntilMs"=?,"attempts"=1 WHERE "ownerId"=?',randomUUID(),start-1,recovered.owner);
 assert.equal((await noticeModule.deliverWalletTransferNotices(db,async()=>{},{ownerId:recovered.owner,clock:()=>start})).delivered,1);
 const exhausted=await scenario();await db.$executeRawUnsafe('UPDATE "WalletTransferNoticeOutboxV1" SET "attempts"=12 WHERE "ownerId"=?',exhausted.owner);
 let calls=0;assert.equal((await noticeModule.deliverWalletTransferNotices(db,async()=>{calls++;},{ownerId:exhausted.owner,clock:()=>start})).failed,1);
 const stale=await scenario();assert.equal((await noticeModule.deliverWalletTransferNotices(db,async()=>{calls++;},{ownerId:stale.owner,clock:()=>start+8*86400000})).failed,1);
 assert.equal(calls,0);
});
test('missing recipients do not roll back authoritative settlement bookkeeping',async()=>{
 await db.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS "SyntheticSettlementTruth" ("id" TEXT PRIMARY KEY)');
 const id=randomUUID();
 await db.$transaction(async tx=>{
  await tx.$executeRawUnsafe('INSERT INTO "SyntheticSettlementTruth" ("id") VALUES (?)',id);
  await workspace.enqueueWalletTransferNoticeInTransaction(tx,randomUUID(),randomUUID(),'sandbox_payment_settled',start);
 });
 assert.equal((await db.$queryRawUnsafe<any[]>('SELECT * FROM "SyntheticSettlementTruth" WHERE "id"=?',id)).length,1);
});
test('a caller transaction rollback leaves neither notification nor delivery intent',async()=>{
 const item=await scenario(),before=(await state(item.owner)).notifications.length;
 await assert.rejects(db.$transaction(async tx=>{
  await workspace.enqueueWalletTransferNoticeInTransaction(tx,item.owner,randomUUID(),'sandbox_payment_returned',start+1);
  throw Error('synthetic rollback');
 }));
 assert.equal((await state(item.owner)).notifications.length,before);
 assert.equal((await db.$queryRawUnsafe<any[]>('SELECT * FROM "WalletTransferNoticeOutboxV1" WHERE "ownerId"=?',item.owner)).length,1);
});
