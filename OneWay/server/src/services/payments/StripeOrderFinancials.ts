// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import type {PrismaClient} from '@prisma/client';
import {orderAccount,orderStripeOptions} from './StripeMerchant';
const ref=(v:any)=>typeof v==='string'?v:v?.id;
const integer=(v:any)=>Number.isSafeInteger(v)&&v>=0;
/** Import actual merchant charge costs. Absent/unexpanded facts are retryable, never an invented zero fee. */
export async function stripeOrderFinancials(db:Pick<PrismaClient,'$queryRawUnsafe'>,order:any,stripe:any,livemode:boolean){
 const context=await orderAccount(db,order.id);
 if(context?.chargeModel!=='direct'||Boolean(livemode)!==(context.environment==='production')||Number(context.quotedFeeMinor)!==30)throw new Error('commerce_payment_scope_invalid');
 const intent=await stripe.paymentIntents.retrieve(order.paymentIntentId,{expand:['latest_charge.balance_transaction','latest_charge.application_fee']},await orderStripeOptions(db,order.id));
 if(intent.id!==order.paymentIntentId||intent.status!=='succeeded'||intent.livemode!==livemode||intent.amount_received!==order.customerTotalMinor||intent.currency?.toUpperCase()!==order.currency.toUpperCase())throw new Error('commerce_capture_not_verified');
 const charge=intent.latest_charge;
 if(!charge||typeof charge!=='object'||typeof charge.id!=='string'||!charge.id.startsWith('ch_')||ref(charge.payment_intent)!==order.paymentIntentId||charge.livemode!==livemode||charge.currency?.toUpperCase()!==order.currency.toUpperCase()||charge.amount!==order.customerTotalMinor||charge.paid!==true||charge.captured!==true)throw new Error('commerce_charge_not_verified');
 const transaction=charge.balance_transaction;
 if(!transaction||typeof transaction!=='object'||!Array.isArray(transaction.fee_details))throw new Error('commerce_processor_fee_pending');
 if(typeof transaction.id!=='string'||!transaction.id.startsWith('txn_')||ref(transaction.source)!==charge.id||transaction.currency?.toUpperCase()!==order.currency.toUpperCase()||transaction.amount!==order.customerTotalMinor||!integer(transaction.fee)||transaction.net!==transaction.amount-transaction.fee)throw new Error('commerce_processor_transaction_mismatch');
 let processingFee=0,quotedFee=0;
 for(const detail of transaction.fee_details){
  if(!integer(detail.amount)||(detail.currency&&detail.currency.toUpperCase()!==order.currency.toUpperCase()))throw new Error('commerce_provider_amount_invalid');
  if(detail.type==='application_fee')quotedFee+=detail.amount;else processingFee+=detail.amount;
 }
 if(!integer(processingFee)||quotedFee!==Number(context.quotedFeeMinor)||processingFee+quotedFee!==transaction.fee)throw new Error('commerce_processor_fee_mismatch');
 let fee=charge.application_fee;
 if(typeof fee==='string')fee=await stripe.applicationFees.retrieve(fee);
 if(!fee||typeof fee!=='object')throw new Error('commerce_application_fee_pending');
 if(typeof fee.id!=='string'||!fee.id.startsWith('fee_')||ref(fee.account)!==context.stripeAccountId||ref(fee.charge)!==charge.id||fee.livemode!==livemode||fee.currency?.toUpperCase()!==order.currency.toUpperCase()||fee.amount!==Number(context.quotedFeeMinor)||!integer(fee.amount_refunded)||fee.amount_refunded>fee.amount)throw new Error('commerce_application_fee_mismatch');
 const refunded=charge.amount_refunded;
 if(!integer(refunded)||refunded>order.customerTotalMinor)throw new Error('commerce_provider_amount_invalid');
 return {processingFee,applicationFee:fee.amount-fee.amount_refunded,applicationFeeRefunded:fee.amount_refunded,refunded,chargeId:charge.id,balanceTransactionId:transaction.id,applicationFeeId:fee.id};
}
/** Apply a monotonic provider watermark inside the same transaction as financial state. Stale races must retry. */
export async function persistFinancialSnapshot(tx:Pick<PrismaClient,'$queryRawUnsafe'|'$executeRawUnsafe'>,order:any,financial:Awaited<ReturnType<typeof stripeOrderFinancials>>){
 const current=await orderAccount(tx,order.id);
 if(!current||current.chargeModel!=='direct'||financial.refunded<Math.max(Number(current.refundedMinor),order.refundedAmountMinor)||financial.applicationFeeRefunded<Number(current.applicationFeeRefundedMinor)||
   (current.providerChargeId&&current.providerChargeId!==financial.chargeId)||(current.balanceTransactionId&&current.balanceTransactionId!==financial.balanceTransactionId)||
   (current.processingFeeMinor!==null&&current.processingFeeMinor!==undefined&&Number(current.processingFeeMinor)!==financial.processingFee))throw new Error('commerce_financial_snapshot_stale');
 await tx.$executeRawUnsafe(`UPDATE OrderStripeContext SET providerChargeId=?,balanceTransactionId=?,processingFeeMinor=?,refundedMinor=?,applicationFeeRefundedMinor=? WHERE orderId=?`,financial.chargeId,financial.balanceTransactionId,financial.processingFee,financial.refunded,financial.applicationFeeRefunded,order.id);
}
