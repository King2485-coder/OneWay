// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import {before,after,test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes,createHmac} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {PrismaClient} from '@prisma/client';
import type {DwollaTransfer} from '../src/services/wallet/DwollaWalletClient';
const directory=mkdtempSync(join(tmpdir(),'oneway-dwolla-settlement-')),url='file:'+join(directory,'synthetic.db');
process.env.NODE_ENV='test';process.env.DATABASE_URL=url;process.env.FIELD_ENCRYPTION_ENABLED='true';process.env.FIELD_ENCRYPTION_MASTER_KEY_BASE64=randomBytes(32).toString('base64');
const db=new PrismaClient({datasources:{db:{url}}});
let service:typeof import('../src/services/wallet/DwollaSettlementReconciliation'),journal:typeof import('../src/services/wallet/WalletTransferJournal'),rules:typeof import('../src/services/wallet/WalletTransferLifecycle'),inbox:typeof import('../src/services/wallet/DwollaWebhookInbox');
before(async()=>{writeFileSync(join(directory,'synthetic.db'),'');const made=spawnSync(process.execPath,[resolve('node_modules/prisma/build/index.js'),'db','push','--skip-generate','--schema','prisma/schema.prisma'],{env:process.env,encoding:'utf8'});assert.equal(made.status,0,made.stderr);service=await import('../src/services/wallet/DwollaSettlementReconciliation');journal=await import('../src/services/wallet/WalletTransferJournal');rules=await import('../src/services/wallet/WalletTransferLifecycle');inbox=await import('../src/services/wallet/DwollaWebhookInbox');});
after(async()=>{await db.$disconnect();rmSync(directory,{recursive:true,force:true});});
class Fixture{
 environment='sandbox' as const;accountId=randomUUID();ownerId=randomUUID();recipientId=randomUUID();sender=randomUUID();recipient=randomUUID();source=randomUUID();destination=randomUUID();main=randomUUID();debit=randomUUID();credit=randomUUID();intentId=randomUUID();secret=randomBytes(48).toString('hex');now=100000;reads=0;includeRemovedCalls:boolean[]=[];foreignCustomer=false;unavailable=false;duplicateDiscovery=false;blockNextMain=false;blocked?:()=>void;release?:()=>void;
 nodes=new Map<string,DwollaTransfer>();
 intent(){return{id:this.intentId,ownerId:this.ownerId,recipientId:this.recipientId,amountMinor:100,currency:'USD' as const,environment:this.environment,accountId:this.accountId,sourceId:this.source,destinationId:this.destination,requestId:null};}
 constructor(){const base={environment:this.environment,accountId:this.accountId,status:'pending',amountCents:100,currency:'USD' as const,correlationId:this.intentId};
  this.nodes.set(this.main,{...base,id:this.main,sourceFundingSourceId:this.source,destinationFundingSourceId:this.destination,sourceCustomerId:this.sender,destinationCustomerId:this.recipient,fundingTransferId:this.debit,fundedTransferId:null});
  this.nodes.set(this.debit,{...base,id:this.debit,sourceFundingSourceId:this.source,destinationFundingSourceId:null,sourceCustomerId:null,destinationCustomerId:this.sender,fundingTransferId:null,fundedTransferId:this.main});
 }
 setup(){return{environment:this.environment,accountId:this.accountId,secret:this.secret};}
 binding(id:string|null=this.main){return{ownerId:this.ownerId,intentId:this.intentId,providerTransferId:id,senderCustomerId:this.sender,recipientCustomerId:this.recipient};}
 input(){return{ownerId:this.ownerId,intentId:this.intentId};}
 async seed(known=true){for(const id of [this.ownerId,this.recipientId])await db.user.create({data:{id,displayName:'Fictional settlement owner'}});const draft=await journal.saveTransferDraft(db,this.intent());const authorized=await journal.updateTransfer(db,this.ownerId,this.intentId,draft.revision,s=>rules.authorizeTransfer(s,{id:randomUUID(),ownerId:this.ownerId,intentDigest:s.digest,expiresAt:this.now+10000},this.now));const submitting=await journal.updateTransfer(db,this.ownerId,this.intentId,authorized.revision,s=>rules.beginTransferSubmission(s,this.now));
  await journal.updateTransfer(db,this.ownerId,this.intentId,submitting.revision,s=>known?rules.reconcileTransfer(s,{intent:s.intent,providerTransferId:this.main,status:'pending'}):rules.markTransferAmbiguous(s));
  await service.registerDwollaReconciliation(db,this.binding(known?this.main:null));
 }
 creditStage(status='pending'){this.nodes.get(this.main)!.status='processed';this.nodes.get(this.debit)!.status='processed';this.nodes.get(this.main)!.fundedTransferId=this.credit;
  this.nodes.set(this.credit,{environment:this.environment,accountId:this.accountId,id:this.credit,status,amountCents:100,currency:'USD',correlationId:this.intentId,sourceFundingSourceId:null,destinationFundingSourceId:this.destination,sourceCustomerId:this.recipient,destinationCustomerId:null,fundingTransferId:this.main,fundedTransferId:null});}
 async verifyAccountBinding(){this.reads++;return{environment:this.environment,accountId:this.accountId};}
 async getCustomer(id:string){this.reads++;return{id,type:'personal',status:this.nodes.get(this.credit)?.status==='failed'?'suspended':'verified',correlationId:this.foreignCustomer?randomUUID():id===this.sender?this.ownerId:this.recipientId};}
 async listFundingSources(customerId:string,includeRemoved=false){this.reads++;this.includeRemovedCalls.push(includeRemoved);const returned=this.nodes.get(this.credit)?.status==='failed';return[{id:customerId===this.sender?this.source:this.destination,customerId,type:'bank',status:returned?'unverified':'verified',name:'Synthetic bank',removed:returned}];}
 async getTransfer(id:string){this.reads++;if(this.unavailable)throw Object.assign(Error('private provider body'),{code:'dwolla_network_unavailable'});const value=structuredClone(this.nodes.get(id));if(!value)throw Object.assign(Error('not found'),{code:'dwolla_provider_rejected'});if(id===this.main&&this.blockNextMain){this.blockNextMain=false;this.blocked?.();await new Promise<void>(done=>this.release=done);}return value;}
 async listCustomerTransfers(customerId:string,correlationId:string){this.reads++;assert.equal(customerId,this.sender);assert.equal(correlationId,this.intentId);const main=structuredClone(this.nodes.get(this.main)!);return this.duplicateDiscovery?[main,main]:[main];}
 async getTransferFailure(id:string){this.reads++;return{transferId:id,code:'R03',failedFundingSourceId:id===this.debit?this.source:this.destination,customerId:id===this.debit?this.sender:this.recipient};}
 async send(resource=this.main,topic='customer_transfer_completed'){const id=randomUUID(),origin='https://api-sandbox.dwolla.com',event={id,resourceId:resource,correlationId:this.intentId,topic,created:new Date(this.now).toISOString(),_links:{account:{href:origin+'/accounts/'+this.accountId},self:{href:origin+'/events/'+id},resource:{href:origin+'/transfers/'+resource},customer:{href:origin+'/customers/'+this.sender}}};const raw=Buffer.from(JSON.stringify(event));await inbox.receiveDwollaWebhook(db,this.setup(),raw,createHmac('sha256',this.secret).update(raw).digest('hex'),this.now);return{event,raw};}
 async load(){return journal.loadTransfer(db,this.ownerId,this.intentId);}
}

test('main completion waits for the final bank leg; signed duplicate and repeated reads settle only once',async()=>{
 const f=new Fixture();await f.seed();f.nodes.get(f.main)!.status='processed';f.nodes.get(f.debit)!.status='processed';const sent=await f.send();
 const first=await service.reconcileDwollaWebhookBatch(db,f.setup(),f,{clock:()=>f.now});assert.equal(first[0].state,'reconciled');assert.equal((await f.load())!.status,'pending');
 const calls=f.reads;await inbox.receiveDwollaWebhook(db,f.setup(),sent.raw,createHmac('sha256',f.secret).update(sent.raw).digest('hex'),f.now);assert.deepEqual(await service.reconcileDwollaWebhookBatch(db,f.setup(),f,{clock:()=>f.now}),[]);assert.equal(f.reads,calls);
 f.creditStage('pending');await service.reconcileDwollaTransfer(db,f,f.input(),()=>f.now);assert.equal((await f.load())!.status,'pending');
 f.nodes.get(f.credit)!.status='processed';await service.reconcileDwollaTransfer(db,f,f.input(),()=>f.now);const settled=(await f.load())!;assert.equal(settled.status,'settled');await service.reconcileDwollaTransfer(db,f,f.input(),()=>f.now);assert.equal((await f.load())!.revision,settled.revision);
 const row=(await db.$queryRawUnsafe<any[]>('SELECT * FROM "DwollaTransferReconciliationV1" WHERE "id"=?',f.intentId))[0];assert.match(row.sealedState,/aes-256-gcm/);assert.equal(row.sealedState.includes(f.source),false);assert.equal(row.sealedState.includes('R03'),false);
});
test('wrong account, customer correlation, amount, funding source, correlation and reciprocal chain never settle',async()=>{
 for(const change of [(f:Fixture)=>{f.foreignCustomer=true;},(f:Fixture)=>{f.nodes.get(f.main)!.amountCents=101;},(f:Fixture)=>{f.nodes.get(f.main)!.sourceFundingSourceId=randomUUID();},(f:Fixture)=>{f.nodes.get(f.main)!.correlationId=randomUUID();},(f:Fixture)=>{f.nodes.get(f.credit)!.fundingTransferId=f.debit;},(f:Fixture)=>{f.nodes.get(f.credit)!.sourceCustomerId=f.sender;},(f:Fixture)=>{f.nodes.get(f.debit)!.fundingTransferId=f.credit;}]){
  const f=new Fixture();await f.seed();f.creditStage('processed');change(f);const result=await service.reconcileDwollaTransfer(db,f,f.input(),()=>f.now);assert.equal(result.state,'retry');assert.equal((await f.load())!.status,'pending');
 }
 const f=new Fixture();await f.seed();f.accountId=randomUUID();await assert.rejects(service.reconcileDwollaTransfer(db,f,f.input(),()=>f.now),{code:'dwolla_settlement_binding_mismatch'});assert.equal((await f.load())!.status,'pending');
});
test('late ACH failure remains a return after bank removal/customer suspension; stale completion cannot resurrect it',async()=>{
 const f=new Fixture();await f.seed();f.creditStage('processed');await service.reconcileDwollaTransfer(db,f,f.input(),()=>f.now);assert.equal((await f.load())!.status,'settled');
 f.nodes.get(f.credit)!.status='failed';await f.send(f.credit,'customer_bank_transfer_failed');await service.reconcileDwollaWebhookBatch(db,f.setup(),f,{clock:()=>f.now});const returned=(await f.load())!;assert.equal(returned.status,'returned');assert.equal((await service.readDwollaReconciliation(db,f.ownerId,f.intentId))!.failureCode,'R03');assert.ok(f.includeRemovedCalls.every(Boolean));
 f.nodes.get(f.credit)!.status='processed';await f.send();await service.reconcileDwollaWebhookBatch(db,f.setup(),f,{clock:()=>f.now});assert.equal((await f.load())!.status,'returned');assert.equal((await f.load())!.revision,returned.revision);assert.equal((await service.readDwollaReconciliation(db,f.ownerId,f.intentId))!.failureCode,'R03');
});
test('no delivery and an unknown submission ID recover through exact read-only discovery without another POST',async()=>{
 const f=new Fixture();await f.seed(false);f.creditStage('processed');const result=await service.runDwollaSettlementBatch(db,f.setup(),f,{clock:()=>f.now});assert.equal(result.transfers[0].state,'reconciled');assert.equal((await f.load())!.providerTransferId,f.main);assert.equal((await f.load())!.status,'settled');
 const ambiguous=new Fixture();await ambiguous.seed(false);ambiguous.duplicateDiscovery=true;const stopped=await service.reconcileDwollaTransfer(db,ambiguous,ambiguous.input(),()=>ambiguous.now);assert.equal(stopped.state,'retry');assert.equal((await ambiguous.load())!.status,'unknown');assert.equal((await ambiguous.load())!.providerTransferId,null);
});
test('event-level backoff prevents a failed oldest resource fetch from starving later valid delivery',async()=>{
 const f=new Fixture();await f.seed();f.creditStage('processed');const first=await f.send();f.unavailable=true;const a=await service.reconcileDwollaWebhookBatch(db,f.setup(),f,{limit:1,clock:()=>f.now});assert.equal(a[0].state,'retry');
 const raw=(await db.$queryRawUnsafe<any[]>('SELECT * FROM "DwollaWebhookReceiptsV1" WHERE "eventId"=?',first.event.id))[0];assert.equal(raw.state,'retry');assert.ok(Number(raw.nextAttemptAtMs)>f.now);assert.equal(raw.sealedReceipt.includes('private provider body'),false);
 f.unavailable=false;f.now++;const second=await f.send();const b=await service.reconcileDwollaWebhookBatch(db,f.setup(),f,{limit:1,clock:()=>f.now});assert.equal(b[0].state,'reconciled');assert.equal((await f.load())!.status,'settled');
 assert.equal((await db.$queryRawUnsafe<any[]>('SELECT * FROM "DwollaWebhookReceiptsV1" WHERE "eventId"=?',second.event.id))[0].state,'done');
});
test('competing workers and an expired worker cannot overwrite a later authoritative result',async()=>{
 const f=new Fixture();await f.seed();f.creditStage('processed');let ready!:()=>void;const waiting=new Promise<void>(done=>ready=done);f.blocked=ready;f.blockNextMain=true;
 const first=service.reconcileDwollaTransfer(db,f,f.input(),()=>f.now);await waiting;
 const other=new PrismaClient({datasources:{db:{url}}});try{
  assert.equal((await service.reconcileDwollaTransfer(other,f,f.input(),()=>f.now)).state,'busy');
  f.now+=120001;f.nodes.get(f.credit)!.status='failed';const second=await service.reconcileDwollaTransfer(other,f,f.input(),()=>f.now);assert.equal(second.state,'reconciled');assert.equal((await f.load())!.status,'failed');
  f.release!();assert.equal((await first).state,'retry');assert.equal((await f.load())!.status,'failed');
 }finally{f.release?.();await other.$disconnect();}
});
test('unregistered early webhook is harmless and later enrollment/poll still catches up; sealed inbox tampering never drives provider reads',async()=>{
 const f=new Fixture();for(const id of [f.ownerId,f.recipientId])await db.user.create({data:{id,displayName:'Fictional pre-enrollment owner'}});await f.send();const early=await service.reconcileDwollaWebhookBatch(db,f.setup(),f,{clock:()=>f.now});assert.equal(early[0].state,'unregistered');
 const draft=await journal.saveTransferDraft(db,f.intent());const authorized=await journal.updateTransfer(db,f.ownerId,f.intentId,draft.revision,s=>rules.authorizeTransfer(s,{id:randomUUID(),ownerId:f.ownerId,intentDigest:s.digest,expiresAt:f.now+10000},f.now));const submitting=await journal.updateTransfer(db,f.ownerId,f.intentId,authorized.revision,s=>rules.beginTransferSubmission(s,f.now));await journal.updateTransfer(db,f.ownerId,f.intentId,submitting.revision,s=>rules.reconcileTransfer(s,{intent:s.intent,providerTransferId:f.main,status:'pending'}));await service.registerDwollaReconciliation(db,f.binding());f.creditStage('processed');await service.runDwollaSettlementBatch(db,f.setup(),f,{clock:()=>f.now});assert.equal((await f.load())!.status,'settled');
 const another=new Fixture();await another.seed();const event=await another.send();await db.$executeRawUnsafe('UPDATE "DwollaWebhookInboxV1" SET "payload"=? WHERE "eventId"=?','tampered',event.event.id);const reads=another.reads;const result=await service.reconcileDwollaWebhookBatch(db,another.setup(),another,{clock:()=>another.now});assert.equal(result[0].state,'retry');assert.equal(another.reads,reads);
});
test('registration and encrypted reconciliation state cannot be retargeted',async()=>{
 const f=new Fixture();await f.seed();assert.equal((await service.registerDwollaReconciliation(db,f.binding())).duplicate,true);
 await assert.rejects(service.registerDwollaReconciliation(db,{...f.binding(),recipientCustomerId:randomUUID()}),{code:'dwolla_settlement_registration_conflict'});
 await db.$executeRawUnsafe('UPDATE "DwollaTransferReconciliationV1" SET "accountId"=? WHERE "id"=?',randomUUID(),f.intentId);
 await assert.rejects(service.reconcileDwollaTransfer(db,f,f.input(),()=>f.now),{code:'dwolla_settlement_integrity_failed'});
});
test('resource inspection proves the registered graph without changing any journal, lease or receipt state',async()=>{
 const f=new Fixture();await f.seed(false);f.creditStage('processed');
 const tables=['DwollaTransferReconciliationV1','WalletTransferJournalV1','DwollaWebhookReceiptsV1'];
 const before=await Promise.all(tables.map(table=>db.$queryRawUnsafe<any[]>('SELECT * FROM "'+table+'" ORDER BY 1')));
 const proof=await service.inspectDwollaSettlementResources(db,f,f.input());assert.equal(proof.status,'settled');assert.equal(proof.providerTransferId,f.main);assert.deepEqual(new Set(proof.resourceIds),new Set([f.main,f.debit,f.credit]));
 const after=await Promise.all(tables.map(table=>db.$queryRawUnsafe<any[]>('SELECT * FROM "'+table+'" ORDER BY 1')));assert.deepEqual(after,before);assert.equal((await f.load())!.providerTransferId,null);
 f.foreignCustomer=true;await assert.rejects(service.inspectDwollaSettlementResources(db,f,f.input()),{code:'dwolla_settlement_binding_mismatch'});assert.deepEqual(await db.$queryRawUnsafe<any[]>('SELECT * FROM "DwollaTransferReconciliationV1" ORDER BY 1'),before[0]);
});
test('recipient deletion after submission cannot roll back the retained sender settlement',async()=>{
 const f=new Fixture();await f.seed();f.creditStage('processed');await db.user.delete({where:{id:f.recipientId}});
 const result=await service.reconcileDwollaTransfer(db,f,f.input(),()=>f.now);assert.equal(result.state,'reconciled');assert.equal((await f.load())!.status,'settled');
 assert.equal((await db.$queryRawUnsafe<any[]>('SELECT * FROM "WalletWorkspaceV1" WHERE "ownerId"=?',f.recipientId)).length,0);
 assert.equal((await db.$queryRawUnsafe<any[]>('SELECT * FROM "WalletTransferNoticeOutboxV1" WHERE "ownerId"=?',f.recipientId)).length,0);
});
