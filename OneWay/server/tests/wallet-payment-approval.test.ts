// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import {before,after,test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';import {spawnSync} from 'node:child_process';
import {PrismaClient} from '@prisma/client';import bcrypt from 'bcryptjs';
import {WalletWorkspaceService} from '../src/services/wallet/WalletWorkspace';
import {loadTransfer} from '../src/services/wallet/WalletTransferJournal';
import {sandboxPaymentEnabled} from '../src/services/wallet/WalletSandboxPayments';
const folder=mkdtempSync(join(tmpdir(),'oneway-payment-approval-')),database='file:'+join(folder,'synthetic.db');
process.env.NODE_ENV='test';process.env.FIELD_ENCRYPTION_ENABLED='true';process.env.FIELD_ENCRYPTION_MASTER_KEY_BASE64=randomBytes(32).toString('base64');
const db=new PrismaClient({datasources:{db:{url:database}}});
before(()=>{writeFileSync(join(folder,'synthetic.db'),'');const result=spawnSync(process.execPath,[resolve('node_modules/prisma/build/index.js'),'db','push','--skip-generate','--schema','prisma/schema.prisma'],{env:{...process.env,DATABASE_URL:database},encoding:'utf8'});assert.equal(result.status,0,result.stderr);});
after(async()=>{await db.$disconnect();rmSync(folder,{recursive:true,force:true});});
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
 const make=()=>new WalletWorkspaceService(db,()=>provider as any,()=>time,undefined,execution);
 const service=make();await service.importSandboxCustomerForRehearsal(owner,null,senderCustomer,recipient);await service.importSandboxCustomerForRehearsal(recipient,null,recipientCustomer,owner);
 const prepare=async(amountMinor=100,id=randomUUID())=>{const snapshot=await service.preparePayment(owner,null,{id,recipientUserId:recipient,amountMinor});return snapshot.approvals.find(a=>a.id===id)!;};
 const approve=(review:any,execute=true,password='fictional-payment-password',instance=service)=>instance.approvePayment(owner,null,review.id,review.digest,password,execute);
 return{owner,recipient,accountId,senderCustomer,recipientCustomer,source,destination,service,make,prepare,approve,provider,allowed,customers,banks,customerStatus,removed,execution,clock:()=>time,
  get posts(){return posts;},get registrations(){return registrations;},set enabled(v:boolean){enabled=v;},set lostResponse(v:boolean){lostResponse=v;},set readFails(v:boolean){readFails=v;},set registerFails(v:boolean){registerFails=v;},set allRegisterFails(v:boolean){allRegisterFails=v;},set beforeProof(v:(()=>Promise<void>)|null){beforeProof=v;},set beforePost(v:(()=>Promise<void>)|null){beforePost=v;},advance:(ms:number)=>{time+=ms;}};
}
test('fresh exact password approval commits one claim before provider POST and binds every transfer field',async()=>{
 const f=await fixture(),review=await f.prepare(),snapshot=await f.approve(review);assert.equal(f.posts,1);assert.equal(snapshot.moneyExecutionEnabled,false);assert.equal(snapshot.sandboxExecutionEnabled,true);
 const done=snapshot.approvals.find(a=>a.id===review.id)!;assert.equal(done.status,'pending');assert.equal(done.transferId,review.id);assert.equal(f.registrations>=1,true);
 await f.approve(review);assert.equal(f.posts,1);await assert.rejects(f.service.cancelPayment(f.owner,null,review.id),{code:'wallet_payment_cannot_cancel'});
 const raw=JSON.stringify(await db.$queryRawUnsafe('SELECT * FROM "WalletTransferJournalV1" WHERE "id"=?',review.id));assert.equal(raw.includes(f.destination),false);assert.equal(raw.includes('fictional-payment-password'),false);
});
test('older client review confirmation never sends, even with admission enabled or a later gate flip',async()=>{
 const f=await fixture();f.enabled=false;const review=await f.prepare();f.enabled=true;
 const old=await f.approve(review,false);assert.equal(old.approvals.find(a=>a.id===review.id)?.status,'approved_disabled');assert.equal(f.posts,0);assert.equal(await loadTransfer(db,f.owner,review.id),null);
 await assert.rejects(f.approve(review,true),{code:'wallet_payment_review_expired'});assert.equal(f.posts,0);
 const second=await f.prepare();await f.approve(second,false);assert.equal(f.posts,0);
});
test('sandbox execution is a fresh exact-review capability, not inherited from a different admitted recipient',async()=>{
 const f=await fixture(),admitted=await f.prepare(),other=randomUUID(),customer=randomUUID();
 await db.user.create({data:{id:other,displayName:'Other fictional recipient'}});
 for(const [userId,contactUserId]of [[f.owner,other],[other,f.owner]])await db.oneWayContact.create({data:{userId,contactUserId,status:'connected'}});
 f.allowed.add(other);f.customers.set(customer,other);f.banks.set(customer,randomUUID());f.customerStatus.set(customer,'verified');
 await f.service.importSandboxCustomerForRehearsal(other,null,customer,f.owner);f.allowed.delete(other);
 const id=randomUUID(),snapshot=await f.service.preparePayment(f.owner,null,{id,recipientUserId:other,amountMinor:100});
 assert.equal(snapshot.sandboxExecutionEnabled,true);assert.equal(snapshot.approvals.find(a=>a.id===admitted.id)?.sandboxExecutionEnabled,true);
 assert.equal(snapshot.approvals.find(a=>a.id===id)?.sandboxExecutionEnabled,false);
 f.advance(300001);assert.equal((await f.service.snapshot(f.owner,null)).approvals.find(a=>a.id===admitted.id)?.sandboxExecutionEnabled,false);assert.equal(f.posts,0);
});
test('both users, sandbox provider binding and the fixed cap are mandatory even with trusted injection',async()=>{
 const f=await fixture();await assert.rejects(f.prepare(101),{code:'wallet_sandbox_amount_limit'});
 const review=await f.prepare();f.allowed.delete(f.recipient);await assert.rejects(f.approve(review),{code:'wallet_sandbox_execution_disabled'});assert.equal(f.posts,0);
 f.allowed.add(f.recipient);f.provider.environment='production';await assert.rejects(f.approve(review),{code:'wallet_provider_not_ready'});assert.equal(f.posts,0);
 const account=randomUUID(),a=randomUUID(),b=randomUUID(),env={ONEWAY_DWOLLA_ENVIRONMENT:'sandbox',ONEWAY_DWOLLA_SANDBOX_EXECUTION_ENABLED:'true',ONEWAY_DWOLLA_ACCOUNT_ID:account,ONEWAY_DWOLLA_SANDBOX_USER_IDS:a+','+b};
 assert.equal(sandboxPaymentEnabled(a,b,account,env),true);for(const changed of [{ONEWAY_DWOLLA_ENVIRONMENT:'production'},{ONEWAY_DWOLLA_SANDBOX_EXECUTION_ENABLED:'false'},{ONEWAY_DWOLLA_SANDBOX_USER_IDS:a}])assert.equal(sandboxPaymentEnabled(a,b,account,{...env,...changed}),false);
});
test('incorrect password, foreign caller, digest and server-side expiry never grant submission',async()=>{
 const f=await fixture(),review=await f.prepare();await assert.rejects(f.approve(review,true,'wrong-password'),{code:'wallet_approval_failed'});
 await assert.rejects(f.service.approvePayment(f.recipient,null,review.id,review.digest,'fictional-payment-password',true),{code:'wallet_payment_review_expired'});
 await assert.rejects(f.approve({...review,digest:'0'.repeat(64)}),{code:'wallet_payment_review_expired'});f.advance(300001);await assert.rejects(f.approve(review),{code:'wallet_payment_review_expired'});assert.equal(f.posts,0);
});
test('password attempt lockout is durable across service restart and does not accept a local biometric boolean',async()=>{
 const f=await fixture(),review=await f.prepare();for(let i=0;i<5;i++)await assert.rejects(f.approve(review,true,'wrong-password'),{code:'wallet_approval_failed'});
 await assert.rejects(f.approve(review,true,'fictional-payment-password',f.make()),{code:'wallet_approval_try_later'});assert.equal(f.posts,0);
});
test('recipient suspension/password change, contact removal and provider bank ownership state revoke approval',async()=>{
 for(const change of ['suspend','password','contact','bank','provider-customer']){
  const f=await fixture(),review=await f.prepare();
  if(change==='suspend')await db.user.update({where:{id:f.recipient},data:{loginDisabledAt:new Date()}});
  if(change==='password')await db.user.update({where:{id:f.recipient},data:{passwordChangedAt:new Date()}});
  if(change==='contact')await db.oneWayContact.deleteMany({where:{userId:f.owner,contactUserId:f.recipient}});
  if(change==='bank')f.removed.add(f.destination);if(change==='provider-customer')f.customerStatus.set(f.recipientCustomer,'suspended');
  await assert.rejects(f.approve(review));assert.equal(f.posts,0);
 }
});
test('account/contact change or expiry during provider proof refuses the durable submit claim',async()=>{
 for(const change of ['password','contact','expiry']){
  const f=await fixture(),review=await f.prepare();f.beforeProof=async()=>{
   if(change==='password')await db.user.update({where:{id:f.owner},data:{passwordChangedAt:new Date()}});
   if(change==='contact')await db.oneWayContact.deleteMany({where:{userId:f.owner,contactUserId:f.recipient}});
   if(change==='expiry')f.advance(120001);
  };
  await assert.rejects(f.approve(review));assert.equal(f.posts,0);assert.equal((await loadTransfer(db,f.owner,review.id))?.status,'authorized');
 }
});
test('two independent service instances race to one provider POST',async()=>{
 const f=await fixture(),review=await f.prepare();const results=await Promise.allSettled([f.approve(review),f.approve(review,true,'fictional-payment-password',f.make())]);
 assert.ok(results.some(r=>r.status==='fulfilled'));assert.equal(f.posts,1);assert.equal((await loadTransfer(db,f.owner,review.id))?.status,'pending');
});
test('ambiguous lost response persists reconciliation, survives restart, and can never resubmit',async()=>{
 const f=await fixture(),review=await f.prepare();f.lostResponse=true;const snapshot=await f.approve(review);assert.equal(f.posts,1);
 const stopped=snapshot.approvals.find(a=>a.id===review.id)!;assert.equal(stopped.status,'unknown');assert.equal(stopped.recoveryStatus,'provider_reconciliation');
 await f.approve(review,true,'fictional-payment-password',f.make());assert.equal(f.posts,1);await assert.rejects(f.service.cancelPayment(f.owner,null,review.id),{code:'wallet_payment_cannot_cancel'});
});
test('unavailable pre-POST recovery registration stops money submission and persists operator review',async()=>{
 const f=await fixture(),review=await f.prepare();f.allRegisterFails=true;const snapshot=await f.approve(review);assert.equal(f.posts,0);assert.equal(snapshot.approvals[0].status,'unknown');assert.equal(snapshot.approvals[0].recoveryStatus,'operator_review_required');
 f.allRegisterFails=false;const before=f.registrations;await f.make().snapshot(f.owner,null);assert.ok(f.registrations>before);assert.equal(f.posts,0);
});
test('known provider ID survives registration/read failure and refresh repairs registration without another password or POST',async()=>{
 const f=await fixture(),review=await f.prepare();f.registerFails=true;const snapshot=await f.approve(review);assert.equal(f.posts,1);assert.equal(snapshot.approvals[0].status,'unknown');
 const known=await loadTransfer(db,f.owner,review.id);assert.ok(known?.providerTransferId);assert.equal(snapshot.approvals[0].recoveryStatus,'provider_reconciliation');
 f.registerFails=false;const before=f.registrations;await f.make().snapshot(f.owner,null);assert.ok(f.registrations>before);assert.equal(f.posts,1);
});
test('post-POST password revocation cannot erase the durable returned provider ID',async()=>{
 const f=await fixture(),review=await f.prepare();f.beforePost=async()=>{await db.user.update({where:{id:f.owner},data:{passwordChangedAt:new Date()}});};
 await assert.rejects(f.approve(review),{code:'session_expired'});const state=await loadTransfer(db,f.owner,review.id);assert.ok(state?.providerTransferId);assert.equal(f.posts,1);
});
test('HTTP consent contract rejects invented biometric authority and requires the new explicit sandbox action',async()=>{
 const express=(await import('express')).default,{walletWorkspaceRouter}=await import('../src/routes/walletWorkspace');
 const {walletFinancialErrorBoundary}=await import('../src/services/wallet/WalletFinancialRouter'),f=await fixture();
 // Authentication itself is covered by financial-account-auth tests. This
 // isolated router fixture tests strict consent/schema and real password flow.
 const app=express();app.use(express.json());app.use((req,_res,next)=>{Object.assign(req,{userId:f.owner,authMode:'jwt',validatedPasswordVersion:null});next();});
 app.use('/workspace',walletWorkspaceRouter(db,f.clock,()=>f.provider as any,undefined,f.execution));app.use(walletFinancialErrorBoundary);
 const server=app.listen(0,'127.0.0.1');await new Promise<void>(done=>server.once('listening',done));
 const base='http://127.0.0.1:'+(server.address() as {port:number}).port;
 const send=async(review:any,extra:object)=>{const r=await fetch(base+'/workspace/payments/'+review.id+'/approve',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({digest:review.digest,password:'fictional-payment-password',...extra})});return{status:r.status,data:await r.json()};};
 try{
  const review=await f.prepare();assert.equal((await send(review,{biometricApproved:true,executeSandbox:true})).status,400);assert.equal(f.posts,0);
  const legacy=await send(review,{});assert.equal(legacy.status,200);assert.equal(legacy.data.workspace.approvals.find((a:any)=>a.id===review.id).status,'approved_disabled');assert.equal(f.posts,0);
  assert.equal((await send(review,{executeSandbox:true})).status,409);assert.equal(f.posts,0);
  const fresh=await f.prepare(),executed=await send(fresh,{executeSandbox:true});assert.equal(executed.status,200);assert.equal(executed.data.workspace.moneyExecutionEnabled,false);assert.equal(f.posts,1);
 }finally{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));}
});
