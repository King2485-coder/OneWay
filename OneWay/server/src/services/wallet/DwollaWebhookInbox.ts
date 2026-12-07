// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import {createHash} from 'node:crypto';
import type {PrismaClient} from '@prisma/client';
import {z} from 'zod';
import {encryptJson,decryptJson,isFieldEncryptionEnabled} from '../privacy/EncryptionService';
import {verifyDwollaWebhookSignature} from './DwollaWalletClient';

export type DwollaEnvironment='sandbox'|'production';
export type DwollaWebhookSetup={environment:DwollaEnvironment;accountId:string;secret:string};
export class DwollaPreparationError extends Error {
 constructor(readonly status:number,readonly code:string){super(code);}
}
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function dwollaOrigin(environment:DwollaEnvironment){return environment==='sandbox'?'https://api-sandbox.dwolla.com':'https://api.dwolla.com';}
export function dwollaPreparationReadiness(env:NodeJS.ProcessEnv=process.env,encryptionReady=isFieldEncryptionEnabled()) {
 const environment=env.ONEWAY_DWOLLA_ENVIRONMENT;
 const modeReady=environment==='sandbox'||environment==='production';
 const accountReady=uuid.test(env.ONEWAY_DWOLLA_ACCOUNT_ID?.trim().toLowerCase()??'');
 const credentialsReady=Boolean(env.ONEWAY_DWOLLA_CLIENT_ID?.trim()&&env.ONEWAY_DWOLLA_CLIENT_SECRET?.trim());
 const secretBytes=Buffer.byteLength(env.ONEWAY_DWOLLA_WEBHOOK_SECRET??'','utf8');
 const webhookReady=secretBytes>=32&&secretBytes<=4096;
 const connectionConfigured=modeReady&&accountReady&&credentialsReady&&webhookReady&&encryptionReady;
 return {
  provider:'dwolla',environment:modeReady?environment:null,connectionConfigured,
  credentialsConfigured:credentialsReady,accountConfigured:accountReady,webhookConfigured:webhookReady,
  encryptedStorageReady:encryptionReady,accountBindingVerified:false,
  executionEnabled:false,providerProgramApproved:false,strongAuthenticationVerified:false,
  customerOnboardingVerified:false,settlementReconciliationVerified:false,
  stage:connectionConfigured?'provider_verification_required':'provider_connection_required',
  message:connectionConfigured
   ?'The Dwolla connection details are present. Provider approval, account verification, customer setup, strong authentication and settlement checks are still required before money can move.'
   :'OneWay is preparing Dwolla for personal money transfers. A Dwolla account and approved connection are required before money can move.',
  webhookPath:'/api/wallet/providers/dwolla/webhook',
  capabilities:{sendMoney:false,addMoney:false,withdrawMoney:false,payRequests:false},
 } as const;
}
export function requireDwollaWebhookSetup(env:NodeJS.ProcessEnv=process.env,encryptionReady=isFieldEncryptionEnabled()):DwollaWebhookSetup {
 const environment=env.ONEWAY_DWOLLA_ENVIRONMENT,accountId=env.ONEWAY_DWOLLA_ACCOUNT_ID?.trim().toLowerCase()??'',secret=env.ONEWAY_DWOLLA_WEBHOOK_SECRET??'';
 if((environment!=='sandbox'&&environment!=='production')||!uuid.test(accountId)||Buffer.byteLength(secret,'utf8')<32||Buffer.byteLength(secret,'utf8')>4096||!encryptionReady)
  throw new DwollaPreparationError(503,'dwolla_connection_not_ready');
 return{environment,accountId,secret};
}
const link=z.object({href:z.string().url()}).passthrough();
const eventSchema=z.object({
 id:z.string().uuid().regex(uuid),topic:z.string().min(1).max(120).regex(/^[a-z0-9_]+$/),
 // Dwolla resource IDs are canonical SQL GUIDs, including an observed f version
 // nibble. Event IDs retain their existing, stricter UUID validation.
 created:z.string().datetime(),resourceId:z.string().regex(uuid),
 _links:z.object({account:link,self:link,resource:link,customer:link.optional()}).passthrough(),
}).passthrough();
export type DwollaHeldEvent=z.infer<typeof eventSchema>;
function canonical(value:unknown,depth=0,budget={nodes:0}):unknown {
 if(depth>32||++budget.nodes>5000)throw new DwollaPreparationError(400,'invalid_dwolla_event');
 if(typeof value==='number'&&!Number.isSafeInteger(value))throw new DwollaPreparationError(400,'invalid_dwolla_event');
 if(Array.isArray(value))return value.map(item=>canonical(item,depth+1,budget));
 if(value!==null&&typeof value==='object'){
  const result:Record<string,unknown>=Object.create(null);
  for(const key of Object.keys(value).sort())result[key]=canonical((value as Record<string,unknown>)[key],depth+1,budget);
  return result;
 }
 return value;
}
function eventDigest(event:DwollaHeldEvent){return createHash('sha256').update(JSON.stringify(canonical(event))).digest('hex');}
function eventContext(setup:DwollaWebhookSetup,id:string){return{domain:'OneWay.DwollaWebhookInbox.1',environment:setup.environment,account:setup.accountId,id};}
function validResource(href:string,setup:DwollaWebhookSetup,types:string[],id:string) {
 return types.some(type=>href===dwollaOrigin(setup.environment)+'/'+type+'/'+id);
}
function validateLinks(event:DwollaHeldEvent,setup:DwollaWebhookSetup) {
 if(!validResource(event._links.account.href,setup,['accounts'],setup.accountId)||
    !validResource(event._links.self.href,setup,['events'],event.id)||
    !validResource(event._links.resource.href,setup,['customers','transfers','funding-sources','accounts','exchanges','mass-payments','webhook-subscriptions'],event.resourceId))
  throw new DwollaPreparationError(400,'dwolla_event_binding_mismatch');
 if(event._links.customer){
  const prefix=dwollaOrigin(setup.environment)+'/customers/';
  if(!event._links.customer.href.startsWith(prefix)||!uuid.test(event._links.customer.href.slice(prefix.length)))
   throw new DwollaPreparationError(400,'dwolla_event_binding_mismatch');
 }
}
const definition=`CREATE TABLE IF NOT EXISTS "DwollaWebhookInboxV1" (
 "environment" TEXT NOT NULL CHECK("environment" IN ('sandbox','production')),
 "accountId" TEXT NOT NULL,"eventId" TEXT NOT NULL,"topic" TEXT NOT NULL,
 "resourceId" TEXT NOT NULL,"providerCreatedAt" TEXT NOT NULL,
 "payload" TEXT NOT NULL,"payloadDigest" TEXT NOT NULL,
 "state" TEXT NOT NULL DEFAULT 'held' CHECK("state"='held'),"receivedAtMs" BIGINT NOT NULL,
 PRIMARY KEY("environment","accountId","eventId")
)`;
const ready=new WeakMap<PrismaClient,Promise<void>>();
export async function ensureDwollaWebhookInbox(db:PrismaClient) {
 let pending=ready.get(db);if(pending)return pending;
 pending=(async()=>{
  await db.$executeRawUnsafe(definition);
  const rows=await db.$queryRawUnsafe<{sql:string}[]>('SELECT sql FROM sqlite_master WHERE name=?','DwollaWebhookInboxV1');
  const normalize=(s:string)=>s.replace(/IF NOT EXISTS /g,'').replace(/[\s;]/g,'').toLowerCase();
  if(rows.length!==1||normalize(rows[0].sql)!==normalize(definition))throw new Error('dwolla_inbox_schema_conflict');
 })().catch(error=>{ready.delete(db);throw error;});ready.set(db,pending);return pending;
}
/** This receiver durably holds signed notifications for future reconciliation.
 * It deliberately cannot mark a payment paid, credit balances, or submit money. */
export async function receiveDwollaWebhook(db:PrismaClient,setup:DwollaWebhookSetup,raw:Buffer,signature:string|undefined,now=Date.now()) {
 if(!isFieldEncryptionEnabled())throw new DwollaPreparationError(503,'dwolla_connection_not_ready');
 if(!Number.isSafeInteger(now)||now<0)throw new DwollaPreparationError(400,'invalid_dwolla_event');
 if(!Buffer.isBuffer(raw)||raw.length===0||raw.length>65536)throw new DwollaPreparationError(400,'invalid_dwolla_event');
 if(!verifyDwollaWebhookSignature(raw,signature,setup.secret))throw new DwollaPreparationError(401,'invalid_dwolla_signature');
 let value:unknown;
 try{
  const text=new TextDecoder('utf-8',{fatal:true}).decode(raw);
  value=JSON.parse(text);
  // Dwolla notification fields use string identifiers, dates and amounts.
  // Integer extension fields are accepted only when their literal is exact.
  // Checking after JSON.parse alone would miss 1.0000000000000001 -> 1.
  const literals=/"(?:[^"\\]|\\.)*"|(-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/g;
  for(const match of text.matchAll(literals))if(match[1]!==undefined&&
    (!/^-?(0|[1-9][0-9]*)$/.test(match[1])||match[1].length>17||!Number.isSafeInteger(Number(match[1]))))
     throw new Error('inexact_numeric_extension');
 }catch{throw new DwollaPreparationError(400,'invalid_dwolla_event');}
 const parsed=eventSchema.safeParse(value);if(!parsed.success)throw new DwollaPreparationError(400,'invalid_dwolla_event');
 const event=parsed.data;validateLinks(event,setup);
 const digest=eventDigest(event),payload=encryptJson(event,eventContext(setup,event.id));
 await ensureDwollaWebhookInbox(db);
 for(let attempt=0;;attempt++){
  try{return await db.$transaction(async tx=>{
   const inserted=await tx.$executeRawUnsafe(`INSERT OR IGNORE INTO "DwollaWebhookInboxV1"
    ("environment","accountId","eventId","topic","resourceId","providerCreatedAt","payload","payloadDigest","state","receivedAtMs")
    VALUES (?,?,?,?,?,?,?,?,'held',?)`,setup.environment,setup.accountId,event.id,event.topic,event.resourceId,event.created,payload,digest,now);
   const rows=await tx.$queryRawUnsafe<{payload:string;payloadDigest:string;topic:string;resourceId:string;providerCreatedAt:string;state:string}[]>(
    'SELECT * FROM "DwollaWebhookInboxV1" WHERE "environment"=? AND "accountId"=? AND "eventId"=?',setup.environment,setup.accountId,event.id);
   const stored=rows[0];if(!stored)throw new Error('dwolla_inbox_write_failed');
   let accepted:DwollaHeldEvent;
   try{accepted=eventSchema.parse(decryptJson(stored.payload,eventContext(setup,event.id)));validateLinks(accepted,setup);}
   catch{throw new DwollaPreparationError(503,'dwolla_inbox_integrity_failure');}
   if(stored.payloadDigest!==digest||eventDigest(accepted)!==digest||stored.topic!==event.topic||
      stored.resourceId!==event.resourceId||stored.providerCreatedAt!==event.created||stored.state!=='held')
    throw new DwollaPreparationError(409,'dwolla_event_id_conflict');
   return{received:true,duplicate:inserted===0,applied:false,state:'held_for_reconciliation',executionEnabled:false} as const;
  },{maxWait:5000,timeout:10000});}
  catch(error){if(attempt>=2||!['P2034','P1008','P2028'].includes((error as any)?.code))throw error;await new Promise(done=>setTimeout(done,5*(attempt+1)));}
 }
}

/** Only the authenticated raw receiver creates inbox records. Workers recheck
 * sealed payload, scoped indexes and canonical digest before using an event. */
export async function loadDwollaHeldEvent(db:PrismaClient,setup:DwollaWebhookSetup,id:string):Promise<DwollaHeldEvent|null>{
 await ensureDwollaWebhookInbox(db);
 return loadDwollaHeldEventReadOnly(db,setup,id);
}
/** Read-only evidence reader: never creates or changes the source inbox. */
export async function loadDwollaHeldEventReadOnly(db:Pick<PrismaClient,'$queryRawUnsafe'>,setup:DwollaWebhookSetup,id:string):Promise<DwollaHeldEvent|null>{
 if(!uuid.test(id)||!isFieldEncryptionEnabled())throw new DwollaPreparationError(503,'dwolla_inbox_integrity_failure');
 const rows=await db.$queryRawUnsafe<{payload:string;payloadDigest:string;topic:string;resourceId:string;providerCreatedAt:string;state:string}[]>(
  'SELECT * FROM "DwollaWebhookInboxV1" WHERE "environment"=? AND "accountId"=? AND "eventId"=?',setup.environment,setup.accountId,id);
 if(!rows[0])return null;const row=rows[0];
 try{const event=eventSchema.parse(decryptJson(row.payload,eventContext(setup,id)));validateLinks(event,setup);
  if(event.id!==id||row.state!=='held'||row.payloadDigest!==eventDigest(event)||row.topic!==event.topic||row.resourceId!==event.resourceId||row.providerCreatedAt!==event.created)throw Error('integrity');
  return event;
 }catch{throw new DwollaPreparationError(503,'dwolla_inbox_integrity_failure');}
}
