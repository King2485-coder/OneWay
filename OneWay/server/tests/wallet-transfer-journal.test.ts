// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import {before,after,test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {PrismaClient} from '@prisma/client';
const folder=mkdtempSync(join(tmpdir(),'oneway-transfer-journal-')),url='file:'+join(folder,'synthetic.db');
process.env.NODE_ENV='test';process.env.DATABASE_URL=url;process.env.FIELD_ENCRYPTION_ENABLED='true';
process.env.FIELD_ENCRYPTION_MASTER_KEY_BASE64=randomBytes(32).toString('base64');
const db=new PrismaClient({datasources:{db:{url}}});
let journal:typeof import('../src/services/wallet/WalletTransferJournal');
let lifecycle:typeof import('../src/services/wallet/WalletTransferLifecycle');
before(async()=>{
 writeFileSync(join(folder,'synthetic.db'),'');
 const result=spawnSync(process.execPath,[resolve('node_modules/prisma/build/index.js'),'db','push','--skip-generate','--schema','prisma/schema.prisma'],{env:process.env,encoding:'utf8'});
 assert.equal(result.status,0,result.stderr);
 journal=await import('../src/services/wallet/WalletTransferJournal');lifecycle=await import('../src/services/wallet/WalletTransferLifecycle');
});
after(async()=>{await db.$disconnect();rmSync(folder,{recursive:true,force:true});});
async function draft(){
 const ownerId=randomUUID(),recipientId=randomUUID();
 for(const id of [ownerId,recipientId])await db.user.create({data:{id,displayName:'Fictional transfer rehearsal'}});
 return {id:randomUUID(),ownerId,recipientId,amountMinor:1234,currency:'USD' as const,environment:'sandbox' as const,
 accountId:randomUUID(),sourceId:randomUUID(),destinationId:randomUUID(),requestId:null};
}
test('encrypted drafts survive restart, are owner scoped and reject changed retries',async()=>{
 const intent=await draft(),state=await journal.saveTransferDraft(db,intent);
 assert.equal((await journal.saveTransferDraft(db,intent)).revision,0);
 await assert.rejects(journal.saveTransferDraft(db,{...intent,amountMinor:1}),{code:'transfer_retry_conflict'});
 assert.equal(await journal.loadTransfer(db,intent.recipientId,intent.id),null);
 const raw=(await db.$queryRawUnsafe<any[]>('SELECT * FROM "WalletTransferJournalV1" WHERE "id"=?',intent.id))[0];
 assert.match(raw.sealedState,/aes-256-gcm/);assert.equal(raw.sealedState.includes(intent.sourceId),false);
 const reopened=new PrismaClient({datasources:{db:{url}}});
 try{assert.deepEqual(await journal.loadTransfer(reopened,intent.ownerId,intent.id),state);}finally{await reopened.$disconnect();}
});
test('independent workers cannot both claim submission; restart requires reconciliation',async()=>{
 const intent=await draft(),state=await journal.saveTransferDraft(db,intent),now=100000;
 const a=await journal.updateTransfer(db,intent.ownerId,intent.id,state.revision,current=>lifecycle.authorizeTransfer(current,
 {id:randomUUID(),ownerId:intent.ownerId,intentDigest:state.digest,expiresAt:now+10000},now));
 const second=new PrismaClient({datasources:{db:{url}}});
 try{
  const result=await Promise.allSettled([db,second].map(client=>journal.updateTransfer(client,intent.ownerId,intent.id,a.revision,s=>lifecycle.beginTransferSubmission(s,now))));
  assert.equal(result.filter(v=>v.status==='fulfilled').length,1);
  const rejected=result.find(v=>v.status==='rejected') as PromiseRejectedResult;
  assert.equal(rejected.reason.code,'transfer_revision_conflict');
  const loaded=(await journal.loadTransfer(second,intent.ownerId,intent.id))!;assert.equal(loaded.status,'submitting');
  assert.throws(()=>lifecycle.beginTransferSubmission(loaded,now),{code:'transfer_authorization_required'});
  const uncertain=await journal.updateTransfer(second,intent.ownerId,intent.id,loaded.revision,lifecycle.markTransferAmbiguous);
  const returned=await journal.updateTransfer(db,intent.ownerId,intent.id,uncertain.revision,s=>lifecycle.reconcileTransfer(s,{intent,providerTransferId:randomUUID(),status:'returned'}));
  assert.equal(returned.status,'returned');
 }finally{await second.$disconnect();}
});
test('journal header and payload tampering cannot retarget or silently revive payments',async()=>{
 const intent=await draft();await journal.saveTransferDraft(db,intent);
 await db.$executeRawUnsafe('UPDATE "WalletTransferJournalV1" SET "revision"=999 WHERE "id"=?',intent.id);
 await assert.rejects(journal.loadTransfer(db,intent.ownerId,intent.id),{code:'transfer_journal_integrity_failed'});
 const other=await draft();await journal.saveTransferDraft(db,other);
 await db.$executeRawUnsafe('UPDATE "WalletTransferJournalV1" SET "sealedState"=? WHERE "id"=?','plaintext',other.id);
 await assert.rejects(journal.loadTransfer(db,other.ownerId,other.id),{code:'transfer_journal_integrity_failed'});
});
