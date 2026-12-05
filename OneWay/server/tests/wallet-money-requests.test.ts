// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import {before,after,beforeEach,test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import express from 'express';
import jwt from 'jsonwebtoken';
import {PrismaClient} from '@prisma/client';

const folder=mkdtempSync(join(tmpdir(),'oneway-wallet-requests-')),database='file:'+join(folder,'synthetic.db'),secret=randomBytes(48).toString('hex');
process.env.DATABASE_URL=database;process.env.NODE_ENV='test';process.env.JWT_AUTH_REQUIRED='false';process.env.JWT_SECRET=secret;
process.env.FIELD_ENCRYPTION_ENABLED='true';process.env.FIELD_ENCRYPTION_MASTER_KEY_BASE64=randomBytes(32).toString('base64');
delete process.env.ONEWAY_DEV_AUTH_TOKEN;delete process.env.STRIPE_SECRET_KEY;
const db=new PrismaClient({datasources:{db:{url:database}}});
let server:ReturnType<express.Express['listen']>,base='',now=Date.now(),service:typeof import('../src/services/wallet/WalletMoneyRequests');
const token=(owner:string,extra:Record<string,unknown>={})=>jwt.sign(extra,secret,{subject:owner,expiresIn:3600});
const request=async(owner:string,path:string,method='GET',body?:unknown,extraHeaders:Record<string,string>={},rawToken?:string)=>{
 const response=await fetch(base+path,{method,headers:{'content-type':'application/json',...(owner?{authorization:'Bearer '+(rawToken??token(owner))}:{}),...extraHeaders},body:body===undefined?undefined:JSON.stringify(body)});
 return{status:response.status,cache:response.headers.get('cache-control'),data:await response.json()};
};
async function pair(){
 const owner=randomUUID(),peer=randomUUID(),other=randomUUID();
 for(const [index,id]of [owner,peer,other].entries()){
  await db.user.create({data:{id,displayName:'Synthetic Wallet '+index,identity:{create:{onewayId:'synthetic-'+id.slice(0,8),emailAlias:id+'@synthetic.invalid'}}}});
  await db.socialProfile.create({data:{userId:id,handle:'synthetic_'+id,displayName:'Synthetic Wallet '+index}});
 }
 for(const [userId,contactUserId]of [[owner,peer],[peer,owner]])await db.oneWayContact.create({data:{userId,contactUserId,status:'connected'}});
 return{owner,peer,other};
}
const input=(recipientUserId:string,extra:Record<string,unknown>={})=>({id:randomUUID(),recipientUserId,amountMinor:1234,currency:'USD',reason:'Synthetic private note ✓',...extra});
before(async()=>{
 writeFileSync(join(folder,'synthetic.db'),'');
 const setup=spawnSync(process.execPath,[resolve('node_modules/prisma/build/index.js'),'db','push','--skip-generate','--schema','prisma/schema.prisma'],{env:process.env,encoding:'utf8'});assert.equal(setup.status,0,setup.stderr);
 global.__prisma=db;
 service=await import('../src/services/wallet/WalletMoneyRequests');await service.ensureWalletMoneyRequests(db);
 const app=express();app.use(express.json());app.use('/api/wallet',(await import('../src/routes/wallet')).walletRouter({prisma:db,clock:()=>now}));
 server=app.listen(0,'127.0.0.1');await new Promise<void>(done=>server.once('listening',done));base='http://127.0.0.1:'+(server.address() as any).port+'/api/wallet';
});
beforeEach(async()=>{now=Date.now();delete process.env.ONEWAY_WALLET_REQUEST_MAX_MINOR;await db.$executeRawUnsafe('DELETE FROM "WalletMoneyRequestV1"');});
after(async()=>{if(server){server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));}await db.$disconnect();delete global.__prisma;rmSync(folder,{recursive:true,force:true});});

test('financial Wallet access requires a real active JWT, never a development ID',async()=>{
 const p=await pair();
 for(const auth of [{},{'x-dev-user-id':p.owner},{authorization:'Bearer dev:'+p.owner}])assert.equal((await request('','/requests','GET',undefined,auth)).status,401);
 assert.equal((await request(p.owner,'/requests','GET',undefined,{},jwt.sign({},'wrong-synthetic-key',{subject:p.owner}))).status,401);
 assert.equal((await request(randomUUID(),'/requests')).status,401);
 assert.equal((await request(p.owner,'/requests')).status,200);
 await db.user.update({where:{id:p.owner},data:{loginDisabledAt:new Date()}});
 assert.equal((await request(p.owner,'/limits')).status,401);
});

test('approved request is encrypted, survives restart and appears only in the two participants inboxes',async()=>{
 const p=await pair(),packet=input(p.peer),created=await request(p.owner,'/requests','POST',packet);
 assert.equal(created.status,201,JSON.stringify(created.data));assert.equal(created.cache,'private, no-store');
 assert.equal(created.data.request.id,packet.id);assert.equal(created.data.request.direction,'outgoing');assert.equal(created.data.request.status,'pending');assert.equal(created.data.request.reason,packet.reason);
 const row=(await db.$queryRawUnsafe<any[]>('SELECT * FROM "WalletMoneyRequestV1" WHERE "id"=?',packet.id))[0];
 assert.equal(row.sealedIntent.includes(packet.reason),false);assert.equal(Object.hasOwn(row,'amountMinor'),false);
 assert.match(row.sealedIntent,/"alg":"aes-256-gcm"/);
 const restarted=new PrismaClient({datasources:{db:{url:database}}});
 try{const inbox=await service.listWalletMoneyRequests(restarted,p.peer,null,now);assert.equal(inbox.length,1);assert.equal(inbox[0].direction,'incoming');assert.equal(inbox[0].requesterName,'Synthetic Wallet 0');assert.match(inbox[0].requesterHandle??'',/^@synthetic-/);}
 finally{await restarted.$disconnect();}
 assert.deepEqual((await request(p.other,'/requests')).data.requests,[]);
 assert.equal((await request(p.peer,'/requests')).data.requests[0].reason,packet.reason);
});

test('stable exact retries create one request and changed immutable intent never reuses it',async()=>{
 const p=await pair(),packet=input(p.peer);
 const responses=await Promise.all([request(p.owner,'/requests','POST',packet),request(p.owner,'/requests','POST',packet)]);
 assert.deepEqual(responses.map(r=>r.status),[201,201]);assert.equal((await request(p.owner,'/requests')).data.requests.length,1);
 for(const changed of [{amountMinor:1235},{reason:'changed'},{expiresAt:new Date(now+3600000).toISOString()},{recipientUserId:p.other}]){
  assert.equal((await request(p.owner,'/requests','POST',{...packet,...changed})).status,409);
 }
 assert.equal((await request(p.peer,'/requests','POST',{...packet,recipientUserId:p.owner})).status,409);
});

test('independent API processes share exact retries and the rolling daily quota atomically',async()=>{
 const p=await pair(),packet=input(p.peer),restarted=new PrismaClient({datasources:{db:{url:database}}});
 try{
  const exact=await Promise.all([service.createWalletMoneyRequest(db,p.owner,packet as any,null,now),service.createWalletMoneyRequest(restarted,p.owner,packet as any,null,now)]);
  assert.equal(exact[0].id,exact[1].id);
  for(let i=1;i<9;i++)await service.createWalletMoneyRequest(db,p.owner,input(p.peer) as any,null,now);
  const competing=await Promise.allSettled([service.createWalletMoneyRequest(db,p.owner,input(p.peer) as any,null,now),service.createWalletMoneyRequest(restarted,p.owner,input(p.peer) as any,null,now)]);
  assert.equal(competing.filter(value=>value.status==='fulfilled').length,1);
  const refused=competing.find(value=>value.status==='rejected') as PromiseRejectedResult;
  assert.equal(refused.reason.code,'wallet_request_daily_limit');
  assert.equal((await request(p.owner,'/requests')).data.requests.length,10);
 }finally{await restarted.$disconnect();}
});

test('decline and cancellation are owned, durable, idempotent and cannot falsely succeed for unknown records',async()=>{
 const p=await pair(),packet=input(p.peer);await request(p.owner,'/requests','POST',packet);
 for(const [actor,action]of [[p.owner,'decline'],[p.peer,'cancel'],[p.other,'cancel'],[p.other,'decline']])assert.equal((await request(actor,'/requests/'+packet.id+'/'+action,'POST',{})).status,404);
 assert.equal((await request(p.peer,'/requests/'+randomUUID()+'/decline','POST',{})).status,404);
 const declined=await request(p.peer,'/requests/'+packet.id+'/decline','POST',{});assert.equal(declined.data.request.status,'declined');assert.equal(declined.data.request.reason,null);
 assert.equal((await request(p.peer,'/requests/'+packet.id+'/decline','POST',{})).data.request.status,'declined');
 assert.equal((await request(p.owner,'/requests/'+packet.id+'/cancel','POST',{})).status,409);
 const another=input(p.peer);await request(p.owner,'/requests','POST',another);
 assert.equal((await request(p.owner,'/requests/'+another.id+'/cancel','POST',{})).data.request.status,'canceled');
 assert.equal((await request(p.owner,'/requests/'+another.id+'/cancel','POST',{})).data.request.status,'canceled');
 const listed=(await request(p.peer,'/requests')).data.requests;assert.equal(listed.find((r:any)=>r.id===another.id).status,'canceled');
});

test('new requests require reciprocal active contacts and strict bounded USD values',async()=>{
 const p=await pair();
 assert.equal((await request(p.owner,'/requests','POST',input(p.other))).status,403);
 assert.equal((await request(p.owner,'/requests','POST',input(p.owner))).status,403);
 for(const invalid of [{amountMinor:0},{amountMinor:-1},{amountMinor:1.25},{amountMinor:Number.MAX_SAFE_INTEGER+1},{amountMinor:1000001},{currency:'EUR'},{reason:'x'.repeat(281)},{id:'bad'},{recipient:'old-unresolved-name'}])assert.equal((await request(p.owner,'/requests','POST',input(p.peer,invalid))).status,400);
 for(const expiresAt of [new Date(now).toISOString(),new Date(now+31*86400000).toISOString()])assert.equal((await request(p.owner,'/requests','POST',input(p.peer,{expiresAt}))).status,400);
 process.env.ONEWAY_WALLET_REQUEST_MAX_MINOR='100';
 assert.equal((await request(p.owner,'/limits')).data.limits.paymentRequest.maxAmountMinor,100);
 assert.equal((await request(p.owner,'/requests','POST',input(p.peer,{amountMinor:101}))).status,400);
 process.env.ONEWAY_WALLET_REQUEST_MAX_MINOR='0';
 assert.equal((await request(p.owner,'/limits')).data.limits.paymentRequest.status,'unavailable');
 assert.equal((await request(p.owner,'/requests','POST',input(p.peer,{amountMinor:1}))).status,503);
 delete process.env.ONEWAY_WALLET_REQUEST_MAX_MINOR;
 await db.oneWayContact.update({where:{userId_contactUserId:{userId:p.peer,contactUserId:p.owner}},data:{status:'pending'}});
 assert.equal((await request(p.owner,'/requests','POST',input(p.peer))).status,403);
});

test('contact removal, visibility, account changes and password epochs revoke pending requests',async()=>{
 for(const scenario of ['contact','socialBlock','hidden','account','password','passwordCleared']){
  const p=await pair();const version=scenario==='passwordCleared'?now-1000:null;
  if(version!==null)await db.user.update({where:{id:p.peer},data:{passwordChangedAt:new Date(version)}});
  const packet=input(p.peer);assert.equal((await request(p.owner,'/requests','POST',packet)).status,201);
  if(scenario==='contact')await db.oneWayContact.delete({where:{userId_contactUserId:{userId:p.peer,contactUserId:p.owner}}});
  if(scenario==='socialBlock')await db.socialBlock.create({data:{blockerId:p.peer,blockedId:p.owner}});
  if(scenario==='hidden')await db.user.update({where:{id:p.peer},data:{publicProfileHiddenAt:new Date(now)}});
  if(scenario==='account')await db.user.update({where:{id:p.peer},data:{accountStatus:'suspended'}});
  if(scenario==='password')await db.user.update({where:{id:p.peer},data:{passwordChangedAt:new Date(now-10000)}});
  if(scenario==='passwordCleared')await db.user.update({where:{id:p.peer},data:{passwordChangedAt:null}});
  const listed=await request(p.owner,'/requests');assert.equal(listed.status,200);assert.equal(listed.data.requests[0].status,'revoked',scenario);assert.equal(listed.data.requests[0].reason,null);
  assert.equal((await request(p.owner,'/requests/'+packet.id+'/cancel','POST',{})).status,409);
 }
});

test('expiry cannot resurrect after clock rollback and canceled requests still consume the real daily limit',async()=>{
 const p=await pair(),packet=input(p.peer,{expiresAt:new Date(now+1000).toISOString()});await request(p.owner,'/requests','POST',packet);now+=1001;
 assert.equal((await request(p.peer,'/requests')).data.requests[0].status,'expired');now-=2000;
 assert.equal((await request(p.owner,'/requests')).data.requests[0].status,'expired');
 for(let i=1;i<10;i++){
  const next=input(p.peer);assert.equal((await request(p.owner,'/requests','POST',next)).status,201);
  assert.equal((await request(p.owner,'/requests/'+next.id+'/cancel','POST',{})).status,200);
 }
 const rejected=await request(p.owner,'/requests','POST',input(p.peer));assert.equal(rejected.status,429);assert.equal(rejected.data.error,'wallet_request_daily_limit');
});

test('refused expired actions still commit expiry so a clock rollback cannot resurrect them',async()=>{
 const p=await pair(),packet=input(p.peer,{expiresAt:new Date(now+1000).toISOString()});await request(p.owner,'/requests','POST',packet);now+=1001;
 assert.equal((await request(p.owner,'/requests/'+packet.id+'/cancel','POST',{})).status,409);
 now-=2000;assert.equal((await request(p.peer,'/requests')).data.requests[0].status,'expired');
});

test('pending request limit is enforced independently of elapsed daily windows',async()=>{
 const p=await pair(),start=now,expiresAt=new Date(start+30*86400000).toISOString();
 for(let i=0;i<100;i++)await service.createWalletMoneyRequest(db,p.owner,input(p.peer,{expiresAt}) as any,null,start+Math.floor(i/10)*(86400000+1));
 const later=start+10*(86400000+1);
 await assert.rejects(service.createWalletMoneyRequest(db,p.owner,input(p.peer,{expiresAt}) as any,null,later),(error:any)=>error.code==='wallet_request_pending_limit');
 assert.equal((await service.listWalletMoneyRequests(db,p.owner,null,later)).length,100);
});

test('missing field-encryption admission cannot fall back to plaintext or touch a database',()=>{
 const script=`const assert=require('node:assert/strict');const s=require('./src/services/wallet/WalletMoneyRequests.ts');(async()=>{assert.equal(s.walletRequestLimits().status,'unavailable');await assert.rejects(s.createWalletMoneyRequest({},'33333333-3333-4333-8333-333333333333',{id:'11111111-1111-4111-8111-111111111111',recipientUserId:'22222222-2222-4222-8222-222222222222',amountMinor:1,currency:'USD',reason:'No plaintext'},null),e=>e.code==='wallet_request_encryption_unavailable');})().catch(e=>{console.error(e);process.exitCode=1;});`;
 const checked=spawnSync(process.execPath,['--import','tsx','-e',script],{env:{...process.env,FIELD_ENCRYPTION_ENABLED:'false'},encoding:'utf8'});
 assert.equal(checked.status,0,checked.stderr);
});

test('authenticated immutable recipient and expiry metadata cannot be retargeted or extended',async()=>{
 for(const column of ['recipientUserId','expiresAtMs','requesterUserId','sealedIntent']){
  const p=await pair(),packet=input(p.peer);await request(p.owner,'/requests','POST',packet);
  const value=column==='expiresAtMs'?now+40*86400000:column==='sealedIntent'?'invalid encrypted intent':p.other;
  await db.$executeRawUnsafe('UPDATE "WalletMoneyRequestV1" SET "'+column+'"=? WHERE "id"=?',value,packet.id);
  const listed=await request(column==='requesterUserId'?p.other:p.owner,'/requests');assert.equal(listed.status,503);assert.equal(listed.data.error,'wallet_request_temporarily_unavailable');assert.equal(JSON.stringify(listed.data).includes(packet.reason),false);
 }
});

test('password change during authentication/creation refuses stale epoch and clearing a JWT epoch cannot retain financial authority',async()=>{
 const p=await pair();await db.user.update({where:{id:p.owner},data:{passwordChangedAt:new Date(now-1000)}});
 await assert.rejects(service.createWalletMoneyRequest(db,p.owner,input(p.peer) as any,null,now),(error:any)=>error.code==='session_expired');
 const old=token(p.owner,{pwd:now-1000});await db.user.update({where:{id:p.owner},data:{passwordChangedAt:null}});
 assert.equal((await request(p.owner,'/requests','GET',undefined,{},old)).status,401);
 assert.equal((await request(p.owner,'/requests')).status,200);
});

test('no fake money, provider or security success is reported by unsupported Wallet actions',async()=>{
 const p=await pair(),ready=await request(p.owner,'/readiness');
 assert.equal(ready.data.readiness.moneyTransfers.available,false);assert.equal(ready.data.readiness.moneyTransfers.merchantStripeIsTransferApproval,false);assert.equal(ready.data.readiness.moneyMovementEnabled,false);
 assert.equal((await request(p.owner,'/limits')).data.limits.paymentRequest.status,'available');
 for(const [path,method,body]of [
  ['/send','POST',{amountMinor:100,recipient:p.peer}],['/requests/'+randomUUID()+'/pay','POST',{}],['/deposits/session','POST',{}],['/withdrawals','POST',{}],
  ['/payouts','POST',{}],['/bank-accounts/session','POST',{}],['/verification/session','POST',{}],['/payment-methods/session','POST',{}],
  ['/payment-methods/pm_synthetic','DELETE',undefined],['/payment-methods/pm_synthetic/default','PATCH',{}],['/security','PATCH',{}],['/freeze','POST',{}],['/unfreeze-request','POST',{}]
 ] as const)assert.equal((await request(p.owner,path,method,body)).status,503,path);
 const security=(await request(p.owner,'/security')).data.security;assert.equal(security.moneyMovementEnabled,false);assert.equal(security.biometricEnforcementVerified,false);
 assert.equal(await db.order.count(),0);assert.equal(await db.message.count(),0);
});
