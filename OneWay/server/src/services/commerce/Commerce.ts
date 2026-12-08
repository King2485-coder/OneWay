import {checkoutMarketplaceOrder,MarketplacePaymentError} from '../payments/MarketplaceCheckout';
import {quoteMarketplaceLedger,marketplaceFeeState} from '../payments/MarketplaceFeeQuote';
import type {PrismaClient} from '@prisma/client';
import {randomUUID,createHash} from 'node:crypto';
import {z} from 'zod';
import {encryptString,decryptString,isFieldEncryptionEnabled} from '../privacy/EncryptionService';
import {parsePrice} from '../catalog';
import {calculateMarketplaceOrderLedger} from '../marketplaceFee';
import {createStripeClient} from '../stripe';
import {ensurePaymentTables} from '../payments/PaymentTables';
import {assertProductionCheckoutAllowed,ProductionCheckoutBlocked} from '../payments/ProductionPaymentGate';

export class CommerceError extends Error {constructor(public code:string,public status=409){super(code);}}
export const money=z.number().int().min(0).max(10000000);
export const lineInput=z.object({productId:z.string().uuid(),quantity:z.number().int().min(1).max(20),options:z.record(z.string(),z.string().max(80)).default({})});
export const preferences=z.object({fulfillmentType:z.enum(['PICKUP','MERCHANT_DELIVERY']).default('PICKUP'),addressReference:z.string().uuid().optional(),instructions:z.string().max(500).default(''),substitutionPolicy:z.enum(['none','best_match','same_brand','same_category','contact']).default('contact'),tipMinor:money.default(0),paymentPreference:z.enum(['secure_checkout']).default('secure_checkout')});
export const quoteInput=z.object({items:z.array(lineInput).min(1).max(50),preferences:preferences.prefault({}),savedOrderId:z.string().uuid().optional(),scheduleId:z.string().uuid().optional()});
export const merchantSettings=z.object({pickupEnabled:z.boolean().default(false),deliveryEnabled:z.boolean().default(false),deliveryFeeMinor:money.default(0),tipsEnabled:z.boolean().default(false),leadMinutes:z.number().int().min(1).max(10080).nullable().default(null)});
export type FulfillmentAgentType='HUMAN_COURIER'|'MERCHANT_DRIVER'|'AUTONOMOUS_VEHICLE'|'SIDEWALK_ROBOT'|'DRONE'|'LOCKER'|'PICKUP'|'UNKNOWN';
export interface OneWayDeliveryProvider {id:string;agentType:FulfillmentAgentType;capabilities:{quotes:boolean;tracking:boolean;dispatch:boolean};quote(settings:any):Promise<{feeMinor:number;etaMinutes:number|null}>;}
export const deliveryProviders:OneWayDeliveryProvider[]=[{id:'merchant',agentType:'MERCHANT_DRIVER',capabilities:{quotes:true,tracking:true,dispatch:false},async quote(settings:any){if(!settings.configured||!settings.deliveryEnabled)throw new CommerceError('fulfillment_not_available');return {feeMinor:settings.deliveryFeeMinor,etaMinutes:settings.leadMinutes??null};}},{id:'pickup',agentType:'PICKUP',capabilities:{quotes:true,tracking:true,dispatch:false},async quote(settings:any){if(!settings.pickupEnabled)throw new CommerceError('fulfillment_not_available');return {feeMinor:0,etaMinutes:settings.leadMinutes??null};}}];
export function fulfillmentStages(type:string){return type==='PICKUP'?['confirmed','preparing','ready','awaiting_pickup','picked_up','completed']:['confirmed','preparing','ready','picked_up','in_transit','arriving','delivered','completed'];}
export const orderStages=['confirmed','preparing','ready','awaiting_pickup','picked_up','in_transit','arriving','delivered','completed'] as const;
export function normalizeDeliveryStatus(raw:string):string {return ({courier_assigned:'assigned',driver_arrived:'picking_up',package_in_robot:'picked_up',en_route:'in_transit',complete:'delivered'} as Record<string,string>)[raw]??(orderStages.includes(raw as any)?raw:'unknown');}
const initialized=new WeakSet<PrismaClient>();
export async function ensureCommerceTables(db:PrismaClient){
 if(initialized.has(db))return;
 await db.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "CommerceDocument" ("id" TEXT PRIMARY KEY,"userId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE,"kind" TEXT NOT NULL,"merchantId" TEXT,"orderId" TEXT,"payload" TEXT NOT NULL,"version" INTEGER NOT NULL DEFAULT 1,"createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,"updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
 await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Commerce_owner_kind" ON "CommerceDocument"("userId","kind","updatedAt")`);
 await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Commerce_order" ON "CommerceDocument"("orderId","kind")`);initialized.add(db);
}
interface Document {id:string;userId:string;kind:string;merchantId:string|null;orderId:string|null;payload:string;version:number;}
export class CommerceService {
 constructor(public db:PrismaClient,public clock=()=>Date.now(),public stripeFactory=createStripeClient){}
 private context(id:string,userId:string,kind:string){return {purpose:'oneway-commerce',id,owner:userId,kind};}
 async write(userId:string,kind:string,data:any,id:string=randomUUID(),merchantId:string|null=null,orderId:string|null=null){
  if(!isFieldEncryptionEnabled())throw new CommerceError('secure_storage_unavailable',503);
  const payload=encryptString(JSON.stringify(data),this.context(id,userId,kind));
  await this.db.$executeRawUnsafe(`INSERT INTO "CommerceDocument" ("id","userId","kind","merchantId","orderId","payload") VALUES (?,?,?,?,?,?) ON CONFLICT("id") DO UPDATE SET "payload"=excluded."payload","updatedAt"=CURRENT_TIMESTAMP,"version"="version"+1 WHERE "CommerceDocument"."userId"=excluded."userId" AND "CommerceDocument"."kind"=excluded."kind"`,id,userId,kind,merchantId,orderId,payload);
  return {id,...data};
 }
 async list(userId:string,kind:string){const rows=await this.db.$queryRawUnsafe<Document[]>(`SELECT * FROM "CommerceDocument" WHERE "userId"=? AND "kind"=? ORDER BY "updatedAt" DESC LIMIT 100`,userId,kind);return rows.map(r=>this.decode(r));}
 private decode(row:Document){return {id:row.id,...JSON.parse(decryptString(row.payload,this.context(row.id,row.userId,row.kind)))};}
 async get(userId:string,kind:string,id:string){const rows=await this.db.$queryRawUnsafe<Document[]>(`SELECT * FROM "CommerceDocument" WHERE "id"=? AND "userId"=? AND "kind"=?`,id,userId,kind);if(!rows[0])throw new CommerceError('not_found',404);return this.decode(rows[0]);}
 async remove(userId:string,kind:string,id:string){await this.get(userId,kind,id);await this.db.$executeRawUnsafe(`DELETE FROM "CommerceDocument" WHERE "id"=? AND "userId"=? AND "kind"=?`,id,userId,kind);}
 async ownerOrder(userId:string,id:string,seller=false){const o=await this.db.order.findFirst({where:{id,...(seller?{sellerId:userId}:{userId})},include:{items:true,store:true}});if(!o)throw new CommerceError('not_found',404);return o;}
 async settings(merchantId:string){const shop=await this.db.storefront.findUnique({where:{id:merchantId}});if(!shop)throw new CommerceError('merchant_unavailable',404);try{return await this.get(shop.ownerId,'merchant',merchantId);}catch(e){if(e instanceof CommerceError&&e.status===404)return {id:merchantId,...merchantSettings.parse({}),configured:false};throw e;}}
 async verifyMerchant(shop:any,userId:string){
  if(!shop||!shop.published||shop.status!=='published')throw new CommerceError('merchant_unavailable');
  const active=await this.db.user.findFirst({where:{id:shop.ownerId,accountStatus:'active',publicProfileHiddenAt:null}});if(!active)throw new CommerceError('merchant_unavailable');
  const blocked=await this.db.shopBlockedUser.findFirst({where:{OR:[{userId,blockedUserId:shop.ownerId},{userId:shop.ownerId,blockedUserId:userId}]}});if(blocked)throw new CommerceError('merchant_unavailable');
 }
 async quote(userId:string,input:unknown,persist=true,excludeOrderId?:string){
  const data=quoteInput.parse(input);if(new Set(data.items.map(i=>i.productId)).size!==data.items.length)throw new CommerceError('duplicate_items',400);
  const products=await this.db.storefrontProduct.findMany({where:{id:{in:data.items.map(i=>i.productId)}},include:{storefront:true}});
  const shops=new Set(products.map(p=>p.storefrontId));if(shops.size!==1||products.length!==data.items.length)throw new CommerceError('items_unavailable');
  const shop=products[0].storefront;await this.verifyMerchant(shop,userId);
  const settings=await this.settings(shop.id),pref=data.preferences;
  if((pref.fulfillmentType==='PICKUP'&&!settings.pickupEnabled)||(pref.fulfillmentType==='MERCHANT_DELIVERY'&&(!settings.deliveryEnabled||!settings.configured)))throw new CommerceError('fulfillment_not_available');
  if(pref.tipMinor>0&&!settings.tipsEnabled)throw new CommerceError('tips_not_available');
  if(pref.fulfillmentType==='MERCHANT_DELIVERY'){if(!pref.addressReference)throw new CommerceError('delivery_address_required');await this.get(userId,'address',pref.addressReference);}
  if(data.savedOrderId)await this.get(userId,'saved',data.savedOrderId);
  if(data.scheduleId){const s=await this.get(userId,'schedule',data.scheduleId);if(s.paused)throw new CommerceError('schedule_paused');if(s.merchantId!==shop.id)throw new CommerceError('merchant_change_requires_review');}
  const lines=data.items.map(i=>{const p=products.find(p=>p.id===i.productId)!;if(Object.keys(i.options).length)throw new CommerceError('product_options_require_merchant_confirmation');const unitPriceMinor=Math.round(parsePrice(p.price)*100);if(!Number.isSafeInteger(unitPriceMinor)||unitPriceMinor<1)throw new CommerceError('invalid_catalog_price');return {...i,name:p.name,imageUrl:p.imageUrl,unitPriceMinor,available:p.published&&p.status==='published'&&(!p.trackInventory||p.inventory>=i.quantity)};});
  const currency=products[0].currency.toUpperCase();if(currency!=='USD'||products.some(p=>p.currency.toUpperCase()!==currency))throw new CommerceError('currency_not_supported');
  const delivery=await deliveryProviders.find(p=>p.id===(pref.fulfillmentType==='PICKUP'?'pickup':'merchant'))!.quote(settings);const subtotalMinor=lines.reduce((a,l)=>a+l.unitPriceMinor*l.quantity,0),shippingMinor=delivery.feeMinor;
  const totalMinor=subtotalMinor+shippingMinor+pref.tipMinor;const changed:string[]=[];let priorTotalMinor:number|null=null;
  if(data.savedOrderId){const old=await this.get(userId,'saved',data.savedOrderId);if(old.merchantId!==shop.id)throw new CommerceError('merchant_change_requires_review');priorTotalMinor=old.totalMinor??null;for(const l of lines){const oldLine=old.items.find((x:any)=>x.productId===l.productId);if(!oldLine||oldLine.unitPriceMinor!==l.unitPriceMinor||oldLine.quantity!==l.quantity)changed.push(l.productId);}}
  const scheduledFor=data.scheduleId?(await this.get(userId,'schedule',data.scheduleId)).nextRun:null;
  const remembered=await this.list(userId,'substitutionPreference'),suggestedSubstitutions:any[]=[];
  for(const line of lines.filter(l=>!l.available)){
    const prior=remembered.find((r:any)=>r.merchantId===shop.id&&r.productId===line.productId);if(!prior)continue;
    const p=await this.db.storefrontProduct.findFirst({where:{id:prior.replacementProductId,storefrontId:shop.id,published:true,status:'published'}});
    if(p&&(!p.trackInventory||p.inventory>=line.quantity))suggestedSubstitutions.push({productId:line.productId,replacement:{productId:p.id,name:p.name,quantity:line.quantity,unitPriceMinor:Math.round(parsePrice(p.price)*100),imageUrl:p.imageUrl,available:true}});
  }
  const quote={suggestedSubstitutions,scheduledFor,merchantId:shop.id,merchantName:shop.name,currency,items:lines,preferences:pref,subtotalMinor,taxMinor:0,shippingMinor,tipMinor:pref.tipMinor,totalMinor,priorTotalMinor,changed,unavailable:lines.filter(l=>!l.available).map(l=>l.productId),createdAt:new Date(this.clock()).toISOString(),expiresAt:new Date(this.clock()+600000).toISOString(),savedOrderId:data.savedOrderId??null,scheduleId:data.scheduleId??null,taxNote:'Tax configuration is unchanged; review the final secure payment page.',fulfillmentProvider:pref.fulfillmentType==='PICKUP'?'pickup':'merchant',fulfillmentAgentType:pref.fulfillmentType==='PICKUP'?'PICKUP':'MERCHANT_DRIVER',etaMinutes:delivery.etaMinutes};
  if(data.scheduleId){const s=await this.get(userId,'schedule',data.scheduleId);if(totalMinor>s.perOrderMaxMinor)throw new CommerceError('budget_review_required');const orders=await this.db.order.findMany({where:{userId,...(excludeOrderId?{id:{not:excludeOrderId}}:{}),createdAt:{gte:new Date(this.clock()-31*86400000)},paymentStatus:{in:['paid','captured','pending_payment']}},select:{customerTotalMinor:true,createdAt:true}});const weekly=orders.filter(o=>o.createdAt.getTime()>=this.clock()-7*86400000).reduce((a,o)=>a+o.customerTotalMinor,0),monthly=orders.reduce((a,o)=>a+o.customerTotalMinor,0);if(weekly+totalMinor>s.weeklyMaxMinor||monthly+totalMinor>s.monthlyMaxMinor)throw new CommerceError('budget_review_required');}
  return persist?this.write(userId,'quote',quote,randomUUID(),shop.id):quote;
 }
 async saveOrder(userId:string,orderId:string,name:string){const o=await this.ownerOrder(userId,orderId);if(!['paid','captured','refunded'].includes(o.paymentStatus))throw new CommerceError('successful_order_required');const state=await this.orderState(o);const items=o.items.filter(i=>i.productId).map(i=>({productId:i.productId!,name:i.name,quantity:i.quantity,unitPriceMinor:Math.round(i.unitPrice*100),options:{}}));if(!items.length)throw new CommerceError('order_not_reorderable');return this.write(userId,'saved',{name,merchantId:o.storeId,merchantName:o.store?.name??'Shop',items,currency:o.currency,totalMinor:o.customerTotalMinor,preferences:state.preferences,lastOrderedAt:o.createdAt.toISOString(),sourceOrderId:o.id},randomUUID(),o.storeId);}
 async orderState(order:any){try{return await this.get(order.userId,'state',order.id);}catch(e){if(!(e instanceof CommerceError)||e.status!==404)throw e;return {id:order.id,status:['paid','captured'].includes(order.paymentStatus)?'confirmed':order.paymentStatus,preferences:preferences.parse({}),events:[],substitutions:[],fulfillmentProvider:null,fulfillmentAgentType:'UNKNOWN',receiptReference:order.id};}}
 async orderDTO(o:Awaited<ReturnType<CommerceService['ownerOrder']>>,seller=false){const state=await this.orderState(o);const paid=['paid','captured'].includes(o.paymentStatus);if(seller&&!paid){delete state.deliveryAddress;state.preferences={fulfillmentType:state.preferences?.fulfillmentType??'UNKNOWN'};}if(paid&&state.status==='awaiting_payment')state.status='confirmed';return {id:o.id,merchantId:o.storeId,merchantName:o.store?.name??'Shop',merchantType:o.store?.category??'Retail',currency:o.currency,totalMinor:o.customerTotalMinor||Math.round(o.total*100),paymentStatus:o.paymentStatus,createdAt:o.createdAt.toISOString(),items:o.items.map(i=>({productId:i.productId,name:i.name,quantity:i.quantity,unitPriceMinor:Math.round(i.unitPrice*100),imageUrl:i.imageUrl})),...state,idempotencyKey:undefined,status:paid?state.status:o.paymentStatus,refundStatus:o.refundedAmountMinor>0?(o.refundedAmountMinor>=o.customerTotalMinor?'completed':'partial'):(state.refundStatus??'none'),refundedMinor:o.refundedAmountMinor};}
 async orderContext(userId:string,id:string){
  // The historical buyer/payee binding is authoritative, never a push-supplied
  // role or a later storefront owner. Authorize before decrypting private state.
  const order=await this.db.order.findFirst({where:{id,OR:[{userId},{sellerId:userId}]},include:{items:true,store:true}});
  if(!order)throw new CommerceError('not_found',404);
  const role=order.userId===userId?'buyer':'seller';
  return {role,order:await this.orderDTO(order,role==='seller')};
 }
 async orders(userId:string,seller=false){const orders=await this.db.order.findMany({where:seller?{sellerId:userId}:{userId},include:{items:true,store:true},orderBy:{createdAt:'desc'},take:100});return Promise.all(orders.map(o=>this.orderDTO(o,seller)));}
 async checkout(userId:string,quoteId:string,idempotencyKey:string){
  const key='commerce:'+userId+':'+quoteId;const existing=await this.db.order.findUnique({where:{idempotencyKey:key}});
  const quote=await this.get(userId,'quote',quoteId);if(new Date(quote.expiresAt).getTime()<this.clock())throw new CommerceError('quote_expired');
  const fresh=await this.quote(userId,{items:quote.items.map((i:any)=>({productId:i.productId,quantity:i.quantity,options:i.options})),preferences:quote.preferences,savedOrderId:quote.savedOrderId??undefined,scheduleId:quote.scheduleId??undefined},false,existing?.id);
  if(fresh.unavailable.length)throw new CommerceError('items_unavailable');if(fresh.scheduledFor!==quote.scheduledFor||fresh.totalMinor!==quote.totalMinor||JSON.stringify(fresh.items)!==JSON.stringify(quote.items))throw new CommerceError('price_changed_refresh_required');
  try {await assertProductionCheckoutAllowed({userId,orderId:existing?.id??'',merchantId:quote.merchantId,amountMinor:quote.totalMinor,currency:quote.currency,entryPoint:'commerce_checkout',paymentStatus:existing?.paymentStatus},async()=>{const client=this.stripeFactory();if(!client)throw new CommerceError('payments_unavailable',503);return client.accounts.retrieve();});}catch(error){if(error instanceof ProductionCheckoutBlocked)throw new CommerceError(error.code,error.status);throw error;}
  if(existing){const state=await this.orderState(existing);if(state.quoteId!==quoteId||existing.storeId!==quote.merchantId||existing.customerTotalMinor!==quote.totalMinor)throw new CommerceError('idempotency_conflict');}

  const stripe=this.stripeFactory();if(!stripe)throw new CommerceError('payments_unavailable',503);
  await ensurePaymentTables(this.db);
  const shop=await this.db.storefront.findUniqueOrThrow({where:{id:quote.merchantId}}),id=existing?.id??randomUUID();if(!shop.paymentsEnabled)throw new CommerceError('seller_payments_not_ready');
  // Tip is an explicit server-created receipt line, never a client-supplied product or hidden fee.
  const lineItems=[...quote.items.map((i:any)=>({productId:i.productId,name:i.name,quantity:i.quantity,unitPrice:i.unitPriceMinor/100,imageUrl:i.imageUrl})),...(quote.tipMinor?[{productId:null,name:'Tip',quantity:1,unitPrice:quote.tipMinor/100,imageUrl:null}]:[])];
  const ledger=quoteMarketplaceLedger({currency:quote.currency,subtotalMinor:quote.subtotalMinor+quote.tipMinor,shippingAmountMinor:quote.shippingMinor,taxAmountMinor:quote.taxMinor,paymentStatus:'pending_payment'});
  await this.db.$transaction(async tx=>{
    const guarded=new CommerceService(tx as PrismaClient,this.clock,this.stripeFactory);
    // Reserve the spend against the latest account budget inside the same transaction as the Order.
    const current=await guarded.quote(userId,{items:quote.items.map((i:any)=>({productId:i.productId,quantity:i.quantity,options:i.options})),preferences:quote.preferences,savedOrderId:quote.savedOrderId??undefined,scheduleId:quote.scheduleId??undefined},false,existing?.id);
    if(current.unavailable.length||current.totalMinor!==quote.totalMinor||current.scheduledFor!==quote.scheduledFor||JSON.stringify(current.items)!==JSON.stringify(quote.items))throw new CommerceError('price_changed_refresh_required');
    if(!existing)await tx.order.create({data:{id,userId,storeId:shop.id,sellerId:shop.ownerId,total:quote.totalMinor/100,status:'pending_payment',idempotencyKey:key,...Object.fromEntries(Object.entries(ledger).filter(([k])=>k!=='feeConfigSnapshot')),feeConfigSnapshotJson:JSON.stringify(ledger.feeConfigSnapshot),items:{create:lineItems}} as any});
  await guarded.write(userId,'state',{status:'awaiting_payment',preferences:quote.preferences,subtotalMinor:quote.subtotalMinor,taxMinor:quote.taxMinor,shippingMinor:quote.shippingMinor,tipMinor:quote.tipMinor,fulfillmentProvider:quote.fulfillmentProvider,fulfillmentAgentType:quote.fulfillmentAgentType,events:[],substitutions:[],merchantName:quote.merchantName,deliveryAddress:quote.preferences.addressReference?await this.get(userId,'address',quote.preferences.addressReference):null,etaMinutes:quote.etaMinutes,receiptReference:id,quoteId,scheduleId:quote.scheduleId,scheduledFor:quote.scheduledFor,reorderSourceId:quote.savedOrderId},id,shop.id,id);
  });
  const order=await this.db.order.findUniqueOrThrow({where:{id},include:{items:true}});
  try{const result=await checkoutMarketplaceOrder(this.db,order,userId,'checkout',stripe,'commerce_checkout');return{orderId:id,checkoutUrl:result.object.url,paymentStatus:order.paymentStatus};}
  catch(e){if(e instanceof MarketplacePaymentError)throw new CommerceError(e.code,e.status);throw new CommerceError('payment_session_unavailable',503);}
 }

 async event(order:any,state:any,status:string,note?:string){const next={...state,status,events:[...(state.events??[]),{id:randomUUID(),status,createdAt:new Date(this.clock()).toISOString(),note:note??null}]};return this.write(order.userId,'state',next,order.id,order.storeId,order.id);}
 async transition(sellerId:string,id:string,status:string){
  return this.db.$transaction(async tx=>{
   // Serialize fulfillment with refund eligibility before reading current owner/payment/state.
   await tx.$executeRawUnsafe('UPDATE "Order" SET status=status WHERE id=? AND sellerId=?',id,sellerId);
   const service=new CommerceService(tx as PrismaClient,this.clock,this.stripeFactory),o=await service.ownerOrder(sellerId,id,true);
   if(!['paid','captured'].includes(o.paymentStatus))throw new CommerceError('payment_confirmation_required');
   const state=await service.orderState(o);if(state.inventoryIssue)throw new CommerceError('inventory_review_required');
   if(state.scheduledFor&&new Date(state.scheduledFor).getTime()>this.clock())throw new CommerceError('scheduled_order_not_due');
   const stages=fulfillmentStages(state.preferences?.fulfillmentType??'UNKNOWN'),current=state.status==='awaiting_payment'?'confirmed':state.status;
   if(!stages.includes(current)||stages.indexOf(status)!==stages.indexOf(current)+1)throw new CommerceError('invalid_order_transition');
   if((state.substitutions??[]).some((s:any)=>['pending','rejected'].includes(s.status)))throw new CommerceError('substitution_review_required');
   const next=await service.event(o,state,status);
   await tx.$executeRawUnsafe('UPDATE PlatformFee SET status=?,updatedAt=CURRENT_TIMESTAMP WHERE orderId=?',marketplaceFeeState(o.paymentStatus,status,o.refundedAmountMinor>=o.customerTotalMinor),o.id);
   return next;
  });
 }
}
