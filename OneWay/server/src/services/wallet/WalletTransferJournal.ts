// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import type {PrismaClient,Prisma} from '@prisma/client';
import {encryptJson,decryptJson,isFieldEncryptionEnabled} from '../privacy/EncryptionService';
import {draftTransfer,transferDigest,type TransferIntent,type TransferState,WalletTransferRuleError} from './WalletTransferLifecycle';
// Internal persistence only. No endpoint accepts a serialized state or an authorization proof.
const table=`CREATE TABLE IF NOT EXISTS "WalletTransferJournalV1" (
 "id" TEXT PRIMARY KEY NOT NULL,"ownerId" TEXT NOT NULL,"revision" INTEGER NOT NULL,
 "sealedState" TEXT NOT NULL,FOREIGN KEY("ownerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE)`;
const ready=new WeakMap<PrismaClient,Promise<void>>();
const fail=(code:string):never=>{throw new WalletTransferRuleError(code);};
function context(id:string,ownerId:string){return {domain:'OneWay.WalletTransferJournal.1',id,owner:ownerId,field:'state'};}
export async function ensureWalletTransferJournal(db:PrismaClient){
 if(!isFieldEncryptionEnabled())return fail('transfer_encryption_required');
 let setup=ready.get(db);if(!setup){setup=(async()=>{
  await db.$executeRawUnsafe(table);
  const rows=await db.$queryRawUnsafe<{sql:string}[]>('SELECT sql FROM sqlite_master WHERE name=?','WalletTransferJournalV1');
  const normalize=(v:string)=>v.replace(/IF NOT EXISTS /g,'').replace(/[\s;]/g,'').toLowerCase();
  if(rows.length!==1||normalize(rows[0].sql)!==normalize(table))return fail('transfer_schema_conflict');
 })().catch(error=>{ready.delete(db);throw error;});ready.set(db,setup);}await setup;
}
type Row={id:string;ownerId:string;revision:number;sealedState:string};
function decode(row:Row):TransferState {
 try{
  const state=decryptJson<TransferState>(row.sealedState,context(row.id,row.ownerId));
  if(state.intent.id!==row.id||state.intent.ownerId!==row.ownerId||state.revision!==row.revision||transferDigest(state.intent)!==state.digest)
   throw Error('mismatch');
  return Object.freeze({...state,intent:Object.freeze({...state.intent})});
 }catch{return fail('transfer_journal_integrity_failed');}
}
export async function loadTransfer(db:PrismaClient,ownerId:string,id:string):Promise<TransferState|null>{
 await ensureWalletTransferJournal(db);return loadTransferInTransaction(db,ownerId,id);
}
/** Caller must ensure the schema before opening its transaction. */
export async function loadTransferInTransaction(db:Prisma.TransactionClient,ownerId:string,id:string):Promise<TransferState|null>{
 const rows=await db.$queryRawUnsafe<Row[]>('SELECT * FROM "WalletTransferJournalV1" WHERE "id"=? AND "ownerId"=?',id,ownerId);
 return rows[0]?decode(rows[0]):null;
}
export async function saveTransferDraft(db:PrismaClient,input:TransferIntent):Promise<TransferState>{
 await ensureWalletTransferJournal(db);return saveTransferDraftInTransaction(db,input);
}
export async function saveTransferDraftInTransaction(db:Prisma.TransactionClient,input:TransferIntent):Promise<TransferState>{
 const state=draftTransfer(input);
 const sealed=encryptJson(state,context(input.id,input.ownerId));
 await db.$executeRawUnsafe('INSERT OR IGNORE INTO "WalletTransferJournalV1" ("id","ownerId","revision","sealedState") VALUES (?,?,0,?)',input.id,input.ownerId,sealed);
 const previous=await loadTransferInTransaction(db,input.ownerId,input.id);
 if(!previous||previous.digest!==state.digest)return fail('transfer_retry_conflict');
 return previous;
}
/** Compare-and-swap prevents independent workers from both claiming submission.
 * Only trusted domain reducers belong here; this callback is never HTTP input.
 * Persist the submitting state before doing any future provider business write. */
export async function updateTransfer(db:PrismaClient,ownerId:string,id:string,expectedRevision:number,
 reduce:(current:TransferState)=>TransferState):Promise<TransferState>{
 await ensureWalletTransferJournal(db);return updateTransferInTransaction(db,ownerId,id,expectedRevision,reduce);
}
export async function updateTransferInTransaction(db:Prisma.TransactionClient,ownerId:string,id:string,expectedRevision:number,
 reduce:(current:TransferState)=>TransferState):Promise<TransferState>{
 const current=await loadTransferInTransaction(db,ownerId,id);
 if(!current)return fail('transfer_not_found');
 if(current.revision!==expectedRevision)return fail('transfer_revision_conflict');
 const next=reduce(current);
 if(next===current)return current;
 if(next.revision!==current.revision+1||next.digest!==current.digest||transferDigest(next.intent)!==current.digest)
  return fail('transfer_transition_invalid');
 const changed=await db.$executeRawUnsafe('UPDATE "WalletTransferJournalV1" SET "revision"=?,"sealedState"=? WHERE "id"=? AND "ownerId"=? AND "revision"=?',
  next.revision,encryptJson(next,context(id,ownerId)),id,ownerId,expectedRevision);
 if(changed!==1)return fail('transfer_revision_conflict');
 return next;
}
