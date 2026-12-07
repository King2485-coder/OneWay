// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
// Read-only provider reconciliation. No transfer submission or ledger credit.
import {createHash,randomUUID} from 'node:crypto';
import type {PrismaClient,Prisma} from '@prisma/client';
import {encryptJson,decryptJson,isFieldEncryptionEnabled} from '../privacy/EncryptionService';
import {DwollaWalletClient,assertDwollaTransferMatches,type DwollaTransfer,type DwollaTransferFailure,type DwollaFundingSource} from './DwollaWalletClient';
import {ensureDwollaWebhookInbox,loadDwollaHeldEvent,dwollaOrigin,type DwollaWebhookSetup,type DwollaHeldEvent} from './DwollaWebhookInbox';
import {ensureWalletTransferJournal,loadTransfer,loadTransferInTransaction,updateTransferInTransaction} from './WalletTransferJournal';
import {reconcileTransfer,transferDigest,type TransferIntent,type TransferStatus} from './WalletTransferLifecycle';
import {ensureWalletWorkspace,enqueueWalletTransferNoticeInTransaction} from './WalletWorkspace';

const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export class DwollaReconciliationError extends Error{constructor(readonly code:string){super(code);}}
function fail(code:string):never{throw new DwollaReconciliationError(code);}
const same=(a:unknown,b:unknown)=>{if(a!==b)fail('dwolla_settlement_binding_mismatch');};
export type DwollaReconciliationBinding={ownerId:string;intentId:string;providerTransferId:string|null;senderCustomerId:string;recipientCustomerId:string};
type Binding=DwollaReconciliationBinding&{intent:TransferIntent;digest:string};
type Snapshot={version:1;binding:Binding;debitId:string|null;creditId:string|null;status:TransferStatus;
 observedAt:number|null;failureCode:string|null;attempts:number;lastErrorCode?:string|null};
type Row={id:string;ownerId:string;environment:'sandbox'|'production';accountId:string;bindingDigest:string;sealedState:string;revision:number;leaseId:string|null;leaseUntilMs:bigint|number;nextAttemptAtMs:bigint|number};
type Reader=Pick<DwollaWalletClient,'environment'|'accountId'|'verifyAccountBinding'|'getTransfer'|'getTransferFailure'|'getCustomer'|'listFundingSources'>&{listCustomerTransfers?:(customerId:string,correlationId:string)=>Promise<DwollaTransfer[]>};
const tables=[`CREATE TABLE IF NOT EXISTS "DwollaTransferReconciliationV1" (
 "id" TEXT PRIMARY KEY NOT NULL,"ownerId" TEXT NOT NULL,"environment" TEXT NOT NULL,"accountId" TEXT NOT NULL,
 "bindingDigest" TEXT NOT NULL,"sealedState" TEXT NOT NULL,"revision" INTEGER NOT NULL,
 "leaseId" TEXT,"leaseUntilMs" BIGINT NOT NULL,"nextAttemptAtMs" BIGINT NOT NULL,
 FOREIGN KEY("ownerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE)`,
 `CREATE TABLE IF NOT EXISTS "DwollaWebhookReceiptsV1" (
 "environment" TEXT NOT NULL,"accountId" TEXT NOT NULL,"eventId" TEXT NOT NULL,"sealedReceipt" TEXT NOT NULL,
 "state" TEXT NOT NULL,"attempts" INTEGER NOT NULL,"nextAttemptAtMs" BIGINT NOT NULL,
 PRIMARY KEY("environment","accountId","eventId"))`];
const ready=new WeakMap<PrismaClient,Promise<void>>();
async function ensure(db:PrismaClient){
 if(!isFieldEncryptionEnabled())fail('dwolla_settlement_encryption_required');
 let p=ready.get(db);if(!p){p=(async()=>{
  await ensureWalletTransferJournal(db);await ensureWalletWorkspace(db);await ensureDwollaWebhookInbox(db);
  for(const sql of tables){await db.$executeRawUnsafe(sql);const name=/"(\w+)"/.exec(sql)![1];
   const rows=await db.$queryRawUnsafe<{sql:string}[]>('SELECT sql FROM sqlite_master WHERE name=?',name);
   const norm=(v:string)=>v.replace(/IF NOT EXISTS /g,'').replace(/[\s;]/g,'').toLowerCase();
   if(rows.length!==1||norm(rows[0].sql)!==norm(sql))fail('dwolla_settlement_schema_conflict');
  }
 })().catch(e=>{ready.delete(db);throw e;});ready.set(db,p);}await p;
}
const hash=(v:Binding)=>{const {providerTransferId,...immutable}=v;return createHash('sha256').update('OneWay.DwollaSettlementBinding.1\n'+JSON.stringify(immutable)).digest('hex');};
const context=(row:Pick<Row,'id'|'ownerId'|'environment'|'accountId'>)=>({domain:'OneWay.DwollaSettlement.1',id:row.id,owner:row.ownerId,environment:row.environment,accountId:row.accountId});
const receiptContext=(environment:string,accountId:string,eventId:string)=>({domain:'OneWay.DwollaWebhookReceipt.1',environment,accountId,eventId});
function bindingChecked(binding:Binding){
 for(const value of [binding.ownerId,binding.intentId,binding.senderCustomerId,binding.recipientCustomerId])if(!UUID.test(value))fail('dwolla_settlement_invalid_binding');
 if(binding.providerTransferId!==null&&!UUID.test(binding.providerTransferId))fail('dwolla_settlement_invalid_binding');
 if(binding.senderCustomerId===binding.recipientCustomerId||binding.ownerId!==binding.intent.ownerId||binding.intentId!==binding.intent.id||binding.digest!==transferDigest(binding.intent))fail('dwolla_settlement_invalid_binding');
}
function decode(row:Row):Snapshot{
 try{const state=decryptJson<Snapshot>(row.sealedState,context(row));bindingChecked(state.binding);
  if(state.version!==1||state.binding.ownerId!==row.ownerId||state.binding.intentId!==row.id||state.binding.intent.environment!==row.environment||state.binding.intent.accountId!==row.accountId||hash(state.binding)!==row.bindingDigest||
   !Number.isSafeInteger(row.revision)||row.revision<0||!Number.isSafeInteger(state.attempts)||state.attempts<0||
   ![state.debitId,state.creditId].every(v=>v===null||UUID.test(v)))throw Error('integrity');
  return state;
 }catch{return fail('dwolla_settlement_integrity_failed');}
}
async function rowFor(db:PrismaClient|Prisma.TransactionClient,id:string,ownerId:string):Promise<Row|null>{
 const rows=await db.$queryRawUnsafe<Row[]>('SELECT * FROM "DwollaTransferReconciliationV1" WHERE "id"=? AND "ownerId"=?',id,ownerId);return rows[0]??null;
}
export async function registerDwollaReconciliation(db:PrismaClient,input:DwollaReconciliationBinding){
 await ensure(db);for(const [key,value] of Object.entries(input))if(!(key==='providerTransferId'&&value===null)&&(typeof value!=='string'||!UUID.test(value)))fail('dwolla_settlement_invalid_binding');
 const transfer=await loadTransfer(db,input.ownerId,input.intentId);
 if(!transfer||transfer.providerTransferId!==input.providerTransferId||!['submitting','unknown','pending','settled','failed','returned'].includes(transfer.status))fail('dwolla_settlement_not_submitted');
 const binding:Binding={ownerId:input.ownerId,intentId:input.intentId,providerTransferId:input.providerTransferId,senderCustomerId:input.senderCustomerId,recipientCustomerId:input.recipientCustomerId,intent:transfer.intent,digest:transfer.digest};bindingChecked(binding);
 const header={id:input.intentId,ownerId:input.ownerId,environment:transfer.intent.environment,accountId:transfer.intent.accountId};
 const state:Snapshot={version:1,binding,debitId:null,creditId:null,status:transfer.status,observedAt:null,failureCode:null,attempts:0};
 const inserted=await db.$executeRawUnsafe('INSERT OR IGNORE INTO "DwollaTransferReconciliationV1" ("id","ownerId","environment","accountId","bindingDigest","sealedState","revision","leaseId","leaseUntilMs","nextAttemptAtMs") VALUES (?,?,?,?,?,?,0,NULL,0,0)',header.id,header.ownerId,header.environment,header.accountId,hash(binding),encryptJson(state,context(header)));
 const existing=await rowFor(db,header.id,header.ownerId);if(!existing)fail('dwolla_settlement_registration_conflict');
 const registered=decode(existing).binding;if(hash(registered)!==hash(binding)||registered.providerTransferId!==null&&binding.providerTransferId!==null&&registered.providerTransferId!==binding.providerTransferId)fail('dwolla_settlement_registration_conflict');
 return{registered:true,duplicate:inserted===0,executionEnabled:false} as const;
}
async function bankProof(client:Reader,customerId:string,bankId:string,expectedOwnerId:string):Promise<DwollaFundingSource[]>{
 const customer=await client.getCustomer(customerId);same(customer.id,customerId);same(customer.type,'personal');same(customer.correlationId,expectedOwnerId);
 // ACH returns can remove a bank or suspend the customer. Historical membership
 // is still required and must come from the authenticated owner collection.
 const sources=await client.listFundingSources(customerId,true),bank=sources.find(s=>s.id===bankId&&s.type==='bank'&&s.customerId===customerId);
 if(!bank)fail('dwolla_settlement_bank_not_owned');return sources;
}
function money(value:DwollaTransfer,binding:Binding){
 same(value.environment,binding.intent.environment);same(value.accountId,binding.intent.accountId);same(value.amountCents,binding.intent.amountMinor);same(value.currency,'USD');same(value.correlationId,binding.intent.id);
 if(!['pending','processed','failed','cancelled'].includes(value.status))fail('dwolla_settlement_unknown_status');
}
export type DwollaSettlementObservation={providerTransferId:string;status:'pending'|'settled'|'failed'|'returned';debitId:string;creditId:string|null;failureCode:string|null;resourceIds:string[]};
async function observe(client:Reader,state:Snapshot):Promise<DwollaSettlementObservation>{
 const b=state.binding,intent=b.intent;clientBinding(client,b);
 const verified=await client.verifyAccountBinding();same(verified.environment,intent.environment);same(verified.accountId,intent.accountId);
 const [senderSources,recipientSources]=await Promise.all([bankProof(client,b.senderCustomerId,intent.sourceId,intent.ownerId),bankProof(client,b.recipientCustomerId,intent.destinationId,intent.recipientId)]);
 let main:DwollaTransfer;
 if(b.providerTransferId!==null){main=await client.getTransfer(b.providerTransferId);same(main.id,b.providerTransferId);}
 else{
  if(!client.listCustomerTransfers)fail('dwolla_settlement_discovery_unavailable');
  const candidates=await client.listCustomerTransfers(b.senderCustomerId,intent.id);
  const matches=candidates.filter(t=>t.environment===intent.environment&&t.accountId===intent.accountId&&t.correlationId===intent.id&&t.amountCents===intent.amountMinor&&t.currency==='USD'&&t.sourceCustomerId===b.senderCustomerId&&t.destinationCustomerId===b.recipientCustomerId&&t.sourceFundingSourceId===intent.sourceId&&t.destinationFundingSourceId===intent.destinationId);
  if(matches.length!==1)fail(matches.length===0?'dwolla_settlement_discovery_not_found':'dwolla_settlement_discovery_ambiguous');
  main=await client.getTransfer(matches[0].id);same(main.id,matches[0].id);
 }
 assertDwollaTransferMatches(main,{environment:intent.environment,accountId:intent.accountId,sourceFundingSourceId:intent.sourceId,destinationFundingSourceId:intent.destinationId,amountCents:intent.amountMinor,currency:'USD',idempotencyKey:intent.id,correlationId:intent.id});
 same(main.sourceCustomerId,b.senderCustomerId);same(main.destinationCustomerId,b.recipientCustomerId);money(main,b);
 const debitId=main.fundingTransferId;if(!debitId||debitId===main.id)fail('dwolla_settlement_chain_incomplete');
 if(state.debitId!==null)same(debitId,state.debitId);
 const debit=await client.getTransfer(debitId);same(debit.id,debitId);money(debit,b);same(debit.fundedTransferId,main.id);same(debit.fundingTransferId??null,null);
 same(debit.sourceFundingSourceId,intent.sourceId);same(debit.destinationCustomerId,b.senderCustomerId);
 if(debit.sourceCustomerId!==null)same(debit.sourceCustomerId,b.senderCustomerId);
 if(debit.destinationFundingSourceId!==null&&!senderSources.some(s=>s.id===debit.destinationFundingSourceId&&s.type==='balance'))fail('dwolla_settlement_binding_mismatch');
 const nodes=[debit,main];let creditId=main.fundedTransferId??null;
 if(creditId){if([debitId,main.id].includes(creditId))fail('dwolla_settlement_chain_invalid');if(state.creditId!==null)same(creditId,state.creditId);
  const credit=await client.getTransfer(creditId);same(credit.id,creditId);money(credit,b);same(credit.fundingTransferId,main.id);same(credit.fundedTransferId??null,null);
  same(credit.sourceCustomerId,b.recipientCustomerId);same(credit.destinationFundingSourceId,intent.destinationId);
  if(credit.destinationCustomerId!==null)same(credit.destinationCustomerId,b.recipientCustomerId);
  if(credit.sourceFundingSourceId!==null&&!recipientSources.some(s=>s.id===credit.sourceFundingSourceId&&s.type==='balance'))fail('dwolla_settlement_binding_mismatch');
  nodes.push(credit);
 }else if(state.creditId!==null)fail('dwolla_settlement_chain_changed');
 let failureCode:string|null=null;
 for(const node of nodes.filter(n=>n.status==='failed')){
  const failure: DwollaTransferFailure=await client.getTransferFailure(node.id);same(failure.transferId,node.id);
  if(!/^R[0-9]{2}$/.test(failure.code))fail('dwolla_settlement_failure_mismatch');
  if(failure.failedFundingSourceId===intent.sourceId)same(failure.customerId,b.senderCustomerId);
  else if(failure.failedFundingSourceId===intent.destinationId)same(failure.customerId,b.recipientCustomerId);
  else fail('dwolla_settlement_failure_mismatch');
  if(node.id===debitId&&failure.failedFundingSourceId!==intent.sourceId||node.id===creditId&&failure.failedFundingSourceId!==intent.destinationId)fail('dwolla_settlement_failure_mismatch');
  failureCode=failure.code;
 }
 const failed=nodes.some(n=>n.status==='failed'||n.status==='cancelled');
 // The main balance hop becoming processed is NOT final bank settlement.
 const status=failed?(state.status==='settled'||state.status==='returned'?'returned':'failed'):
  creditId!==null&&nodes.every(n=>n.status==='processed')?'settled':'pending';
 return{providerTransferId:main.id,status,debitId,creditId,failureCode,resourceIds:nodes.map(n=>n.id)};
}
function clientBinding(client:Reader,b:Binding){same(client.environment,b.intent.environment);same(client.accountId,b.intent.accountId);}
/** Authenticated resource proof for an already registered journal. No schema,
 * lease, journal or receipt writes; callers may use it to scope evidence reads. */
export async function inspectDwollaSettlementResources(db:PrismaClient,client:Reader,input:{ownerId:string;intentId:string}):Promise<DwollaSettlementObservation>{
 if(!isFieldEncryptionEnabled()||!UUID.test(input.ownerId)||!UUID.test(input.intentId))fail('dwolla_settlement_invalid_binding');
 const row=await rowFor(db,input.intentId,input.ownerId);if(!row)fail('dwolla_settlement_not_registered');
 const state=decode(row),journal=await loadTransferInTransaction(db,input.ownerId,input.intentId);
 if(!journal||journal.digest!==state.binding.digest||journal.providerTransferId!==null&&state.binding.providerTransferId!==null&&journal.providerTransferId!==state.binding.providerTransferId)fail('dwolla_settlement_binding_mismatch');
 const prepared=state.binding.providerTransferId===null&&journal.providerTransferId?{...state,binding:{...state.binding,providerTransferId:journal.providerTransferId}}:state;
 return observe(client,prepared);
}
async function receipt(tx:Prisma.TransactionClient,event:DwollaHeldEvent,setup:DwollaWebhookSetup,result:unknown){
 await tx.$executeRawUnsafe(`INSERT INTO "DwollaWebhookReceiptsV1" ("environment","accountId","eventId","sealedReceipt","state","attempts","nextAttemptAtMs") VALUES (?,?,?,?,'done',0,0) ON CONFLICT("environment","accountId","eventId") DO UPDATE SET "sealedReceipt"=excluded."sealedReceipt","state"='done',"nextAttemptAtMs"=0 WHERE "state"<>'done'`,setup.environment,setup.accountId,event.id,encryptJson(result,receiptContext(setup.environment,setup.accountId,event.id)));
}
async function retryReceipt(db:PrismaClient,setup:DwollaWebhookSetup,eventId:string,code:string,clock:()=>number){
 await db.$transaction(async tx=>{
  const rows=await tx.$queryRawUnsafe<{state:string;attempts:number;sealedReceipt:string}[]>('SELECT * FROM "DwollaWebhookReceiptsV1" WHERE "environment"=? AND "accountId"=? AND "eventId"=?',setup.environment,setup.accountId,eventId);
  const old=rows[0];if(old?.state==='done')return;
  if(old){const stored=decryptJson<{state:string;attempts:number}>(old.sealedReceipt,receiptContext(setup.environment,setup.accountId,eventId));if(stored.state!==old.state||stored.attempts!==old.attempts)fail('dwolla_settlement_receipt_integrity_failed');}
  const attempts=(old?.attempts??0)+1,nextAt=clock()+Math.min(900000,30000*2**Math.min(attempts-1,5));
  const sealed=encryptJson({state:'retry',attempts,nextAttemptAtMs:nextAt,code,executionEnabled:false},receiptContext(setup.environment,setup.accountId,eventId));
  await tx.$executeRawUnsafe(`INSERT INTO "DwollaWebhookReceiptsV1" ("environment","accountId","eventId","sealedReceipt","state","attempts","nextAttemptAtMs") VALUES (?,?,?,?,'retry',?,?) ON CONFLICT("environment","accountId","eventId") DO UPDATE SET "sealedReceipt"=excluded."sealedReceipt","state"='retry',"attempts"=excluded."attempts","nextAttemptAtMs"=excluded."nextAttemptAtMs" WHERE "state"<>'done'`,setup.environment,setup.accountId,eventId,sealed,attempts,nextAt);
 });
}
const safeCode=(error:unknown)=>{const code=(error as any)?.code;return typeof code==='string'&&/^(dwolla_|transfer_)[a-z_]+$/.test(code)?code:'dwolla_settlement_unavailable';};
/** Reads only. Claim validation, immutable journal CAS, private notice and receipt
 * are committed together. An expired/competing worker cannot apply stale reads. */
export async function reconcileDwollaTransfer(db:PrismaClient,client:Reader,input:{ownerId:string;intentId:string},clock:()=>number=Date.now,eventInput?:{event:DwollaHeldEvent;setup:DwollaWebhookSetup}){
 await ensure(db);const now=clock();if(!Number.isSafeInteger(now)||now<0)fail('dwolla_settlement_invalid_clock');
 const before=await rowFor(db,input.intentId,input.ownerId);if(!before)return{state:'unregistered',executionEnabled:false} as const;
 const previous=decode(before);clientBinding(client,previous.binding);
 const leaseId=randomUUID(),leaseUntil=now+120000;
 const claimed=await db.$executeRawUnsafe('UPDATE "DwollaTransferReconciliationV1" SET "leaseId"=?,"leaseUntilMs"=? WHERE "id"=? AND "ownerId"=? AND "revision"=? AND ("leaseId" IS NULL OR "leaseUntilMs"<=?)',leaseId,leaseUntil,input.intentId,input.ownerId,before.revision,now);
 if(claimed!==1)return{state:'busy',executionEnabled:false} as const;
 try{
  const journal=await loadTransfer(db,input.ownerId,input.intentId);
  const prepared=previous.binding.providerTransferId===null&&journal?.providerTransferId?{...previous,binding:{...previous.binding,providerTransferId:journal.providerTransferId}}:previous;
  const observed=await observe(client,prepared);
  if(eventInput){const e=eventInput.event;same(eventInput.setup.environment,client.environment);same(eventInput.setup.accountId,client.accountId);
   if(!observed.resourceIds.includes(e.resourceId))fail('dwolla_settlement_unrelated_event');
   if(e.correlationId!==undefined)same(e.correlationId,previous.binding.intent.id);
   if(e._links.customer&&! [previous.binding.senderCustomerId,previous.binding.recipientCustomerId].some(id=>e._links.customer!.href===dwollaOrigin(client.environment)+'/customers/'+id))fail('dwolla_settlement_unrelated_event');
  }
  return await db.$transaction(async tx=>{
   const row=await rowFor(tx,input.intentId,input.ownerId);if(!row||row.leaseId!==leaseId||Number(row.leaseUntilMs)<=clock()||row.revision!==before.revision)fail('dwolla_settlement_lease_lost');
   const fresh=decode(row),current=await loadTransferInTransaction(tx,input.ownerId,input.intentId);
   if(!current||current.digest!==fresh.binding.digest||current.providerTransferId!==null&&current.providerTransferId!==observed.providerTransferId)fail('dwolla_settlement_binding_mismatch');
   let next=current,stale=false;
   try{next=reconcileTransfer(current,{intent:fresh.binding.intent,providerTransferId:observed.providerTransferId,status:observed.status});}
   catch(error){if((error as any)?.code!=='transfer_stale_observation')throw error;stale=true;}
   if(next!==current){next=await updateTransferInTransaction(tx,input.ownerId,input.intentId,current.revision,()=>next);
    const kind=next.status==='settled'?'sandbox_payment_settled':next.status==='returned'?'sandbox_payment_returned':next.status==='failed'?'sandbox_payment_failed':'sandbox_payment_pending';
    if(client.environment==='sandbox')for(const ownerId of [next.intent.ownerId,next.intent.recipientId])await enqueueWalletTransferNoticeInTransaction(tx,ownerId,next.intent.id,kind,clock());
   }
   const state:Snapshot={...fresh,binding:{...fresh.binding,providerTransferId:observed.providerTransferId},status:next.status,debitId:observed.debitId,creditId:observed.creditId,failureCode:observed.failureCode??fresh.failureCode,observedAt:clock(),attempts:fresh.attempts+1,lastErrorCode:null};
   const nextAt=clock()+(next.status==='settled'?21600000:next.status==='failed'||next.status==='returned'?86400000:30000);
   const changed=await tx.$executeRawUnsafe('UPDATE "DwollaTransferReconciliationV1" SET "sealedState"=?,"revision"="revision"+1,"leaseId"=NULL,"leaseUntilMs"=0,"nextAttemptAtMs"=? WHERE "id"=? AND "ownerId"=? AND "revision"=? AND "leaseId"=?',encryptJson(state,context(row)),nextAt,row.id,row.ownerId,row.revision,leaseId);
   if(changed!==1)fail('dwolla_settlement_lease_lost');
   if(eventInput)await receipt(tx,eventInput.event,eventInput.setup,{state:stale?'ignored_stale':'reconciled',intentId:row.id,status:next.status,at:clock(),executionEnabled:false});
   return{state:stale?'ignored_stale':'reconciled',status:next.status,executionEnabled:false} as const;
  },{maxWait:5000,timeout:10000});
 }catch(error){
  // No provider write is ever repeated. A later explicit/bounded worker retry
  // performs fresh reads; expired workers cannot release another worker's lease.
  await db.$transaction(async tx=>{
   const row=await rowFor(tx,input.intentId,input.ownerId);if(!row||row.leaseId!==leaseId)return;
   const state=decode(row),attempts=state.attempts+1,nextAt=clock()+Math.min(300000,30000*2**Math.min(state.attempts,4));
   await tx.$executeRawUnsafe('UPDATE "DwollaTransferReconciliationV1" SET "sealedState"=?,"revision"="revision"+1,"leaseId"=NULL,"leaseUntilMs"=0,"nextAttemptAtMs"=? WHERE "id"=? AND "ownerId"=? AND "revision"=? AND "leaseId"=?',encryptJson({...state,attempts,lastErrorCode:safeCode(error)},context(row)),nextAt,row.id,row.ownerId,row.revision,leaseId);
  });
  return{state:'retry',code:safeCode(error),executionEnabled:false} as const;
 }
}
export async function reconcileDwollaPendingBatch(db:PrismaClient,client:Reader,options:{limit?:number;clock?:()=>number}={}){
 await ensure(db);const limit=options.limit??20,clock=options.clock??Date.now;if(!Number.isInteger(limit)||limit<1||limit>50)fail('dwolla_settlement_invalid_limit');
 const rows=await db.$queryRawUnsafe<{id:string;ownerId:string}[]>('SELECT "id","ownerId" FROM "DwollaTransferReconciliationV1" WHERE "environment"=? AND "accountId"=? AND "nextAttemptAtMs"<=? AND ("leaseId" IS NULL OR "leaseUntilMs"<=?) ORDER BY "nextAttemptAtMs","id" LIMIT ?',client.environment,client.accountId,clock(),clock(),limit);
 const results=[];for(const row of rows)results.push(await reconcileDwollaTransfer(db,client,{intentId:row.id,ownerId:row.ownerId},clock));return results;
}
export async function reconcileDwollaWebhookBatch(db:PrismaClient,setup:DwollaWebhookSetup,client:Reader,options:{limit?:number;clock?:()=>number}={}){
 await ensure(db);same(setup.environment,client.environment);same(setup.accountId,client.accountId);
 const limit=options.limit??20,clock=options.clock??Date.now;if(!Number.isInteger(limit)||limit<1||limit>50)fail('dwolla_settlement_invalid_limit');
 const rows=await db.$queryRawUnsafe<{eventId:string}[]>(`SELECT i."eventId" FROM "DwollaWebhookInboxV1" i LEFT JOIN "DwollaWebhookReceiptsV1" r ON r."environment"=i."environment" AND r."accountId"=i."accountId" AND r."eventId"=i."eventId" WHERE i."environment"=? AND i."accountId"=? AND (r."eventId" IS NULL OR (r."state"='retry' AND r."nextAttemptAtMs"<=?)) ORDER BY COALESCE(r."nextAttemptAtMs",0),i."receivedAtMs",i."eventId" LIMIT ?`,setup.environment,setup.accountId,clock(),limit);
 const results=[];
 for(const row of rows){
  let event:DwollaHeldEvent|null;try{event=await loadDwollaHeldEvent(db,setup,row.eventId);}catch(error){await retryReceipt(db,setup,row.eventId,safeCode(error),clock);results.push({state:'retry',code:safeCode(error)});continue;}if(!event)continue;
  if(event._links.resource.href!==dwollaOrigin(setup.environment)+'/transfers/'+event.resourceId){await db.$transaction(tx=>receipt(tx,event,setup,{state:'ignored_nontransfer',executionEnabled:false}));results.push({state:'ignored_nontransfer'});continue;}
  // The notification's correlation is not proof. Fetch this scoped resource to
  // resolve its genuine correlation, then inspect the entire registered chain.
  try{
   const resource=await client.getTransfer(event.resourceId),intentId=resource.correlationId;
   if(!intentId||!UUID.test(intentId)){await db.$transaction(tx=>receipt(tx,event,setup,{state:'ignored_unregistered',executionEnabled:false}));results.push({state:'ignored_unregistered'});continue;}
   const bindings=await db.$queryRawUnsafe<{id:string;ownerId:string}[]>('SELECT "id","ownerId" FROM "DwollaTransferReconciliationV1" WHERE "id"=? AND "environment"=? AND "accountId"=?',intentId,setup.environment,setup.accountId);
   if(!bindings[0]){await db.$transaction(tx=>receipt(tx,event,setup,{state:'ignored_unregistered',executionEnabled:false}));results.push({state:'unregistered'});continue;}
   const result=await reconcileDwollaTransfer(db,client,{ownerId:bindings[0].ownerId,intentId},clock,{event,setup});
   if(result.state==='retry'||result.state==='busy')await retryReceipt(db,setup,event.id,result.state==='retry'?result.code:'dwolla_settlement_busy',clock);results.push(result);
  }catch(error){await retryReceipt(db,setup,event.id,safeCode(error),clock);results.push({state:'retry',code:safeCode(error)});}
 }
 return results;
}

/** Bounded startup/catch-up hook. Polling enrolled records also recovers a
 * webhook that arrived before registration or was never delivered. */
export async function runDwollaSettlementBatch(db:PrismaClient,setup:DwollaWebhookSetup,client:Reader,options:{limit?:number;clock?:()=>number}={}){
 const webhooks=await reconcileDwollaWebhookBatch(db,setup,client,options);
 const transfers=await reconcileDwollaPendingBatch(db,client,options);
 return{webhooks,transfers,executionEnabled:false} as const;
}
export async function readDwollaReconciliation(db:PrismaClient,ownerId:string,intentId:string){
 await ensure(db);const row=await rowFor(db,intentId,ownerId);if(!row)return null;
 const s=decode(row);return{status:s.status,debitId:s.debitId,creditId:s.creditId,failureCode:s.failureCode,attempts:s.attempts,lastErrorCode:s.lastErrorCode??null,observedAt:s.observedAt,executionEnabled:false};
}
