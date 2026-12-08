// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import type {PrismaClient} from '@prisma/client';
import {CommerceService} from './Commerce';
import {allocateCommerceInventory} from './CommerceInventory';
import {commerceEvents} from './CommerceEvents';
import {orderAccount} from '../payments/StripeMerchant';
import {settleMarketplacePayment} from '../payments/MarketplaceSettlement';
import {calculateMarketplaceOrderLedger,type MarketplaceFeeConfiguration} from '../marketplaceFee';
import {LedgerBalanceService} from '../ledger/LedgerBalanceService';
/** Verified webhook only. Original destination orders retain their original scope; new direct orders use actual provider costs. */
export async function handleCommerceStripeEvent(db:PrismaClient,event:Record<string,any>,stripe?:any):Promise<boolean>{
 const type=String(event.type??''),session=event.data?.object??{},id=String(session.metadata?.orderId??session.client_reference_id??'');
 if(!id||!['checkout.session.completed','checkout.session.async_payment_succeeded','checkout.session.async_payment_failed','payment_intent.succeeded','payment_intent.processing','payment_intent.payment_failed','payment_intent.canceled'].includes(type))return false;
 let documents:any[];try{documents=await db.$queryRawUnsafe<any[]>("SELECT id FROM CommerceDocument WHERE id=? AND kind='state'",id);}catch{return false;}
 if(!documents.length)return false;
 const order=await db.order.findUnique({where:{id},include:{items:true}});if(!order)return false;
 const service=new CommerceService(db),state=await service.orderState(order);if(!state.quoteId)return false;
 // Checkout session is the immutable fulfillment authority, not a standalone Intent event.
 if(type.startsWith('payment_intent.'))return true;
 const context=await orderAccount(db,id);
 if(context?.chargeModel==='direct'?event.account!==context.stripeAccountId:Boolean(event.account))throw new Error('commerce_checkout_wrong_account');
 if(!order.stripeCheckoutId||order.stripeCheckoutId!==session.id)throw new Error('commerce_checkout_session_mismatch');
 if(type==='checkout.session.async_payment_failed'){
  await db.order.updateMany({where:{id,paymentStatus:{notIn:['paid','captured','refunded','partially_refunded','canceled','cancelled']}},data:{paymentStatus:'failed',status:'failed'}});return true;
 }
 if(session.payment_status!=='paid')return true;
 if(session.amount_total!==order.customerTotalMinor||String(session.currency).toUpperCase()!==order.currency.toUpperCase())throw new Error('commerce_checkout_amount_mismatch');
 if(order.refundedAmountMinor>0||['refunded','partially_refunded','canceled','cancelled'].includes(order.paymentStatus))return true;
 if(context?.chargeModel==='direct'){
  if(!stripe)throw new Error('commerce_provider_costs_unavailable');
  await settleMarketplacePayment(db,session,'checkout',stripe,Boolean(event.livemode));
 }else{
  let config:MarketplaceFeeConfiguration|undefined;try{config=JSON.parse(order.feeConfigSnapshotJson??'null')??undefined;}catch{throw new Error('commerce_fee_snapshot_invalid');}
  const {feeConfigSnapshot,...columns}=calculateMarketplaceOrderLedger({currency:order.currency,subtotalMinor:order.subtotalMinor,shippingAmountMinor:order.shippingAmountMinor,taxAmountMinor:order.taxAmountMinor,discountAmountMinor:order.discountAmountMinor,paymentProcessingFeeMinor:order.paymentProcessingFeeMinor,paymentStatus:'paid'},config);
  await db.order.update({where:{id},data:{...columns,status:'paid',paymentIntentId:typeof session.payment_intent==='string'?session.payment_intent:null,feeConfigSnapshotJson:JSON.stringify(feeConfigSnapshot)}});
  if(order.sellerId&&columns.sellerNetAmountMinor>0)await new LedgerBalanceService(db).postLedgerTransaction({accountId:`wallet:${order.sellerId}:seller`,amountCents:columns.sellerNetAmountMinor,type:'storefront_payment',direction:'credit',balanceBucket:'pending',currency:order.currency,externalId:`commerce-order:${id}:seller`,metadata:{orderId:id}});
 }
 const allocated=await allocateCommerceInventory(db,order),first=!(allocated.events??[]).some((e:any)=>e.status==='confirmed')&&!allocated.inventoryIssue;
 if(first)await service.event(order,allocated,'confirmed');
 for(const userId of new Set([order.userId,order.sellerId].filter(Boolean)))commerceEvents.emit('updated',{userId,orderId:id,review:Boolean(allocated.inventoryIssue)});
 if(state.scheduleId){try{const rule=await service.get(order.userId,'schedule',state.scheduleId);let next=new Date(rule.nextRun).getTime();if(rule.nextRun===state.scheduledFor)next+=rule.intervalDays*86400000;while(next<=Date.now())next+=rule.intervalDays*86400000;await service.write(order.userId,'schedule',{...rule,nextRun:new Date(next).toISOString()},rule.id,rule.merchantId);}catch{}}
 return true;
}
