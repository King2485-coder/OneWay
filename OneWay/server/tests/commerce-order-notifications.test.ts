import assert from 'node:assert/strict';
import {before,after,test} from 'node:test';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {randomUUID,randomBytes} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import express from 'express';
import {PrismaClient} from '@prisma/client';
import {commerceRouter} from '../src/routes/commerce';
import {CommerceService,ensureCommerceTables} from '../src/services/commerce/Commerce';
import {requestCommerceRefund,deliverCommerceRefundNotices,ensureCommerceRefundNotices,type CommerceRefundPush} from '../src/services/commerce/CommerceRefundNotices';
import {EmailAlertPushService} from '../src/services/EmailAlertPushService';
import {executeBurnRequest,BURN_SUBSYSTEMS} from '../src/services/OneWayBurnService';

process.env.FIELD_ENCRYPTION_ENABLED='true';process.env.FIELD_ENCRYPTION_MASTER_KEY_BASE64=randomBytes(32).toString('base64');
const dir=mkdtempSync(join(tmpdir(),'oneway-order-notices-')),database='file:'+join(dir,'test.db'),db=new PrismaClient({datasources:{db:{url:database}}});
const buyer=randomUUID(),seller=randomUUID(),stranger=randomUUID(),shop=randomUUID();let now=Date.now();
const service=new CommerceService(db,()=>now);let server:ReturnType<express.Express['listen']>,base:string;
let deliveries:{sellerId:string;orderId:string;noticeId:string}[]=[],fail=false;
const send:CommerceRefundPush=async(sellerId,orderId,noticeId)=>{if(fail)throw new Error('synthetic_transport_failure');deliveries.push({sellerId,orderId,noticeId});return 'delivered';};
before(async()=>{
 writeFileSync(join(dir,'test.db'),'');const pushed=spawnSync(process.execPath,[resolve('node_modules/prisma/build/index.js'),'db','push','--skip-generate','--schema','prisma/schema.prisma'],{env:{...process.env,DATABASE_URL:database},encoding:'utf8'});assert.equal(pushed.status,0,pushed.stderr);
 await ensureCommerceTables(db);await ensureCommerceRefundNotices(db);
 for(const id of [buyer,seller,stranger])await db.user.create({data:{id,displayName:'PRIVATE NAME',email:id+'@private.test',passwordHash:'synthetic-not-a-password'}});
 await db.storefront.create({data:{id:shop,ownerId:seller,name:'Private shop',handle:shop,slug:shop,description:'Shop',category:'Retail'}});
 const app=express();app.use(express.json());const auth:express.RequestHandler=(q,s,n)=>{const user=q.header('x-test-user');if(!user){s.status(401).end();return;}(q as any).userId=user;n();};
 app.use('/api/commerce',commerceRouter({db,authenticate:auth,clock:()=>now,notifyRefundRequest:send,stripeFactory:()=>{throw new Error('provider_must_never_be_called');}}));
 app.use((e:any,_q:any,s:any,_n:any)=>s.status(500).json({error:String(e)}));server=app.listen(0,'127.0.0.1');await new Promise<void>(r=>server.once('listening',r));base='http://127.0.0.1:'+(server.address() as any).port;
});
after(async()=>{await new Promise<void>(r=>server.close(()=>r()));await db.$disconnect();rmSync(dir,{recursive:true,force:true});});
async function order(data:any={}){return db.order.create({data:{userId:buyer,sellerId:seller,storeId:shop,total:5,customerTotalMinor:500,paymentStatus:'paid',status:'paid',...data},include:{items:true,store:true}});}
async function call(path:string,user:string|null=buyer,method='GET'){
 const r=await fetch(base+'/api/commerce'+path,{method,headers:{...(user?{'x-test-user':user}:{}),'content-type':'application/json'}});return {status:r.status,data:r.status===401?null:await r.json() as any,cache:r.headers.get('cache-control')};
}
async function noticeState(id:string,state:string){for(let i=0;i<100;i++){const rows=await db.$queryRawUnsafe<any[]>('SELECT state FROM CommerceRefundNoticeV1 WHERE noticeId=?',id);if(rows[0]?.state===state)return;await new Promise(r=>setTimeout(r,10));}assert.fail('notice did not reach '+state);}
test('exact buyer and recorded seller context opens orders older than the 100-row home page',async()=>{
 const old=await order({createdAt:new Date('2000-01-01T00:00:00Z')});await service.write(buyer,'state',{status:'preparing',preferences:{fulfillmentType:'MERCHANT_DELIVERY',instructions:'PRIVATE DELIVERY'},deliveryAddress:{line1:'PRIVATE ADDRESS'}},old.id,shop,old.id);
 await db.order.createMany({data:Array.from({length:101},()=>({userId:buyer,sellerId:seller,storeId:shop,total:1,status:'pending_payment',createdAt:new Date(now)}))});
 assert.equal((await call('/home')).data.orders.some((o:any)=>o.id===old.id),false);assert.equal((await call('/seller/orders',seller)).data.orders.some((o:any)=>o.id===old.id),false);
 for(const [user,role]of [[buyer,'buyer'],[seller,'seller']]){const r=await call('/orders/'+old.id+'/context',user);assert.equal(r.status,200);assert.equal(r.data.role,role);assert.equal(r.data.order.id,old.id);assert.equal(r.data.order.status,'preparing');assert.match(r.cache!,/private.*no-store/);}
 assert.equal((await call('/orders/'+old.id)).data.id,old.id);
 assert.equal((await call('/orders/'+old.id+'/context',stranger)).status,404);assert.equal((await call('/orders/'+old.id+'/context',null)).status,401);
 // A later storefront owner does not acquire the historical buyer's data.
 await db.storefront.update({where:{id:shop},data:{ownerId:stranger}});
 assert.equal((await call('/orders/'+old.id+'/context',stranger)).status,404);assert.equal((await call('/orders/'+old.id+'/context',seller)).data.role,'seller');
 await db.storefront.update({where:{id:shop},data:{ownerId:seller}});
});
test('context keeps buyer-first self role and existing unpaid seller redaction',async()=>{
 const unpaid=await order({paymentStatus:'pending_payment'});await service.write(buyer,'state',{status:'awaiting_payment',deliveryAddress:{line1:'PRIVATE ADDRESS'},preferences:{fulfillmentType:'MERCHANT_DELIVERY',instructions:'PRIVATE DELIVERY',addressReference:randomUUID()}},unpaid.id,shop,unpaid.id);
 const dto=(await call('/orders/'+unpaid.id+'/context',seller)).data.order;assert.equal(dto.deliveryAddress,undefined);assert.deepEqual(dto.preferences,{fulfillmentType:'MERCHANT_DELIVERY'});assert.equal(dto.paymentStatus,'pending_payment');
 const self=await order({sellerId:buyer});assert.equal((await call('/orders/'+self.id+'/context')).data.role,'buyer');
});
test('inactive, deleted and disabled identities cannot use exact context or request route',async()=>{
 const o=await order();await db.user.update({where:{id:buyer},data:{accountStatus:'suspended'}});assert.equal((await call('/orders/'+o.id+'/context')).status,401);assert.equal((await call('/orders/'+o.id+'/refund-request',buyer,'POST')).status,401);
 await db.user.update({where:{id:buyer},data:{accountStatus:'active',loginDisabledAt:new Date()}});assert.equal((await call('/orders/'+o.id+'/context')).status,401);await db.user.update({where:{id:buyer},data:{loginDisabledAt:null}});
 assert.equal((await call('/orders/'+o.id+'/context',randomUUID())).status,401);
});
test('buyer request commits encrypted state before one seller alert, concurrent retries create no refund or settlement',async()=>{
 const o=await order(),before=await db.order.count(),sent=deliveries.length;
 const replies=await Promise.all([call('/orders/'+o.id+'/refund-request',buyer,'POST'),call('/orders/'+o.id+'/refund-request',buyer,'POST')]);
 assert.deepEqual(replies.map(r=>r.status),[200,200]);assert.equal(replies[0].data.refundRequestId,replies[1].data.refundRequestId);
 await noticeState(replies[0].data.refundRequestId,'delivered');
 assert.equal(deliveries.length,sent+1);assert.equal(deliveries.at(-1)!.sellerId,seller);assert.equal(deliveries.at(-1)!.orderId,o.id);
 const rows=await db.$queryRawUnsafe<any[]>('SELECT * FROM CommerceRefundNoticeV1 WHERE orderId=?',o.id);assert.equal(rows.length,1);assert.equal(rows[0].state,'delivered');assert.doesNotMatch(rows[0].sealedIntent,new RegExp(buyer+'|'+seller+'|PRIVATE'));
 const saved=await service.orderState(o);assert.equal(saved.refundStatus,'requested');const raw=await db.$queryRawUnsafe<any[]>('SELECT payload FROM CommerceDocument WHERE id=?',o.id);assert.doesNotMatch(raw[0].payload,/requested|refundRequestId/);
 assert.equal(await db.order.count(),before);const after=await db.order.findUniqueOrThrow({where:{id:o.id}});assert.equal(after.paymentStatus,'paid');assert.equal(after.refundedAmountMinor,0);assert.equal(after.oneWayPlatformFeeMinor,0);
 assert.equal((await call('/orders/'+o.id+'/refund-request',stranger,'POST')).status,404);assert.equal((await call('/orders/'+o.id+'/refund-request',seller,'POST')).status,404);
});
test('failed delivery stays pending and later retry delivers the same notice without another request write',async()=>{
 const o=await order();fail=true;const reply=await call('/orders/'+o.id+'/refund-request',buyer,'POST');assert.equal(reply.status,200);await noticeState(reply.data.refundRequestId,'pending');
 // Wait for the initial transport attempt, rather than mistaking newly queued
 // pending state for a completed failed attempt.
 for(let i=0;i<100;i++){const n=(await db.$queryRawUnsafe<any[]>('SELECT state,attempts FROM CommerceRefundNoticeV1 WHERE noticeId=?',reply.data.refundRequestId))[0];if(n.state==='pending'&&n.attempts===1)break;await new Promise(r=>setTimeout(r,10));}fail=false;
 const rows=await db.$queryRawUnsafe<any[]>('SELECT * FROM CommerceRefundNoticeV1 WHERE orderId=?',o.id);assert.equal(rows[0].state,'pending');const state=await service.get(buyer,'state',o.id);const version=(await db.$queryRawUnsafe<any[]>('SELECT version FROM CommerceDocument WHERE id=?',o.id))[0].version;
 now+=61000;const counts=await deliverCommerceRefundNotices(db,send,{clock:()=>now,noticeId:rows[0].noticeId});assert.equal(counts.delivered,1);assert.equal(deliveries.at(-1)!.noticeId,state.refundRequestId);
 await call('/orders/'+o.id+'/refund-request',buyer,'POST');assert.equal((await db.$queryRawUnsafe<any[]>('SELECT version FROM CommerceDocument WHERE id=?',o.id))[0].version,version);
});
test('a later request generation can alert once, stale generations and inactive payees cannot deliver',async()=>{
 const o=await order();const first=await requestCommerceRefund(db,buyer,o.id,()=>now);await service.write(buyer,'state',{...first.state,refundStatus:'denied'},o.id,shop,o.id);
 const second=await requestCommerceRefund(db,buyer,o.id,()=>now);assert.notEqual(first.noticeId,second.noticeId);
 assert.equal((await deliverCommerceRefundNotices(db,send,{clock:()=>now,noticeId:first.noticeId})).suppressed,1);assert.equal((await deliverCommerceRefundNotices(db,send,{clock:()=>now,noticeId:second.noticeId})).delivered,1);
 const inactive=await order();const notice=await requestCommerceRefund(db,buyer,inactive.id,()=>now);await db.user.update({where:{id:seller},data:{accountStatus:'suspended'}});assert.equal((await deliverCommerceRefundNotices(db,send,{clock:()=>now,noticeId:notice.noticeId})).suppressed,1);await db.user.update({where:{id:seller},data:{accountStatus:'active'}});
});
test('a failed durable queue insert rolls back the encrypted request state',async()=>{
 const o=await order();await db.$executeRawUnsafe(`CREATE TRIGGER synthetic_notice_failure BEFORE INSERT ON CommerceRefundNoticeV1 BEGIN SELECT RAISE(ABORT,'synthetic_insert_failure'); END`);
 try{await assert.rejects(requestCommerceRefund(db,buyer,o.id,()=>now));assert.equal((await service.orderState(o)).refundStatus,undefined);}finally{await db.$executeRawUnsafe('DROP TRIGGER synthetic_notice_failure');}
});
test('competing workers cannot send concurrently, and an explicit opt-out is terminal rather than a retry',async()=>{
 const o=await order(),notice=await requestCommerceRefund(db,buyer,o.id,()=>now);let entered!:()=>void,release!:()=>void,calls=0;
 const started=new Promise<void>(r=>{entered=r;}),blocked=new Promise<void>(r=>{release=r;});
 const first=deliverCommerceRefundNotices(db,async()=>{calls++;entered();await blocked;return 'delivered';},{clock:()=>now,noticeId:notice.noticeId});
 await started;assert.equal((await deliverCommerceRefundNotices(db,send,{clock:()=>now,noticeId:notice.noticeId})).delivered,0);release();await first;assert.equal(calls,1);
 const optOut=await order(),n=await requestCommerceRefund(db,buyer,optOut.id,()=>now);assert.equal((await deliverCommerceRefundNotices(db,async()=>'suppressed',{clock:()=>now,noticeId:n.noticeId})).suppressed,1);
 assert.equal((await deliverCommerceRefundNotices(db,()=>{throw new Error('opt_out_must_not_retry');},{clock:()=>now+61000,noticeId:n.noticeId})).delivered,0);
});
test('Burn removes buyer or seller notice rows while retaining financial orders; no stale sender resurrects an owner',async()=>{
 for(const which of ['buyer','seller']){
  const b=await db.user.create({data:{displayName:'Synthetic buyer'}}),s=await db.user.create({data:{displayName:'Synthetic seller'}}),o=await order({userId:b.id,sellerId:s.id,storeId:null});
  await requestCommerceRefund(db,b.id,o.id,()=>now);const owner=which==='buyer'?b.id:s.id;
  const burn=await db.accountBurnRequest.create({data:{userId:owner,status:'scheduled',scheduledFor:new Date(Date.now()-1000),authenticationMethod:'synthetic_fixture',steps:{create:BURN_SUBSYSTEMS.map(subsystem=>({subsystem}))}}});await executeBurnRequest(db,burn.id);
  assert.equal((await db.accountBurnRequest.findUniqueOrThrow({where:{id:burn.id}})).status,'completed');assert.equal(await db.user.findUnique({where:{id:owner}}),null);assert.ok(await db.order.findUnique({where:{id:o.id}}));assert.equal((await db.$queryRawUnsafe<any[]>('SELECT * FROM CommerceRefundNoticeV1 WHERE orderId=?',o.id)).length,0);
  const sent=deliveries.length;await deliverCommerceRefundNotices(db,send,{clock:()=>now});assert.equal(deliveries.some(d=>d.orderId===o.id),false);assert.equal(await db.user.findUnique({where:{id:owner}}),null);assert.ok(deliveries.length>=sent);
 }
});
test('worker never backfills historical requests that have no explicit new notice',async()=>{
 const o=await order();await service.write(buyer,'state',{status:'confirmed',refundStatus:'requested'},o.id,shop,o.id);await deliverCommerceRefundNotices(db,send,{clock:()=>now});assert.equal(deliveries.some(d=>d.orderId===o.id),false);
});
function push(records:any[],response?:any){
 const sent:any[]=[];const service=new EmailAlertPushService({forUser:async()=>records,remove:async()=>{}} as any);(service as any).bundleId='com.king.OneWay';(service as any).providers.clear();(service as any).providers.set('sandbox',{send:async(note:any,tokens:string[])=>{sent.push(note);return response??{sent:tokens.map(device=>({device})),failed:[]};}});return {service,sent};
}
test('strict commerce push has generic IDs only, honors sound and suppresses explicit opt-out',async()=>{
 const p=push([{token:'a'.repeat(64),environment:'sandbox',previewMode:'sender_subject',soundEnabled:false}]),noticeId=randomUUID(),orderId=randomUUID();
 assert.equal(await p.service.sendCommerceRefundRequest({userId:seller,orderId,noticeId}),'delivered');const payload=p.sent[0].payload;assert.equal(payload.messageId,noticeId);assert.equal(payload.targetDeepLink,'oneway://orders/'+orderId);assert.equal(payload.recipientUserId,seller);assert.equal('sound'in payload.aps,false);assert.doesNotMatch(JSON.stringify(payload),/PRIVATE|refund|amount|address|password/i);
 const off=push([{token:'a'.repeat(64),environment:'sandbox',previewMode:'none',soundEnabled:true}]);assert.equal(await off.service.sendCommerceRefundRequest({userId:seller,orderId,noticeId}),'suppressed');assert.equal(off.sent.length,0);
});
test('strict commerce missing paths and provider failures are retryable, never false delivery',async()=>{
 const input={userId:seller,orderId:randomUUID(),noticeId:randomUUID()};await assert.rejects(push([]).service.sendCommerceRefundRequest(input),/not_delivered/);
 const rejected=push([{token:'a'.repeat(64),environment:'sandbox',previewMode:'generic',soundEnabled:true}],{sent:[],failed:[]});await assert.rejects(rejected.service.sendCommerceRefundRequest(input),/not_delivered/);
 const missing=push([]);(missing.service as any).providers.clear();await assert.rejects(missing.service.sendCommerceRefundRequest(input),/unavailable/);
});
test('one failing APNs group never hides another group acknowledgement, in either order',async()=>{
 for(const order of [['sandbox','production'],['production','sandbox']]){
  const attempted:string[]=[],service=new EmailAlertPushService({forUser:async()=>order.map(environment=>({environment,token:environment==='sandbox'?'a'.repeat(64):'b'.repeat(64),previewMode:'generic',soundEnabled:true})),remove:async()=>{}} as any);
  (service as any).bundleId='com.king.OneWay';(service as any).providers.clear();
  for(const environment of order)(service as any).providers.set(environment,{send:async(_note:any,tokens:string[])=>{attempted.push(environment);if(environment==='sandbox')throw new Error('synthetic_transport_failure');return {sent:tokens.map(device=>({device})),failed:[]};}});
  assert.equal(await service.sendCommerceRefundRequest({userId:seller,orderId:randomUUID(),noticeId:randomUUID()}),'delivered');assert.deepEqual(attempted,order);
 }
});
