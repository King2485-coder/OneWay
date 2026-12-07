// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import type {PrismaClient,Prisma} from '@prisma/client';
import {randomUUID,createHash} from 'node:crypto';
import bcrypt from 'bcryptjs';
import {encryptJson,decryptJson,isFieldEncryptionEnabled} from '../privacy/EncryptionService';
import {DwollaWalletClient,DwollaWalletError,assertDwollaTransferMatches,type DwollaIdentityQuestion} from './DwollaWalletClient';
import {mayCommunicate} from '../AccountVisibility';
import {ensureWalletMoneyRequests,pendingWalletRequestForPaymentInTransaction} from './WalletMoneyRequests';
import {transferDigest,authorizeTransfer,beginTransferSubmission,recordTransferSubmission,markTransferAmbiguous,reconcileTransfer,cancelTransfer,type TransferIntent,type TransferStatus} from './WalletTransferLifecycle';
import {ensureWalletTransferJournal,loadTransfer,loadTransferInTransaction,saveTransferDraftInTransaction,updateTransfer,updateTransferInTransaction} from './WalletTransferJournal';
import {defaultSandboxExecution,SANDBOX_PAYMENT_MAX_MINOR,walletProviderIntent,type WalletSandboxExecution} from './WalletSandboxPayments';
import {ensureWalletTransferNoticeDelivery,queueWalletTransferNoticeInTransaction,deliverWalletTransferNotices,isWalletSettlementNoticeKind} from './WalletTransferNoticeDelivery';

export class WalletWorkspaceError extends Error {constructor(readonly status:number,readonly code:string){super(code);}}
function fail(status:number,code:string):never{throw new WalletWorkspaceError(status,code);}
type Bank={id:string;name:string;status:string;type:string;removed:boolean};
type Notice={id:string;kind:string;createdAt:string;read:boolean;push:'pending'|'delivered'|'off'};
type Approval={id:string;recipientUserId:string;recipientName:string;amountMinor:number;currency:'USD';
 intent:TransferIntent;digest:string;status:'review'|'approved_disabled'|TransferStatus;expiresAt:number;createdAt:string;
 recipientEpoch?:number|null;authorizedEpoch?:number|null;senderCustomerId?:string;recipientCustomerId?:string};
type Operation={id:string;kind:string;status:'pending'|'complete'|'failed'|'unknown';createdAt:number;disclosureVersion?:string};
type Workspace={version:1;ownerId:string;customerId:string|null;verification:string;banks:Bank[];
 operations:Operation[];approvals:Approval[];notifications:Notice[];pushEnabled:boolean;approvalFailures:number;approvalBlockedUntil:number;identitySession?:{id:string;expiresAt:number}};
export type WalletSetupProvider=Pick<DwollaWalletClient,'verifyAccountBinding'|'createPersonalCustomer'|'updatePersonalCustomer'|'getCustomer'|'createBankAccount'|'removeBankAccount'|'listFundingSources'|'initiateBankVerification'|'verifyBankAmounts'|'startIdentityQuestions'|'getIdentityQuestions'|'answerIdentityQuestions'|'uploadIdentityDocument'> & {accountId:string;environment:'sandbox'|'production'};
export type PersonalVerification=Parameters<DwollaWalletClient['createPersonalCustomer']>[0];
export type BankDetails=Parameters<DwollaWalletClient['createBankAccount']>[1];
const fresh=(ownerId:string):Workspace=>({version:1,ownerId,customerId:null,verification:'not_started',banks:[],operations:[],approvals:[],notifications:[],pushEnabled:false,approvalFailures:0,approvalBlockedUntil:0});
const context=(ownerId:string)=>({domain:'OneWay.WalletWorkspace.1',id:ownerId,owner:ownerId,field:'state'});
const ready=new WeakMap<PrismaClient,Promise<void>>();
const reviewDefinition=`CREATE TABLE IF NOT EXISTS "WalletRequestReviewV1" ("requestId" TEXT PRIMARY KEY NOT NULL,"ownerId" TEXT NOT NULL,"sealedState" TEXT NOT NULL,FOREIGN KEY("requestId") REFERENCES "WalletMoneyRequestV1"("id") ON DELETE CASCADE ON UPDATE CASCADE,FOREIGN KEY("ownerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE)`;
type RequestReviewLink={version:1;requestId:string;ownerId:string;requestDigest:string;reviewIds:string[]};
const reviewContext=(requestId:string,ownerId:string)=>({domain:'OneWay.WalletRequestReview.1',id:requestId,owner:ownerId,field:'state'});
const validUUID=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
async function requestReviewLink(tx:Prisma.TransactionClient,requestId:string,ownerId:string){
 const rows=await tx.$queryRawUnsafe<{ownerId:string;sealedState:string}[]>('SELECT "ownerId","sealedState" FROM "WalletRequestReviewV1" WHERE "requestId"=?',requestId);
 if(!rows.length)return null;
 try{const v=decryptJson<RequestReviewLink>(rows[0].sealedState,reviewContext(requestId,ownerId));
  if(rows[0].ownerId!==ownerId||v.version!==1||v.requestId!==requestId||v.ownerId!==ownerId||!/^[a-f0-9]{64}$/.test(v.requestDigest)||!Array.isArray(v.reviewIds)||v.reviewIds.length<1||v.reviewIds.length>100||!v.reviewIds.every(validUUID)||new Set(v.reviewIds).size!==v.reviewIds.length)throw Error();return v;
 }catch{return fail(503,'wallet_request_review_unavailable');}
}
const definition=`CREATE TABLE IF NOT EXISTS "WalletWorkspaceV1" ("ownerId" TEXT PRIMARY KEY NOT NULL,"revision" INTEGER NOT NULL,"sealedState" TEXT NOT NULL,FOREIGN KEY("ownerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE)`;
export async function ensureWalletWorkspace(db:PrismaClient){
 if(!isFieldEncryptionEnabled())return fail(503,'wallet_encryption_required');
 await ensureWalletTransferNoticeDelivery(db);
 await ensureWalletMoneyRequests(db);
 let p=ready.get(db);if(!p){p=(async()=>{await db.$executeRawUnsafe(definition);
  const rows=await db.$queryRawUnsafe<{sql:string}[]>('SELECT sql FROM sqlite_master WHERE name=?','WalletWorkspaceV1');
  const normalized=(v:string)=>v.replace(/IF NOT EXISTS /g,'').replace(/[\s;]/g,'').toLowerCase();
  if(rows.length!==1||normalized(rows[0].sql)!==normalized(definition))fail(503,'wallet_schema_conflict');
  await db.$executeRawUnsafe(reviewDefinition);
  const reviews=await db.$queryRawUnsafe<{sql:string}[]>('SELECT sql FROM sqlite_master WHERE name=?','WalletRequestReviewV1');
  if(reviews.length!==1||normalized(reviews[0].sql)!==normalized(reviewDefinition))fail(503,'wallet_schema_conflict');
 })().catch(e=>{ready.delete(db);throw e;});ready.set(db,p);}await p;
}
async function read(tx:Prisma.TransactionClient,ownerId:string):Promise<Workspace>{
 const rows=await tx.$queryRawUnsafe<{sealedState:string}[]>('SELECT "sealedState" FROM "WalletWorkspaceV1" WHERE "ownerId"=?',ownerId);
 if(!rows[0])return fresh(ownerId);
 try{const state=decryptJson<Workspace>(rows[0].sealedState,context(ownerId));
  if(state.version!==1||state.ownerId!==ownerId||!Array.isArray(state.operations)||!Array.isArray(state.banks)||!Array.isArray(state.approvals)||!Array.isArray(state.notifications))throw Error();return state;
 }catch{return fail(503,'wallet_state_unavailable');}
}
function trimApprovals(state:Workspace){
 const linked=state.approvals.filter(a=>a.intent.requestId),others=state.approvals.filter(a=>!a.intent.requestId).slice(0,Math.max(0,100-linked.length));
 if(linked.length>100)fail(429,'wallet_payment_limit');
 state.approvals=state.approvals.filter(a=>a.intent.requestId||others.includes(a));
}
function notice(state:Workspace,kind:string,now:number,id:string=randomUUID()){
 if(state.notifications.some(n=>n.id===id))return;
 state.notifications.unshift({id,kind,createdAt:new Date(now).toISOString(),read:false,push:state.pushEnabled?'pending':'off'});
 state.notifications=state.notifications.slice(0,100);
}
export type WalletTransferNoticeKind='sandbox_payment_pending'|'sandbox_payment_unknown'|'sandbox_payment_settled'|'sandbox_payment_failed'|'sandbox_payment_returned';
function transferNoticeId(id:string,kind:WalletTransferNoticeKind){const bytes=createHash('sha256').update('OneWay.WalletTransferNotice.1\n'+id+'\n'+kind).digest();bytes[6]=(bytes[6]&15)|80;bytes[8]=(bytes[8]&63)|128;const s=bytes.subarray(0,16).toString('hex');return`${s.slice(0,8)}-${s.slice(8,12)}-${s.slice(12,16)}-${s.slice(16,20)}-${s.slice(20)}`;}
/** Trusted worker helper; caller ensures schema before opening its transaction. */
export async function enqueueWalletTransferNoticeInTransaction(tx:Prisma.TransactionClient,ownerId:string,transferId:string,kind:WalletTransferNoticeKind,now:number){
 // An account deleted during settlement must not prevent the retained sender's
 // authoritative result from committing. There is no recipient left to notify.
 if(!await tx.user.findUnique({where:{id:ownerId},select:{id:true}}))return;
 const state=await read(tx,ownerId),noticeId=transferNoticeId(transferId,kind);notice(state,kind,now,noticeId);
 const item=state.notifications.find(n=>n.id===noticeId)!;
 if(state.pushEnabled&&item.push==='pending')await queueWalletTransferNoticeInTransaction(tx,{ownerId,noticeId,kind,createdAtMs:Date.parse(item.createdAt)});
 await tx.$executeRawUnsafe('INSERT INTO "WalletWorkspaceV1" ("ownerId","revision","sealedState") VALUES (?,0,?) ON CONFLICT("ownerId") DO UPDATE SET "revision"="revision"+1,"sealedState"=excluded."sealedState"',ownerId,encryptJson(state,context(ownerId)));
}
/** Factory cannot enable production setup or money execution. Sandbox writes
 * need explicit operator admission of individual test users as well as keys. */
export function sandboxWalletProvider(ownerId:string):WalletSetupProvider|null{
 if(process.env.ONEWAY_DWOLLA_ENVIRONMENT!=='sandbox'||process.env.ONEWAY_DWOLLA_SANDBOX_SETUP_ENABLED!=='true'||
 !process.env.ONEWAY_DWOLLA_SANDBOX_USER_IDS?.split(',').map(v=>v.trim().toLowerCase()).includes(ownerId))return null;
 try{return new DwollaWalletClient({environment:'sandbox',accountId:process.env.ONEWAY_DWOLLA_ACCOUNT_ID??'',
 clientId:process.env.ONEWAY_DWOLLA_CLIENT_ID??'',clientSecret:process.env.ONEWAY_DWOLLA_CLIENT_SECRET??'',allowSandboxMutations:true});}catch{return null;}
}
export class WalletWorkspaceService {
 constructor(private db:PrismaClient,private providerFor:(ownerId:string)=>WalletSetupProvider|null=sandboxWalletProvider,
 private clock=Date.now,private push?:(ownerId:string,noticeId:string)=>Promise<void>,private execution:WalletSandboxExecution=defaultSandboxExecution()){}
 private async edit<T>(ownerId:string,epoch:number|null,work:(state:Workspace,tx:Prisma.TransactionClient)=>Promise<T>|T):Promise<T>{
  await ensureWalletWorkspace(this.db);
  for(let attempt=0;;attempt++)try{return await this.db.$transaction(async tx=>{
   await tx.$executeRawUnsafe('UPDATE "WalletWorkspaceV1" SET "revision"="revision" WHERE 0');
   const user=await tx.user.findUnique({where:{id:ownerId},select:{accountStatus:true,loginDisabledAt:true,publicProfileHiddenAt:true,passwordChangedAt:true}});
   if(!user||user.accountStatus!=='active'||user.loginDisabledAt||user.publicProfileHiddenAt)fail(403,'wallet_account_unavailable');
   if((user.passwordChangedAt?.getTime()??null)!==epoch)fail(401,'session_expired');
   const state=await read(tx,ownerId),result=await work(state,tx);
   await tx.$executeRawUnsafe('INSERT INTO "WalletWorkspaceV1" ("ownerId","revision","sealedState") VALUES (?,0,?) ON CONFLICT("ownerId") DO UPDATE SET "revision"="revision"+1,"sealedState"=excluded."sealedState"',ownerId,encryptJson(state,context(ownerId)));
   return result;
  },{maxWait:5000,timeout:10000});}catch(e){const error=e as any;
   if(attempt>=2||!(['P2034','P1008','P2028'].includes(error?.code)||(error?.code==='P2010'&&/locked|busy/i.test(error?.meta?.message??''))))throw e;
   await new Promise(r=>setTimeout(r,20*(attempt+1)));
  }
 }
 private async provider(ownerId:string){const provider=this.providerFor(ownerId);if(!provider||provider.environment!=='sandbox')return fail(503,'wallet_provider_not_ready');
  try{await provider.verifyAccountBinding();}catch{return fail(503,'wallet_provider_not_ready');}return provider;}
 /** Operator rehearsal import only, deliberately absent from HTTP routes. It
  * performs provider reads and cannot retarget an existing customer binding. */
 async importSandboxCustomerForRehearsal(ownerId:string,epoch:number|null,customerId:string,peerId:string){
  const provider=await this.provider(ownerId);
  if(!this.execution.enabled(ownerId,peerId,provider.accountId))fail(503,'wallet_sandbox_execution_disabled');
  const customer=await provider.getCustomer(customerId);
  if(customer.id!==customerId||customer.type!=='personal'||customer.status!=='verified'||customer.correlationId!==ownerId)fail(409,'wallet_identity_binding_mismatch');
  const banks=(await provider.listFundingSources(customerId)).filter(b=>b.type==='bank'&&!b.removed);
  if(!banks.some(b=>b.status==='verified'))fail(409,'wallet_verified_banks_required');
  await this.edit(ownerId,epoch,s=>{if(s.customerId&&s.customerId!==customerId)fail(409,'wallet_identity_already_started');s.customerId=customerId;s.verification='verified';s.banks=banks.map(({id,name,status,type,removed})=>({id,name,status,type,removed}));});
  return this.snapshot(ownerId,epoch);
 }
 async snapshot(ownerId:string,epoch:number|null){
  const state=await this.edit(ownerId,epoch,s=>structuredClone(s));
  await ensureWalletTransferJournal(this.db);
  const approvals=await Promise.all(state.approvals.map(async a=>{
   const transfer=await loadTransfer(this.db,ownerId,a.id);
   let registered=!transfer||!['submitting','unknown','pending'].includes(transfer.status);
   if(transfer&&['submitting','unknown','pending','settled','failed','returned'].includes(transfer.status)&&a.senderCustomerId&&a.recipientCustomerId){
    try{await this.registerSubmission(ownerId,a.id,transfer.providerTransferId,a.senderCustomerId,a.recipientCustomerId);registered=true;}catch{registered=false;}
   }
   return{id:a.id,...(a.intent.requestId?{requestId:a.intent.requestId}:{}),recipientUserId:a.recipientUserId,recipientName:a.recipientName,amountMinor:a.amountMinor,currency:a.currency,digest:a.digest,
    status:transfer?.status??a.status,expiresAt:a.expiresAt,createdAt:a.createdAt,transferId:transfer?.intent.id??null,transferStatus:transfer?.status??null,
    sandboxExecutionEnabled:(transfer?.status??a.status)==='review'&&a.intent.environment==='sandbox'&&a.amountMinor<=SANDBOX_PAYMENT_MAX_MINOR&&a.expiresAt>this.clock()&&Date.parse(a.createdAt)<=this.clock()&&this.execution.enabled(ownerId,a.recipientUserId,a.intent.accountId),
    recoveryStatus:transfer&&['submitting','unknown'].includes(transfer.status)?transfer.providerTransferId||registered?'provider_reconciliation':'operator_review_required':!registered?'provider_reconciliation':null};
  }));
  let setupAvailable=false,identityQuestions:DwollaIdentityQuestion[]=[];
  try{const provider=await this.provider(ownerId);setupAvailable=true;
   if(state.verification==='kba'&&state.identitySession&&state.identitySession.expiresAt>this.clock())identityQuestions=await provider.getIdentityQuestions(state.identitySession.id);
  }catch{}
  return{verification:state.verification,banks:state.banks.filter(b=>!b.removed),approvals,
   notifications:state.notifications.map(({push,...rest})=>rest),pushEnabled:state.pushEnabled,setupAvailable,
   environment:'sandbox',moneyExecutionEnabled:false,sandboxExecutionEnabled:state.approvals.some(a=>a.intent.environment==='sandbox'&&this.execution.enabled(ownerId,a.recipientUserId,a.intent.accountId)),requiresFreshApprovalWhenTransfersOpen:true,identityQuestions,
   setupOperationPending:state.operations.some(op=>op.status==='pending'||op.status==='unknown')};
 }
 private async operation(ownerId:string,epoch:number|null,id:string,kind:string,
  call:(provider:WalletSetupProvider,state:Workspace,wrote:()=>void)=>Promise<(state:Workspace)=>void>){
  const provider=await this.provider(ownerId),now=this.clock();
  const state=await this.edit(ownerId,epoch,s=>{
   if(s.operations.some(op=>op.id===id))fail(409,'wallet_operation_already_used');
   if(s.operations.some(op=>op.status==='pending'||op.status==='unknown'))fail(409,'wallet_operation_pending_review');
   if(s.operations.filter(op=>op.createdAt>now-86400000).length>=10)fail(429,'wallet_setup_daily_limit');
   s.operations=s.operations.filter(op=>op.createdAt>now-30*86400000).slice(-99);
   s.operations.push({id,kind,status:'pending',createdAt:now,...(kind==='verification_updated'?{disclosureVersion:'sandbox-wallet-v1'}:{})});return structuredClone(s);
  });
  let writeConfirmed=false;
  try{
   const apply=await call(provider,state,()=>{writeConfirmed=true;});
   await this.edit(ownerId,epoch,s=>{const op=s.operations.find(v=>v.id===id);if(!op||op.status!=='pending')fail(409,'wallet_operation_changed');
    apply(s);op.status='complete';notice(s,kind,this.clock());});
  }catch(error){
   // Missing/ambiguous provider results never cause an automatic second POST.
   const ambiguous=writeConfirmed||(!(error instanceof WalletWorkspaceError)&&(!(error instanceof DwollaWalletError)||error.ambiguousMutation));
   await this.edit(ownerId,epoch,s=>{const op=s.operations.find(v=>v.id===id);if(op?.status==='pending'){op.status=ambiguous?'unknown':'failed';notice(s,'setup_needs_attention',this.clock());}}).catch(()=>{});
   if(error instanceof WalletWorkspaceError)throw error;
   return fail(503,ambiguous?'wallet_setup_result_unknown':'wallet_setup_rejected');
  }
  await this.deliver(ownerId,epoch);return this.snapshot(ownerId,epoch);
 }
 async verifyIdentity(ownerId:string,epoch:number|null,id:string,input:Omit<PersonalVerification,'correlationId'>){
  return this.operation(ownerId,epoch,id,'verification_updated',async(provider,s,wrote)=>{
   let customerId=s.customerId;
   if(customerId){
    const previous=await provider.getCustomer(customerId);
    if(previous.correlationId!==ownerId||previous.type!=='personal'||previous.status!=='retry')fail(409,'wallet_identity_already_started');
    const {dateOfBirth,address1,city,state,postalCode,ssn}=input;
    await provider.updatePersonalCustomer(customerId,{dateOfBirth,address1,city,state,postalCode,ssn},id);
   }else{customerId=await provider.createPersonalCustomer({...input,correlationId:ownerId},id);}
   wrote();
   const customer=await provider.getCustomer(customerId);
   if(customer.correlationId!==ownerId||customer.type!=='personal')fail(503,'wallet_identity_binding_mismatch');
   return state=>{state.customerId=customerId;state.verification=customer.status;};
  });
 }
 async removeBank(ownerId:string,epoch:number|null,id:string,bankId:string){
  return this.operation(ownerId,epoch,id,'bank_removed',async(provider,s,wrote)=>{
   if(!s.customerId)fail(404,'wallet_bank_not_found');
   const banks=await provider.listFundingSources(s.customerId);
   if(!banks.some(b=>b.id===bankId&&b.type==='bank'&&!b.removed))fail(404,'wallet_bank_not_found');
   await provider.removeBankAccount(bankId,id);wrote();
   const updated=await provider.listFundingSources(s.customerId);
   return state=>{state.banks=updated.filter(b=>b.type==='bank').map(({id,name,status,type,removed})=>({id,name,status,type,removed}));
    for(const approval of state.approvals)if(approval.intent.sourceId===bankId)approval.status='canceled';};
  });
 }
 async startQuestions(ownerId:string,epoch:number|null,id:string){
  return this.operation(ownerId,epoch,id,'verification_questions_started',async(provider,s,wrote)=>{
   if(!s.customerId)fail(409,'wallet_verification_required');
   const customer=await provider.getCustomer(s.customerId);
   if(customer.correlationId!==ownerId||customer.status!=='kba'||customer.type!=='personal')fail(409,'wallet_verification_not_required');
   if(s.identitySession&&s.identitySession.expiresAt>this.clock())return()=>{};
   const sessionId=await provider.startIdentityQuestions(s.customerId,id);wrote();
   return state=>{state.identitySession={id:sessionId,expiresAt:this.clock()+300000};};
  });
 }
 async answerQuestions(ownerId:string,epoch:number|null,id:string,answers:{questionId:string;answerId:string}[]){
  return this.operation(ownerId,epoch,id,'verification_updated',async(provider,s,wrote)=>{
   if(!s.customerId||!s.identitySession||s.identitySession.expiresAt<=this.clock())fail(409,'wallet_identity_questions_expired');
   const questions=await provider.getIdentityQuestions(s.identitySession.id);
   if(answers.length!==4||new Set(answers.map(a=>a.questionId)).size!==4||!questions.every(q=>answers.some(a=>a.questionId===q.id&&q.answers.some(option=>option.id===a.answerId))))fail(400,'wallet_identity_answers_invalid');
   await provider.answerIdentityQuestions(s.identitySession.id,answers,id);wrote();
   const customer=await provider.getCustomer(s.customerId);
   if(customer.correlationId!==ownerId||customer.type!=='personal')fail(503,'wallet_identity_binding_mismatch');
   return state=>{state.verification=customer.status;delete state.identitySession;};
  });
 }
 async uploadDocument(ownerId:string,epoch:number|null,id:string,data:Uint8Array,mime:string,type:'passport'|'license'|'idCard'|'other'){
  return this.operation(ownerId,epoch,id,'verification_document_uploaded',async(provider,s,wrote)=>{
   if(!s.customerId)fail(409,'wallet_verification_required');
   const customer=await provider.getCustomer(s.customerId);
   if(customer.correlationId!==ownerId||customer.status!=='document'||customer.type!=='personal')fail(409,'wallet_verification_not_required');
   await provider.uploadIdentityDocument(s.customerId,data,mime,type,id);wrote();
   return()=>{};
  });
 }
 async linkBank(ownerId:string,epoch:number|null,id:string,input:BankDetails){
  return this.operation(ownerId,epoch,id,'bank_linked',async(provider,s,wrote)=>{
   if(!s.customerId||s.verification!=='verified')fail(409,'wallet_verification_required');
   const customer=await provider.getCustomer(s.customerId);
   if(customer.correlationId!==ownerId||customer.status!=='verified'||customer.type!=='personal')fail(409,'wallet_verification_required');
   await provider.createBankAccount(s.customerId,input,id);
   wrote();
   const banks=await provider.listFundingSources(s.customerId);
   return state=>{state.banks=banks.filter(b=>b.type==='bank').map(({id,name,status,type,removed})=>({id,name,status,type,removed}));};
  });
 }
 async bankVerification(ownerId:string,epoch:number|null,id:string,bankId:string,amounts?:[number,number]){
  return this.operation(ownerId,epoch,id,amounts?'bank_verification_updated':'bank_verification_started',async(provider,s,wrote)=>{
   if(!s.customerId||s.verification!=='verified')fail(409,'wallet_verification_required');
   const banks=await provider.listFundingSources(s.customerId);
   if(!banks.some(b=>b.id===bankId&&b.type==='bank'&&!b.removed))fail(404,'wallet_bank_not_found');
   if(amounts)await provider.verifyBankAmounts(bankId,amounts,id);else await provider.initiateBankVerification(bankId,id);
   wrote();
   const updated=await provider.listFundingSources(s.customerId);
   return state=>{state.banks=updated.filter(b=>b.type==='bank').map(({id,name,status,type,removed})=>({id,name,status,type,removed}));};
  });
 }
 async refresh(ownerId:string,epoch:number|null){
  const provider=await this.provider(ownerId),s=await this.edit(ownerId,epoch,state=>structuredClone(state));
  if(s.customerId){const customer=await provider.getCustomer(s.customerId);
   if(customer.correlationId!==ownerId||customer.type!=='personal')fail(503,'wallet_identity_binding_mismatch');
   const banks=await provider.listFundingSources(s.customerId);
   await this.edit(ownerId,epoch,state=>{if(state.customerId!==s.customerId)fail(409,'wallet_identity_changed');
    if(state.verification!==customer.status||JSON.stringify(state.banks)!==JSON.stringify(banks.filter(b=>b.type==='bank').map(({id,name,status,type,removed})=>({id,name,status,type,removed}))))notice(state,'setup_updated',this.clock());
    state.verification=customer.status;state.banks=banks.filter(b=>b.type==='bank').map(({id,name,status,type,removed})=>({id,name,status,type,removed}));});
  }await this.deliver(ownerId,epoch);return this.snapshot(ownerId,epoch);
 }
 async preparePayment(ownerId:string,epoch:number|null,input:{id:string;recipientUserId:string;amountMinor:number}){
  const provider=await this.provider(ownerId),now=this.clock();
  await this.edit(ownerId,epoch,async(s,tx)=>{
   if(ownerId===input.recipientUserId||!await mayCommunicate(tx,ownerId,input.recipientUserId))fail(403,'contact_approval_required');
   const peer=await tx.user.findUnique({where:{id:input.recipientUserId},select:{accountStatus:true,loginDisabledAt:true,publicProfileHiddenAt:true,displayName:true}});
   if(!peer||peer.accountStatus!=='active'||peer.loginDisabledAt||peer.publicProfileHiddenAt)fail(403,'wallet_recipient_unavailable');
   const recipient=await read(tx,input.recipientUserId);
   const source=s.banks.find(b=>b.status==='verified'&&!b.removed),destination=recipient.banks.find(b=>b.status==='verified'&&!b.removed);
   if(s.verification!=='verified'||recipient.verification!=='verified'||!source||!destination)fail(409,'wallet_verified_banks_required');
   const intent:TransferIntent={id:input.id,ownerId,recipientId:input.recipientUserId,amountMinor:input.amountMinor,currency:'USD',environment:'sandbox',accountId:provider.accountId,sourceId:source.id,destinationId:destination.id,requestId:null};
   if(this.execution.enabled(ownerId,input.recipientUserId,provider.accountId)&&input.amountMinor>SANDBOX_PAYMENT_MAX_MINOR)fail(400,'wallet_sandbox_amount_limit');
   const digest=transferDigest(intent),existing=s.approvals.find(a=>a.id===input.id);
   if(existing){if(existing.digest!==digest)fail(409,'wallet_payment_retry_conflict');return;}
   if(s.approvals.filter(a=>a.expiresAt>now).length>=20)fail(429,'wallet_payment_limit');
   const peerEpoch=await tx.user.findUnique({where:{id:input.recipientUserId},select:{passwordChangedAt:true}});
   s.approvals.unshift({id:input.id,recipientUserId:input.recipientUserId,recipientName:peer.displayName,amountMinor:input.amountMinor,currency:'USD',intent,digest,status:'review',expiresAt:now+300000,createdAt:new Date(now).toISOString(),recipientEpoch:peerEpoch?.passwordChangedAt?.getTime()??null});
   trimApprovals(s);
  });return this.snapshot(ownerId,epoch);
 }
 /** Prepare a fake-money review from one authoritative incoming request. */
 async prepareRequestPayment(ownerId:string,epoch:number|null,requestId:string,id:string){
  if(!validUUID(requestId)||!validUUID(id))fail(400,'wallet_form_invalid');
  const provider=await this.provider(ownerId);
  await ensureWalletTransferJournal(this.db);
  await this.edit(ownerId,epoch,async(s,tx)=>{
   const now=this.clock(),request=await pendingWalletRequestForPaymentInTransaction(tx,ownerId,requestId,epoch,now);
   if(request.currency!=='USD'||request.amountMinor>SANDBOX_PAYMENT_MAX_MINOR)fail(400,'wallet_sandbox_amount_limit');
   const peerProvider=this.providerFor(request.recipientUserId);
   if(!this.execution.enabled(ownerId,request.recipientUserId,provider.accountId)||!peerProvider||peerProvider.environment!=='sandbox'||peerProvider.accountId!==provider.accountId)fail(503,'wallet_sandbox_execution_disabled');
   const link=await requestReviewLink(tx,requestId,ownerId);
   if(link){
    if(link.requestDigest!==request.requestDigest)fail(409,'wallet_payment_retry_conflict');
    const currentId=link.reviewIds.at(-1)!,current=s.approvals.find(a=>a.id===currentId);
    if(!current||current.intent.requestId!==requestId)fail(503,'wallet_request_review_unavailable');
    // A durable journal is never replaced, including an uncertain submission.
    // Retain all prior IDs even after workspace history has been trimmed.
    for(const reviewId of link.reviewIds)if(await loadTransferInTransaction(tx,ownerId,reviewId))return;
    if(current.expiresAt>now||current.status!=='review')return;
    if(link.reviewIds.includes(id))fail(409,'wallet_payment_review_expired');
    if(link.reviewIds.length>=100)fail(429,'wallet_payment_limit');
   }
   if(s.approvals.some(a=>a.id===id)||await loadTransferInTransaction(tx,ownerId,id))fail(409,'wallet_payment_retry_conflict');
   const recipient=await read(tx,request.recipientUserId),peer=await tx.user.findUnique({where:{id:request.recipientUserId},select:{displayName:true}});
   const source=s.banks.find(b=>b.type==='bank'&&b.status==='verified'&&!b.removed),destination=recipient.banks.find(b=>b.type==='bank'&&b.status==='verified'&&!b.removed);
   if(!s.customerId||!recipient.customerId||s.verification!=='verified'||recipient.verification!=='verified'||!source||!destination)fail(409,'wallet_verified_banks_required');
   for(const [customerId,userId,bankId]of [[s.customerId,ownerId,source.id],[recipient.customerId,request.recipientUserId,destination.id]]){
    const customer=await provider.getCustomer(customerId),banks=await provider.listFundingSources(customerId);
    if(customer.id!==customerId||customer.type!=='personal'||customer.status!=='verified'||customer.correlationId!==userId||!banks.some(b=>b.id===bankId&&b.type==='bank'&&b.status==='verified'&&!b.removed&&(!b.customerId||b.customerId===customerId)))fail(409,'wallet_verified_banks_required');
   }
   if(s.approvals.filter(a=>a.expiresAt>now).length>=20)fail(429,'wallet_payment_limit');
   const intent:TransferIntent={id,ownerId,recipientId:request.recipientUserId,amountMinor:request.amountMinor,currency:'USD',environment:'sandbox',accountId:provider.accountId,sourceId:source.id,destinationId:destination.id,requestId};
   const next:RequestReviewLink={version:1,requestId,ownerId,requestDigest:request.requestDigest,reviewIds:[...(link?.reviewIds??[]),id]};
   await tx.$executeRawUnsafe('INSERT INTO "WalletRequestReviewV1" ("requestId","ownerId","sealedState") VALUES (?,?,?) ON CONFLICT("requestId") DO UPDATE SET "sealedState"=excluded."sealedState"',requestId,ownerId,encryptJson(next,reviewContext(requestId,ownerId)));
   s.approvals.unshift({id,recipientUserId:request.recipientUserId,recipientName:peer!.displayName,amountMinor:request.amountMinor,currency:'USD',intent,digest:transferDigest(intent),status:'review',expiresAt:Math.min(now+300000,request.expiresAt),createdAt:new Date(now).toISOString(),recipientEpoch:request.recipientEpoch});
   trimApprovals(s);
  });return this.snapshot(ownerId,epoch);
 }
 private async paymentContext(tx:Prisma.TransactionClient,s:Workspace,id:string,digest:string){
  const payment=s.approvals.find(a=>a.id===id);
  if(!payment||payment.digest!==digest||transferDigest(payment.intent)!==digest)fail(409,'wallet_payment_review_expired');
  if(payment.intent.id!==id||payment.intent.ownerId!==s.ownerId||payment.intent.recipientId!==payment.recipientUserId||payment.intent.amountMinor!==payment.amountMinor||payment.intent.currency!==payment.currency)fail(409,'wallet_payment_review_expired');
  if(payment.intent.requestId){
   const owner=await tx.user.findUnique({where:{id:s.ownerId},select:{passwordChangedAt:true}});
   const request=await pendingWalletRequestForPaymentInTransaction(tx,s.ownerId,payment.intent.requestId,owner?.passwordChangedAt?.getTime()??null,this.clock());
   const link=await requestReviewLink(tx,payment.intent.requestId,s.ownerId);
   if(!link||link.reviewIds.at(-1)!==id||link.requestDigest!==request.requestDigest||request.recipientUserId!==payment.recipientUserId||request.amountMinor!==payment.amountMinor||request.currency!==payment.currency||request.recipientEpoch!==payment.recipientEpoch)fail(409,'wallet_payment_review_expired');
  }
  if(!await mayCommunicate(tx,s.ownerId,payment.recipientUserId))fail(409,'wallet_payment_review_expired');
  const peer=await tx.user.findUnique({where:{id:payment.recipientUserId},select:{accountStatus:true,loginDisabledAt:true,publicProfileHiddenAt:true,passwordChangedAt:true}});
  if(!peer||peer.accountStatus!=='active'||peer.loginDisabledAt||peer.publicProfileHiddenAt||
   (Object.hasOwn(payment,'recipientEpoch')&&payment.recipientEpoch!==(peer.passwordChangedAt?.getTime()??null)))fail(409,'wallet_payment_review_expired');
  const recipient=await read(tx,payment.recipientUserId);
  if(!s.customerId||!recipient.customerId||s.verification!=='verified'||recipient.verification!=='verified'||
   !s.banks.some(b=>b.id===payment.intent.sourceId&&!b.removed&&b.status==='verified')||
   !recipient.banks.some(b=>b.id===payment.intent.destinationId&&!b.removed&&b.status==='verified'))fail(409,'wallet_payment_review_expired');
  return{payment,senderCustomerId:s.customerId,recipientCustomerId:recipient.customerId};
 }
 async approvePayment(ownerId:string,epoch:number|null,id:string,digest:string,password:string,executeSandbox=false){
  const user=await this.db.user.findUnique({where:{id:ownerId},select:{passwordHash:true,passwordChangedAt:true}});
  if(await this.edit(ownerId,epoch,s=>s.approvalBlockedUntil>this.clock()))fail(429,'wallet_approval_try_later');
  const matched=!!user?.passwordHash&&await bcrypt.compare(password,user.passwordHash);
  await ensureWalletTransferJournal(this.db);
  const result=await this.edit(ownerId,epoch,async(s,tx)=>{
   const now=this.clock();if(s.approvalBlockedUntil>now)return 'limited';
   const current=await tx.user.findUnique({where:{id:ownerId},select:{passwordHash:true,passwordChangedAt:true}});
   if(!matched||current?.passwordHash!==user?.passwordHash||(current?.passwordChangedAt?.getTime()??null)!==epoch){s.approvalFailures++;if(s.approvalFailures>=5)s.approvalBlockedUntil=now+900000;return 'denied';}
   s.approvalFailures=0;
   const payment=s.approvals.find(a=>a.id===id);
   if(!payment||payment.digest!==digest)return 'changed';
   const previous=await loadTransferInTransaction(tx,ownerId,id);
   if(executeSandbox&&previous&&['authorized','submitting','unknown','pending','settled','failed','returned'].includes(previous.status))return 'execute';
   if(payment.expiresAt<=now||Date.parse(payment.createdAt)>now||payment.status!=='review')return 'changed';
   const binding=await this.paymentContext(tx,s,id,digest);
   // Omission remains a review-only confirmation even after a gate flip. A
   // review saved by an older client can never become queued payment consent.
   if(!executeSandbox){payment.status='approved_disabled';notice(s,'payment_review_saved',now);return 'approved';}
   if(payment.intent.environment!=='sandbox'||payment.amountMinor>SANDBOX_PAYMENT_MAX_MINOR||!Object.hasOwn(payment,'recipientEpoch')||
    !this.execution.enabled(ownerId,payment.recipientUserId,payment.intent.accountId))return 'disabled';
   const draft=await saveTransferDraftInTransaction(tx,payment.intent);
   await updateTransferInTransaction(tx,ownerId,id,draft.revision,state=>authorizeTransfer(state,{id:randomUUID(),ownerId,intentDigest:digest,expiresAt:Math.min(payment.expiresAt,now+120000)},now));
   payment.status='authorized';payment.authorizedEpoch=epoch;payment.senderCustomerId=binding.senderCustomerId;payment.recipientCustomerId=binding.recipientCustomerId;
   return 'execute';
  });
  if(result==='limited')fail(429,'wallet_approval_try_later');if(result==='denied')fail(403,'wallet_approval_failed');
  if(result==='changed')fail(409,'wallet_payment_review_expired');if(result==='disabled')fail(503,'wallet_sandbox_execution_disabled');
  if(result==='execute')await this.submitSandboxPayment(ownerId,epoch,id,digest);
  await this.deliver(ownerId,epoch);return this.snapshot(ownerId,epoch);
 }
 private async registerSubmission(ownerId:string,id:string,providerTransferId:string|null,senderCustomerId:string,recipientCustomerId:string){
  const input={ownerId,intentId:id,providerTransferId,senderCustomerId,recipientCustomerId};
  if(this.execution.register)return this.execution.register(input);
  const {registerDwollaReconciliation}=await import('./DwollaSettlementReconciliation');return registerDwollaReconciliation(this.db,input);
 }
 private async paymentNotice(ownerId:string,id:string,kind:WalletTransferNoticeKind){
  await this.db.$transaction(tx=>enqueueWalletTransferNoticeInTransaction(tx,ownerId,id,kind,this.clock()));
 }
 private async submitSandboxPayment(ownerId:string,epoch:number|null,id:string,digest:string){
  let transfer=await loadTransfer(this.db,ownerId,id);if(!transfer||transfer.digest!==digest)fail(409,'wallet_payment_review_expired');
  if(transfer.status!=='authorized'){
   if(transfer.providerTransferId){const binding=await this.edit(ownerId,epoch,s=>s.approvals.find(a=>a.id===id));
    if(binding?.senderCustomerId&&binding.recipientCustomerId)await this.registerSubmission(ownerId,id,transfer.providerTransferId,binding.senderCustomerId,binding.recipientCustomerId);}
   return; // An existing claim is never a reason to repeat a provider POST.
  }
  const intent=transfer.intent;
  if((transfer.authorizationExpiresAt??0)<=this.clock())fail(409,'wallet_payment_review_expired');
  if(intent.environment!=='sandbox'||intent.amountMinor>SANDBOX_PAYMENT_MAX_MINOR||!this.execution.enabled(ownerId,intent.recipientId,intent.accountId))fail(503,'wallet_sandbox_execution_disabled');
  const provider=this.execution.provider(intent);
  if(!provider||provider.environment!=='sandbox'||provider.accountId!==intent.accountId)fail(503,'wallet_provider_not_ready');
  const binding=await this.edit(ownerId,epoch,async(s,tx)=>{
   const value=await this.paymentContext(tx,s,id,digest);
   if(value.payment.authorizedEpoch!==epoch)fail(409,'wallet_payment_review_expired');return structuredClone(value);
  });
  const verified=await provider.verifyAccountBinding();
  if(verified.environment!=='sandbox'||verified.accountId!==intent.accountId)fail(503,'wallet_provider_not_ready');
  for(const [customerId,userId,bankId]of [[binding.senderCustomerId,ownerId,intent.sourceId],[binding.recipientCustomerId,intent.recipientId,intent.destinationId]]){
   const customer=await provider.getCustomer(customerId);
   if(customer.id!==customerId||customer.type!=='personal'||customer.status!=='verified'||customer.correlationId!==userId)fail(409,'wallet_verified_banks_required');
   const bank=await provider.assertFundingSourceBelongsToCustomer(bankId,customerId);
   if(bank.id!==bankId||bank.type!=='bank'||bank.status!=='verified'||bank.removed)fail(409,'wallet_verified_banks_required');
  }
  // Provider reads occur outside the database lock; the current account,
  // password epoch, contacts, customer IDs and exact banks are checked again
  // while atomically claiming this authorization before the only POST.
  const claimed=await this.edit(ownerId,epoch,async(s,tx)=>{
   const latest=await loadTransferInTransaction(tx,ownerId,id);
   if(!latest||latest.digest!==digest)fail(409,'wallet_payment_review_expired');
   if(latest.status!=='authorized')return null;
   const current=await this.paymentContext(tx,s,id,digest);
   if(current.payment.authorizedEpoch!==epoch||Date.parse(current.payment.createdAt)>this.clock()||current.senderCustomerId!==binding.senderCustomerId||current.recipientCustomerId!==binding.recipientCustomerId||
    !this.execution.enabled(ownerId,intent.recipientId,intent.accountId))fail(409,'wallet_payment_review_expired');
   const next=await updateTransferInTransaction(tx,ownerId,id,latest.revision,state=>beginTransferSubmission(state,this.clock()));current.payment.status='submitting';return next;
  });
  if(!claimed)return;
  try{
   // Register the exact recovery intent before a potentially ambiguous POST.
   // A worker may discover a unique authoritative main resource by correlation;
   // the same consumer operation can never repeat the POST.
   await this.registerSubmission(ownerId,id,null,binding.senderCustomerId,binding.recipientCustomerId);
   const created=await provider.createTransfer(walletProviderIntent(intent));
   if(created.environment!=='sandbox'||created.accountId!==intent.accountId)fail(503,'wallet_provider_not_ready');
   transfer=await updateTransfer(this.db,ownerId,id,claimed.revision,state=>recordTransferSubmission(state,created.id));
   // Registration is durable before follow-up provider reads and survives a
   // response/notification race. It does not itself settle a payment.
   await this.registerSubmission(ownerId,id,created.id,binding.senderCustomerId,binding.recipientCustomerId);
   const observed=await provider.getTransfer(created.id);assertDwollaTransferMatches(observed,walletProviderIntent(intent));
   transfer=await updateTransfer(this.db,ownerId,id,transfer.revision,state=>reconcileTransfer(state,{intent,providerTransferId:created.id,status:'pending'}));
   await this.paymentNotice(ownerId,id,'sandbox_payment_pending');
  }catch{
   const latest=await loadTransfer(this.db,ownerId,id);
   if(latest?.status==='submitting')await updateTransfer(this.db,ownerId,id,latest.revision,markTransferAmbiguous);
   if(latest&&['submitting','unknown'].includes(latest.status))await this.paymentNotice(ownerId,id,'sandbox_payment_unknown');
  }
 }
 async cancelPayment(ownerId:string,epoch:number|null,id:string){
  await ensureWalletTransferJournal(this.db);
  await this.edit(ownerId,epoch,async(s,tx)=>{
   const payment=s.approvals.find(a=>a.id===id);if(!payment)fail(404,'wallet_payment_not_found');
   const transfer=await loadTransferInTransaction(tx,ownerId,id);
   if(transfer){if(!['draft','authorized','canceled'].includes(transfer.status))fail(409,'wallet_payment_cannot_cancel');
    await updateTransferInTransaction(tx,ownerId,id,transfer.revision,state=>cancelTransfer(state,ownerId));}
   else if(!['review','approved_disabled','canceled'].includes(payment.status))fail(409,'wallet_payment_cannot_cancel');
   payment.status='canceled';
  });return this.snapshot(ownerId,epoch);
 }
 async notificationPreferences(ownerId:string,epoch:number|null,enabled:boolean){await this.edit(ownerId,epoch,s=>{
  s.pushEnabled=enabled;if(!enabled)for(const n of s.notifications)if(n.push==='pending')n.push='off';
 });return this.snapshot(ownerId,epoch);}
 async markRead(ownerId:string,epoch:number|null,id:string){await this.edit(ownerId,epoch,s=>{const n=s.notifications.find(n=>n.id===id);if(!n)fail(404,'wallet_notification_not_found');n.read=true;});return this.snapshot(ownerId,epoch);}
 async deliver(ownerId:string,epoch:number|null){
  if(!this.push)return;
  const pending=await this.edit(ownerId,epoch,async(s,tx)=>{
   if(!s.pushEnabled)return[];
   for(const n of s.notifications)if(n.push==='pending'&&isWalletSettlementNoticeKind(n.kind))
    await queueWalletTransferNoticeInTransaction(tx,{ownerId,noticeId:n.id,kind:n.kind,createdAtMs:Date.parse(n.createdAt)});
   return s.notifications.filter(n=>n.push==='pending'&&!isWalletSettlementNoticeKind(n.kind)).map(n=>n.id);
  });
  for(const id of pending)try{await this.push(ownerId,id);await this.edit(ownerId,epoch,s=>{const n=s.notifications.find(n=>n.id===id);if(n)n.push='delivered';});}catch{/* Durable pending record is retried on the next explicit refresh. */}
  await deliverWalletTransferNotices(this.db,this.push,{ownerId,clock:this.clock,limit:20});
 }
}
