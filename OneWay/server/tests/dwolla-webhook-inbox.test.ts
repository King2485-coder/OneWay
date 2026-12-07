// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import {before,after,test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes,createHmac} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import express from 'express';
import {PrismaClient} from '@prisma/client';

const folder=mkdtempSync(join(tmpdir(),'oneway-dwolla-inbox-'));
process.env.FIELD_ENCRYPTION_ENABLED='true';
process.env.FIELD_ENCRYPTION_MASTER_KEY_BASE64=randomBytes(32).toString('base64');
const db=new PrismaClient({datasources:{db:{url:'file:'+join(folder,'synthetic.db')}}});
const account=randomUUID(),secret=randomBytes(48).toString('hex');
let provider:typeof import('../src/services/wallet/DwollaWebhookInbox');
let routes:typeof import('../src/routes/dwollaWallet');
let server:ReturnType<express.Express['listen']>,base:string;
let environment:NodeJS.ProcessEnv={};let encryptionReady=true;
const setup=(mode:'sandbox'|'production'='sandbox')=>({environment:mode,accountId:account,secret});
const env=(mode:'sandbox'|'production'='sandbox')=>({ONEWAY_DWOLLA_ENVIRONMENT:mode,ONEWAY_DWOLLA_ACCOUNT_ID:account,ONEWAY_DWOLLA_WEBHOOK_SECRET:secret,
 ONEWAY_DWOLLA_CLIENT_ID:'synthetic-client',ONEWAY_DWOLLA_CLIENT_SECRET:'synthetic-secret'});
function event(mode:'sandbox'|'production'='sandbox'){
 const id=randomUUID(),resourceId=randomUUID(),origin=mode==='sandbox'?'https://api-sandbox.dwolla.com':'https://api.dwolla.com';
 return{id,resourceId,topic:'customer_transfer_completed',created:new Date().toISOString(),
  _links:{account:{href:origin+'/accounts/'+account},self:{href:origin+'/events/'+id},resource:{href:origin+'/transfers/'+resourceId}}};
}
const bytes=(value:unknown)=>Buffer.from(JSON.stringify(value));
const sign=(raw:Buffer,key=secret)=>createHmac('sha256',key).update(raw).digest('hex');
const receive=(value:unknown,mode:'sandbox'|'production'='sandbox')=>{const raw=bytes(value);return provider.receiveDwollaWebhook(db,setup(mode),raw,sign(raw));};
before(async()=>{
 provider=await import('../src/services/wallet/DwollaWebhookInbox');routes=await import('../src/routes/dwollaWallet');
 const app=express();
 app.use('/webhook',routes.dwollaWalletWebhookRouter({db,environment:()=>environment,encryptionReady:()=>encryptionReady}));
 app.use(express.json());
 app.use('/provider',routes.dwollaWalletReadinessRouter({environment:()=>environment,encryptionReady:()=>encryptionReady,
  authenticate:(req,res,next)=>{if(req.headers.authorization!=='Bearer synthetic-fixture'){res.status(401).json({error:'unauthenticated'});return;}next();}}));
 server=app.listen(0,'127.0.0.1');await new Promise<void>(done=>server.once('listening',done));base='http://127.0.0.1:'+(server.address() as any).port;
});
after(async()=>{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));await db.$disconnect();rmSync(folder,{recursive:true,force:true});});

test('signed events persist encrypted and retries are durable without applying financial side effects',async()=>{
 const value=event();(value as any).privateNote='Synthetic financial note '+randomUUID();
 const first=await receive(value);assert.equal(first.duplicate,false);assert.equal(first.applied,false);assert.equal(first.executionEnabled,false);
 const row=(await db.$queryRawUnsafe<any[]>('SELECT * FROM "DwollaWebhookInboxV1" WHERE "eventId"=?',value.id))[0];
 assert.equal(row.state,'held');assert.equal(row.payload.includes((value as any).privateNote),false);assert.match(row.payload,/aes-256-gcm/);
 const restarted=new PrismaClient({datasources:{db:{url:'file:'+join(folder,'synthetic.db')}}});
 try{const raw=bytes(value);const replay=await provider.receiveDwollaWebhook(restarted,setup(),raw,sign(raw));assert.equal(replay.duplicate,true);assert.equal(replay.applied,false);}
 finally{await restarted.$disconnect();}
 const tables=await db.$queryRawUnsafe<{name:string}[]>('SELECT name FROM sqlite_master WHERE type=\'table\'');
 assert.deepEqual(tables.map(row=>row.name),['DwollaWebhookInboxV1']);
});
test('event identity deduplicates whitespace/key order but rejects changed signed content',async()=>{
 const value=event();await receive(value);
 const reordered={_links:value._links,created:value.created,topic:value.topic,resourceId:value.resourceId,id:value.id};
 const raw=Buffer.from(JSON.stringify(reordered,null,2));
 assert.equal((await provider.receiveDwollaWebhook(db,setup(),raw,sign(raw))).duplicate,true);
 await assert.rejects(receive({...value,topic:'customer_transfer_failed'}),{code:'dwolla_event_id_conflict'});
});
test('actual provider SQL GUID resource shape is accepted without loosening event IDs, case, signatures or exact links',async()=>{
 // Fictional identifier preserves the observed provider's non-RFC version nibble.
 const resourceId='11111111-1111-f111-8111-111111111111',value={...event(),resourceId,topic:'customer_transfer_created',
  created:'2026-12-07T03:42:18.298Z',timestamp:'2026-12-07T03:42:18.298Z',correlationId:randomUUID()};
 value._links.resource.href='https://api-sandbox.dwolla.com/transfers/'+resourceId;
 const accepted=await receive(value);assert.equal(accepted.received,true);assert.equal(accepted.applied,false);
 assert.equal((await provider.loadDwollaHeldEventReadOnly(db,setup(),value.id))?.resourceId,resourceId);
 assert.equal((await receive(value)).duplicate,true);
 const before=Number((await db.$queryRawUnsafe<any[]>('SELECT COUNT(*) AS n FROM "DwollaWebhookInboxV1"'))[0].n);
 for(const changed of [resourceId.toUpperCase(),resourceId.replace('11111111','1111111g'),resourceId+'x',resourceId.replace(/-/g,'')]){
  const invalid={...value,id:randomUUID(),resourceId:changed};invalid._links={...value._links,self:{href:'https://api-sandbox.dwolla.com/events/'+invalid.id},resource:{href:'https://api-sandbox.dwolla.com/transfers/'+changed}};
  await assert.rejects(receive(invalid),{code:'invalid_dwolla_event'});
 }
 const invalidEventId={...value,id:resourceId,_links:{...value._links,self:{href:'https://api-sandbox.dwolla.com/events/'+resourceId}}};
 await assert.rejects(receive(invalidEventId),{code:'invalid_dwolla_event'});
 for(const changed of ['https://api.dwolla.com/transfers/'+resourceId,'https://attacker.invalid/transfers/'+resourceId,'https://api-sandbox.dwolla.com/transfers/'+randomUUID()])
  await assert.rejects(receive({...value,id:randomUUID(),_links:{...value._links,resource:{href:changed}}}),{code:'dwolla_event_binding_mismatch'});
 const raw=bytes(value);await assert.rejects(provider.receiveDwollaWebhook(db,setup(),raw,sign(raw,'wrong fixture secret')),{code:'invalid_dwolla_signature'});
 assert.equal(Number((await db.$queryRawUnsafe<any[]>('SELECT COUNT(*) AS n FROM "DwollaWebhookInboxV1"'))[0].n),before);
});
test('wrong signatures, accounts, environments, resource IDs and redirect-shaped links fail before storage',async()=>{
 const value=event(),raw=bytes(value),count=Number((await db.$queryRawUnsafe<any[]>('SELECT COUNT(*) AS n FROM "DwollaWebhookInboxV1"'))[0].n);
 for(const signature of [undefined,'0'.repeat(64),sign(raw).toUpperCase()+'0',sign(raw,'other secret')])
  await assert.rejects(provider.receiveDwollaWebhook(db,setup(),raw,signature),{code:'invalid_dwolla_signature'});
 for(const mutated of [
  {...value,_links:{...value._links,account:{href:'https://api-sandbox.dwolla.com/accounts/'+randomUUID()}}},
  {...value,_links:{...value._links,resource:{href:'https://attacker.invalid/transfers/'+value.resourceId}}},
  {...value,_links:{...value._links,resource:{href:value._links.resource.href+'?redirect=other'}}},
  {...value,_links:{...value._links,resource:{href:'https://api-sandbox.dwolla.com/customers/../transfers/'+value.resourceId}}},
  {...value,_links:{...value._links,self:{href:'https://api-sandbox.dwolla.com/events/'+randomUUID()}}},
  {...value,resourceId:randomUUID()},event('production')])
  await assert.rejects(receive(mutated),{code:'dwolla_event_binding_mismatch'});
 assert.equal(Number((await db.$queryRawUnsafe<any[]>('SELECT COUNT(*) AS n FROM "DwollaWebhookInboxV1"'))[0].n),count);
});
test('independent concurrent receivers store exactly one held notification',async()=>{
 const other=new PrismaClient({datasources:{db:{url:'file:'+join(folder,'synthetic.db')}}}),value=event(),raw=bytes(value);
 try{const results=await Promise.all([provider.receiveDwollaWebhook(db,setup(),raw,sign(raw)),provider.receiveDwollaWebhook(other,setup(),raw,sign(raw))]);
  assert.equal(results.filter(result=>!result.duplicate).length,1);assert.equal(results.filter(result=>result.duplicate).length,1);}
 finally{await other.$disconnect();}
});
test('stored payload or index tampering cannot be acknowledged as an exact event',async()=>{
 const value=event();await receive(value);
 await db.$executeRawUnsafe('UPDATE "DwollaWebhookInboxV1" SET "topic"=? WHERE "eventId"=?','customer_transfer_failed',value.id);
 await assert.rejects(receive(value),{code:'dwolla_event_id_conflict'});
 const another=event();await receive(another);
 await db.$executeRawUnsafe('UPDATE "DwollaWebhookInboxV1" SET "payload"=? WHERE "eventId"=?','corrupt',another.id);
 await assert.rejects(receive(another),{code:'dwolla_inbox_integrity_failure'});
});
test('readiness cannot enable production money movement from credentials, flags or a signed completion event',async()=>{
 const configured={...env('production'),NODE_ENV:'production',ONEWAY_BANK_ENABLED:'true',ONEWAY_DWOLLA_LIVE_ENABLED:'true',ONEWAY_LIVE_CHECKOUT_ENABLED:'true'};
 const readiness=provider.dwollaPreparationReadiness(configured,true);
 assert.equal(readiness.connectionConfigured,true);assert.equal(readiness.executionEnabled,false);assert.equal(readiness.accountBindingVerified,false);
 assert.equal(readiness.providerProgramApproved,false);assert.equal(readiness.strongAuthenticationVerified,false);assert.equal(readiness.settlementReconciliationVerified,false);
 assert.ok(Object.values(readiness.capabilities).every(value=>value===false));
 assert.equal(JSON.stringify(readiness).includes(configured.ONEWAY_DWOLLA_CLIENT_SECRET),false);
 assert.equal((await receive(event('production'),'production')).applied,false);
 assert.equal(provider.dwollaPreparationReadiness({},true).connectionConfigured,false);
 assert.equal(provider.dwollaPreparationReadiness(env(),false).connectionConfigured,false);
 for(const bad of [{}, {...env(),ONEWAY_DWOLLA_ENVIRONMENT:'live'}, {...env(),ONEWAY_DWOLLA_WEBHOOK_SECRET:'short'}])
  assert.throws(()=>provider.requireDwollaWebhookSetup(bad,true),{code:'dwolla_connection_not_ready'});
});
test('HTTP receiver verifies original bytes and handles size/content type/setup failures without leaking data',async()=>{
 environment=env();encryptionReady=true;const value=event(),raw=Buffer.from(JSON.stringify(value,null,2));
 const send=(body:Buffer,headers:Record<string,string>={})=>fetch(base+'/webhook',{method:'POST',headers:{'content-type':'application/json','x-request-signature-sha-256':sign(body),...headers},body});
 let response=await send(raw);assert.equal(response.status,202);assert.equal((await response.json()).applied,false);
 response=await send(raw);assert.equal(response.status,200);
 response=await send(raw,{'x-request-signature-sha-256':'f'.repeat(64)});assert.equal(response.status,401);
 response=await send(Buffer.from('{broken'));assert.equal(response.status,400);
 response=await send(raw,{'content-type':'text/plain'});assert.equal(response.status,415);
 response=await send(Buffer.alloc(65537));assert.equal(response.status,413);
 environment={};response=await send(raw);assert.equal(response.status,503);
 environment=env();encryptionReady=false;response=await send(raw);assert.equal(response.status,503);encryptionReady=true;
 response=await fetch(base+'/provider/readiness');assert.equal(response.status,401);
 response=await fetch(base+'/provider/readiness',{headers:{authorization:'Bearer synthetic-fixture'}});assert.equal(response.status,200);
 assert.equal(response.headers.get('cache-control'),'private, no-store');assert.equal((await response.json()).readiness.executionEnabled,false);
});
test('operator connection check performs only bound account verification and never grants funds authority',async()=>{
 const {verifyDwollaConnection}=await import('../src/services/wallet/verifyDwollaConnection');
 for(const mode of ['sandbox','production'] as const){
  let calls=0;
  const result=await verifyDwollaConnection(env(mode),config=>{
   calls++;assert.equal(config.accountId,account);assert.equal(config.environment,mode);assert.equal(config.allowSandboxMutations,false);
   return{verifyAccountBinding:async()=>({environment:mode,accountId:account})};
  });
  assert.equal(calls,1);assert.equal(result.executionEnabled,false);assert.equal(result.accountBindingVerified,true);
  assert.equal(JSON.stringify(result).includes(secret),false);assert.equal(JSON.stringify(result).includes(account),false);
 }
 await assert.rejects(verifyDwollaConnection(env(),()=>({verifyAccountBinding:async()=>({environment:'sandbox',accountId:randomUUID()})})),{code:'dwolla_binding_mismatch'});
 let called=false;
 await assert.rejects(verifyDwollaConnection({},()=>{called=true;throw new Error('must not be called');}),{code:'dwolla_connection_not_ready'});assert.equal(called,false);
});
test('signed numeric and UTF-8 payloads cannot collapse distinct event bodies during deduplication',async()=>{
 const value=event(),plain=JSON.stringify(value);
 for(const literal of ['9007199254740992','9007199254740993','1e309','1.0000000000000001','1e-999','0.29']){
  const raw=Buffer.from(plain.slice(0,-1)+',"counter":'+literal+'}');
  await assert.rejects(provider.receiveDwollaWebhook(db,setup(),raw,sign(raw)),{code:'invalid_dwolla_event'});
 }
 const raw=Buffer.concat([Buffer.from(plain.slice(0,-1)+',"extra":"'),Buffer.from([0xff]),Buffer.from('"}')]);
 await assert.rejects(provider.receiveDwollaWebhook(db,setup(),raw,sign(raw)),{code:'invalid_dwolla_event'});
 assert.equal((await receive({...value,counter:9007199254740991,extra:'1.0000000000000001'})).duplicate,false);
});
test('noncanonical UUID casing cannot create a second row for one logical provider event',async()=>{
 const value=event();await receive(value);
 const id=value.id.toUpperCase(),resourceId=value.resourceId.toUpperCase();
 await assert.rejects(receive({...value,id,resourceId,_links:{...value._links,self:{href:'https://api-sandbox.dwolla.com/events/'+id},resource:{href:'https://api-sandbox.dwolla.com/transfers/'+resourceId}}}),{code:'invalid_dwolla_event'});
 assert.equal(Number((await db.$queryRawUnsafe<any[]>('SELECT COUNT(*) AS n FROM "DwollaWebhookInboxV1" WHERE "eventId"=?',value.id))[0].n),1);
});
test('webhook configuration matches verifier secret bounds',()=>{
 const long={...env(),ONEWAY_DWOLLA_WEBHOOK_SECRET:'x'.repeat(4097)};
 assert.equal(provider.dwollaPreparationReadiness(long,true).webhookConfigured,false);
 assert.throws(()=>provider.requireDwollaWebhookSetup(long,true),{code:'dwolla_connection_not_ready'});
 assert.equal(provider.dwollaPreparationReadiness({...env(),ONEWAY_DWOLLA_WEBHOOK_SECRET:'x'.repeat(4096)},true).webhookConfigured,true);
});
test('read-only inbox evidence reader verifies sealed indexes and never requests a schema or write API',async()=>{
 const value=event();await receive(value);let reads=0;
 const readonly={$queryRawUnsafe:async(query:string,...args:any[])=>{assert.match(query,/^SELECT \* FROM "DwollaWebhookInboxV1" WHERE /);reads++;return db.$queryRawUnsafe(query,...args);}} as Pick<PrismaClient,'$queryRawUnsafe'>;
 const proof=await provider.loadDwollaHeldEventReadOnly(readonly,setup(),value.id);assert.equal(proof!.id,value.id);assert.equal(reads,1);
 await db.$executeRawUnsafe('UPDATE "DwollaWebhookInboxV1" SET "resourceId"=? WHERE "eventId"=?',randomUUID(),value.id);
 await assert.rejects(provider.loadDwollaHeldEventReadOnly(readonly,setup(),value.id),{code:'dwolla_inbox_integrity_failure'});assert.equal(reads,2);
});
