// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import type {PrismaClient} from '@prisma/client';
import {stripeOrderFinancials} from './StripeOrderFinancials';
import {orderAccount} from './StripeMerchant';
/** Executes only previously persisted full-refund policy work. API responses never book a fee return. */
export async function runMarketplaceApplicationFeeRefund(db:PrismaClient,orderId:string,stripe:any):Promise<void>{
 const work=(await db.$queryRawUnsafe<any[]>('SELECT * FROM MarketplaceApplicationFeeRefund WHERE orderId=?',orderId))[0];
 if(!work||work.status==='CONFIRMED'||work.status==='RECONCILIATION_REQUIRED')return;
 const order=await db.order.findUniqueOrThrow({where:{id:orderId}}),context=await orderAccount(db,orderId);
 const facts=await stripeOrderFinancials(db,order,stripe,work.environment==='production');
 if(context?.stripeAccountId!==work.stripeAccountId||context.environment!==work.environment||facts.chargeId!==work.stripeChargeId||facts.applicationFeeId!==work.stripeFeeId||facts.refunded!==order.customerTotalMinor)throw new Error('application_fee_refund_scope_mismatch');
 if(facts.applicationFee===0||work.providerRefundId)return; // A fresh webhook/reconciliation imports the actual return.
 const at=work.createdAt instanceof Date?work.createdAt.getTime():Date.parse(String(work.createdAt).includes('T')?String(work.createdAt):String(work.createdAt).replace(' ','T')+'Z');
 if(!Number.isFinite(at)||Date.now()-at>20*3600000||facts.applicationFee!==Number(work.amountMinor)||work.attemptCount>=20){await db.$executeRawUnsafe("UPDATE MarketplaceApplicationFeeRefund SET status='RECONCILIATION_REQUIRED' WHERE orderId=? AND status!='CONFIRMED'",orderId);return;}
 const claimed=await db.$executeRawUnsafe("UPDATE MarketplaceApplicationFeeRefund SET status='SUBMITTING',attemptCount=attemptCount+1,lastAttemptAt=CURRENT_TIMESTAMP WHERE orderId=? AND providerRefundId IS NULL AND status IN ('RESERVED','UNKNOWN')",orderId);
 if(Number(claimed)!==1)return;
 try{
  // Application fees belong to the platform; never send the connected-account header here.
  const result=await stripe.applicationFees.createRefund(work.stripeFeeId,{amount:Number(work.amountMinor),metadata:{orderId,oneWayFeeRefundPolicy:'FULL_BEFORE_FULFILLMENT_REVERSE_PARTIAL_RETAIN'}},{idempotencyKey:work.providerKey});
  if(typeof result.id!=='string'||!result.id.startsWith('fr_')||result.amount!==Number(work.amountMinor)||String(result.currency).toUpperCase()!==order.currency||(typeof result.fee==='string'?result.fee:result.fee?.id)!==work.stripeFeeId)throw new Error('application_fee_refund_response_invalid');
  await db.$executeRawUnsafe("UPDATE MarketplaceApplicationFeeRefund SET providerRefundId=?,status='SUBMITTED' WHERE orderId=? AND status!='CONFIRMED'",result.id,orderId);
 }catch{
  await db.$executeRawUnsafe("UPDATE MarketplaceApplicationFeeRefund SET status='UNKNOWN' WHERE orderId=? AND providerRefundId IS NULL AND status!='CONFIRMED'",orderId);
  // The approved work and provider key survive loss of the response. Fresh facts, not an optimistic receipt, settle it.
 }
}
