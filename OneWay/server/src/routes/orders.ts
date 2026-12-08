import {quoteMarketplaceLedger} from '../services/payments/MarketplaceFeeQuote';
import {checkoutMarketplaceOrder,MarketplacePaymentError} from '../services/payments/MarketplaceCheckout';
import {assertProductionCheckoutAllowed,ProductionCheckoutBlocked} from '../services/payments/ProductionPaymentGate';
import {randomUUID} from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import { z } from "zod";

import { authMiddleware, type AuthenticatedRequest } from "../middleware/auth";
import { createStripeClient } from "../services/stripe";
import { parsePrice } from "../services/catalog";
import {
  calculateMarketplaceOrderLedger,
  dollarsToMinorUnits,
  marketplaceFeeConfiguration,
  minorUnitsToDollars,
} from "../services/marketplaceFee";
import { ensurePaymentTables } from "../services/payments/PaymentTables";

const createOrderSchema = z.object({
  idempotencyKey: z.string().trim().min(8).max(120).optional(),
  items: z.array(
    z.object({
      productId: z.string().uuid(),
      quantity: z.number().int().positive().max(20).default(1),
    })
  ).min(1),
});

export function ordersRouter({ prisma, stripeFactory = createStripeClient }: { prisma: PrismaClient; stripeFactory?: typeof createStripeClient }) {
  const router = express.Router();
  router.use(authMiddleware);

  router.post("/", async (req,res)=>{
    try{
      const parsed=createOrderSchema.safeParse(req.body);if(!parsed.success)return res.status(400).json({error:'invalid_body'});
      const userId=(req as AuthenticatedRequest).userId,stripe=stripeFactory();if(!stripe)return res.status(503).json({error:'payment_provider_unavailable'});
      await ensurePaymentTables(prisma);
      if(parsed.data.idempotencyKey){
        const existing=await prisma.order.findFirst({where:{userId,idempotencyKey:parsed.data.idempotencyKey},include:{items:true}});
        if(existing){
          const canonical=(rows:any[])=>rows.map(x=>({productId:x.productId,quantity:x.quantity})).sort((a,b)=>a.productId.localeCompare(b.productId));
          if(JSON.stringify(canonical(existing.items))!==JSON.stringify(canonical(parsed.data.items)))return res.status(409).json({error:'order_idempotency_conflict'});
          const result=await checkoutMarketplaceOrder(prisma,existing,userId,'checkout',stripe);
          return res.status(200).json({order:existing,checkoutUrl:result.object.url,idempotentReplay:true});
        }
      }
      const ids=parsed.data.items.map(i=>i.productId);
      const products=await prisma.storefrontProduct.findMany({where:{id:{in:ids},published:true,status:'published',storefront:{published:true}},include:{storefront:true}});
      if(products.length!==ids.length)return res.status(400).json({error:'product_not_found'});
      const first=products[0],storeId=first.storefrontId,sellerId=first.storefront.ownerId;
      if(new Set(products.map(p=>p.storefrontId)).size!==1)return res.status(400).json({error:'single_shop_checkout_required'});
      const items=parsed.data.items.map(i=>{const p=products.find(p=>p.id===i.productId)!;const amount=dollarsToMinorUnits(parsePrice(p.price));if(p.currency!=='USD'||!Number.isSafeInteger(amount)||amount<1||p.trackInventory&&p.inventory<i.quantity)throw new MarketplacePaymentError('product_unavailable');return{productId:p.id,name:p.name,quantity:i.quantity,unitPrice:minorUnitsToDollars(amount),imageUrl:p.imageUrl};});
      const subtotal=items.reduce((sum,i)=>sum+Math.round(i.unitPrice*100)*i.quantity,0),id=randomUUID();
      try{await assertProductionCheckoutAllowed({userId,orderId:id,merchantId:storeId,amountMinor:subtotal,currency:'USD',entryPoint:'marketplace_checkout'},()=>stripe.accounts.retrieve());}catch(e){if(e instanceof ProductionCheckoutBlocked)throw new MarketplacePaymentError(e.code,e.status);throw e;}
      const quote=quoteMarketplaceLedger({currency:'USD',subtotalMinor:subtotal,paymentStatus:'pending_payment'}),{feeConfigSnapshot,...columns}=quote;
      const order=await prisma.order.create({data:{id,userId,sellerId,storeId,total:minorUnitsToDollars(quote.customerTotalMinor),status:'pending_payment',...columns,feeConfigSnapshotJson:JSON.stringify(feeConfigSnapshot),idempotencyKey:parsed.data.idempotencyKey,items:{create:items}},include:{items:true}});
      const result=await checkoutMarketplaceOrder(prisma,order,userId,'checkout',stripe);
      return res.status(201).json({order,checkoutUrl:result.object.url});
    }catch(e){if(e instanceof MarketplacePaymentError)return res.status(e.status).json({error:e.code});return res.status(503).json({error:'payment_provider_unavailable'});}
  });

  router.get("/marketplace-fee", (_req, res) => {
    res.json(marketplaceFeeConfiguration());
  });

  router.get("/", async (req, res) => {
    const userId = (req as AuthenticatedRequest).userId;
    const orders = await prisma.order.findMany({
      where: { userId },
      include: { items: true },
      orderBy: { createdAt: "desc" },
    });
    res.json(orders);
  });

  return router;
}

function truthyDbBoolean(value: boolean | number): boolean {
  return value === true || value === 1;
}
