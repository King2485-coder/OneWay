// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import type {PrismaClient} from '@prisma/client';
import {createStripeClient} from '../stripe';
import {APPROVED_MARKETPLACE_FEE_MINOR} from './MarketplaceFeeQuote';
type Client=NonNullable<ReturnType<typeof createStripeClient>>;
export const merchantInclude=['configuration.merchant','defaults','requirements'];
export function directMerchantRequest(userId:string,shopId:string,country='US'){
 return {display_name:'OneWay merchant',dashboard:'full',identity:{country},configuration:{merchant:{capabilities:{card_payments:{requested:true}}}},defaults:{currency:'usd',responsibilities:{fees_collector:'stripe',losses_collector:'stripe'}},metadata:{oneWaySellerUserId:userId,oneWayShopId:shopId},include:merchantInclude};
}
export async function retrieveMerchant(stripe:Client,id:string){return stripe.v2.core.accounts.retrieve(id,{include:merchantInclude});}
export const stripeEnvironment=()=>((process.env.STRIPE_ENV??process.env.STRIPE_ENVIRONMENT??(process.env.NODE_ENV==='production'?'production':'sandbox')).trim().toLowerCase());
export const stripeLiveMode=()=>['production','live'].includes(stripeEnvironment());
export async function orderAccount(db:Pick<PrismaClient,'$queryRawUnsafe'>,orderId:string){return(await db.$queryRawUnsafe<any[]>('SELECT * FROM OrderStripeContext WHERE orderId=?',orderId))[0]??null;}
/** Never reinterpret a previously created platform/destination payment as direct. */
export async function bindOrderAccount(db:PrismaClient,orderId:string,accountId:string){
 return db.$transaction(async tx=>{
  const old=await orderAccount(tx,orderId),order=await tx.order.findUnique({where:{id:orderId}});
  if(!order)throw new Error('order_not_found');
  if(!old&&(order.paymentIntentId||order.stripeCheckoutId))throw new Error('legacy_payment_requires_reconciliation');
  if(order.oneWayPlatformFeeMinor!==APPROVED_MARKETPLACE_FEE_MINOR)throw new Error('order_fee_quote_mismatch');
  await tx.$executeRawUnsafe(`INSERT OR IGNORE INTO OrderStripeContext(orderId,stripeAccountId,chargeModel,environment,quotedFeeMinor) VALUES (?,?,'direct',?,?)`,orderId,accountId,stripeLiveMode()?'production':'test',APPROVED_MARKETPLACE_FEE_MINOR);
  const context=await orderAccount(tx,orderId);
  if(context?.stripeAccountId!==accountId||context.chargeModel!=='direct'||Number(context.quotedFeeMinor)!==APPROVED_MARKETPLACE_FEE_MINOR||context.environment!==(stripeLiveMode()?'production':'test'))throw new Error('order_payment_account_conflict');
  return context;
 });
}
export async function orderStripeOptions(db:Pick<PrismaClient,'$queryRawUnsafe'>,orderId:string){
 const context=await orderAccount(db,orderId);
 if(!context)return {};
 if(context.chargeModel==='direct'&&typeof context.stripeAccountId==='string'&&context.stripeAccountId.startsWith('acct_'))return {stripeAccount:context.stripeAccountId};
 if(context.chargeModel==='destination'||context.chargeModel==='platform')return {};
 throw new Error('order_payment_scope_invalid');
}
/** Returns true only for standalone Intent/informational Charge events owned by Checkout. */
export async function assertOrderEventScope(db:PrismaClient,event:Record<string,any>):Promise<boolean>{
 const type=String(event.type);
 if(!/^(payment_intent|checkout\.session|charge\.(succeeded|failed|refunded)|refund\.|charge\.refund|charge\.dispute)/.test(type))return false;
 const object=event.data?.object??{};let id=object.metadata?.orderId??object.client_reference_id;
 const reference=(value:any)=>typeof value==='string'?value:value?.id;
 const pi=reference(object.payment_intent)??(object.id?.startsWith('pi_')?object.id:null);
 if(!id&&pi)id=(await db.order.findFirst({where:{paymentIntentId:pi},select:{id:true}}))?.id;
 if(!id&&reference(object.charge))id=(await db.$queryRawUnsafe<any[]>('SELECT orderId FROM OrderStripeContext WHERE providerChargeId=? LIMIT 1',reference(object.charge)))[0]?.orderId;
 if(!id)return false;
 const context=await orderAccount(db,String(id));
 if(context?.chargeModel==='direct'){
  if(event.account!==context.stripeAccountId||Boolean(event.livemode)!==(context.environment==='production'))throw new Error('payment_connected_account_mismatch');
  const order=await db.order.findUnique({where:{id:String(id)}});if(!order)throw new Error('payment_order_missing');
  if(type.startsWith('payment_intent.')){
   // Checkout session events, not its standalone Intent notifications, own this order's fulfillment/state.
   if(order.stripeCheckoutId)return true;
   if(!order.paymentIntentId||object.id!==order.paymentIntentId)throw new Error('payment_provider_binding_mismatch');
  }else if(type.startsWith('checkout.session.')){
   if(!order.stripeCheckoutId||object.id!==order.stripeCheckoutId)throw new Error('payment_provider_binding_mismatch');
  }else if(type.startsWith('charge.dispute.')){
   if(!context.providerChargeId||reference(object.charge)!==context.providerChargeId)throw new Error('payment_provider_binding_mismatch');
  }else{
   if((type==='charge.succeeded'||type==='charge.failed')&&order.stripeCheckoutId&&!order.paymentIntentId)return true;
   if(!order.paymentIntentId||pi!==order.paymentIntentId)throw new Error('payment_provider_binding_mismatch');
   if(type.startsWith('charge.')&&!type.startsWith('charge.refund.')&&context.providerChargeId&&object.id!==context.providerChargeId)throw new Error('payment_provider_binding_mismatch');
  }
  if(object.currency&&String(object.currency).toUpperCase()!==order.currency)throw new Error('payment_currency_mismatch');
 }
 else if(event.account)throw new Error('legacy_platform_payment_account_mismatch');
 return false;
}
