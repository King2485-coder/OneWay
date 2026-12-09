// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
// Original SDK signatures, synthetic SQLite and injected read-only provider snapshots only.
import assert from 'node:assert/strict';
import {after,before,test} from 'node:test';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import express from 'express';
import Stripe from 'stripe';
import {PrismaClient} from '@prisma/client';
import {stripeWebhooksRouter,recoverStripeWebhookEvents} from '../src/routes/stripeWebhooks';
import {ensurePaymentTables} from '../src/services/payments/PaymentTables';
import {reconcileBillingCustomerMethods} from '../src/services/payments/BillingCustomerMethods';
const oldEnv={...process.env};
process.env.STRIPE_ENV='test';process.env.FIELD_ENCRYPTION_ENABLED='true';process.env.FIELD_ENCRYPTION_MASTER_KEY_BASE64=randomBytes(32).toString('base64');delete process.env.JWT_AUTH_REQUIRED;
const platformSecret=randomBytes(32).toString('hex'),connectSecret=randomBytes(32).toString('hex');
process.env.STRIPE_WEBHOOK_SECRET=platformSecret;process.env.STRIPE_CONNECT_WEBHOOK_SECRET=connectSecret;
const sdk=new Stripe('local-signature-only-not-a-provider-credential');
const dir=mkdtempSync(join(tmpdir(),'oneway-saved-method-')),url='file:'+join(dir,'test.db');
const db=new PrismaClient({datasources:{db:{url}}}),db2=new PrismaClient({datasources:{db:{url}}});
let server:any,base:string,customerReads=0,methodReads=0;
const customers=new Map<string,any>(),methods=new Map<string,any>(),events=new Map<string,any>(),unavailable=new Set<string>();
const provider:any={webhooks:sdk.webhooks,customers:{retrieve:async(id:string)=>{customerReads++;if(unavailable.has(id))throw new Error('fixture_provider_unavailable');return structuredClone(customers.get(id));}},paymentMethods:{retrieve:async(id:string)=>{methodReads++;return structuredClone(methods.get(id));}},events:{retrieve:async(id:string,_input:any,options:any)=>{assert.deepEqual(options,{});return structuredClone(events.get(id));}}};
before(async()=>{
 writeFileSync(join(dir,'test.db'),'');const r=spawnSync(process.execPath,[resolve('node_modules/prisma/build/index.js'),'db','push','--skip-generate','--schema','prisma/schema.prisma'],{env:{...process.env,DATABASE_URL:url},encoding:'utf8'});assert.equal(r.status,0,r.stderr);
 await ensurePaymentTables(db);await ensurePaymentTables(db2);
 const app=express();app.use('/api/stripe/webhooks',express.raw({type:'application/json'}),stripeWebhooksRouter({prisma:db,stripeFactory:()=>provider}));
 app.use((error:any,_req:any,res:any,_next:any)=>res.status(500).json({error:'fixture_error'}));
 server=app.listen(0,'127.0.0.1');await new Promise<void>(r=>server.once('listening',r));base='http://127.0.0.1:'+server.address().port;
});
after(async()=>{await new Promise<void>(r=>server.close(()=>r()));await Promise.all([db.$disconnect(),db2.$disconnect()]);rmSync(dir,{recursive:true,force:true});for(const key of Object.keys(process.env))if(!(key in oldEnv))delete process.env[key];Object.assign(process.env,oldEnv);});
async function fixture(defaultMethod:string|null=null){
 const owner=randomUUID(),customer='cus_'+randomUUID().replaceAll('-',''),method='pm_'+randomUUID().replaceAll('-',''),id=randomUUID();
 await db.$executeRawUnsafe('INSERT INTO OneWayBillingCustomer(id,userId,stripeCustomerId,defaultPaymentMethodId) VALUES(?,?,?,?)',id,owner,customer,defaultMethod);
 customers.set(customer,{id:customer,object:'customer',livemode:false,metadata:{oneWayUserId:owner,environment:'test'},invoice_settings:{default_payment_method:null}});
 methods.set(method,{id:method,object:'payment_method',livemode:false,customer,type:'link',link:{email:'synthetic@example.com'}});
 return {owner,customer,method,id};
}
const event=(type:string,object:any,extra:any={})=>({id:'evt_'+randomUUID(),object:'event',type,livemode:false,created:Math.floor(Date.now()/1000),data:{object},...extra});
const update=(f:any,extra:any={})=>event('customer.updated',{id:f.customer,object:'customer',metadata:{oneWayUserId:f.owner},invoice_settings:{default_payment_method:'pm_StaleEventSnapshot'}},extra);
async function send(e:any,secret=platformSecret,path=''){
 events.set(e.id,structuredClone(e));const payload=JSON.stringify(e),r=await fetch(base+'/api/stripe/webhooks'+path,{method:'POST',headers:{'content-type':'application/json','stripe-signature':sdk.webhooks.generateTestHeaderString({payload,secret})},body:payload});return {status:r.status,body:await r.json() as any};
}
async function binding(f:any){return (await db.$queryRawUnsafe<any[]>('SELECT * FROM OneWayBillingCustomer WHERE id=?',f.id))[0];}
async function journal(e:any){return (await db.$queryRawUnsafe<any[]>('SELECT * FROM StripeWebhookEvent WHERE stripeEventId=?',e.id))[0];}

test('verified customer.updated stores current Link default reference; duplicate is inert',async()=>{
 const f=await fixture();customers.get(f.customer).invoice_settings.default_payment_method=f.method;
 const e=update(f);assert.equal((await send(e)).status,200);const saved=await binding(f);assert.equal(saved.defaultPaymentMethodId,f.method);assert.equal(Number(saved.paymentMethodSnapshotVersion),1);assert.equal(saved.billingEmail,null);assert.equal(JSON.stringify(saved,(_k,v)=>typeof v==='bigint'?String(v):v).includes('synthetic@example.com'),false);assert.equal((await journal(e)).status,'PROCESSED');
 const reads=customerReads;assert.equal((await send(e)).body.duplicate,true);assert.equal(customerReads,reads);
});
test('setup success selects authoritative current customer default, not the setup method',async()=>{
 const f=await fixture();customers.get(f.customer).invoice_settings.default_payment_method={id:f.method};const e=event('setup_intent.succeeded',{id:'seti_fixture',customer:f.customer,payment_method:'pm_StaleSetupMethod'});assert.equal((await send(e)).status,200);assert.equal((await binding(f)).defaultPaymentMethodId,f.method);
});
test('existing billing and service-order customer metadata formats reconcile with mandatory provider livemode',async()=>{
 for(const key of ['oneWayUserId','oneway_user_id']){
  const f=await fixture();customers.get(f.customer).metadata={[key]:f.owner};customers.get(f.customer).invoice_settings.default_payment_method=f.method;
  const e=update(f);e.data.object.metadata={[key]:f.owner};assert.equal((await send(e)).status,200);assert.equal((await binding(f)).defaultPaymentMethodId,f.method);
 }
});
test('missing current owner and conflicting old/new owner aliases never weaken ownership',async()=>{
 for(const metadata of [()=>({}), (f:any)=>({oneWayUserId:f.owner,oneway_user_id:randomUUID()}), (f:any)=>({oneWayUserId:randomUUID(),oneway_user_id:f.owner})]){
  const f=await fixture('pm_PreservedReference');customers.get(f.customer).metadata=metadata(f);assert.equal((await send(update(f))).status,500);assert.equal((await binding(f)).defaultPaymentMethodId,'pm_PreservedReference');
 }
 const f=await fixture(),e=update(f),reads=customerReads;e.data.object.metadata.oneway_user_id=randomUUID();assert.equal((await send(e)).status,500);assert.equal(customerReads,reads);
});
test('attached nondefault method and failed setup do not select themselves',async()=>{
 for(const type of ['payment_method.attached','setup_intent.setup_failed']){const f=await fixture('pm_OldCachedReference');assert.equal((await send(event(type,{id:f.method,customer:{id:f.customer},payment_method:f.method}))).status,200);assert.equal((await binding(f)).defaultPaymentMethodId,null);}
});
test('detached default with null customer clears cache by bound method; unknown detached method is inert',async()=>{
 const f=await fixture();await db.$executeRawUnsafe('UPDATE OneWayBillingCustomer SET defaultPaymentMethodId=? WHERE id=?',f.method,f.id);
 assert.equal((await send(event('payment_method.detached',{id:f.method,customer:null}))).status,200);assert.equal((await binding(f)).defaultPaymentMethodId,null);
 const reads=customerReads;assert.equal((await send(event('payment_method.detached',{id:'pm_UnmappedDetached',customer:null}))).status,200);assert.equal(customerReads,reads);
});
test('ambiguous detached default cannot choose or change a customer binding',async()=>{
 const left=await fixture('pm_AmbiguousDetached'),right=await fixture('pm_AmbiguousDetached'),reads=customerReads;
 assert.equal((await send(event('payment_method.detached',{id:'pm_AmbiguousDetached',customer:null}))).status,500);assert.equal(customerReads,reads);
 assert.equal((await binding(left)).defaultPaymentMethodId,'pm_AmbiguousDetached');assert.equal((await binding(right)).defaultPaymentMethodId,'pm_AmbiguousDetached');
});
test('deleted current customer tombstone clears default and records deleted status',async()=>{
 const f=await fixture('pm_OldReference');customers.set(f.customer,{id:f.customer,object:'customer',deleted:true});assert.equal((await send(event('customer.deleted',{id:f.customer,object:'customer',deleted:true}))).status,200);const saved=await binding(f);assert.equal(saved.defaultPaymentMethodId,null);assert.equal(saved.status,'DELETED');
});
test('unknown platform customer has no provider reads or cross-user update',async()=>{
 const reads=customerReads;assert.equal((await send(event('customer.updated',{id:'cus_UnmappedPlatform',metadata:{oneWayUserId:randomUUID()}}))).status,200);assert.equal(customerReads,reads);
});
test('mismatched event owner fails before provider retrieval',async()=>{
 const f=await fixture(),reads=customerReads,e=update(f);e.data.object.metadata.oneWayUserId=randomUUID();assert.equal((await send(e)).status,500);assert.equal(customerReads,reads);assert.equal((await binding(f)).defaultPaymentMethodId,null);assert.equal((await journal(e)).status,'FAILED');
});
test('current customer owner, reference and environment mismatches fail without changing cached default',async()=>{
 for(const corrupt of [(c:any)=>c.metadata.oneWayUserId=randomUUID(),(c:any)=>c.id='cus_ForeignCustomer',(c:any)=>c.metadata.environment='production',(c:any)=>c.metadata.environment='unknown',(c:any)=>c.metadata.environment=null,(c:any)=>c.livemode=true,(c:any)=>delete c.livemode]){
  const f=await fixture('pm_PreservedReference');corrupt(customers.get(f.customer));assert.equal((await send(update(f))).status,500);assert.equal((await binding(f)).defaultPaymentMethodId,'pm_PreservedReference');
 }
});
test('foreign, detached or wrong-mode default methods fail without cache update',async()=>{
 for(const corrupt of [(m:any)=>m.customer='cus_AnotherOwner',(m:any)=>m.customer=null,(m:any)=>m.livemode=true,(m:any)=>m.id='pm_AnotherMethod']){
  const f=await fixture('pm_PreservedReference');customers.get(f.customer).invoice_settings.default_payment_method=f.method;corrupt(methods.get(f.method));assert.equal((await send(update(f))).status,500);assert.equal((await binding(f)).defaultPaymentMethodId,'pm_PreservedReference');
 }
});
test('missing current default field cannot erase an existing cached default',async()=>{
 const f=await fixture('pm_PreservedReference');delete customers.get(f.customer).invoice_settings.default_payment_method;assert.equal((await send(update(f))).status,500);assert.equal((await binding(f)).defaultPaymentMethodId,'pm_PreservedReference');
});
test('connected merchant customer/setup/method events never retrieve or alter platform saved methods',async()=>{
 const f=await fixture('pm_PreservedReference'),reads=customerReads;
 for(const type of ['customer.updated','customer.deleted','payment_method.attached','payment_method.detached','setup_intent.succeeded']){const e=event(type,{id:type.startsWith('customer.')?f.customer:f.method,customer:f.customer},{account:'acct_ConnectedMerchantFixture'});assert.equal((await send(e,connectSecret,'/connect')).status,200);}
 assert.equal(customerReads,reads);assert.equal((await binding(f)).defaultPaymentMethodId,'pm_PreservedReference');
});
test('crossed and altered signatures are rejected before journal or provider reads',async()=>{
 const f=await fixture(),e=update(f),reads=customerReads;assert.equal((await send(e,connectSecret)).status,400);assert.equal(await journal(e),undefined);assert.equal(customerReads,reads);
 const payload=JSON.stringify(e),signature=sdk.webhooks.generateTestHeaderString({payload,secret:platformSecret});const r=await fetch(base+'/api/stripe/webhooks',{method:'POST',headers:{'content-type':'application/json','stripe-signature':signature},body:payload+' '});assert.equal(r.status,400);assert.equal(await journal(e),undefined);assert.equal(customerReads,reads);
});
test('old snapshot delivered after removal cannot restore an old method',async()=>{
 const f=await fixture();customers.get(f.customer).invoice_settings.default_payment_method=f.method;assert.equal((await send(update(f))).status,200);customers.get(f.customer).invoice_settings.default_payment_method=null;
 const old=update(f,{created:Math.floor(Date.now()/1000)-3600});old.data.object.invoice_settings.default_payment_method=f.method;assert.equal((await send(old)).status,200);assert.equal((await binding(f)).defaultPaymentMethodId,null);
});
test('current customer refreshes serialize per customer on one client',async()=>{
 const f=await fixture(),first=structuredClone(customers.get(f.customer));first.invoice_settings.default_payment_method=f.method;
 let release!:(value:any)=>void,entered!:()=>void;const started=new Promise<void>(r=>entered=r);let reads=0;
 const reader:any={customers:{retrieve:async()=>{reads++;if(reads===1){entered();return new Promise(r=>release=r);}return structuredClone(customers.get(f.customer));}},paymentMethods:provider.paymentMethods};
 const old=reconcileBillingCustomerMethods(db,update(f),reader);await started;const latest=reconcileBillingCustomerMethods(db,update(f),reader);await new Promise(r=>setImmediate(r));assert.equal(reads,1);release(first);await Promise.all([old,latest]);assert.equal(reads,2);assert.equal((await binding(f)).defaultPaymentMethodId,null);
});
test('cross-worker null-to-null revision prevents ABA restoration by an older provider read',async()=>{
 const f=await fixture(),stale=structuredClone(customers.get(f.customer));stale.invoice_settings.default_payment_method=f.method;
 let release!:(value:any)=>void,entered!:()=>void;const started=new Promise<void>(r=>entered=r);let reads=0;
 const delayed:any={customers:{retrieve:async()=>{reads++;if(reads===1){entered();return new Promise(r=>release=r);}return structuredClone(customers.get(f.customer));}},paymentMethods:provider.paymentMethods};
 const old=reconcileBillingCustomerMethods(db,update(f),delayed);await started;await reconcileBillingCustomerMethods(db2,update(f),provider);assert.equal(Number((await binding(f)).paymentMethodSnapshotVersion),1);release(stale);await old;const saved=await binding(f);assert.equal(saved.defaultPaymentMethodId,null);assert.equal(Number(saved.paymentMethodSnapshotVersion),2);assert.equal(reads,2);
});
test('failed platform reread is retried through durable original-event recovery',async()=>{
 const f=await fixture(),e=update(f);customers.get(f.customer).invoice_settings.default_payment_method=f.method;unavailable.add(f.customer);assert.equal((await send(e)).status,500);assert.equal((await journal(e)).status,'FAILED');unavailable.delete(f.customer);
 // Only this fixture is eligible; other deliberately failed isolation fixtures remain recent.
 await db.$executeRawUnsafe("UPDATE StripeWebhookEvent SET updatedAt=CURRENT_TIMESTAMP WHERE status='FAILED'");await db.$executeRawUnsafe("UPDATE StripeWebhookEvent SET updatedAt=datetime('now','-2 minutes') WHERE stripeEventId=?",e.id);
 assert.equal(await recoverStripeWebhookEvents(db,()=>provider),1);assert.equal((await journal(e)).status,'PROCESSED');assert.equal((await binding(f)).defaultPaymentMethodId,f.method);
});
test('raw customer or method credentials and card fields are never persisted by reconciliation',async()=>{
 const f=await fixture();customers.get(f.customer).invoice_settings.default_payment_method=f.method;customers.get(f.customer).bearer='synthetic-do-not-store';methods.get(f.method).card={number:'synthetic-pan-do-not-store',cvc:'synthetic-cvc-do-not-store'};
 await reconcileBillingCustomerMethods(db,update(f),provider);const saved=JSON.stringify(await binding(f),(_k,v)=>typeof v==='bigint'?String(v):v);assert.equal(saved.includes('synthetic-do-not-store'),false);assert.equal(saved.includes('synthetic-pan-do-not-store'),false);assert.equal(saved.includes('synthetic-cvc-do-not-store'),false);
});
test('existing billing-customer table upgrades additively and preserves saved owner/default',async()=>{
 const legacy=new PrismaClient({datasources:{db:{url:'file:'+join(dir,'legacy.db')}}});
 try{
  await legacy.$executeRawUnsafe(`CREATE TABLE OneWayBillingCustomer(id TEXT PRIMARY KEY,userId TEXT NOT NULL UNIQUE,stripeCustomerId TEXT NOT NULL UNIQUE,defaultPaymentMethodId TEXT,billingEmail TEXT,currency TEXT NOT NULL DEFAULT 'USD',status TEXT NOT NULL DEFAULT 'ACTIVE',createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
  await legacy.$executeRawUnsafe('INSERT INTO OneWayBillingCustomer(id,userId,stripeCustomerId,defaultPaymentMethodId) VALUES(?,?,?,?)',randomUUID(),'legacy-owner','cus_LegacyOwner','pm_LegacyDefault');
  await ensurePaymentTables(legacy);await ensurePaymentTables(legacy);
  const saved=(await legacy.$queryRawUnsafe<any[]>('SELECT * FROM OneWayBillingCustomer'))[0];assert.equal(saved.userId,'legacy-owner');assert.equal(saved.defaultPaymentMethodId,'pm_LegacyDefault');assert.equal(Number(saved.paymentMethodSnapshotVersion),0);
 }finally{await legacy.$disconnect();}
});
