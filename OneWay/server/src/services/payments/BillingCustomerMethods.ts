// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import type {PrismaClient} from '@prisma/client';
import {ensurePaymentTables} from './PaymentTables';
import {stripeLiveMode} from './StripeMerchant';

const events=new Set(['customer.created','customer.updated','customer.deleted','payment_method.attached','payment_method.detached','setup_intent.succeeded','setup_intent.setup_failed']);
const customerID=(value:unknown):value is string=>typeof value==='string'&&/^cus_[A-Za-z0-9_]{1,200}$/.test(value);
const methodID=(value:unknown):value is string=>typeof value==='string'&&/^pm_[A-Za-z0-9_]{1,200}$/.test(value);
const reference=(value:any)=>typeof value==='string'?value:value?.id;
const mode=(value:unknown):boolean|null=>typeof value==='string'?(['production','live'].includes(value)?true:['sandbox','test','development','local'].includes(value)?false:null):null;
const ownerMatches=(metadata:any,owner:string,required:boolean)=>{
 const values=[metadata?.oneWayUserId,metadata?.oneway_user_id].filter(value=>value!==undefined);
 return (!required||values.length>0)&&values.every(value=>value===owner);
};
type Reader={customers:{retrieve:(id:string)=>Promise<Record<string,any>>};paymentMethods?:{retrieve:(id:string)=>Promise<Record<string,any>>}};
type Binding={id:string;userId:string;stripeCustomerId:string;defaultPaymentMethodId:string|null;status:string;paymentMethodSnapshotVersion:number|bigint};
const pending=new WeakMap<PrismaClient,Map<string,Promise<void>>>();

async function serialize(db:PrismaClient,key:string,operation:()=>Promise<void>){
 let work=pending.get(db);if(!work){work=new Map();pending.set(db,work);}
 const previous=work.get(key),task=(previous??Promise.resolve()).catch(()=>{}).then(operation);work.set(key,task);
 try{await task;}finally{if(work.get(key)===task)work.delete(key);}
}

/** A verified platform event requests a current read; its old snapshot never selects a default.
 * This stores only a provider reference. It does not authorize spending or expose card details. */
export async function reconcileBillingCustomerMethods(db:PrismaClient,event:Record<string,any>,stripe:Reader):Promise<boolean>{
 const type=String(event.type??'');if(!events.has(type))return false;
 // A connected merchant's customer is not the platform's saved-payment customer.
 if(event.account!==undefined&&event.account!==null)return true;
 if(typeof event.livemode!=='boolean'||event.livemode!==stripeLiveMode())throw new Error('billing_customer_environment_mismatch');
 await ensurePaymentTables(db);
 const object=event.data?.object??{};let id=type.startsWith('customer.')?object.id:reference(object.customer);
 if(!customerID(id)&&type==='payment_method.detached'&&object.customer===null&&methodID(object.id)){
  const bindings=await db.$queryRawUnsafe<Binding[]>('SELECT * FROM OneWayBillingCustomer WHERE defaultPaymentMethodId=? LIMIT 2',object.id);
  if(bindings.length>1)throw new Error('billing_customer_binding_ambiguous');
  id=bindings[0]?.stripeCustomerId;
 }
 if(!customerID(id))return true;
 const selectedID=id;
 await serialize(db,selectedID,async()=>{
  for(let attempt=0;attempt<3;attempt++){
   const binding=(await db.$queryRawUnsafe<Binding[]>('SELECT * FROM OneWayBillingCustomer WHERE stripeCustomerId=? LIMIT 1',selectedID))[0];
   if(!binding)return;
   const version=Number(binding.paymentMethodSnapshotVersion);
   if(!Number.isSafeInteger(version)||version<0)throw new Error('billing_customer_snapshot_invalid');
   if(type.startsWith('customer.')&&!ownerMatches(object.metadata,binding.userId,false))throw new Error('billing_customer_owner_mismatch');
   const customer=await stripe.customers.retrieve(selectedID);
   if(customer.id!==selectedID||customer.object!=='customer')throw new Error('billing_customer_reference_mismatch');
   let method:string|null=null;
   if(customer.deleted!==true){
    // Earlier billing/service-order creators omit environment metadata. The
    // provider's boolean livemode remains mandatory; any explicit tag must agree.
    if(binding.status==='DELETED'||customer.livemode!==event.livemode||(customer.metadata?.environment!==undefined&&mode(customer.metadata.environment)!==event.livemode))throw new Error('billing_customer_environment_mismatch');
    if(!ownerMatches(customer.metadata,binding.userId,true))throw new Error('billing_customer_owner_mismatch');
    if(!customer.invoice_settings||!Object.prototype.hasOwnProperty.call(customer.invoice_settings,'default_payment_method'))throw new Error('billing_customer_default_unavailable');
    const value=customer.invoice_settings.default_payment_method;
    if(value!==null){
     const current=reference(value);if(!methodID(current)||!stripe.paymentMethods?.retrieve)throw new Error('billing_customer_default_unverifiable');
     const saved=await stripe.paymentMethods.retrieve(current);
     if(saved.id!==current||saved.object!=='payment_method'||saved.livemode!==event.livemode||reference(saved.customer)!==selectedID)throw new Error('billing_customer_default_scope_mismatch');
     method=current;
    }
   }
   // The revision changes even when the default remains null. A second worker's
   // later removal cannot be overwritten by an older read of the same null base.
   const updated=await db.$executeRawUnsafe(`UPDATE OneWayBillingCustomer SET defaultPaymentMethodId=?,status=CASE WHEN ? THEN 'DELETED' ELSE status END,paymentMethodSnapshotVersion=paymentMethodSnapshotVersion+1,updatedAt=CURRENT_TIMESTAMP WHERE id=? AND userId=? AND stripeCustomerId=? AND paymentMethodSnapshotVersion=?`,method,customer.deleted===true,binding.id,binding.userId,selectedID,version);
   if(Number(updated)===1)return;
  }
  throw new Error('billing_customer_snapshot_changed');
 });
 return true;
}
