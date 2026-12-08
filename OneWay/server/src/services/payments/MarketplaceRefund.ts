// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import type {PrismaClient} from '@prisma/client';
import {randomUUID,createHash} from 'node:crypto';
import {orderAccount,orderStripeOptions} from './StripeMerchant';
import {MarketplacePaymentError,type MarketplaceStripe} from './MarketplaceCheckout';
import {CommerceService,CommerceError,ensureCommerceTables} from '../commerce/Commerce';
/** Keep fulfillment independent of the financial display status before a partial refund overwrites it. */
async function reviewedFulfillmentState(db:PrismaClient,order:any){
 const service=new CommerceService(db);
 try{return await service.get(order.userId,'state',order.id);}catch(error){
  if(!(error instanceof CommerceError)||error.status!==404)throw error;
  if(order.refundedAmountMinor>0&&['partially_refunded','refunded'].includes(order.status))throw new MarketplacePaymentError('refund_fulfillment_requires_reconciliation');
  const state=await service.orderState(order),known=['confirmed','preparing','ready','awaiting_pickup','picked_up','in_transit','arriving','delivered','completed','fulfilled'];
  return service.write(order.userId,'state',{...state,status:known.includes(order.status)?order.status:state.status},order.id,order.storeId,order.id);
 }
}
/** Existing full-before-fulfillment policy; actual encrypted fulfillment state wins over refund display status. */
async function fullRefundFeeEligible(db:PrismaClient,order:any,reason?:string){
 if(reason==='fraudulent'||reason==='duplicate')return true;
 if(['completed','delivered','fulfilled','picked_up'].includes(order.status))return false;
 const state=await reviewedFulfillmentState(db,order),status=state.status;
 if(status==='completed'||status==='delivered'||(state.preferences?.fulfillmentType==='PICKUP'&&status==='picked_up'))return false;
 return ['paid','captured','confirmed','awaiting_payment','preparing','ready','awaiting_pickup','picked_up','in_transit','arriving'].includes(status);
}
/** A durable pending request reserves capacity. Provider requests never themselves book a completed refund. */
export async function requestMarketplaceRefund(db:PrismaClient,userId:string,input:{orderId:string;amountMinor?:number;reason?:string;idempotencyKey?:string},stripe:MarketplaceStripe){
 const order=await db.order.findUnique({where:{id:input.orderId}});
 if(!order)throw new MarketplacePaymentError('order_not_found',404);
 if(order.sellerId!==userId)throw new MarketplacePaymentError('seller_refund_permission_required',403);
 if(!['paid','captured','partially_refunded','refunded'].includes(order.paymentStatus)||!order.paymentIntentId)throw new MarketplacePaymentError('payment_not_captured');
 const key=input.idempotencyKey??`refund:${order.id}:${input.amountMinor??'remaining'}`;
 await ensureCommerceTables(db);
 const attempt=await db.$transaction(async tx=>{
  // Serialize refund capacity and eligibility with fulfillment writes before reading either.
  await tx.$executeRawUnsafe('UPDATE "Order" SET status=status WHERE id=?',order.id);
  const current=await tx.order.findUniqueOrThrow({where:{id:order.id}});
  const prior=(await tx.$queryRawUnsafe<any[]>('SELECT * FROM MarketplaceRefundAttempt WHERE orderId=? AND requestKey=?',order.id,key))[0];
  if(prior){if(input.amountMinor!==undefined&&input.amountMinor!==Number(prior.amountMinor)||String(prior.reason??'')!==String(input.reason??''))throw new MarketplacePaymentError('refund_idempotency_conflict');return prior;}
  const outstanding=(await tx.$queryRawUnsafe<any[]>("SELECT COALESCE(SUM(amountMinor),0) amount FROM MarketplaceRefundAttempt WHERE orderId=? AND status IN ('RESERVED','UNKNOWN','PENDING','REQUIRES_ACTION')",order.id))[0];
  const succeeded=(await tx.$queryRawUnsafe<any[]>("SELECT COALESCE(SUM(amountMinor),0) amount FROM Refund WHERE orderId=? AND status='SUCCEEDED'",order.id))[0];
  if(Number(outstanding?.amount??0)>0)throw new MarketplacePaymentError('refund_in_progress');
  if(Number(succeeded?.amount??0)!==current.refundedAmountMinor)throw new MarketplacePaymentError('refund_requires_reconciliation');
  const remaining=current.customerTotalMinor-Math.max(current.refundedAmountMinor,Number(succeeded?.amount??0))-Number(outstanding?.amount??0),amount=input.amountMinor??remaining;
  if(!Number.isSafeInteger(amount)||amount<=0||amount>remaining)throw new MarketplacePaymentError('invalid_refund_amount');
  const closing=current.refundedAmountMinor+amount===current.customerTotalMinor;
  if(!(closing&&['fraudulent','duplicate'].includes(input.reason??'')))await reviewedFulfillmentState(tx as PrismaClient,current);
  const providerKey='oneway:refund:'+order.id+':'+createHash('sha256').update(key).digest('hex');
  const fullEligible=closing&&await fullRefundFeeEligible(tx as PrismaClient,current,input.reason);
  await tx.$executeRawUnsafe('INSERT INTO MarketplaceRefundAttempt(orderId,requestKey,amountMinor,reason,providerKey,fullFeeRefundEligible,confirmedRefundedBeforeMinor,attemptId) VALUES (?,?,?,?,?,?,?,?)',order.id,key,amount,input.reason??null,providerKey,fullEligible,current.refundedAmountMinor,randomUUID());
  return(await tx.$queryRawUnsafe<any[]>('SELECT * FROM MarketplaceRefundAttempt WHERE orderId=? AND requestKey=?',order.id,key))[0];
 });
 if(attempt.stripeRefundId)return{refundId:attempt.stripeRefundId,status:String(attempt.status).toLowerCase(),amountMinor:Number(attempt.amountMinor),idempotentReplay:true};
 const created=Date.parse(String(attempt.createdAt).includes('T')?String(attempt.createdAt):String(attempt.createdAt).replace(' ','T')+'Z');
 if(!Number.isFinite(created)||Date.now()-created>20*3600000)throw new MarketplacePaymentError('refund_requires_reconciliation');
 const scope=await orderStripeOptions(db,order.id),context=await orderAccount(db,order.id);
 try{
  const intent=await stripe.paymentIntents.retrieve(order.paymentIntentId,{},scope);
  if(intent.id!==order.paymentIntentId||intent.status!=='succeeded'||intent.amount_received!==order.customerTotalMinor||String(intent.currency).toUpperCase()!==order.currency||(context?.chargeModel==='direct'&&intent.transfer_data?.destination))throw new MarketplacePaymentError('refund_capture_not_verified');
  const refund=await stripe.refunds.create({payment_intent:order.paymentIntentId,amount:Number(attempt.amountMinor),reason:input.reason,
   ...(intent.transfer_data?.destination?{reverse_transfer:true}:{}),...(context?.chargeModel!=='direct'&&attempt.fullFeeRefundEligible&&intent.application_fee_amount?{refund_application_fee:true}:{}),
   metadata:{orderId:order.id,buyerId:order.userId,sellerId:order.sellerId??'',requestKey:key,oneWayRefundAttemptId:attempt.attemptId??''}}, {...scope,idempotencyKey:attempt.providerKey});
  const status=String(refund.status??'pending').toUpperCase();
  if(typeof refund.id!=='string'||!refund.id.startsWith('re_')||!['PENDING','REQUIRES_ACTION','SUCCEEDED','FAILED','CANCELED'].includes(status)||refund.amount!==Number(attempt.amountMinor))throw new Error('refund_provider_response_invalid');
  await db.$transaction(async tx=>{
   await tx.$executeRawUnsafe(`INSERT INTO Refund(id,orderId,stripeRefundId,stripePaymentIntentId,amountMinor,currency,status,reason,metadataJson) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(stripeRefundId) DO NOTHING`,randomUUID(),order.id,refund.id,order.paymentIntentId,Number(attempt.amountMinor),order.currency,status,input.reason??null,JSON.stringify({requestKey:key,chargeModel:context?.chargeModel??'legacy'}));
   const saved=(await tx.$queryRawUnsafe<any[]>('SELECT status FROM Refund WHERE stripeRefundId=?',refund.id))[0];
   await tx.$executeRawUnsafe('UPDATE MarketplaceRefundAttempt SET stripeRefundId=?,status=? WHERE orderId=? AND requestKey=?',refund.id,saved.status,order.id,key);
  });
  const saved=(await db.$queryRawUnsafe<any[]>('SELECT status FROM Refund WHERE stripeRefundId=?',refund.id))[0];
  return{refundId:refund.id,status:String(saved.status).toLowerCase(),amountMinor:Number(attempt.amountMinor),idempotentReplay:false};
 }catch(e){
  await db.$executeRawUnsafe("UPDATE MarketplaceRefundAttempt SET status='UNKNOWN' WHERE orderId=? AND requestKey=? AND stripeRefundId IS NULL",order.id,key);
  if(e instanceof MarketplacePaymentError)throw e;
  throw new MarketplacePaymentError('payment_provider_unavailable',503);
 }
}
