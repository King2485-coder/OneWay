// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import type {PrismaClient,Prisma} from '@prisma/client';
import {randomUUID} from 'node:crypto';
import bcrypt from 'bcryptjs';
import {encryptJson,decryptJson,isFieldEncryptionEnabled} from '../privacy/EncryptionService';
import {DwollaWalletClient,DwollaWalletError,type DwollaIdentityQuestion} from './DwollaWalletClient';
import {mayCommunicate} from '../AccountVisibility';
import {transferDigest,type TransferIntent} from './WalletTransferLifecycle';

export class WalletWorkspaceError extends Error {constructor(readonly status:number,readonly code:string){super(code);}}
function fail(status:number,code:string):never{throw new WalletWorkspaceError(status,code);}
type Bank={id:string;name:string;status:string;type:string;removed:boolean};
type Notice={id:string;kind:string;createdAt:string;read:boolean;push:'pending'|'delivered'|'off'};
type Approval={id:string;recipientUserId:string;recipientName:string;amountMinor:number;currency:'USD';
 intent:TransferIntent;digest:string;status:'review'|'approved_disabled'|'canceled';expiresAt:number;createdAt:string};
type Operation={id:string;kind:string;status:'pending'|'complete'|'failed'|'unknown';createdAt:number;disclosureVersion?:string};
type Workspace={version:1;ownerId:string;customerId:string|null;verification:string;banks:Bank[];
 operations:Operation[];approvals:Approval[];notifications:Notice[];pushEnabled:boolean;approvalFailures:number;approvalBlockedUntil:number;identitySession?:{id:string;expiresAt:number}};
export type WalletSetupProvider=Pick<DwollaWalletClient,'verifyAccountBinding'|'createPersonalCustomer'|'updatePersonalCustomer'|'getCustomer'|'createBankAccount'|'removeBankAccount'|'listFundingSources'|'initiateBankVerification'|'verifyBankAmounts'|'startIdentityQuestions'|'getIdentityQuestions'|'answerIdentityQuestions'|'uploadIdentityDocument'> & {accountId:string;environment:'sandbox'|'production'};
export type PersonalVerification=Parameters<DwollaWalletClient['createPersonalCustomer']>[0];
export type BankDetails=Parameters<DwollaWalletClient['createBankAccount']>[1];
const fresh=(ownerId:string):Workspace=>({version:1,ownerId,customerId:null,verification:'not_started',banks:[],operations:[],approvals:[],notifications:[],pushEnabled:false,approvalFailures:0,approvalBlockedUntil:0});
const context=(ownerId:string)=>({domain:'OneWay.WalletWorkspace.1',id:ownerId,owner:ownerId,field:'state'});
const ready=new WeakMap<PrismaClient,Promise<void>>();
const definition=`CREATE TABLE IF NOT EXISTS "WalletWorkspaceV1" ("ownerId" TEXT PRIMARY KEY NOT NULL,"revision" INTEGER NOT NULL,"sealedState" TEXT NOT NULL,FOREIGN KEY("ownerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE)`;
async function ensure(db:PrismaClient){
 if(!isFieldEncryptionEnabled())return fail(503,'wallet_encryption_required');
 let p=ready.get(db);if(!p){p=(async()=>{await db.$executeRawUnsafe(definition);
  const rows=await db.$queryRawUnsafe<{sql:string}[]>('SELECT sql FROM sqlite_master WHERE name=?','WalletWorkspaceV1');
  const normalized=(v:string)=>v.replace(/IF NOT EXISTS /g,'').replace(/[\s;]/g,'').toLowerCase();
  if(rows.length!==1||normalized(rows[0].sql)!==normalized(definition))fail(503,'wallet_schema_conflict');
 })().catch(e=>{ready.delete(db);throw e;});ready.set(db,p);}await p;
}
async function read(tx:Prisma.TransactionClient,ownerId:string):Promise<Workspace>{
 const rows=await tx.$queryRawUnsafe<{sealedState:string}[]>('SELECT "sealedState" FROM "WalletWorkspaceV1" WHERE "ownerId"=?',ownerId);
 if(!rows[0])return fresh(ownerId);
 try{const state=decryptJson<Workspace>(rows[0].sealedState,context(ownerId));
  if(state.version!==1||state.ownerId!==ownerId||!Array.isArray(state.operations)||!Array.isArray(state.banks)||!Array.isArray(state.approvals)||!Array.isArray(state.notifications))throw Error();return state;
 }catch{return fail(503,'wallet_state_unavailable');}
}
function notice(state:Workspace,kind:string,now:number){
 state.notifications.unshift({id:randomUUID(),kind,createdAt:new Date(now).toISOString(),read:false,push:state.pushEnabled?'pending':'off'});
 state.notifications=state.notifications.slice(0,100);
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
 private clock=Date.now,private push?:(ownerId:string,noticeId:string)=>Promise<void>){}
 private async edit<T>(ownerId:string,epoch:number|null,work:(state:Workspace,tx:Prisma.TransactionClient)=>Promise<T>|T):Promise<T>{
  await ensure(this.db);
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
 async snapshot(ownerId:string,epoch:number|null){
  const state=await this.edit(ownerId,epoch,s=>structuredClone(s));
  let setupAvailable=false,identityQuestions:DwollaIdentityQuestion[]=[];
  try{const provider=await this.provider(ownerId);setupAvailable=true;
   if(state.verification==='kba'&&state.identitySession&&state.identitySession.expiresAt>this.clock())identityQuestions=await provider.getIdentityQuestions(state.identitySession.id);
  }catch{}
  return{verification:state.verification,banks:state.banks.filter(b=>!b.removed),approvals:state.approvals.map(({intent,...rest})=>rest),
   notifications:state.notifications.map(({push,...rest})=>rest),pushEnabled:state.pushEnabled,setupAvailable,
   environment:'sandbox',moneyExecutionEnabled:false,requiresFreshApprovalWhenTransfersOpen:true,identityQuestions,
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
   const digest=transferDigest(intent),existing=s.approvals.find(a=>a.id===input.id);
   if(existing){if(existing.digest!==digest)fail(409,'wallet_payment_retry_conflict');return;}
   if(s.approvals.filter(a=>a.expiresAt>now).length>=20)fail(429,'wallet_payment_limit');
   s.approvals.unshift({id:input.id,recipientUserId:input.recipientUserId,recipientName:peer.displayName,amountMinor:input.amountMinor,currency:'USD',intent,digest,status:'review',expiresAt:now+300000,createdAt:new Date(now).toISOString()});
   s.approvals=s.approvals.slice(0,100);
  });return this.snapshot(ownerId,epoch);
 }
 async approvePayment(ownerId:string,epoch:number|null,id:string,digest:string,password:string){
  const now=this.clock();
  const user=await this.db.user.findUnique({where:{id:ownerId},select:{passwordHash:true,passwordChangedAt:true}});
  const blocked=await this.edit(ownerId,epoch,s=>s.approvalBlockedUntil>now);
  if(blocked)fail(429,'wallet_approval_try_later');
  const matched=!!user?.passwordHash&&await bcrypt.compare(password,user.passwordHash);
  const result=await this.edit(ownerId,epoch,async(s,tx)=>{
   if(s.approvalBlockedUntil>now)return 'limited';
   if(!matched||(user?.passwordChangedAt?.getTime()??null)!==epoch){s.approvalFailures++;if(s.approvalFailures>=5)s.approvalBlockedUntil=now+900000;return 'denied';}
   s.approvalFailures=0;
   const payment=s.approvals.find(a=>a.id===id);
   if(!payment||payment.digest!==digest||payment.expiresAt<=now||payment.status!=='review')return 'changed';
   if(!await mayCommunicate(tx,ownerId,payment.recipientUserId))return 'changed';
   const recipient=await read(tx,payment.recipientUserId);
   if(s.verification!=='verified'||recipient.verification!=='verified'||
    !s.banks.some(b=>b.id===payment.intent.sourceId&&!b.removed&&b.status==='verified')||
    !recipient.banks.some(b=>b.id===payment.intent.destinationId&&!b.removed&&b.status==='verified'))return 'changed';
   payment.status='approved_disabled';notice(s,'payment_review_saved',now);return 'approved';
  });
  if(result==='limited')fail(429,'wallet_approval_try_later');if(result==='denied')fail(403,'wallet_approval_failed');if(result==='changed')fail(409,'wallet_payment_review_expired');
  // A review while transfers are disabled is NEVER a queued authorization.
  // No submit method exists here. Future execution requires fresh approval.
  await this.deliver(ownerId,epoch);return this.snapshot(ownerId,epoch);
 }
 async cancelPayment(ownerId:string,epoch:number|null,id:string){await this.edit(ownerId,epoch,s=>{
  const payment=s.approvals.find(a=>a.id===id);if(!payment)fail(404,'wallet_payment_not_found');payment.status='canceled';
 });return this.snapshot(ownerId,epoch);}
 async notificationPreferences(ownerId:string,epoch:number|null,enabled:boolean){await this.edit(ownerId,epoch,s=>{
  s.pushEnabled=enabled;if(!enabled)for(const n of s.notifications)if(n.push==='pending')n.push='off';
 });return this.snapshot(ownerId,epoch);}
 async markRead(ownerId:string,epoch:number|null,id:string){await this.edit(ownerId,epoch,s=>{const n=s.notifications.find(n=>n.id===id);if(!n)fail(404,'wallet_notification_not_found');n.read=true;});return this.snapshot(ownerId,epoch);}
 async deliver(ownerId:string,epoch:number|null){
  if(!this.push)return;
  const pending=await this.edit(ownerId,epoch,s=>s.pushEnabled?s.notifications.filter(n=>n.push==='pending').map(n=>n.id):[]);
  for(const id of pending)try{await this.push(ownerId,id);await this.edit(ownerId,epoch,s=>{const n=s.notifications.find(n=>n.id===id);if(n)n.push='delivered';});}catch{/* Durable pending record is retried on the next explicit refresh. */}
 }
}
