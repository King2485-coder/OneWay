import {createHash} from 'node:crypto';
// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import type {PrismaClient} from '@prisma/client';
import {createStripeClient} from '../stripe';
import {assertProductionCheckoutAllowed,ProductionCheckoutBlocked} from './ProductionPaymentGate';
import {bindOrderAccount,orderAccount,retrieveMerchant} from './StripeMerchant';
import {verifyMerchantCheckout} from './MerchantLifecycle';
import {ensurePaymentTables} from './PaymentTables';
const terminal=new Set(['paid','captured','refunded','partially_refunded','canceled','cancelled']);
export class MarketplacePaymentError extends Error{constructor(readonly code:string,readonly status=409){super(code);}}
export type MarketplaceStripe=NonNullable<ReturnType<typeof createStripeClient>>;
export function paymentMetadata(order:any,account:string){return{orderId:order.id,buyerId:order.userId,sellerId:order.sellerId,shopId:order.storeId??'',connectedAccountId:account,oneWayPlatformFeeMinor:String(order.oneWayPlatformFeeMinor),chargeModel:'direct'};}
export async function reserveMarketplaceAttempt(db:PrismaClient,order:any,rail:'intent'|'checkout',account:string){
 if(!Number.isSafeInteger(order.customerTotalMinor)||order.customerTotalMinor<100||order.currency!=='USD'||order.oneWayPlatformFeeMinor!==30||!order.sellerId)throw new MarketplacePaymentError('invalid_authoritative_payment_amount');
 return db.$transaction(async tx=>{
  const current=await tx.order.findUnique({where:{id:order.id}});
  if(!current||terminal.has(current.paymentStatus))throw new MarketplacePaymentError('order_not_payable');
  if(current.userId!==order.userId||current.sellerId!==order.sellerId||current.customerTotalMinor!==order.customerTotalMinor||current.currency!==order.currency||current.oneWayPlatformFeeMinor!==30)throw new MarketplacePaymentError('order_payment_changed');
  if((rail==='intent'&&current.stripeCheckoutId)||(rail==='checkout'&&current.paymentIntentId))throw new MarketplacePaymentError('payment_rail_already_selected');
  const key=`oneway:direct-order:${order.id}:${rail}:1`;
  await tx.$executeRawUnsafe(`INSERT OR IGNORE INTO MarketplacePaymentAttempt(orderId,rail,amountMinor,currency,destination,feeMinor,providerKey) VALUES (?,?,?,?,?,30,?)`,order.id,rail,order.customerTotalMinor,order.currency,account,key);
  const row=(await tx.$queryRawUnsafe<any[]>('SELECT * FROM MarketplacePaymentAttempt WHERE orderId=?',order.id))[0];
  if(!row||row.rail!==rail||Number(row.amountMinor)!==order.customerTotalMinor||row.currency!==order.currency||row.destination!==account||Number(row.feeMinor)!==30)throw new MarketplacePaymentError('payment_attempt_conflict');
  const at=Date.parse(String(row.createdAt).includes('T')?String(row.createdAt):String(row.createdAt).replace(' ','T')+'Z');
  if(!(rail==='intent'?current.paymentIntentId:current.stripeCheckoutId)&&(!Number.isFinite(at)||Date.now()-at>20*3600000))throw new MarketplacePaymentError('payment_attempt_requires_reconciliation');
  return row.providerKey as string;
 });
}
function matches(order:any,value:any,rail:'intent'|'checkout',account:string){
 const metadata=paymentMetadata(order,account),actual=value?.metadata??{};
 if(value?.id!==(rail==='intent'?order.paymentIntentId:order.stripeCheckoutId)||(rail==='intent'?value.amount:value.amount_total)!==order.customerTotalMinor||String(value.currency).toUpperCase()!==order.currency)return false;
 if(Object.entries(metadata).some(([k,v])=>actual[k]!==v))return false;
 if(rail==='intent')return value.application_fee_amount===30&&!value.transfer_data?.destination;
 const intent=value.payment_intent;
 return value.status==='open'&&typeof value.url==='string'&&(!intent||typeof intent==='string'||(intent.application_fee_amount===30&&!intent.transfer_data?.destination));
}
/** Every card entry point uses this same production guard, fresh merchant check, immutable account and durable rail. */
export async function checkoutMarketplaceOrder(db:PrismaClient,order:any,userId:string,rail:'intent'|'checkout',stripe:MarketplaceStripe,entryPoint?:'commerce_checkout'){
 if(order.userId!==userId)throw new MarketplacePaymentError('order_not_found',404);
 if(terminal.has(order.paymentStatus))throw new MarketplacePaymentError('order_not_payable');
 try{await assertProductionCheckoutAllowed({userId,orderId:order.id,merchantId:order.storeId??'',amountMinor:order.customerTotalMinor,currency:order.currency,entryPoint:entryPoint??(rail==='intent'?'marketplace_intent':'marketplace_checkout'),paymentStatus:order.paymentStatus},()=>stripe.accounts.retrieve());}
 catch(e){if(e instanceof ProductionCheckoutBlocked)throw new MarketplacePaymentError(e.code,e.status);throw new MarketplacePaymentError('payment_readiness_unavailable',503);}
 await ensurePaymentTables(db);
 const shop=await db.storefront.findUnique({where:{id:order.storeId}});
 if(!shop||shop.ownerId!==order.sellerId||!shop.paymentsEnabled)throw new MarketplacePaymentError('seller_payments_not_ready');
 const mapping=(await db.$queryRawUnsafe<any[]>('SELECT * FROM SellerPaymentAccount WHERE sellerUserId=? AND shopId=? LIMIT 1',order.sellerId,order.storeId))[0];
 const ready=await verifyMerchantCheckout(db,mapping,async id=>{
  const merchant=await retrieveMerchant(stripe,id);
  if(merchant.object!=='v2.core.account')throw new Error('direct_merchant_configuration_required');
  return merchant;
 });
 if(!ready)throw new MarketplacePaymentError('seller_payments_not_ready');
 let context:any;try{context=await bindOrderAccount(db,order.id,mapping.stripeAccountId);}catch{throw new MarketplacePaymentError('order_payment_requires_reconciliation');}
 const key=await reserveMarketplaceAttempt(db,order,rail,context.stripeAccountId),options={idempotencyKey:key,stripeAccount:context.stripeAccountId};
 const existing=rail==='intent'?order.paymentIntentId:order.stripeCheckoutId;
 let object:any;
 try{
  if(existing){
   object=rail==='intent'?await stripe.paymentIntents.retrieve(existing,{},options):await stripe.checkout.sessions.retrieve(existing,{expand:['payment_intent']},options);
   if(!matches(order,object,rail,context.stripeAccountId))throw new MarketplacePaymentError('payment_requires_reconciliation');

  }
  if(!existing){
  const metadata=paymentMetadata(order,context.stripeAccountId);
  object=rail==='intent'?await stripe.paymentIntents.create({amount:order.customerTotalMinor,currency:order.currency.toLowerCase(),automatic_payment_methods:{enabled:true},application_fee_amount:30,metadata},options):await stripe.checkout.sessions.create({mode:'payment',integration_identifier:'oneway_checkout_'+createHash('sha256').update(order.id).digest('hex').slice(0,8).split('').map(x=>String.fromCharCode(97+parseInt(x,16))).join(''),client_reference_id:order.id,metadata,payment_intent_data:{application_fee_amount:30,metadata},line_items:[{price_data:{currency:order.currency.toLowerCase(),product_data:{name:`OneWay order ${order.id.slice(0,8)}`},unit_amount:order.customerTotalMinor},quantity:1}],success_url:process.env.STRIPE_SUCCESS_URL??'https://oneway.is/success',cancel_url:process.env.STRIPE_CANCEL_URL??'https://oneway.is/cancel'},options);
  }
 }catch(e){if(e instanceof MarketplacePaymentError)throw e;throw new MarketplacePaymentError('payment_provider_unavailable',503);}
 if(typeof object?.id!=='string'||!object.id.startsWith(rail==='intent'?'pi_':'cs_'))throw new MarketplacePaymentError('payment_provider_response_invalid',503);
 if(!matches({...order,...(rail==='intent'?{paymentIntentId:object.id}:{stripeCheckoutId:object.id})},object,rail,context.stripeAccountId))throw new MarketplacePaymentError('payment_provider_response_invalid',503);
 const changed=existing?{count:1}:await db.order.updateMany({where:{id:order.id,paymentStatus:{notIn:[...terminal]}},data:rail==='intent'?{paymentIntentId:object.id,paymentStatus:'requires_payment_method',status:'requires_payment_method'}:{stripeCheckoutId:object.id,paymentStatus:'pending_payment',status:'pending_payment'}});
 if(changed.count!==1)throw new MarketplacePaymentError('payment_state_requires_reconciliation');
 await db.$executeRawUnsafe(`INSERT INTO ShopPayment(id,orderId,shopId,sellerId,buyerId,stripePaymentIntentId,stripeCheckoutSessionId,connectedAccountId,amountMinor,currency,status,metadataJson) VALUES (?,?,?,?,?,?,?,?,?,?,'PENDING',?) ON CONFLICT(id) DO NOTHING`,'direct:'+order.id,order.id,order.storeId,order.sellerId,order.userId,rail==='intent'?object.id:null,rail==='checkout'?object.id:null,context.stripeAccountId,order.customerTotalMinor,order.currency,JSON.stringify(paymentMetadata(order,context.stripeAccountId)));
 await db.$executeRawUnsafe(`INSERT OR IGNORE INTO PlatformFee(id,orderId,shopPaymentId,amountMinor,currency,status,metadataJson) VALUES (?,?,?,30,?,'PENDING',?)`,'direct-fee:'+order.id,order.id,'direct:'+order.id,order.currency,JSON.stringify({quotedFeeMinor:30,chargeModel:'direct'}));
 return{object,reused:Boolean(existing)};
}
