// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import type {PrismaClient} from '@prisma/client';
import {LedgerBalanceService} from '../ledger/LedgerBalanceService';
import {stripeOrderFinancials,persistFinancialSnapshot} from './StripeOrderFinancials';
import {orderAccount} from './StripeMerchant';
import {ensureCommerceTables} from '../commerce/Commerce';
import {allocateCommerceInventory} from '../commerce/CommerceInventory';
export async function settleMarketplacePayment(db:PrismaClient,object:any,kind:'intent'|'checkout',stripe:any,livemode:boolean){
 const id=object.metadata?.orderId;
 if(typeof id!=='string')throw new Error('payment_order_missing');
 const initial=await db.order.findUnique({where:{id}});if(!initial)throw new Error('payment_order_missing');
 const pi=kind==='intent'?object.id:(typeof object.payment_intent==='string'?object.payment_intent:object.payment_intent?.id);
 if(typeof pi!=='string'||!pi.startsWith('pi_'))throw new Error('payment_intent_missing');
 const financial=await stripeOrderFinancials(db,{...initial,paymentIntentId:pi},stripe,livemode);
 await db.$transaction(async tx=>{
  const order=await tx.order.findUnique({where:{id}}),context=await orderAccount(tx,id);
  if(!order||context?.chargeModel!=='direct')throw new Error('payment_scope_changed');
  const expected=kind==='intent'?order.paymentIntentId:order.stripeCheckoutId;
  const records=await tx.$queryRawUnsafe<any[]>(`SELECT * FROM ShopPayment WHERE orderId=? AND ${kind==='intent'?'stripePaymentIntentId':'stripeCheckoutSessionId'}=? LIMIT 1`,id,object.id);
  const payment=records[0],m=object.metadata??{};
  if(!expected||object.id!==expected||!payment||payment.connectedAccountId!==context.stripeAccountId||m.orderId!==id||m.buyerId!==order.userId||m.sellerId!==order.sellerId||m.connectedAccountId!==context.stripeAccountId||m.oneWayPlatformFeeMinor!=='30'||m.chargeModel!=='direct')throw new Error('payment_provider_binding_mismatch');
  const amount=kind==='intent'?object.amount_received:object.amount_total;
  if(!Number.isSafeInteger(amount)||amount!==order.customerTotalMinor||String(object.currency).toUpperCase()!==order.currency||
    (kind==='checkout'?object.payment_status!=='paid':object.status!=='succeeded')||(order.paymentIntentId&&order.paymentIntentId!==pi))throw new Error('payment_amount_or_state_mismatch');
  if(['refunded','partially_refunded','canceled','cancelled'].includes(order.paymentStatus)||financial.refunded)throw new Error('payment_requires_reconciliation');
  await persistFinancialSnapshot(tx,order,financial);
  const net=Math.max(0,order.customerTotalMinor-order.taxAmountMinor-financial.processingFee-financial.applicationFee);
  const changed=await tx.order.updateMany({where:{id,paymentStatus:{notIn:['paid','captured','refunded','partially_refunded','canceled','cancelled']}},data:{status:'paid',paymentStatus:'paid',payoutStatus:'pending',paymentIntentId:pi,paymentProcessingFeeMinor:financial.processingFee,oneWayPlatformFeeMinor:financial.applicationFee,sellerNetAmountMinor:net,payoutAmountMinor:net}});
  if(changed.count&&net>0)await tx.$executeRawUnsafe(`INSERT INTO MarketplaceSettlementCredit(orderId,sellerId,amountMinor,currency,providerPaymentId) VALUES (?,?,?,?,?)`,id,order.sellerId!,net,order.currency,pi);
  await tx.$executeRawUnsafe(`UPDATE ShopPayment SET status='SUCCEEDED',stripePaymentIntentId=?,stripeChargeId=?,updatedAt=CURRENT_TIMESTAMP WHERE id=?`,pi,financial.chargeId,payment.id);
  await tx.$executeRawUnsafe(`UPDATE PlatformFee SET amountMinor=?,stripeApplicationFeeId=?,status=CASE WHEN status='EARNED' THEN status ELSE 'PENDING' END,updatedAt=CURRENT_TIMESTAMP WHERE orderId=?`,financial.applicationFee,financial.applicationFeeId,id);
 });
 await drainMarketplaceCredit(db,id);
 await ensureCommerceTables(db);const fresh=await db.order.findUniqueOrThrow({where:{id},include:{items:true}});await allocateCommerceInventory(db,fresh);
}
export async function drainMarketplaceCredit(db:PrismaClient,id:string){
 const credit=(await db.$queryRawUnsafe<any[]>("SELECT * FROM MarketplaceSettlementCredit WHERE orderId=? AND status='PENDING'",id))[0];if(!credit)return;
 if(Number(credit.amountMinor)===0){await db.$executeRawUnsafe("UPDATE MarketplaceSettlementCredit SET status='CANCELED' WHERE orderId=? AND status='PENDING' AND amountMinor=0",id);return;}
 await new LedgerBalanceService(db).postLedgerTransaction({accountId:`wallet:${credit.sellerId}:seller`,amountCents:Number(credit.amountMinor),type:'storefront_payment',direction:'credit',balanceBucket:'pending',currency:credit.currency,externalId:`stripe:marketplace:${id}:seller`,metadata:{orderId:id,stripePaymentIntentId:credit.providerPaymentId}},async tx=>{
  // Obtain the writer lock before checking owner/order, so Burn cannot delete the owner between check and account creation.
  const claimed=await tx.$executeRawUnsafe("UPDATE MarketplaceSettlementCredit SET status=status WHERE orderId=? AND status='PENDING' AND sellerId=? AND amountMinor=?",id,credit.sellerId,credit.amountMinor);
  const rows=await tx.$queryRawUnsafe<any[]>(`SELECT o.sellerId,o.paymentStatus,o.paymentIntentId,u.accountStatus,u.loginDisabledAt FROM "Order" o LEFT JOIN "User" u ON u.id=o.sellerId WHERE o.id=?`,id),current=rows[0];
  if(Number(claimed)!==1||current?.sellerId!==credit.sellerId||!['paid','captured','partially_refunded'].includes(current?.paymentStatus)||current?.paymentIntentId!==credit.providerPaymentId||current?.accountStatus!=='active'||current?.loginDisabledAt!==null)throw new Error('seller_credit_owner_unavailable');
 });
 await db.$executeRawUnsafe("UPDATE MarketplaceSettlementCredit SET status='POSTED',postedAt=CURRENT_TIMESTAMP WHERE orderId=? AND status='PENDING'",id);
}
