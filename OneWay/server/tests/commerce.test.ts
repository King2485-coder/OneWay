import assert from 'node:assert/strict';
import {before,after,test} from 'node:test';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';import {randomUUID,randomBytes} from 'node:crypto';import {spawnSync} from 'node:child_process';
import {shopMessagesRouter} from '../src/routes/shopMessages';import express from 'express';import {PrismaClient} from '@prisma/client';
import {CommerceService,ensureCommerceTables,normalizeDeliveryStatus} from '../src/services/commerce/Commerce';import {commerceRouter} from '../src/routes/commerce';import {ensurePaymentTables} from '../src/services/payments/PaymentTables';import {quantumDiscoveryRouter} from '../src/routes/quantumDiscovery';
process.env.FIELD_ENCRYPTION_ENABLED='true';process.env.FIELD_ENCRYPTION_MASTER_KEY_BASE64=randomBytes(32).toString('base64');
const dir=mkdtempSync(join(tmpdir(),'oneway-commerce-')),database='file:'+join(dir,'test.db'),db=new PrismaClient({datasources:{db:{url:database}}});
const alice=randomUUID(),bob=randomUUID(),eve=randomUUID(),shop=randomUUID(),otherShop=randomUUID(),product=randomUUID(),replacement=randomUUID(),now=Date.now();
let server:ReturnType<express.Express['listen']>,base:string,paidOrder:string,savedId:string,quoteId:string;
const service=new CommerceService(db,()=>now);const items=[{productId:product,quantity:2}];
const directMerchant=()=>({id:'acct_test_commerce',object:'v2.core.account',dashboard:'full',defaults:{responsibilities:{fees_collector:'stripe',losses_collector:'stripe'}},configuration:{merchant:{capabilities:{card_payments:{status:'active'},stripe_balance:{payouts:{status:'active'}}}}},requirements:{entries:[]}});
function capturedDirectIntent(session:any){const amount=session.amount_total,id='pi_'+session.id,charge='ch_'+session.id;return{id,status:'succeeded',amount_received:amount,currency:'usd',livemode:false,latest_charge:{id:charge,payment_intent:id,currency:'usd',amount,paid:true,captured:true,livemode:false,amount_refunded:0,application_fee:{id:'fee_'+session.id,account:'acct_test_commerce',charge,livemode:false,currency:'usd',amount:30,amount_refunded:0},balance_transaction:{id:'txn_'+session.id,source:charge,currency:'usd',amount,fee:89,net:amount-89,fee_details:[{type:'stripe_fee',amount:59,currency:'usd'},{type:'application_fee',amount:30,currency:'usd'}]}}};}
before(async()=>{writeFileSync(join(dir,'test.db'),'');const r=spawnSync(process.execPath,[resolve('node_modules/prisma/build/index.js'),'db','push','--skip-generate','--schema','prisma/schema.prisma'],{env:{...process.env,DATABASE_URL:database},encoding:'utf8'});assert.equal(r.status,0,r.stderr);await ensureCommerceTables(db);await ensurePaymentTables(db);
 for(const id of [alice,bob,eve])await db.user.create({data:{id,displayName:'Private account',email:id+'@private.test',passwordHash:'not-a-password'}});
 for(const [id,name]of [[shop,'Violet Market'],[otherShop,'Other Market']])await db.storefront.create({data:{id,ownerId:bob,name,handle:id,slug:id,description:'Shop',category:'Grocery',published:true,status:'published'}});
 await db.storefrontProduct.createMany({data:[{id:product,storefrontId:shop,name:'PRIVATE USUAL COFFEE',description:'Coffee',price:'5.00',inventory:10,published:true,status:'published'},{id:replacement,storefrontId:shop,name:'Replacement coffee',description:'Coffee',price:'5.00',inventory:10,published:true,status:'published'}]});
 await service.write(bob,'merchant',{pickupEnabled:true,deliveryEnabled:true,deliveryFeeMinor:399,tipsEnabled:true,leadMinutes:20,configured:true},shop,shop);
 paidOrder=randomUUID();await db.order.create({data:{id:paidOrder,userId:alice,sellerId:bob,storeId:shop,total:10,customerTotalMinor:1000,subtotalMinor:1000,status:'paid',paymentStatus:'paid',items:{create:[{productId:product,name:'PRIVATE USUAL COFFEE',quantity:2,unitPrice:5}]}}});
 const app=express();app.use(express.json());const auth:express.RequestHandler=(q,s,n)=>{const id=q.header('x-test-user');if(!id){s.status(401).end();return;}(q as any).userId=id;n();};app.use('/api/shop-context',shopMessagesRouter({prisma:db}));app.use('/api/commerce',commerceRouter({db,authenticate:auth,clock:()=>now}));app.use('/api/quantum',quantumDiscoveryRouter({db,authenticate:auth,clock:()=>now}));app.use((e:any,q:any,s:any,n:any)=>s.status(500).json({error:'test_error',message:String(e)}));server=app.listen(0,'127.0.0.1');await new Promise<void>(r=>server.once('listening',r));base='http://127.0.0.1:'+(server.address()as any).port;});
after(async()=>{await new Promise<void>(r=>server.close(()=>r()));await db.$disconnect();rmSync(dir,{recursive:true,force:true});});
async function call(path:string,method='GET',body?:any,user:string|null=alice){const r=await fetch(base+'/api/commerce'+path,{method,headers:{...(user?{'x-test-user':user}:{}),'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});return {status:r.status,data:r.status===401?null:await r.json()as any,cache:r.headers.get('cache-control')};}
test('authenticated private account-scoped home and receipts',async()=>{assert.equal((await call('/home','GET',undefined,null)).status,401);const home=await call('/home');assert.equal(home.data.orders.length,1);assert.match(home.cache!,/private.*no-store/);assert.equal((await call('/home','GET',undefined,eve)).data.orders.length,0);assert.equal((await call('/orders/'+paidOrder+'/receipt','GET',undefined,eve)).status,404);});
test('server quotes current integer prices and owner-private addresses',async()=>{const address=await call('/addresses','POST',{label:'Home',recipient:'Private Person',line1:'CONFIDENTIAL HOUSE',city:'Phoenix',region:'AZ',postalCode:'85001'});assert.equal(address.status,201);assert.equal((await call('/quotes','POST',{items,preferences:{fulfillmentType:'MERCHANT_DELIVERY',addressReference:address.data.id}},eve)).status,404);const q=await call('/quotes','POST',{items,preferences:{fulfillmentType:'MERCHANT_DELIVERY',addressReference:address.data.id,tipMinor:200}});assert.equal(q.status,201,JSON.stringify(q.data));assert.equal(q.data.subtotalMinor,1000);assert.equal(q.data.totalMinor,1599);quoteId=q.data.id;const docs=await db.$queryRawUnsafe<any[]>('SELECT payload FROM CommerceDocument');assert.doesNotMatch(JSON.stringify(docs),/CONFIDENTIAL HOUSE|PRIVATE USUAL COFFEE|Private Person/);assert.equal((await call('/home','GET',undefined,eve)).data.addresses.length,0);});
test('duplicates, cross-merchant currency and unsupported variants fail closed',async()=>{assert.equal((await call('/quotes','POST',{items:[...items,...items]})).status,400);assert.equal((await call('/quotes','POST',{items:[{...items[0],options:{size:'large'}}]})).status,409);await db.storefrontProduct.update({where:{id:product},data:{currency:'EUR'}});assert.equal((await call('/quotes','POST',{items})).status,409);await db.storefrontProduct.update({where:{id:product},data:{currency:'USD'}});});
test('unavailable and changed prices never proceed to payment',async()=>{await db.storefrontProduct.update({where:{id:product},data:{inventory:0}});const q=await call('/quotes','POST',{items});assert.equal(q.data.unavailable.length,1);const r=await call('/checkout','POST',{quoteId:q.data.id,idempotencyKey:'inventory-check',confirm:true});assert.equal(r.data.error,'items_unavailable');await db.storefrontProduct.update({where:{id:product},data:{inventory:10,price:'6.00'}});const changed=await call('/checkout','POST',{quoteId,idempotencyKey:'price-check',confirm:true});assert.equal(changed.data.error,'price_changed_refresh_required');await db.storefrontProduct.update({where:{id:product},data:{price:'5.00'}});});
test('saved usuals reuse existing paid orders, fresh prices and preserve merchant',async()=>{const s=await call('/saved','POST',{orderId:paidOrder,name:'Saturday groceries'});assert.equal(s.status,201);savedId=s.data.id;const q=await call('/quotes','POST',{items,savedOrderId:savedId});assert.equal(q.data.priorTotalMinor,1000);assert.equal((await call('/saved/'+savedId,'PATCH',{name:'Other'},eve)).status,404);assert.equal((await call('/saved/'+savedId,'PATCH',{name:'Coffee refill',items:[{productId:product,quantity:1}]})).data.name,'Coffee refill');});
test('merchant settings and order transitions require actual merchant ownership and paid status',async()=>{assert.equal((await call('/merchant/'+shop,'PUT',{pickupEnabled:true},eve)).status,404);assert.equal((await call('/seller/orders/'+paidOrder+'/status','PATCH',{status:'preparing'},eve)).status,404);assert.equal((await call('/seller/orders/'+paidOrder+'/status','PATCH',{status:'delivered'},bob)).status,409);assert.equal((await call('/seller/orders/'+paidOrder+'/status','PATCH',{status:'preparing'},bob)).status,200);const unpaid=await db.order.create({data:{userId:alice,sellerId:bob,storeId:shop,total:10,status:'pending_payment',paymentStatus:'pending_payment'}});assert.equal((await call('/seller/orders/'+unpaid.id+'/status','PATCH',{status:'preparing'},bob)).data.error,'payment_confirmation_required');});
test('schedules require owner approval, enforce budget, and are easily paused/cancelled',async()=>{const body={savedOrderId:savedId,nextRun:new Date(now+86400000).toISOString(),intervalDays:7,perOrderMaxMinor:400,weeklyMaxMinor:6000,monthlyMaxMinor:24000};assert.equal((await call('/schedules','POST',{...body,approvalRequired:false})).status,409);const rule=await call('/schedules','POST',body);assert.equal(rule.data.approvalRequired,true);assert.equal((await call('/schedules/'+rule.data.id+'/prepare','POST')).data.error,'budget_review_required');await call('/schedules/'+rule.data.id,'PATCH',{perOrderMaxMinor:6000,paused:true});assert.equal((await call('/schedules/'+rule.data.id+'/prepare','POST')).data.error,'schedule_paused');await call('/schedules/'+rule.data.id,'PATCH',{paused:false});assert.equal((await call('/schedules/'+rule.data.id+'/prepare','POST')).status,200);assert.equal((await call('/schedules/'+rule.data.id,'DELETE')).status,200);});
test('substitution requires merchant request and buyer approval; higher price cannot auto-charge',async()=>{await db.storefrontProduct.update({where:{id:replacement},data:{price:'6.00'}});const route='/seller/orders/'+paidOrder+'/substitutions';assert.equal((await call(route,'POST',{productId:product,replacementProductId:replacement},bob)).data.error,'higher_price_requires_new_payment_review');await db.storefrontProduct.update({where:{id:replacement},data:{price:'5.00'}});const sub=await call(route,'POST',{productId:product,replacementProductId:replacement},bob);assert.equal(sub.status,201);assert.equal((await call('/orders/'+paidOrder+'/substitutions/'+sub.data.id,'POST',{decision:'approve'},eve)).status,404);assert.equal((await call('/seller/orders/'+paidOrder+'/status','PATCH',{status:'ready'},bob)).data.error,'substitution_review_required');assert.equal((await call('/orders/'+paidOrder+'/substitutions/'+sub.data.id,'POST',{decision:'reject'})).status,200);assert.equal((await call('/seller/orders/'+paidOrder+'/status','PATCH',{status:'ready'},bob)).status,409);const beforeReplacement=(await db.storefrontProduct.findUniqueOrThrow({where:{id:replacement}})).inventory;const second=await call(route,'POST',{productId:product,replacementProductId:replacement},bob);assert.equal((await call('/orders/'+paidOrder+'/substitutions/'+second.data.id,'POST',{decision:'approve',remember:true})).status,200);assert.equal((await call('/seller/orders/'+paidOrder+'/status','PATCH',{status:'ready'},bob)).status,200);assert.equal((await db.storefrontProduct.findUniqueOrThrow({where:{id:replacement}})).inventory,beforeReplacement-2);assert.equal((await call('/orders/'+paidOrder+'/substitutions/'+second.data.id,'POST',{decision:'approve'})).status,409);assert.equal((await db.orderItem.findFirstOrThrow({where:{orderId:paidOrder}})).productId,replacement);});
test('private order lines and addresses never enter Quantum discovery',async()=>{for(const type of ['people','posts','communities','shops','sites','video','live']){const r=await fetch(base+'/api/quantum/search?type='+type+'&q='+encodeURIComponent('PRIVATE USUAL COFFEE'),{headers:{'x-test-user':alice}});const value=await r.json();assert.doesNotMatch(JSON.stringify(value),/PRIVATE USUAL COFFEE|CONFIDENTIAL HOUSE/);}});
test('provider-neutral status normalization has an honest unknown fallback',()=>{assert.equal(normalizeDeliveryStatus('package_in_robot'),'picked_up');assert.equal(normalizeDeliveryStatus('made_up'),'unknown');});
test('shop blocks prevent new quotes and merchant discovery',async()=>{await db.shopBlockedUser.create({data:{userId:bob,blockedUserId:alice}});assert.equal((await call('/quotes','POST',{items})).data.error,'merchant_unavailable');await db.shopBlockedUser.deleteMany();});
test('missing real payment provider never produces a paid order',async()=>{const q=await call('/quotes','POST',{items});const before=await db.order.count();const response=await call('/checkout','POST',{quoteId:q.data.id,idempotencyKey:'no-provider-key',confirm:true});assert.equal(response.status,503);assert.equal(await db.order.count(),before);});

test('payment retry is idempotent per immutable quote and money matches provider lines',async()=>{
 await db.storefront.update({where:{id:shop},data:{paymentsEnabled:true,paymentsReady:true}});
 await db.$executeRawUnsafe(`INSERT INTO "SellerPaymentAccount" ("id","sellerUserId","shopId","stripeAccountId","chargesEnabled","payoutsEnabled","onboardingStatus") VALUES (?,?,?,?,true,true,'READY')`,randomUUID(),bob,shop,'acct_test_commerce');
 let created=0,session:any,params:any;const fake:any={v2:{core:{accounts:{retrieve:async()=>directMerchant()}}},checkout:{sessions:{create:async(p:any,opts:any)=>{assert.equal(opts.stripeAccount,'acct_test_commerce');assert.equal(p.payment_intent_data.application_fee_amount,30);assert.equal(p.payment_intent_data.transfer_data,undefined);created++;params=p;session={id:'cs_commerce_fixture',status:'open',amount_total:1200,currency:'usd',url:'https://checkout.stripe.com/c/test-fixture',...p};return session;},retrieve:async()=>session}},paymentIntents:{retrieve:async()=>capturedDirectIntent(session)}};
 const s=new CommerceService(db,()=>now,()=>fake);
 const q=await s.quote(alice,{items,preferences:{tipMinor:200}});const a=await s.checkout(alice,q.id,'same-intent-1'),b=await s.checkout(alice,q.id,'another-client-nonce');assert.equal(a.orderId,b.orderId);assert.equal(created,1);assert.equal(params.metadata.orderId,a.orderId);assert.equal(params.client_reference_id,a.orderId);assert.equal(params.payment_method_types,undefined);assert.equal(params.line_items.reduce((sum:number,l:any)=>sum+l.price_data.unit_amount*l.quantity,0),1200);assert.equal((await db.order.findUniqueOrThrow({where:{id:a.orderId}})).paymentStatus,'pending_payment');
 const {handleCommerceStripeEvent}=await import('../src/services/commerce/CommercePayment');
 const event:any={id:'evt_commerce_fixture',account:'acct_test_commerce',livemode:false,type:'checkout.session.completed',data:{object:{id:session.id,metadata:session.metadata,payment_intent:'pi_'+session.id,amount_total:1200,currency:'usd',payment_status:'unpaid'}}};
 assert.equal(await handleCommerceStripeEvent(db,event,fake),true);assert.equal((await db.order.findUniqueOrThrow({where:{id:a.orderId}})).paymentStatus,'pending_payment');
 event.data.object.payment_status='paid';
 event.data.object.id='cs_unrelated';await assert.rejects(handleCommerceStripeEvent(db,event,fake),/session_mismatch/);event.data.object.id=session.id;
 event.account='acct_unrelated';await assert.rejects(handleCommerceStripeEvent(db,event,fake),/wrong_account/);event.account='acct_test_commerce';
 await handleCommerceStripeEvent(db,{...event,type:'payment_intent.succeeded'},fake);assert.equal((await db.order.findUniqueOrThrow({where:{id:a.orderId}})).paymentStatus,'pending_payment');
 event.data.object.amount_total=1;await assert.rejects(handleCommerceStripeEvent(db,event,fake),/amount_mismatch/);event.data.object.amount_total=1200;
 const stockBefore=(await db.storefrontProduct.findUniqueOrThrow({where:{id:product}})).inventory;await handleCommerceStripeEvent(db,event,fake);await handleCommerceStripeEvent(db,event,fake);assert.equal((await db.storefrontProduct.findUniqueOrThrow({where:{id:product}})).inventory,stockBefore-2);const paid=await db.order.findUniqueOrThrow({where:{id:a.orderId}});assert.equal(paid.paymentStatus,'paid');assert.equal(paid.oneWayPlatformFeeMinor,30);assert.equal(paid.paymentProcessingFeeMinor,59);assert.equal(paid.sellerNetAmountMinor,1111);
 const entries=await db.$queryRawUnsafe<any[]>(`SELECT * FROM ledger_transactions WHERE external_id=?`,`stripe:marketplace:${a.orderId}:seller`);assert.equal(entries.length,1);
});

test('paid inventory shortages block fulfillment until rechecked, with no double decrement',async()=>{
 const {allocateCommerceInventory}=await import('../src/services/commerce/CommerceInventory');
 const o=await db.order.create({data:{userId:alice,sellerId:bob,storeId:shop,total:10,customerTotalMinor:1000,status:'paid',paymentStatus:'paid',items:{create:{productId:product,name:'Coffee',quantity:2,unitPrice:5}}},include:{items:true}});
 await service.write(alice,'state',{quoteId:randomUUID(),status:'awaiting_payment',preferences:{fulfillmentType:'PICKUP'}},o.id,shop,o.id);
 await db.storefrontProduct.update({where:{id:product},data:{inventory:1}});
 assert.equal((await allocateCommerceInventory(db,o)).inventoryIssue,true);
 assert.equal((await db.storefrontProduct.findUniqueOrThrow({where:{id:product}})).inventory,1);
 await assert.rejects(service.transition(bob,o.id,'preparing'),/inventory_review_required/);
 await db.storefrontProduct.update({where:{id:product},data:{inventory:10}});
 assert.equal((await allocateCommerceInventory(db,o)).inventoryApplied,true);await allocateCommerceInventory(db,o);
 assert.equal((await db.storefrontProduct.findUniqueOrThrow({where:{id:product}})).inventory,8);
 const state=await service.orderState(o);await service.write(alice,'state',{...state,scheduledFor:new Date(now+86400000).toISOString()},o.id,shop,o.id);
 await assert.rejects(service.transition(bob,o.id,'preparing'),/scheduled_order_not_due/);
});
test('due schedules send one private reminder without creating an order or spending',async()=>{
 const {remindDueCommerceRules}=await import('../src/services/commerce/CommerceEvents');
 const rule=await service.write(alice,'schedule',{savedOrderId:savedId,merchantId:shop,nextRun:new Date(now-1000).toISOString(),intervalDays:7,paused:false},randomUUID(),shop);
 const count=await db.order.count();let notices=0;
 await remindDueCommerceRules(db,async user=>{assert.equal(user,alice);notices++;},()=>now);
 await remindDueCommerceRules(db,async()=>{notices++;},()=>now);
 assert.equal(notices,1);assert.equal(await db.order.count(),count);await service.remove(alice,'schedule',rule.id);
});

test('merchant conversation order context cannot be forged by another buyer',async()=>{
 const request=async(user:string,shopId:string,orderId:string)=>fetch(base+'/api/shop-context/conversations',{method:'POST',headers:{'content-type':'application/json','x-dev-user-id':user},body:JSON.stringify({shopId,orderId,sellerUserId:bob,type:'orderConversation'})});
 assert.equal((await request(eve,shop,paidOrder)).status,404);
 assert.equal((await request(alice,otherShop,paidOrder)).status,404);
 const good=await request(alice,shop,paidOrder);assert.equal(good.status,201);
});
test('account deletion cascades private commerce documents',async()=>{
 const user=await db.user.create({data:{displayName:'Deleted account',email:randomUUID()+'@private.test',passwordHash:'not-a-password'}});
 const address=await service.write(user.id,'address',{line1:'ERASE ME'});
 await db.user.delete({where:{id:user.id}});
 const rows=await db.$queryRawUnsafe<any[]>('SELECT id FROM CommerceDocument WHERE id=?',address.id);assert.equal(rows.length,0);
});

test('remembered replacements are private suggestions and never silently alter a quote',async()=>{
 await db.storefrontProduct.update({where:{id:product},data:{inventory:0}});
 const a=await service.quote(alice,{items});assert.equal(a.items[0].productId,product);assert.equal(a.unavailable.length,1);assert.equal(a.suggestedSubstitutions[0].replacement.productId,replacement);
 const stranger=await service.quote(eve,{items});assert.equal(stranger.suggestedSubstitutions.length,0);
 await db.storefrontProduct.update({where:{id:product},data:{inventory:10}});
});


test('closed production gate blocks new checkout before provider calls or order creation',async()=>{
 const before={...process.env};let providerCalls=0;
 try {
  process.env.STRIPE_ENV='production';process.env.STRIPE_SECRET_KEY='sk_live_NONWORKING_LOCAL_FIXTURE';process.env.ONEWAY_LIVE_CHECKOUT_ENABLED='false';delete process.env.ONEWAY_PAYMENT_CANARY_APPROVAL;
  const guarded=new CommerceService(db,()=>now,()=>{providerCalls++;throw new Error('provider_must_not_be_called');});
  const q=await guarded.quote(alice,{items});const count=await db.order.count();
  await assert.rejects(guarded.checkout(alice,q.id,'public-retry-key'),/live_checkout_not_approved/);
  assert.equal(await db.order.count(),count);assert.equal(providerCalls,0);
 }finally {for(const key of ['STRIPE_ENV','STRIPE_SECRET_KEY','ONEWAY_LIVE_CHECKOUT_ENABLED','ONEWAY_PAYMENT_CANARY_APPROVAL']){if(before[key]===undefined)delete process.env[key];else process.env[key]=before[key];}}
});


test('a restarted client reuses the same provider session after losing the first response',async()=>{
 let objectCount=0,attempts=0,key:string|undefined;let stored:any;
 const provider:any={v2:{core:{accounts:{retrieve:async()=>directMerchant()}}},checkout:{sessions:{create:async(params:any,options:any)=>{
  attempts++;if(!stored){objectCount++;key=options.idempotencyKey;stored={id:'cs_lost_response_fixture',status:'open',amount_total:params.line_items.reduce((sum:number,l:any)=>sum+l.price_data.unit_amount*l.quantity,0),currency:'usd',url:'https://checkout.stripe.com/c/fixture',...params};throw new Error('simulated_network_response_lost');}
  assert.equal(options.idempotencyKey,key);return stored;
 },retrieve:async()=>stored}}};
 const first=new CommerceService(db,()=>now,()=>provider),q=await first.quote(alice,{items});
 await assert.rejects(first.checkout(alice,q.id,'first-client-nonce'),/payment_provider_unavailable/);
 const restarted=new CommerceService(db,()=>now,()=>provider),recovered=await restarted.checkout(alice,q.id,'different-client-nonce');
 assert.equal(objectCount,1);assert.equal(attempts,2);assert.equal((await db.order.findUniqueOrThrow({where:{id:recovered.orderId}})).paymentStatus,'pending_payment');
 assert.equal(await db.order.count({where:{idempotencyKey:'commerce:'+alice+':'+q.id}}),1);
});
