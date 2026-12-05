// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import test,{before,after,beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {randomUUID,randomBytes} from 'node:crypto';
import express from 'express';
import {PrismaClient} from '@prisma/client';
const folder=mkdtempSync(join(tmpdir(),'oneway-schedules-')),database='file:'+join(folder,'test.db');
writeFileSync(join(folder,'test.db'),'');
process.env.DATABASE_URL=database;process.env.NODE_ENV='test';process.env.FIELD_ENCRYPTION_ENABLED='true';process.env.FIELD_ENCRYPTION_MASTER_KEY_BASE64=randomBytes(32).toString('base64');
let db:PrismaClient,service:typeof import('../src/services/ChatScheduledDelivery'),server:ReturnType<express.Express['listen']>,base:string,now=Date.now();
const notices:any[]=[];
let afterTestAuthentication:(()=>Promise<void>)|undefined;
before(async()=>{
 const setup=spawnSync(process.execPath,[resolve('node_modules/prisma/build/index.js'),'db','push','--skip-generate','--schema','prisma/schema.prisma'],{env:process.env,encoding:'utf8'});assert.equal(setup.status,0,setup.stderr);
 db=new PrismaClient({datasources:{db:{url:database}}});service=await import('../src/services/ChatScheduledDelivery');await service.ensureChatScheduledDelivery(db);
 await db.$executeRawUnsafe('CREATE TABLE "ScheduledMessage" ("id" TEXT PRIMARY KEY,"body" TEXT,"scheduledFor" DATETIME,"status" TEXT)');
 const {chatSchedulesRouter}=await import('../src/routes/chatSchedules'),app=express();app.use(express.json());app.use('/schedules',chatSchedulesRouter({db,clock:()=>now,authenticate:async(r,s,n)=>{try{const owner=r.header('x-test-user');if(!owner){s.status(401).end();return;}const sender=await db.user.findUnique({where:{id:owner},select:{passwordChangedAt:true}});Object.assign(r,{userId:owner,authMode:'jwt',validatedPasswordVersion:sender?.passwordChangedAt?.getTime()??null});await afterTestAuthentication?.();n();}catch(error){n(error);}}}));
 server=app.listen(0,'127.0.0.1');await new Promise<void>(r=>server.once('listening',r));base='http://127.0.0.1:'+(server.address() as any).port+'/schedules';
});
beforeEach(async()=>{now=Date.now();notices.length=0;afterTestAuthentication=undefined;await db.$executeRawUnsafe('DELETE FROM "ChatScheduledDeliveryV1"');await db.$executeRawUnsafe('DELETE FROM "ScheduledMessage"');});
after(async()=>{if(server)await new Promise<void>(r=>server.close(()=>r()));await db?.$disconnect();rmSync(folder,{recursive:true,force:true});});
const request=async(owner:string,path='',method='GET',body?:unknown)=>{const response=await fetch(base+path,{method,headers:{...(owner?{'x-test-user':owner}:{}),...(body?{'content-type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});return{status:response.status,data:await response.json().catch(()=>null)};};
async function pair(){const owner=randomUUID(),peer=randomUUID(),outsider=randomUUID();for(const id of [owner,peer,outsider])await db.user.create({data:{id,displayName:'Synthetic schedule test'}});for(const [userId,contactUserId]of [[owner,peer],[peer,owner]])await db.oneWayContact.create({data:{userId,contactUserId,status:'connected'}});return{owner,peer,outsider};}
const intent=(peerId:string,extra:Record<string,unknown>={})=>({id:randomUUID(),peerId,body:'Synthetic scheduled body ✓',scheduledFor:new Date(now+60000).toISOString(),expirationMode:'inherit',...extra});
const dispatch=()=>service.dispatchChatSchedules(db,notice=>{notices.push(notice);},now);

test('explicit schedule persists encrypted content, dispatches once after restart/concurrent workers, and retains exact retry identity',async()=>{
 const p=await pair(),input=intent(p.peer);assert.equal((await request('', '', 'POST',input)).status,401);
 const queued=await request(p.owner,'','POST',input);assert.equal(queued.status,201,JSON.stringify(queued.data));assert.equal(queued.data.schedule.status,'scheduled');
 const raw=(await db.$queryRawUnsafe<any[]>('SELECT * FROM "ChatScheduledDeliveryV1" WHERE "id"=?',input.id))[0];assert.doesNotMatch(JSON.stringify(raw,(_k,v)=>typeof v==='bigint'?String(v):v),/Synthetic scheduled body/);
 assert.equal((await request(p.owner,'?peerId='+p.peer)).data.schedules[0].body,input.body);
 assert.deepEqual((await request(p.outsider)).data.schedules,[]);
 assert.equal((await request(p.owner,'','POST',input)).data.schedule.id,input.id);
 assert.equal((await request(p.owner,'','POST',{...input,body:'changed'})).status,409);
 assert.equal(await dispatch(),0);assert.equal(await db.message.count({where:{id:input.id}}),0);
 now+=60000;
 // A fresh Prisma connection represents a restarted process using the same queue.
 const restarted=new PrismaClient({datasources:{db:{url:database}}});
 try{await Promise.all([service.dispatchChatSchedules(restarted,n=>{notices.push(n);},now),dispatch()]);}finally{await restarted.$disconnect();}
 assert.equal(await db.message.count({where:{id:input.id}}),1);assert.equal(notices.length,1);assert.equal(notices[0].message.body,input.body);
 assert.equal((await db.messageReceipt.findFirstOrThrow({where:{messageId:input.id}})).userId,p.peer);
 assert.equal((await db.message.findUniqueOrThrow({where:{id:input.id}})).expiresAt,null);
 assert.equal((await request(p.owner,'','POST',input)).data.schedule.status,'sent');assert.equal((await request(p.owner,'/'+input.id,'DELETE')).status,409);
 assert.equal(await dispatch(),0);assert.equal((await db.$queryRawUnsafe<any[]>('SELECT "body" FROM "ChatScheduledDeliveryV1" WHERE "id"=?',input.id))[0].body,'');
});

test('cancel is owner-scoped, idempotent and prevents all later dispatch',async()=>{
 const p=await pair(),input=intent(p.peer);await request(p.owner,'','POST',input);
 assert.equal((await request(p.outsider,'/'+input.id,'DELETE')).status,404);
 assert.equal((await request(p.owner,'/'+input.id,'DELETE')).data.schedule.status,'canceled');
 assert.equal((await request(p.owner,'/'+input.id,'DELETE')).data.schedule.status,'canceled');
 now+=60000;assert.equal(await dispatch(),0);assert.equal(await db.message.count({where:{id:input.id}}),0);
});

test('unapproved targets and native conversations are refused at enqueue; legacy scheduling rows never dispatch',async()=>{
 const p=await pair();assert.equal((await request(p.owner,'','POST',intent(p.outsider))).status,403);
 const conversation=await db.conversation.create({data:{type:'direct',nativeE2EERequired:true,participants:{create:[{userId:p.owner},{userId:p.peer}]}}});
 assert.equal((await request(p.owner,'','POST',intent(p.peer))).status,409);
 // A second legacy conversation cannot be selected to bypass the native one.
 await db.conversation.create({data:{type:'direct',participants:{create:[{userId:p.owner},{userId:p.peer}]}}});assert.equal((await request(p.owner,'','POST',intent(p.peer))).status,409);
 const id=randomUUID();await db.$executeRawUnsafe('INSERT INTO "ScheduledMessage" VALUES (?,?,?,?)',id,'Unapproved old row',new Date(now-10000),'scheduled');
 assert.equal(await dispatch(),0);assert.equal(await db.message.count({where:{id}}),0);assert.equal((await db.$queryRawUnsafe<any[]>('SELECT "status" FROM "ScheduledMessage" WHERE "id"=?',id))[0].status,'scheduled');
 assert.ok(conversation.id);
});

test('removed contacts, account changes, password changes and new encryption requirements stop queued plaintext',async()=>{
 for(const scenario of ['contact','account','password','native']){
  const p=await pair(),input=intent(p.peer);assert.equal((await request(p.owner,'','POST',input)).status,201);
  const row=(await db.$queryRawUnsafe<any[]>('SELECT * FROM "ChatScheduledDeliveryV1" WHERE "id"=?',input.id))[0];
  if(scenario==='contact')await db.oneWayContact.update({where:{userId_contactUserId:{userId:p.peer,contactUserId:p.owner}},data:{status:'blocked'}});
  if(scenario==='account')await db.user.update({where:{id:p.owner},data:{accountStatus:'suspended'}});
  if(scenario==='password')await db.user.update({where:{id:p.owner},data:{passwordChangedAt:new Date(now+1)}});
  if(scenario==='native')await db.conversation.update({where:{id:row.conversationId},data:{nativeE2EERequired:true}});
  now+=60000;await dispatch();assert.equal(await db.message.count({where:{id:input.id}}),0);
  const status=(await request(p.owner)).data.schedules.find((s:any)=>s.id===input.id);assert.equal(status.status,'failed');assert.ok(status.reason);
 }
});

test('current stricter after-read settings override an older queued keep request',async()=>{
 const p=await pair(),input=intent(p.peer,{expirationMode:'off'});await request(p.owner,'','POST',input);
 const row=(await db.$queryRawUnsafe<any[]>('SELECT * FROM "ChatScheduledDeliveryV1" WHERE "id"=?',input.id))[0];
 await db.conversation.update({where:{id:row.conversationId},data:{expirationMode:'after_read',expirationDurationSeconds:120}});
 now+=60000;assert.equal(await dispatch(),1);const sent=await db.message.findUniqueOrThrow({where:{id:input.id}});
 assert.equal(sent.expirationMode,'after_read');assert.equal(sent.expirationDurationSeconds,120);assert.equal(sent.readAt,null);assert.equal(sent.expiresAt,null);
});

test('invalid times and policy input are rejected, and expired or corrupt jobs fail without sending',async()=>{
 const p=await pair();assert.equal((await request(p.owner,'','POST',intent(p.peer,{scheduledFor:new Date(now).toISOString()}))).status,400);
 assert.equal((await request(p.owner,'','POST',intent(p.peer,{expirationMode:'after_read'}))).status,400);
 const old=intent(p.peer);await request(p.owner,'','POST',old);now+=25*3600000;await dispatch();assert.equal(await db.message.count({where:{id:old.id}}),0);assert.equal((await request(p.owner)).data.schedules.find((s:any)=>s.id===old.id).reason,'schedule_expired');
 const corrupt=intent(p.peer);await request(p.owner,'','POST',corrupt);await db.$executeRawUnsafe('UPDATE "ChatScheduledDeliveryV1" SET "body"=? WHERE "id"=?','',corrupt.id);now+=60000;await dispatch();assert.equal(await db.message.count({where:{id:corrupt.id}}),0);assert.equal((await request(p.owner)).data.schedules.find((s:any)=>s.id===corrupt.id).reason,'schedule_content_unavailable');
});


test('authenticated original intent refuses retargeting, early delivery, and changed privacy metadata',async()=>{
 for(const scenario of ['recipient','time','policy','createdAt','passwordVersion','key']){
  const p=await pair(),input=intent(p.peer);assert.equal((await request(p.owner,'','POST',input)).status,201);
  if(scenario==='recipient'){
   for(const [userId,contactUserId]of [[p.owner,p.outsider],[p.outsider,p.owner]])await db.oneWayContact.create({data:{userId,contactUserId,status:'connected'}});
   const other=await db.conversation.create({data:{type:'direct',participants:{create:[{userId:p.owner},{userId:p.outsider}]}}});
   await db.$executeRawUnsafe('UPDATE "ChatScheduledDeliveryV1" SET "peerId"=?,"conversationId"=? WHERE "id"=?',p.outsider,other.id,input.id);
  }
  if(scenario==='time')await db.$executeRawUnsafe('UPDATE "ChatScheduledDeliveryV1" SET "scheduledForMs"=? WHERE "id"=?',now,input.id);
  if(scenario==='policy')await db.$executeRawUnsafe('UPDATE "ChatScheduledDeliveryV1" SET "expirationMode"=? WHERE "id"=?','off',input.id);
  if(scenario==='createdAt')await db.$executeRawUnsafe('UPDATE "ChatScheduledDeliveryV1" SET "createdAtMs"=? WHERE "id"=?',now-1,input.id);
  if(scenario==='passwordVersion')await db.$executeRawUnsafe('UPDATE "ChatScheduledDeliveryV1" SET "passwordVersionMs"=? WHERE "id"=?',now,input.id);
  if(scenario==='key')await db.$executeRawUnsafe('UPDATE "ChatScheduledDeliveryV1" SET "retryKey"=? WHERE "id"=?','invalid',input.id);
  if(scenario!=='time')now+=60000;
  assert.equal(await dispatch(),0);assert.equal(await db.message.count({where:{id:input.id}}),0);
  const row=(await db.$queryRawUnsafe<any[]>('SELECT "status","reason","body" FROM "ChatScheduledDeliveryV1" WHERE "id"=?',input.id))[0];
  assert.equal(row.status,'failed',scenario);assert.equal(row.reason,scenario==='passwordVersion'?'sign_in_changed':'schedule_content_unavailable',scenario);assert.equal(row.body,'');
 }
});


test('exact password epoch revokes pending authority despite clock rollback',async()=>{
 for(const initialVersion of [null,now-10000]){
  const p=await pair();if(initialVersion!==null)await db.user.update({where:{id:p.owner},data:{passwordChangedAt:new Date(initialVersion)}});
  const input=intent(p.peer);assert.equal((await request(p.owner,'','POST',input)).status,201);
  // A reset can have an earlier clock value than creation or the old epoch.
  await db.user.update({where:{id:p.owner},data:{passwordChangedAt:new Date(now-20000)}});
  now+=60000;assert.equal(await dispatch(),0);assert.equal(await db.message.count({where:{id:input.id}}),0);
  const row=(await db.$queryRawUnsafe<any[]>('SELECT "status","reason","body" FROM "ChatScheduledDeliveryV1" WHERE "id"=?',input.id))[0];
  assert.equal(row.status,'failed');assert.equal(row.reason,'sign_in_changed');assert.equal(row.body,'');
 }
});

test('password reset between validated authentication and enqueue cannot authorize a schedule',async()=>{
 const p=await pair(),input=intent(p.peer);
 afterTestAuthentication=async()=>{afterTestAuthentication=undefined;await db.user.update({where:{id:p.owner},data:{passwordChangedAt:new Date(now-1000)}});};
 const result=await request(p.owner,'','POST',input);assert.equal(result.status,401);assert.equal(result.data.error,'session_expired');
 assert.equal((await db.$queryRawUnsafe<any[]>('SELECT "id" FROM "ChatScheduledDeliveryV1" WHERE "id"=?',input.id)).length,0);
 now+=60000;assert.equal(await dispatch(),0);assert.equal(await db.message.count({where:{id:input.id}}),0);
});


test('unchanged non-null password epoch permits delivery and clearing the epoch revokes it',async()=>{
 for(const reset of [false,true]){
  const p=await pair();await db.user.update({where:{id:p.owner},data:{passwordChangedAt:new Date(now-1000)}});
  const input=intent(p.peer);assert.equal((await request(p.owner,'','POST',input)).status,201);
  if(reset)await db.user.update({where:{id:p.owner},data:{passwordChangedAt:null}});
  now+=60000;assert.equal(await dispatch(),reset?0:1);assert.equal(await db.message.count({where:{id:input.id}}),reset?0:1);
 }
});
