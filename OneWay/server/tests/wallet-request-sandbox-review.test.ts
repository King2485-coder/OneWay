// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import {before,after,test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';import {spawnSync} from 'node:child_process';
import {PrismaClient} from '@prisma/client';import bcrypt from 'bcryptjs';import jwt from 'jsonwebtoken';
import {createWalletMoneyRequest,transitionWalletMoneyRequest} from '../src/services/wallet/WalletMoneyRequests';
import {reconcileTransfer} from '../src/services/wallet/WalletTransferLifecycle';
import {updateTransfer} from '../src/services/wallet/WalletTransferJournal';
import {WalletWorkspaceService} from '../src/services/wallet/WalletWorkspace';
import {loadTransfer} from '../src/services/wallet/WalletTransferJournal';
import {sandboxPaymentEnabled} from '../src/services/wallet/WalletSandboxPayments';
const folder=mkdtempSync(join(tmpdir(),'oneway-payment-approval-')),database='file:'+join(folder,'synthetic.db');
process.env.DATABASE_URL=database;process.env.JWT_SECRET=randomBytes(48).toString('hex');process.env.JWT_AUTH_REQUIRED='true';
process.env.NODE_ENV='test';process.env.FIELD_ENCRYPTION_ENABLED='true';process.env.FIELD_ENCRYPTION_MASTER_KEY_BASE64=randomBytes(32).toString('base64');
const db=new PrismaClient({datasources:{db:{url:database}}});global.__prisma=db;
before(()=>{writeFileSync(join(folder,'synthetic.db'),'');const result=spawnSync(process.execPath,[resolve('node_modules/prisma/build/index.js'),'db','push','--skip-generate','--schema','prisma/schema.prisma'],{env:{...process.env,DATABASE_URL:database},encoding:'utf8'});assert.equal(result.status,0,result.stderr);});
after(async()=>{delete global.__prisma;await db.$disconnect();rmSync(folder,{recursive:true,force:true});});
async function fixture(){
 const owner=randomUUID(),recipient=randomUUID(),accountId=randomUUID(),senderCustomer=randomUUID(),recipientCustomer=randomUUID(),source=randomUUID(),destination=randomUUID();
 const passwordHash=await bcrypt.hash('fictional-payment-password',4);
 for(const id of [owner,recipient])await db.user.create({data:{id,displayName:'Fictional payment tester',passwordHash}});
 for(const [userId,contactUserId]of [[owner,recipient],[recipient,owner]])await db.oneWayContact.create({data:{userId,contactUserId,status:'connected'}});
 let time=Date.now(),enabled=true,posts=0,registrations=0,registerFails=false,allRegisterFails=false,lostResponse=false,readFails=false;
 const allowed=new Set([owner,recipient]),customerStatus=new Map([[senderCustomer,'verified'],[recipientCustomer,'verified']]);
 const customers=new Map([[senderCustomer,owner],[recipientCustomer,recipient]]),banks=new Map([[senderCustomer,source],[recipientCustomer,destination]]),removed=new Set<string>(),transfers=new Map<string,any>();
 let beforeProof:(()=>Promise<void>)|null=null,beforePost:(()=>Promise<void>)|null=null;
 const provider={environment:'sandbox' as 'sandbox'|'production',accountId,
  async verifyAccountBinding(){return{environment:this.environment,accountId};},
  async getCustomer(id:string){return{id,type:'personal',status:customerStatus.get(id)!,correlationId:customers.get(id)!};},
  async listFundingSources(id:string){return[{id:banks.get(id)!,type:'bank',status:'verified',name:'Fictional bank',removed:removed.has(banks.get(id)!)}];},
  async assertFundingSourceBelongsToCustomer(id:string,customer:string){if(beforeProof){const hook=beforeProof;beforeProof=null;await hook();}assert.equal(banks.get(customer),id);return{id,type:'bank',status:'verified',name:'Fictional bank',removed:removed.has(id)};},
  async createTransfer(input:any){posts++;const claimed=await loadTransfer(db,owner,input.correlationId);assert.equal(claimed?.status,'submitting');assert.equal(claimed?.intent.id,input.idempotencyKey);assert.equal(input.amountCents,100);assert.equal(input.sourceFundingSourceId,source);assert.equal(input.destinationFundingSourceId,destination);
   if(beforePost)await beforePost();const id=randomUUID();transfers.set(id,{...input,id,status:'pending'});if(lostResponse)throw Error('Simulated lost response');return{id,environment:'sandbox' as const,accountId,location:'https://api-sandbox.dwolla.com/transfers/'+id};},
  async getTransfer(id:string){if(readFails)throw Error('Simulated read failure');const t=transfers.get(id);return{...t,sourceCustomerId:senderCustomer,destinationCustomerId:recipientCustomer};}
 };
 const execution={enabled:(a:string,b:string,account:string)=>enabled&&account===accountId&&allowed.has(a)&&allowed.has(b)&&a!==b,
  provider:()=>provider,register:async(input:any)=>{registrations++;const state=await loadTransfer(db,input.ownerId,input.intentId);assert.equal(state?.providerTransferId,input.providerTransferId);if(allRegisterFails||registerFails&&input.providerTransferId!==null)throw Error('Simulated registration crash');return{registered:true};}};
 const make=(client=db)=>new WalletWorkspaceService(client,()=>provider as any,()=>time,undefined,execution);
 const service=make();await service.importSandboxCustomerForRehearsal(owner,null,senderCustomer,recipient);await service.importSandboxCustomerForRehearsal(recipient,null,recipientCustomer,owner);
 const createRequest=async(amountMinor=100,expiresAt?:string)=>createWalletMoneyRequest(db,recipient,{id:randomUUID(),recipientUserId:owner,amountMinor,currency:'USD',...(expiresAt?{expiresAt}:{})},null,time);
 const reviewRequest=async(requestId:string,id=randomUUID(),instance=service)=>{const snapshot=await instance.prepareRequestPayment(owner,null,requestId,id);return snapshot.approvals.find(a=>a.requestId===requestId&&a.expiresAt>time)??snapshot.approvals.find(a=>a.requestId===requestId)!;};
 const prepare=async(amountMinor=100,id=randomUUID())=>{const snapshot=await service.preparePayment(owner,null,{id,recipientUserId:recipient,amountMinor});return snapshot.approvals.find(a=>a.id===id)!;};
 const approve=(review:any,execute=true,password='fictional-payment-password',instance=service)=>instance.approvePayment(owner,null,review.id,review.digest,password,execute);
 return{owner,recipient,accountId,senderCustomer,recipientCustomer,source,destination,service,make,prepare,approve,createRequest,reviewRequest,provider,allowed,customers,banks,customerStatus,removed,execution,clock:()=>time,
  get posts(){return posts;},get registrations(){return registrations;},set enabled(v:boolean){enabled=v;},set lostResponse(v:boolean){lostResponse=v;},set readFails(v:boolean){readFails=v;},set registerFails(v:boolean){registerFails=v;},set allRegisterFails(v:boolean){allRegisterFails=v;},set beforeProof(v:(()=>Promise<void>)|null){beforeProof=v;},set beforePost(v:(()=>Promise<void>)|null){beforePost=v;},advance:(ms:number)=>{time+=ms;}};
}

test('request review derives authoritative payer, payee, amount and request ID without approval or POST',async()=>{
 const f=await fixture(),request=await f.createRequest(),id=randomUUID(),review=await f.reviewRequest(request.id,id);
 assert.equal(review.id,id);assert.equal(review.requestId,request.id);assert.equal(review.recipientUserId,f.recipient);assert.equal(review.amountMinor,100);assert.equal(review.sandboxExecutionEnabled,true);
 assert.equal(await loadTransfer(db,f.owner,id),null);assert.equal(f.posts,0);
 await f.approve(review);assert.equal(f.posts,1);assert.equal((await loadTransfer(db,f.owner,id))?.intent.requestId,request.id);
 const rows=await db.$queryRawUnsafe<any[]>('SELECT * FROM "WalletMoneyRequestV1" WHERE "id"=?',request.id);assert.equal(rows[0].status,'pending');assert.equal(await db.order.count(),0);
});
test('request reviews dedupe retries, concurrent different IDs and service restart durably',async()=>{
 const f=await fixture(),request=await f.createRequest();
 const second=new PrismaClient({datasources:{db:{url:database}}});
 try{const reviews=await Promise.all([f.reviewRequest(request.id,randomUUID()),f.reviewRequest(request.id,randomUUID(),f.make(second))]);
  assert.equal(reviews[0].id,reviews[1].id);assert.equal((await f.reviewRequest(request.id,randomUUID(),f.make(second))).id,reviews[0].id);
  assert.equal(f.posts,0);const rows=await db.$queryRawUnsafe<any[]>('SELECT * FROM "WalletRequestReviewV1" WHERE "requestId"=?',request.id);assert.equal(rows.length,1);assert.equal(rows[0].sealedState.includes(reviews[0].id),false);
 }finally{await second.$disconnect();}
});
test('an expired unsubmitted review needs a new explicit ID and cannot revive any prior approval',async()=>{
 const f=await fixture(),request=await f.createRequest(),old=await f.reviewRequest(request.id);f.advance(300001);
 await assert.rejects(f.reviewRequest(request.id,old.id),{code:'wallet_payment_review_expired'});
 const current=await f.reviewRequest(request.id);assert.notEqual(current.id,old.id);assert.equal(current.requestId,request.id);
 await assert.rejects(f.approve(old));assert.equal(f.posts,0);await f.approve(current);assert.equal(f.posts,1);
 assert.equal((await f.reviewRequest(request.id)).id,current.id);assert.equal(f.posts,1);
});
test('a submitted, uncertain, settled or returned request intent never produces another review or POST',async()=>{
 for(const outcome of ['pending','unknown','settled','returned']){
  const f=await fixture(),request=await f.createRequest(),review=await f.reviewRequest(request.id);if(outcome==='unknown')f.lostResponse=true;
  await f.approve(review);let state=(await loadTransfer(db,f.owner,review.id))!;
  if(outcome==='settled'||outcome==='returned'){
   state=await updateTransfer(db,f.owner,review.id,state.revision,s=>reconcileTransfer(s,{intent:s.intent,providerTransferId:s.providerTransferId!,status:'settled'}));
   if(outcome==='returned')await updateTransfer(db,f.owner,review.id,state.revision,s=>reconcileTransfer(s,{intent:s.intent,providerTransferId:s.providerTransferId!,status:'returned'}));
  }
  f.advance(300001);assert.equal((await f.reviewRequest(request.id,randomUUID(),f.make())).id,review.id);await f.approve(review,true,'fictional-payment-password',f.make());assert.equal(f.posts,1);
  assert.equal((await db.$queryRawUnsafe<any[]>('SELECT status FROM "WalletMoneyRequestV1" WHERE id=?',request.id))[0].status,'pending');assert.equal(await db.order.count(),0);
 }
});
test('request cancellation, decline, expiry, contact removal and either password epoch revoke review before approval',async()=>{
 for(const change of ['cancel','decline','expiry','contact','requester-password','payer-password','suspend']){
  const f=await fixture(),request=await f.createRequest(),review=await f.reviewRequest(request.id);
  if(change==='cancel')await transitionWalletMoneyRequest(db,f.recipient,request.id,'cancel',null,f.clock());
  if(change==='decline')await transitionWalletMoneyRequest(db,f.owner,request.id,'decline',null,f.clock());
  if(change==='expiry')f.advance(7*86400000+1);
  if(change==='contact')await db.oneWayContact.deleteMany({where:{userId:f.owner,contactUserId:f.recipient}});
  if(change==='requester-password'||change==='payer-password')await db.user.update({where:{id:change==='requester-password'?f.recipient:f.owner},data:{passwordChangedAt:new Date()}});
  if(change==='suspend')await db.user.update({where:{id:f.recipient},data:{accountStatus:'suspended'}});
  await assert.rejects(f.approve(review));assert.equal(f.posts,0);
 }
});
test('cancel, decline, expiry or contact removal during provider proof prevents the durable submission claim',async()=>{
 for(const change of ['cancel','decline','expiry','contact']){
  const f=await fixture(),request=await f.createRequest(100,new Date(f.clock()+10000).toISOString()),review=await f.reviewRequest(request.id);
  f.beforeProof=async()=>{
   if(change==='cancel')await transitionWalletMoneyRequest(db,f.recipient,request.id,'cancel',null,f.clock());
   if(change==='decline')await transitionWalletMoneyRequest(db,f.owner,request.id,'decline',null,f.clock());
   if(change==='expiry')f.advance(10001);
   if(change==='contact')await db.oneWayContact.deleteMany({where:{userId:f.owner,contactUserId:f.recipient}});
  };
  await assert.rejects(f.approve(review));assert.equal(f.posts,0);assert.equal((await loadTransfer(db,f.owner,review.id))?.status,'authorized');
 }
});
test('wrong payer, excessive amount, nonadmitted peer and invalid owned bank cannot prepare request approval',async()=>{
 const f=await fixture(),request=await f.createRequest();
 await assert.rejects(f.service.prepareRequestPayment(f.recipient,null,request.id,randomUUID()),{code:'wallet_request_not_found'});
 const large=await f.createRequest(101);await assert.rejects(f.reviewRequest(large.id),{code:'wallet_sandbox_amount_limit'});
 f.allowed.delete(f.recipient);await assert.rejects(f.reviewRequest(request.id),{code:'wallet_sandbox_execution_disabled'});f.allowed.add(f.recipient);
 f.customers.set(f.recipientCustomer,f.owner);await assert.rejects(f.reviewRequest(request.id),{code:'wallet_verified_banks_required'});assert.equal(f.posts,0);
});
test('request HTTP review requires JWT context, strict stored-only input and explicit password sandbox approval',async()=>{
 const express=(await import('express')).default,{walletWorkspaceRouter}=await import('../src/routes/walletWorkspace');
 const {walletFinancialErrorBoundary}=await import('../src/services/wallet/WalletFinancialRouter'),f=await fixture(),request=await f.createRequest();
 const {financialAccountAuth}=await import('../src/middleware/financialAccountAuth');
 const app=express();app.use(express.json());app.use(financialAccountAuth);
 app.use('/workspace',walletWorkspaceRouter(db,f.clock,()=>f.provider as any,undefined,f.execution));app.use(walletFinancialErrorBoundary);
 const server=app.listen(0,'127.0.0.1');await new Promise<void>(done=>server.once('listening',done));const base='http://127.0.0.1:'+(server.address() as {port:number}).port;
 const send=async(path:string,body:object,auth=true)=>{const r=await fetch(base+path,{method:'POST',headers:{'content-type':'application/json',...(auth?{authorization:'Bearer '+jwt.sign({sub:f.owner},process.env.JWT_SECRET!,{expiresIn:3600})}:{})},body:JSON.stringify(body)});return{status:r.status,data:await r.json()};};
 try{
  const path='/workspace/requests/'+request.id+'/review';assert.equal((await send(path,{id:randomUUID()},false)).status,401);
  const forged=await fetch(base+path,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer dev:'+f.owner,'x-dev-user-id':f.owner},body:JSON.stringify({id:randomUUID()})});assert.equal(forged.status,401);
  for(const extra of [{amountMinor:1},{recipientUserId:f.owner},{executeSandbox:true},{password:'fictional-payment-password'}])assert.equal((await send(path,{id:randomUUID(),...extra})).status,400);
  const created=await send(path,{id:randomUUID()});assert.equal(created.status,200,JSON.stringify(created.data));assert.equal(created.data.ok,true);const review=created.data.workspace.approvals.find((a:any)=>a.requestId===request.id);assert.ok(review);assert.equal(f.posts,0);
  assert.equal((await send('/workspace/payments/'+review.id+'/approve',{digest:review.digest,password:'wrong',executeSandbox:true})).status,403);assert.equal(f.posts,0);
  const legacy=await send('/workspace/payments/'+review.id+'/approve',{digest:review.digest,password:'fictional-payment-password'});assert.equal(legacy.status,200);assert.equal(f.posts,0);
  assert.equal((await send(path,{id:randomUUID()})).data.workspace.approvals.find((a:any)=>a.requestId===request.id).id,review.id);
 }finally{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));}
});
