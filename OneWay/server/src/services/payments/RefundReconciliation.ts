import {drainMarketplaceCredit} from './MarketplaceSettlement';
// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import {commerceEvents} from '../commerce/CommerceEvents';
import {stripeOrderFinancials,persistFinancialSnapshot} from "./StripeOrderFinancials";
import {orderAccount} from "./StripeMerchant";
import {runMarketplaceApplicationFeeRefund} from './MarketplaceApplicationFeeRefund';
import type { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';

/** Only verified provider events call this. Pending/failed requests never move money. */
export async function reconcileStripeRefund(db: PrismaClient, object: Record<string, any>, type: string, stripe?:any) {
  const pi = typeof object.payment_intent === 'string' ? object.payment_intent : object.payment_intent?.id;
  const order = await db.order.findFirst({ where: object.metadata?.orderId ? { id: String(object.metadata.orderId) } : pi ? { paymentIntentId: pi } : { id: '__no_order__' } });
  if (!order) return;
  if (!pi || !order.paymentIntentId || pi !== order.paymentIntentId) throw new Error('refund_payment_intent_mismatch');
  if (object.currency && String(object.currency).toUpperCase() !== order.currency.toUpperCase()) throw new Error('refund_currency_mismatch');
  const context=await orderAccount(db,order.id);
  if(context?.chargeModel==='direct'&&!stripe)throw new Error('commerce_provider_costs_unavailable');
  const financial=stripe&&context?.chargeModel==='direct'?await stripeOrderFinancials(db,order,stripe,context.environment==='production'):null;
  let noticeChanged=false;
  await db.$transaction(async tx => {
    const payment = (await tx.$queryRawUnsafe<any[]>('SELECT id FROM ShopPayment WHERE orderId=? LIMIT 1', order.id))[0];
    const charge = type === 'charge.refunded';
    const refunds = charge ? object.refunds?.data ?? [] : [object];
    for (const refund of refunds) {
      if (!String(refund.id ?? '').startsWith('re_')) throw new Error('invalid_refund_reference');
      const existing = await tx.$queryRawUnsafe<any[]>('SELECT orderId,amountMinor,currency,status FROM Refund WHERE stripeRefundId=?',refund.id);
      if (existing[0] && (existing[0].orderId !== order.id || Number(existing[0].amountMinor) !== Number(refund.amount) || String(existing[0].currency).toUpperCase() !== order.currency.toUpperCase())) throw new Error('refund_reference_mismatch');
      const amount = Number(refund.amount);
      if (!Number.isSafeInteger(amount) || amount <= 0 || amount > order.customerTotalMinor) throw new Error('invalid_provider_refund_amount');
      const status = type === 'refund.failed' ? 'FAILED' : String(refund.status ?? 'pending').toUpperCase();
      if (!['PENDING','REQUIRES_ACTION','SUCCEEDED','FAILED','CANCELED'].includes(status)) throw new Error('invalid_provider_refund_status');
      await tx.$executeRawUnsafe(`INSERT INTO Refund (id,orderId,shopPaymentId,stripeRefundId,stripePaymentIntentId,amountMinor,currency,status,reason,metadataJson) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(stripeRefundId) DO UPDATE SET status=CASE WHEN Refund.status IN ('SUCCEEDED','FAILED','CANCELED') THEN Refund.status ELSE excluded.status END,updatedAt=CURRENT_TIMESTAMP`, randomUUID(), order.id, payment?.id ?? null, refund.id, pi ?? order.paymentIntentId, amount, order.currency, status, refund.reason ?? null, JSON.stringify({environment:process.env.STRIPE_ENV === 'production' ? 'production' : 'test'}));
      const saved=await tx.$queryRawUnsafe<any[]>('SELECT status FROM Refund WHERE stripeRefundId=?',refund.id);if(existing[0]?.status!==saved[0]?.status)noticeChanged=true;
      // A signed provider callback can beat the create-refund response. Bind only the exact saved request lineage.
      if(typeof refund.metadata?.oneWayRefundAttemptId==='string')await tx.$executeRawUnsafe(`UPDATE MarketplaceRefundAttempt SET stripeRefundId=?,status=? WHERE orderId=? AND attemptId=? AND amountMinor=? AND (stripeRefundId IS NULL OR stripeRefundId=?)`,refund.id,saved[0].status,order.id,refund.metadata.oneWayRefundAttemptId,amount,refund.id);
    }
    await tx.$executeRawUnsafe(`UPDATE MarketplaceRefundAttempt SET status=(SELECT status FROM Refund WHERE stripeRefundId=MarketplaceRefundAttempt.stripeRefundId) WHERE orderId=? AND stripeRefundId IN (SELECT stripeRefundId FROM Refund WHERE orderId=?)`,order.id,order.id);
    const sums = await tx.$queryRawUnsafe<any[]>(`SELECT COALESCE(SUM(amountMinor),0) amount FROM Refund WHERE orderId=? AND status='SUCCEEDED'`,order.id);
    const latest = await tx.order.findUniqueOrThrow({where:{id:order.id}});
    const snapshot = charge ? Number(object.amount_refunded) : 0;
    if (!Number.isSafeInteger(snapshot) || snapshot < 0 || snapshot > latest.customerTotalMinor) throw new Error('invalid_provider_refund_total');
    const total = Math.max(latest.refundedAmountMinor,Number(sums[0].amount),snapshot,financial?.refunded??0);
    if (total > latest.customerTotalMinor) throw new Error('provider_refunds_exceed_capture');
    // The refund API can persist SUCCEEDED before the webhook arrives.
    // The first committed financial transition must still notify both parties.
    if (total !== latest.refundedAmountMinor) noticeChanged = true;
    if (total === 0 && !financial?.applicationFeeRefunded) return;
    if(financial){if(financial.refunded<total)throw new Error('commerce_financial_snapshot_stale');await persistFinancialSnapshot(tx,latest,financial);}
    const full = total === latest.customerTotalMinor;
    const sellerNet=Math.max(0,latest.customerTotalMinor-latest.taxAmountMinor-total-(financial?.processingFee??latest.paymentProcessingFeeMinor)-(financial?.applicationFee??latest.oneWayPlatformFeeMinor));
    await tx.order.update({where:{id:order.id},data:{refundedAmountMinor:total,payoutAmountMinor:full?0:sellerNet,payoutStatus:full?'not_eligible':latest.payoutStatus,...(financial?{paymentProcessingFeeMinor:financial.processingFee,oneWayPlatformFeeMinor:financial.applicationFee,sellerNetAmountMinor:sellerNet}:{}),...(total>0?{paymentStatus:full?'refunded':'partially_refunded',status:full?'refunded':'partially_refunded'}:{})}});
    if(total>0)await tx.$executeRawUnsafe(`UPDATE ShopPayment SET status=?,updatedAt=CURRENT_TIMESTAMP WHERE orderId=?`,full?'REFUNDED':'PARTIALLY_REFUNDED',order.id);
    if(financial)await tx.$executeRawUnsafe(`UPDATE PlatformFee SET amountMinor=?,status=CASE WHEN ?=0 THEN 'REFUNDED' WHEN status='EARNED' THEN status ELSE 'PENDING' END,updatedAt=CURRENT_TIMESTAMP WHERE orderId=?`,financial.applicationFee,financial.applicationFee,order.id);
    if(full&&financial){
      if(financial.applicationFee===0)await tx.$executeRawUnsafe("UPDATE MarketplaceApplicationFeeRefund SET status='CONFIRMED' WHERE orderId=?",order.id);
      else{
        const grant=(await tx.$queryRawUnsafe<any[]>(`SELECT a.* FROM MarketplaceRefundAttempt a JOIN Refund r ON r.stripeRefundId=a.stripeRefundId AND r.orderId=a.orderId WHERE a.orderId=? AND a.fullFeeRefundEligible=1 AND a.confirmedRefundedBeforeMinor+a.amountMinor=? AND r.status='SUCCEEDED' LIMIT 1`,order.id,latest.customerTotalMinor))[0];
        if(grant)await tx.$executeRawUnsafe(`INSERT OR IGNORE INTO MarketplaceApplicationFeeRefund(orderId,stripeAccountId,stripeChargeId,stripeFeeId,environment,amountMinor,providerKey) VALUES (?,?,?,?,?,?,?)`,order.id,context.stripeAccountId,financial.chargeId,financial.applicationFeeId,context.environment,financial.applicationFee,'oneway:full-order-fee-refund:'+order.id+':1');
      }
    }
    // Reverse only the seller credit actually posted for this order, proportionately.
    // Entries and cumulative refund state share a database transaction, including retries.
    const tables = await tx.$queryRawUnsafe<any[]>(`SELECT name FROM sqlite_master WHERE type='table' AND name='ledger_transactions'`);
    // Burn may have reassigned retained financial records while Stripe was read.
    // Never post or reverse a credit using an owner captured before this transaction.
    if(!latest.sellerId||latest.sellerId!==order.sellerId)return;
    const originals=tables.length?await tx.$queryRawUnsafe<any[]>(`SELECT * FROM ledger_transactions WHERE account_id=? AND type='storefront_payment' AND json_extract(metadata_json,'$.orderId')=?`, `wallet:${order.sellerId}:seller`,order.id):[];
    if(!originals.length){await tx.$executeRawUnsafe("UPDATE MarketplaceSettlementCredit SET amountMinor=?,status=CASE WHEN ?=0 THEN 'CANCELED' ELSE status END WHERE orderId=? AND status='PENDING'",sellerNet,sellerNet,order.id);return;}

    for (const original of originals) {
      const entries = await tx.$queryRawUnsafe<any[]>(`SELECT * FROM ledger_entries WHERE transaction_id=?`, original.id);
      const sellerEntry = entries.find(e=>e.account_id===original.account_id && e.direction==='credit');
      const counterEntry = entries.find(e=>e.account_id!==original.account_id && e.direction==='debit');
      if (!sellerEntry || !counterEntry) throw new Error('refund_original_ledger_incomplete');
      const reversed = await tx.$queryRawUnsafe<any[]>(`SELECT COALESCE(SUM(CASE WHEN e.direction='debit' THEN e.amount_cents ELSE -e.amount_cents END),0) amount FROM ledger_transactions t JOIN ledger_entries e ON e.transaction_id=t.id AND e.account_id=t.account_id WHERE t.reverse_of_transaction_id=? AND t.type='reversal'`, original.id);
      const target = financial ? Math.min(Number(original.amount_cents),Math.max(0,Number(original.amount_cents)-Math.max(0,latest.customerTotalMinor-latest.taxAmountMinor-total-financial.processingFee-financial.applicationFee))) : Math.floor(Number(original.amount_cents)*total/latest.customerTotalMinor);
      const delta = target-Number(reversed[0].amount);
      if (delta === 0) continue;
      const amount=Math.abs(delta);
      const id = randomUUID();
      await tx.$executeRawUnsafe(`INSERT INTO ledger_transactions (id,account_id,type,status,amount_cents,currency,external_id,reverse_of_transaction_id,metadata_json,posted_at) VALUES (?,?,'reversal','posted',?,?,?,?,?,CURRENT_TIMESTAMP)`, id,original.account_id,amount,order.currency,`order-refund:${order.id}:${original.id}:${total}:${financial?.applicationFeeRefunded??0}`,original.id,JSON.stringify({orderId:order.id,refundedAmountMinor:total,environment:process.env.STRIPE_ENV==='production'?'production':'test'}));
      for (const [entry,direction,sign] of [[sellerEntry,delta>0?'debit':'credit',delta>0?-1:1],[counterEntry,delta>0?'credit':'debit',delta>0?1:-1]] as const) {
        await tx.$executeRawUnsafe(`INSERT INTO ledger_entries (id,transaction_id,account_id,direction,amount_cents,balance_bucket,status) VALUES (?,?,?,?,?,?,'posted')`,randomUUID(),id,entry.account_id,direction,amount,entry.balance_bucket);
        await tx.$executeRawUnsafe(`UPDATE accounts SET balance=balance+?,available_balance=available_balance+?,pending_balance=pending_balance+?,updated_at=CURRENT_TIMESTAMP WHERE id=?`,sign*amount,entry.balance_bucket==='available'?sign*amount:0,entry.balance_bucket==='pending'?sign*amount:0,entry.account_id);
      }
    }
  });
  await drainMarketplaceCredit(db,order.id);
  if(stripe&&context?.chargeModel==='direct')await runMarketplaceApplicationFeeRefund(db,order.id,stripe);
  if(noticeChanged)for(const userId of new Set([order.userId,order.sellerId].filter(Boolean)))commerceEvents.emit('updated',{userId,orderId:order.id,review:false});
}
