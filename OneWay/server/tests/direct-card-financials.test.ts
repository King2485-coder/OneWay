import test from 'node:test';import assert from 'node:assert/strict';
import {quoteMarketplaceLedger,marketplaceFeeState} from '../src/services/payments/MarketplaceFeeQuote';
import {stripeOrderFinancials,persistFinancialSnapshot} from '../src/services/payments/StripeOrderFinancials';
import {merchantSnapshot} from '../src/services/payments/MerchantLifecycle';
import {merchantSetupAllowed} from '../src/services/payments/MerchantSetupGate';
import {randomUUID} from 'node:crypto';
import {cardManagementAllowed} from '../src/services/stripe';
const order={id:'order-fixture',paymentIntentId:'pi_fixture',customerTotalMinor:1000,currency:'USD',refundedAmountMinor:0};
const context={chargeModel:'direct',stripeAccountId:'acct_fixture',environment:'test',quotedFeeMinor:30,refundedMinor:0,applicationFeeRefundedMinor:0,processingFeeMinor:null,providerChargeId:null,balanceTransactionId:null};
const db:any={$queryRawUnsafe:async()=>[{...context}]};
function intent(){return{id:'pi_fixture',status:'succeeded',livemode:false,amount_received:1000,currency:'usd',latest_charge:{id:'ch_fixture',payment_intent:'pi_fixture',currency:'usd',amount:1000,paid:true,captured:true,livemode:false,amount_refunded:0,application_fee:{id:'fee_fixture',account:'acct_fixture',charge:'ch_fixture',livemode:false,currency:'usd',amount:30,amount_refunded:0},balance_transaction:{id:'txn_fixture',source:'ch_fixture',currency:'usd',amount:1000,fee:89,net:911,fee_details:[{type:'stripe_fee',amount:59,currency:'usd'},{type:'application_fee',amount:30,currency:'usd'}]}}};}
function provider(value:any){return{paymentIntents:{retrieve:async(id:string,params:any,options:any)=>{assert.equal(id,'pi_fixture');assert.equal(options.stripeAccount,'acct_fixture');assert.ok(params.expand.includes('latest_charge.balance_transaction'));return structuredClone(value);}}};}
test('a30cent quote is per order and reserves no earned revenue or payout',()=>{
 for(const subtotalMinor of [100,1000,3000]){const q=quoteMarketplaceLedger({currency:'USD',subtotalMinor,paymentStatus:'pending_payment'});assert.equal(q.oneWayPlatformFeeMinor,30);assert.equal(q.sellerNetAmountMinor,subtotalMinor-30);assert.equal(q.payoutAmountMinor,0);assert.equal(q.payoutStatus,'not_eligible');}
 assert.equal(marketplaceFeeState('pending_payment','completed'),'PENDING');assert.equal(marketplaceFeeState('paid','preparing'),'PENDING');assert.equal(marketplaceFeeState('paid','completed'),'EARNED');
});
test('actual processing costs exclude OneWay application fee and are merchant scoped',async()=>{
 assert.deepEqual(await stripeOrderFinancials(db,order,provider(intent()),false),{processingFee:59,applicationFee:30,applicationFeeRefunded:0,refunded:0,chargeId:'ch_fixture',balanceTransactionId:'txn_fixture',applicationFeeId:'fee_fixture'});
});
test('missing processor facts or missing application fee retry instead of manufacturing zero',async()=>{
 for(const field of ['balance_transaction','application_fee'] as const){const x=intent();(x.latest_charge as any)[field]=null;await assert.rejects(stripeOrderFinancials(db,order,provider(x),false),/pending/);}
 const x=intent();x.latest_charge.application_fee.amount_refunded=30;assert.equal((await stripeOrderFinancials(db,order,provider(x),false)).applicationFee,0,'explicit fully-refunded fee differs from an absent fee');
});
test('expanded charge, transaction and fee lineage and amounts must all match',async()=>{
 const changes=[(x:any)=>{x.id='pi_wrong'},(x:any)=>{x.latest_charge.payment_intent='pi_wrong'},(x:any)=>{x.latest_charge.balance_transaction.source='ch_wrong'},(x:any)=>{x.latest_charge.application_fee.account='acct_wrong'},(x:any)=>{x.latest_charge.application_fee.charge='ch_wrong'},(x:any)=>{x.latest_charge.application_fee.amount=0},(x:any)=>{x.latest_charge.application_fee.currency='eur'},(x:any)=>{x.latest_charge.balance_transaction.fee_details[0].amount=-1},(x:any)=>{x.latest_charge.balance_transaction.fee_details[0].amount=1.5},(x:any)=>{x.latest_charge.balance_transaction.net=1000}];
 for(const change of changes){const x=intent();change(x);await assert.rejects(stripeOrderFinancials(db,order,provider(x),false));}
});
test('a delayed older financial snapshot cannot overwrite a newer committed refund watermark',async()=>{
 let row:any={...context},updates=0;const tx:any={$queryRawUnsafe:async()=>[structuredClone(row)],$executeRawUnsafe:async(_sql:string,charge:string,bt:string,processing:number,refunded:number,appRefunded:number)=>{updates++;row={...row,providerChargeId:charge,balanceTransactionId:bt,processingFeeMinor:processing,refundedMinor:refunded,applicationFeeRefundedMinor:appRefunded};return 1;}};
 const base={processingFee:59,applicationFee:24,applicationFeeRefunded:6,refunded:200,chargeId:'ch_fixture',balanceTransactionId:'txn_fixture',applicationFeeId:'fee_fixture'};
 let release!:()=>void;const wait=new Promise<void>(r=>release=r);const old=(async()=>{await wait;return persistFinancialSnapshot(tx,{...order,refundedAmountMinor:400},base);})();
 await persistFinancialSnapshot(tx,{...order,refundedAmountMinor:0},{...base,refunded:400,applicationFee:18,applicationFeeRefunded:12});release();
 await assert.rejects(old,/snapshot_stale/);assert.equal(updates,1);assert.equal(row.refundedMinor,400);assert.equal(row.applicationFeeRefundedMinor,12);
});
test('approved direct seller configuration requires full Dashboard, Stripe fees/losses, active card and payouts',()=>{
 const account={id:'acct_fixture',object:'v2.core.account',dashboard:'full',defaults:{responsibilities:{fees_collector:'stripe',losses_collector:'stripe'}},configuration:{merchant:{capabilities:{card_payments:{status:'active'},stripe_balance:{payouts:{status:'active'}}}}},requirements:{entries:[]}};
 assert.equal(merchantSnapshot(account).ready,true);
 for(const mutate of [(a:any)=>a.dashboard='express',(a:any)=>a.defaults.responsibilities.fees_collector='application',(a:any)=>a.defaults.responsibilities.losses_collector='application',(a:any)=>a.configuration.merchant.capabilities.stripe_balance.payouts.status='pending',(a:any)=>a.requirements.entries=[{awaiting_action_from:'stripe',description:'Pending verification'}]]){const changed=structuredClone(account);mutate(changed);assert.equal(merchantSnapshot(changed).ready,false);}
});
test('live seller setup cannot authorize checkout and requires exact fresh server-held setup grant',async()=>{
 const owner=randomUUID(),shop=randomUUID(),now=Date.now(),env:any={NODE_ENV:'production',STRIPE_ENV:'production',STRIPE_SECRET_KEY:'sk_live_LOCAL_NONWORKING_FIXTURE',ONEWAY_LIVE_CHECKOUT_ENABLED:'false'};let reads=0;const retrieve=async()=>{reads++;return{id:'acct_platform_fixture'};};
 assert.equal(await merchantSetupAllowed(owner,shop,retrieve,env,now),false);assert.equal(reads,0);
 env.ONEWAY_LIVE_SELLER_SETUP_APPROVAL=JSON.stringify({sellerUserId:owner,shopId:shop,platformAccountId:'acct_platform_fixture',expiresAt:new Date(now+60000).toISOString()});assert.equal(await merchantSetupAllowed(owner,shop,retrieve,env,now),true);assert.equal(await merchantSetupAllowed(randomUUID(),shop,retrieve,env,now),false);assert.equal(await merchantSetupAllowed(owner,randomUUID(),retrieve,env,now),false);assert.equal(await merchantSetupAllowed(owner,shop,retrieve,env,now+60000),false);assert.equal(env.ONEWAY_LIVE_CHECKOUT_ENABLED,'false');
});
test('renewed live key alone never opens card collection; explicit readiness and matching mode are mandatory',()=>{
 const env:any={NODE_ENV:'production',STRIPE_ENV:'production',STRIPE_SECRET_KEY:'sk_live_SYNTHETIC_RENEWED'};assert.equal(cardManagementAllowed(env),false);env.ONEWAY_CARD_MANAGEMENT_ENABLED='true';assert.equal(cardManagementAllowed(env),true);env.STRIPE_SECRET_KEY='sk_test_SYNTHETIC';assert.equal(cardManagementAllowed(env),false);env.STRIPE_ENV='test';delete env.ONEWAY_CARD_MANAGEMENT_ENABLED;assert.equal(cardManagementAllowed(env),true);env.STRIPE_SECRET_KEY='sk_live_SYNTHETIC';assert.equal(cardManagementAllowed(env),false);
});
