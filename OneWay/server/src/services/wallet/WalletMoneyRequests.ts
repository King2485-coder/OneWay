// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import type {PrismaClient,Prisma} from '@prisma/client';
import {createHash} from 'node:crypto';
import {mayCommunicate} from '../AccountVisibility';
import {encryptJson,decryptJson,isFieldEncryptionEnabled} from '../privacy/EncryptionService';

type Tx=Prisma.TransactionClient;
type Status='pending'|'declined'|'canceled'|'expired'|'revoked';
export type WalletRequestInput={id:string;recipientUserId:string;amountMinor:number;currency:'USD';reason?:string;expiresAt?:string};
type Intent={version:1;id:string;requesterUserId:string;recipientUserId:string;amountMinor:number;currency:'USD';reason:string|null;requestedExpiresAt:string|null;createdAtMs:number;expiresAtMs:number;requesterPasswordVersionMs:number|null;recipientPasswordVersionMs:number|null};
type Row={id:string;version:number;requesterUserId:string;recipientUserId:string;sealedIntent:string;createdAtMs:number|bigint;expiresAtMs:number|bigint;status:Status;updatedAtMs:number|bigint};
type Party={id:string;displayName:string;accountStatus:string;loginDisabledAt:Date|null;publicProfileHiddenAt:Date|null;passwordChangedAt:Date|null;identity:{onewayId:string}|null};
export class WalletRequestError extends Error {constructor(readonly status:number,readonly code:string){super(code);}}
const fail=(status:number,code:string):never=>{throw new WalletRequestError(status,code);};
const uuid=(s:string)=>/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
const day=86400000,dailyCount=10,maxPendingCount=100;
export function walletRequestLimits(){
 const configured=Number(process.env.ONEWAY_WALLET_REQUEST_MAX_MINOR??1000000);
 const maxAmountMinor=Number.isSafeInteger(configured)&&configured>=1?Math.min(configured,1000000):0;
 const reason=maxAmountMinor===0?'request_limit_configuration_invalid':!isFieldEncryptionEnabled()?'field_encryption_required':null;
 return{status:reason===null?'available' as const:'unavailable' as const,reason,maxAmountMinor,dailyCount,maxPendingCount,defaultExpirySeconds:7*86400,maxExpirySeconds:30*86400};
}
const definition=`CREATE TABLE IF NOT EXISTS "WalletMoneyRequestV1" (
 "id" TEXT NOT NULL PRIMARY KEY,"version" INTEGER NOT NULL CHECK("version"=1),
 "requesterUserId" TEXT NOT NULL,"recipientUserId" TEXT NOT NULL,"sealedIntent" TEXT NOT NULL,
 "createdAtMs" BIGINT NOT NULL,"expiresAtMs" BIGINT NOT NULL,"updatedAtMs" BIGINT NOT NULL,
 "status" TEXT NOT NULL CHECK("status" IN ('pending','declined','canceled','expired','revoked')),
 FOREIGN KEY("requesterUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
 FOREIGN KEY("recipientUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
)`;
const ready=new WeakMap<PrismaClient,Promise<void>>();
export function ensureWalletMoneyRequests(db:PrismaClient):Promise<void>{
 let promise=ready.get(db);if(promise)return promise;
 promise=(async()=>{
  await db.$executeRawUnsafe(definition);
  const actual=await db.$queryRawUnsafe<{sql:string}[]>('SELECT sql FROM sqlite_master WHERE name=?','WalletMoneyRequestV1');
  const normalize=(s:string)=>s.replace(/IF NOT EXISTS /g,'').replace(/[\s;]/g,'').toLowerCase();
  if(actual.length!==1||normalize(actual[0].sql)!==normalize(definition))throw new Error('wallet_request_schema_conflict');
  await db.$executeRawUnsafe('CREATE INDEX IF NOT EXISTS "WalletMoneyRequestV1_requester" ON "WalletMoneyRequestV1"("requesterUserId","status","createdAtMs")');
  await db.$executeRawUnsafe('CREATE INDEX IF NOT EXISTS "WalletMoneyRequestV1_recipient" ON "WalletMoneyRequestV1"("recipientUserId","status","createdAtMs")');
 })().catch(error=>{ready.delete(db);throw error;});ready.set(db,promise);return promise;
}
async function transaction<T>(db:PrismaClient,work:(tx:Tx)=>Promise<T>):Promise<T>{
 for(let attempt=0;;attempt++)try{return await db.$transaction(async tx=>{
  // Acquire SQLite's writer lock before checking identities, exact retries or
  // quotas. Two independent API processes must share the same decisions.
  await tx.$executeRawUnsafe('UPDATE "WalletMoneyRequestV1" SET "updatedAtMs"="updatedAtMs" WHERE 0');
  return work(tx);
 },{maxWait:5000,timeout:10000});}
 catch(error){const known=error as any,busy=['P2034','P1008','P2028'].includes(known?.code)||(known?.code==='P2010'&&(/locked|busy/i.test(known?.meta?.message??'')||known?.meta?.code==='5'));if(attempt>=2||!busy)throw error;await new Promise(r=>setTimeout(r,20*(attempt+1)));}
}
const context=(id:string,owner:string)=>({domain:'OneWay.WalletRequest.1',id,owner,field:'intent'});
function intent(row:Row):Intent {
 try{
  const saved=decryptJson<Intent>(row.sealedIntent,context(row.id,row.requesterUserId));
  if(saved.version!==1||saved.id!==row.id||saved.requesterUserId!==row.requesterUserId||saved.recipientUserId!==row.recipientUserId||saved.createdAtMs!==Number(row.createdAtMs)||saved.expiresAtMs!==Number(row.expiresAtMs)||
    !Number.isSafeInteger(saved.amountMinor)||saved.amountMinor<1||saved.amountMinor>1000000||saved.currency!=='USD'||!Number.isSafeInteger(saved.createdAtMs)||!Number.isSafeInteger(saved.expiresAtMs)||
    saved.expiresAtMs<=saved.createdAtMs||saved.expiresAtMs-saved.createdAtMs>30*day||(saved.reason!==null&&(typeof saved.reason!=='string'||saved.reason.length>280)))throw new Error('invalid_intent');
  return saved;
 }catch{return fail(503,'wallet_request_temporarily_unavailable');}
}
async function parties(tx:Tx,requester:string,recipient:string){
 const rows=await tx.user.findMany({where:{id:{in:[requester,recipient]}},select:{id:true,displayName:true,accountStatus:true,loginDisabledAt:true,publicProfileHiddenAt:true,passwordChangedAt:true,identity:{select:{onewayId:true}}}});
 return{requester:rows.find(row=>row.id===requester),recipient:rows.find(row=>row.id===recipient)};
}
const active=(party:Party|undefined)=>Boolean(party&&party.accountStatus==='active'&&!party.loginDisabledAt&&!party.publicProfileHiddenAt);
async function permitted(tx:Tx,a:string,b:string){
 const pair=await parties(tx,a,b);
 return{...pair,allowed:active(pair.requester)&&active(pair.recipient)&&await mayCommunicate(tx,a,b)};
}
async function refresh(tx:Tx,row:Row,now:number){
 const saved=intent(row),pair=await permitted(tx,row.requesterUserId,row.recipientUserId);
 if(row.status==='pending'){
  const epochsMatch=(pair.requester?.passwordChangedAt?.getTime()??null)===saved.requesterPasswordVersionMs&&(pair.recipient?.passwordChangedAt?.getTime()??null)===saved.recipientPasswordVersionMs;
  const status:Status=saved.expiresAtMs<=now?'expired':!pair.allowed||!epochsMatch?'revoked':'pending';
  if(status!=='pending'){
   const updated=Math.max(now,Number(row.updatedAtMs),Number(row.createdAtMs));
   await tx.$executeRawUnsafe('UPDATE "WalletMoneyRequestV1" SET "status"=?,"updatedAtMs"=? WHERE "id"=? AND "status"=\'pending\'',status,updated,row.id);
   row={...row,status,updatedAtMs:updated};
  }
 }
 return{row,saved,pair};
}
function summary(value:Awaited<ReturnType<typeof refresh>>,owner:string){
 const {row,saved,pair}=value;
 return{id:row.id,requesterUserId:row.requesterUserId,recipientUserId:row.recipientUserId,
  requesterName:pair.allowed&&active(pair.requester)?pair.requester!.displayName:'Unavailable account',recipientName:pair.allowed&&active(pair.recipient)?pair.recipient!.displayName:'Unavailable account',
  requesterHandle:pair.allowed&&pair.requester?.identity?.onewayId?'@'+pair.requester.identity.onewayId.replace(/^@/,''):null,
  recipientHandle:pair.allowed&&pair.recipient?.identity?.onewayId?'@'+pair.recipient.identity.onewayId.replace(/^@/,''):null,
  direction:row.requesterUserId===owner?'outgoing':'incoming',amountMinor:saved.amountMinor,currency:saved.currency,reason:row.status==='pending'?saved.reason:null,
  status:row.status,createdAt:new Date(saved.createdAtMs).toISOString(),expiresAt:new Date(saved.expiresAtMs).toISOString(),updatedAt:new Date(Number(row.updatedAtMs)).toISOString()};
}
async function ownerEpoch(tx:Tx,owner:string,validated:number|null){
 const user=await tx.user.findUnique({where:{id:owner},select:{accountStatus:true,loginDisabledAt:true,publicProfileHiddenAt:true,passwordChangedAt:true}});
 if(!user||user.accountStatus!=='active'||user.loginDisabledAt||user.publicProfileHiddenAt)return fail(403,'account_not_active');
 if((user.passwordChangedAt?.getTime()??null)!==validated)return fail(401,'session_expired');
 return user.passwordChangedAt?.getTime()??null;
}
export async function createWalletMoneyRequest(db:PrismaClient,owner:string,input:WalletRequestInput,validated:number|null,now=Date.now()){
 const id=input.id?.toLowerCase(),recipient=input.recipientUserId?.toLowerCase(),reason=input.reason?.trim()||null;
 const parsedExpiry=input.expiresAt?Date.parse(input.expiresAt):null;
 if(parsedExpiry!==null&&!Number.isSafeInteger(parsedExpiry))return fail(400,'wallet_request_expiry_invalid');
 const requestedExpiry=parsedExpiry===null?null:new Date(parsedExpiry).toISOString();
 const limits=walletRequestLimits();
 if(!uuid(id??'')||!uuid(recipient??'')||input.currency!=='USD'||(reason!==null&&reason.length>280))return fail(400,'wallet_request_invalid');
 if(owner===recipient)return fail(403,'self_request_forbidden');
 if(limits.status!=='available')return fail(503,limits.reason==='field_encryption_required'?'wallet_request_encryption_unavailable':'wallet_request_temporarily_unavailable');
 if(!Number.isSafeInteger(input.amountMinor)||input.amountMinor<1||input.amountMinor>limits.maxAmountMinor)return fail(400,'wallet_request_amount_invalid');
 await ensureWalletMoneyRequests(db);
 return transaction(db,async tx=>{
  const version=await ownerEpoch(tx,owner,validated);
  const previous=(await tx.$queryRawUnsafe<Row[]>('SELECT * FROM "WalletMoneyRequestV1" WHERE "id"=?',id))[0];
  if(previous){
   if(previous.requesterUserId!==owner)return fail(409,'wallet_request_retry_conflict');
   const saved=intent(previous);
   if(saved.recipientUserId!==recipient||saved.amountMinor!==input.amountMinor||saved.currency!==input.currency||saved.reason!==reason||saved.requestedExpiresAt!==requestedExpiry)return fail(409,'wallet_request_retry_conflict');
   return summary(await refresh(tx,previous,now),owner);
  }
  const expiry=requestedExpiry?Date.parse(requestedExpiry):now+limits.defaultExpirySeconds*1000;
  if(!Number.isSafeInteger(expiry)||expiry<=now||expiry>now+limits.maxExpirySeconds*1000)return fail(400,'wallet_request_expiry_invalid');
  const pair=await permitted(tx,owner,recipient);
  if(!active(pair.requester)||!active(pair.recipient))return fail(403,'account_not_active');
  if(!pair.allowed)return fail(403,'contact_approval_required');
  const pending=await tx.$queryRawUnsafe<Row[]>('SELECT * FROM "WalletMoneyRequestV1" WHERE "status"=\'pending\' AND ("requesterUserId"=? OR "recipientUserId"=? OR "requesterUserId"=? OR "recipientUserId"=?) LIMIT 401',owner,owner,recipient,recipient);
  if(pending.length>400)return fail(429,'wallet_request_pending_limit');
  for(const row of pending)await refresh(tx,row,now);
  const daily=await tx.$queryRawUnsafe<{count:bigint}[]>('SELECT COUNT(*) AS count FROM "WalletMoneyRequestV1" WHERE "requesterUserId"=? AND "createdAtMs">=?',owner,now-day);
  if(Number(daily[0].count)>=dailyCount)return fail(429,'wallet_request_daily_limit');
  for(const party of [owner,recipient]){
   const count=await tx.$queryRawUnsafe<{count:bigint}[]>('SELECT COUNT(*) AS count FROM "WalletMoneyRequestV1" WHERE "status"=\'pending\' AND ("requesterUserId"=? OR "recipientUserId"=?)',party,party);
   if(Number(count[0].count)>=maxPendingCount)return fail(429,'wallet_request_pending_limit');
  }
  const saved:Intent={version:1,id,requesterUserId:owner,recipientUserId:recipient,amountMinor:input.amountMinor,currency:'USD',reason,requestedExpiresAt:requestedExpiry,createdAtMs:now,expiresAtMs:expiry,requesterPasswordVersionMs:version,recipientPasswordVersionMs:pair.recipient!.passwordChangedAt?.getTime()??null};
  const sealed=encryptJson(saved,context(id,owner));
  await tx.$executeRawUnsafe('INSERT INTO "WalletMoneyRequestV1" ("id","version","requesterUserId","recipientUserId","sealedIntent","createdAtMs","expiresAtMs","updatedAtMs","status") VALUES (?,1,?,?,?,?,?,?,\'pending\')',id,owner,recipient,sealed,now,expiry,now);
  return summary({row:{id,version:1,requesterUserId:owner,recipientUserId:recipient,sealedIntent:sealed,createdAtMs:now,expiresAtMs:expiry,updatedAtMs:now,status:'pending'},saved,pair},owner);
 });
}
export async function listWalletMoneyRequests(db:PrismaClient,owner:string,validated:number|null,now=Date.now()){
 await ensureWalletMoneyRequests(db);
 return transaction(db,async tx=>{
  await ownerEpoch(tx,owner,validated);
  const rows=await tx.$queryRawUnsafe<Row[]>('SELECT * FROM "WalletMoneyRequestV1" WHERE "requesterUserId"=? OR "recipientUserId"=? ORDER BY CASE "status" WHEN \'pending\' THEN 0 ELSE 1 END,"createdAtMs" DESC,"id" ASC LIMIT 200',owner,owner);
  const results=[];for(const row of rows)results.push(summary(await refresh(tx,row,now),owner));return results;
 });
}
export async function transitionWalletMoneyRequest(db:PrismaClient,owner:string,id:string,action:'decline'|'cancel',validated:number|null,now=Date.now()){
 if(!uuid(id))return fail(400,'wallet_request_invalid');await ensureWalletMoneyRequests(db);
 const result=await transaction(db,async tx=>{
  await ownerEpoch(tx,owner,validated);
  const row=(await tx.$queryRawUnsafe<Row[]>('SELECT * FROM "WalletMoneyRequestV1" WHERE "id"=? AND ("requesterUserId"=? OR "recipientUserId"=?)',id.toLowerCase(),owner,owner))[0];
  if(!row||(action==='cancel'?row.requesterUserId:row.recipientUserId)!==owner)return fail(404,'wallet_request_not_found');
  const value=await refresh(tx,row,now),target:Status=action==='cancel'?'canceled':'declined';
  if(value.row.status===target)return{request:summary(value,owner)};
  // Commit observed expiry/revocation even when the requested transition is
  // refused; throwing inside the transaction would roll that evidence back.
  if(value.row.status!=='pending')return{request:null};
  const updated=Math.max(now,Number(row.updatedAtMs),Number(row.createdAtMs));
  await tx.$executeRawUnsafe('UPDATE "WalletMoneyRequestV1" SET "status"=?,"updatedAtMs"=? WHERE "id"=? AND "status"=\'pending\'',target,updated,row.id);
  value.row={...value.row,status:target,updatedAtMs:updated};return{request:summary(value,owner)};
 });
 if(!result.request)return fail(409,'wallet_request_not_pending');return result.request;
}

/** Trusted payment preparation/claim guard. The caller ensures the schema and
 * holds the workspace writer transaction; no client-supplied payment fields. */
export async function pendingWalletRequestForPaymentInTransaction(tx:Tx,payer:string,id:string,validated:number|null,now:number){
 await ownerEpoch(tx,payer,validated);
 const row=(await tx.$queryRawUnsafe<Row[]>('SELECT * FROM "WalletMoneyRequestV1" WHERE "id"=? AND "recipientUserId"=?',id,payer))[0];
 if(!row)return fail(404,'wallet_request_not_found');
 const saved=intent(row),pair=await permitted(tx,row.requesterUserId,row.recipientUserId);
 if(row.status!=='pending'||saved.createdAtMs>now||saved.expiresAtMs<=now||!pair.allowed||
  saved.requesterPasswordVersionMs!==(pair.requester?.passwordChangedAt?.getTime()??null)||
  saved.recipientPasswordVersionMs!==(pair.recipient?.passwordChangedAt?.getTime()??null))return fail(409,'wallet_request_not_pending');
 return{requestId:row.id,recipientUserId:row.requesterUserId,amountMinor:saved.amountMinor,currency:saved.currency,
  expiresAt:saved.expiresAtMs,recipientEpoch:saved.requesterPasswordVersionMs,
  requestDigest:createHash('sha256').update('OneWay.WalletRequestPaymentBinding.1\n'+JSON.stringify(saved)).digest('hex')};
}
