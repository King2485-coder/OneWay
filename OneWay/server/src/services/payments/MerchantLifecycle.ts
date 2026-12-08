import { retrieveMerchant } from "./StripeMerchant";
import type { PrismaClient } from '@prisma/client';

export type MerchantState = 'NOT_CONNECTED'|'ONBOARDING_STARTED'|'REQUIREMENTS_DUE'|'PENDING_VERIFICATION'|'RESTRICTED'|'READY'|'DISABLED';
const list = (v:unknown):string[] => Array.isArray(v) ? v.filter(x=>typeof x==='string') : [];
export function merchantSnapshot(account:Record<string,any>|null) {
 const v2=account?.object==='v2.core.account';
 const entries=v2?(account?.requirements?.entries??[]):[];
 const requirements=v2?{
  currently_due:entries.filter((e:any)=>e.awaiting_action_from==='user'&&e.minimum_deadline?.status!=='eventually_due').map((e:any)=>e.description),
  past_due:entries.filter((e:any)=>e.awaiting_action_from==='user'&&e.minimum_deadline?.status==='past_due').map((e:any)=>e.description),
  eventually_due:entries.filter((e:any)=>e.minimum_deadline?.status==='eventually_due').map((e:any)=>e.description),
  pending_verification:entries.filter((e:any)=>e.awaiting_action_from==='stripe').map((e:any)=>e.description),
  disabled_reason:account?.closed?'application_deauthorized':null,
 }:account?.requirements??{};
 const capabilities=v2?{card_payments:account?.configuration?.merchant?.capabilities?.card_payments?.status,payouts:account?.configuration?.merchant?.capabilities?.stripe_balance?.payouts?.status}:account?.capabilities??{};
 const due=list(requirements.currently_due),past=list(requirements.past_due),pending=list(requirements.pending_verification),eventually=list(requirements.eventually_due);
 const disabled=typeof requirements.disabled_reason==='string'?requirements.disabled_reason:null;
 const modelValid=!v2||(account?.dashboard==='full'&&account?.defaults?.responsibilities?.fees_collector==='stripe'&&account?.defaults?.responsibilities?.losses_collector==='stripe');
 const charges=v2?capabilities.card_payments==='active':account?.charges_enabled===true;
 const payouts=v2?capabilities.payouts==='active':account?.payouts_enabled===true;
 // v2 has no details_submitted boolean: derive completion only from verified capabilities and requirements.
 const details=v2?charges&&payouts&&!due.length&&!past.length&&!pending.length:account?.details_submitted===true;
 const capabilitiesReady=modelValid&&capabilities.card_payments==='active'&&(v2?capabilities.payouts==='active':capabilities.transfers==='active');
 let state:MerchantState='ONBOARDING_STARTED';
 if(!account?.id)state='NOT_CONNECTED';
 else if(account.deleted||disabled==='application_deauthorized'||disabled?.startsWith('rejected.'))state='DISABLED';
 else if(past.length||(disabled&&!['under_review','requirements.pending_verification'].includes(disabled)))state='RESTRICTED';
 else if(due.length)state='REQUIREMENTS_DUE';
 else if(pending.length||disabled==='under_review'||disabled==='requirements.pending_verification')state='PENDING_VERIFICATION';
 else if(charges&&payouts&&details&&capabilitiesReady)state='READY';
 else if(details)state='PENDING_VERIFICATION';
 return {state,ready:state==='READY',chargesEnabled:charges,payoutsEnabled:payouts,detailsSubmitted:details,capabilities:{card_payments:capabilities.card_payments??'unrequested',transfers:capabilities.transfers??'unrequested',payouts:capabilities.payouts??'unrequested'},requirements:{currentlyDue:due,eventuallyDue:eventually,pastDue:past,pendingVerification:pending,disabledReason:disabled}};
}
export function merchantPresentation(state:MerchantState|string) {
 const values:Record<MerchantState,{label:string;action:string|null}>={NOT_CONNECTED:{label:'Payment setup incomplete',action:'Continue Stripe Setup'},ONBOARDING_STARTED:{label:'Payment setup incomplete',action:'Continue Stripe Setup'},REQUIREMENTS_DUE:{label:'Stripe needs more information',action:'Continue Stripe Setup'},PENDING_VERIFICATION:{label:'Verification pending',action:'Refresh status'},RESTRICTED:{label:'Payments need attention',action:'Continue Stripe Setup'},READY:{label:'Ready to accept payments',action:'Manage Stripe account'},DISABLED:{label:'Payments disabled',action:'Contact support'}};
 return values[state as MerchantState] ?? values.ONBOARDING_STARTED;
}
/** Accept only a retrieved Stripe Account, never a client-supplied readiness boolean. */
export async function persistMerchantSnapshot(db:PrismaClient,account:Record<string,any>) {
 const snapshot=merchantSnapshot(account);
 if(!account.id)throw new Error('stripe_account_reference_required');
 await db.$transaction(async tx=>{
  await tx.$executeRawUnsafe(`UPDATE SellerPaymentAccount SET onboardingStatus=?,chargesEnabled=?,payoutsEnabled=?,detailsSubmitted=?,capabilitiesJson=?,requirementsCurrentlyDue=?,requirementsEventuallyDue=?,requirementsPastDue=?,requirementsPendingVerification=?,disabledReason=?,snapshotVerifiedAt=CURRENT_TIMESTAMP,updatedAt=CURRENT_TIMESTAMP WHERE stripeAccountId=? AND disconnectedAt IS NULL`,snapshot.state,snapshot.chargesEnabled,snapshot.payoutsEnabled,snapshot.detailsSubmitted,JSON.stringify(snapshot.capabilities),JSON.stringify(snapshot.requirements.currentlyDue),JSON.stringify(snapshot.requirements.eventuallyDue),JSON.stringify(snapshot.requirements.pastDue),JSON.stringify(snapshot.requirements.pendingVerification),snapshot.requirements.disabledReason,account.id);
  await tx.$executeRawUnsafe(`UPDATE Storefront SET paymentsReady=?,stripeConnectStatus=? WHERE id IN (SELECT shopId FROM SellerPaymentAccount WHERE stripeAccountId=? AND disconnectedAt IS NULL)`,snapshot.ready,snapshot.ready?'connected':snapshot.state==='RESTRICTED'||snapshot.state==='DISABLED'?'restricted':'pending',account.id);
 });
 return snapshot;
}
export async function disableMerchant(db:PrismaClient,id:string) {
 await db.$transaction(async tx=>{
  await tx.$executeRawUnsafe(`UPDATE SellerPaymentAccount SET onboardingStatus='DISABLED',chargesEnabled=false,payoutsEnabled=false,disabledReason='application_deauthorized',disconnectedAt=CURRENT_TIMESTAMP,updatedAt=CURRENT_TIMESTAMP WHERE stripeAccountId=?`,id);
  await tx.$executeRawUnsafe(`UPDATE Storefront SET paymentsReady=false,stripeConnectStatus='restricted' WHERE id IN (SELECT shopId FROM SellerPaymentAccount WHERE stripeAccountId=?)`,id);
 });
}

/** Recheck with Stripe on each checkout; cached/local flags cannot authorize a purchase. */
export async function verifyMerchantCheckout(db:PrismaClient,row:any,retrieve:(id:string)=>Promise<Record<string,any>>) {
 if(!row?.stripeAccountId || row.disconnectedAt || row.onboardingStatus==='DISABLED')return false;
 try {
  const account=await retrieve(row.stripeAccountId);
  if(account.id!==row.stripeAccountId)throw new Error('stripe_account_reference_mismatch');
  const snapshot=await persistMerchantSnapshot(db,account);
  return snapshot.ready;
 }catch{
  await db.$transaction(async tx=>{
   await tx.$executeRawUnsafe(`UPDATE SellerPaymentAccount SET onboardingStatus='RESTRICTED',snapshotVerifiedAt=NULL,updatedAt=CURRENT_TIMESTAMP WHERE stripeAccountId=? AND disconnectedAt IS NULL`,row.stripeAccountId);
   await tx.$executeRawUnsafe(`UPDATE Storefront SET paymentsReady=false WHERE id IN (SELECT shopId FROM SellerPaymentAccount WHERE stripeAccountId=?)`,row.stripeAccountId);
  });
  return false;
 }
}

const registrations=new WeakMap<PrismaClient,Map<string,Promise<any>>>();
/** Stable provider key + shared in-flight operation + unique mapping protect repeated taps. */
export async function registerMerchantOnce<T>(db:PrismaClient,key:string,operation:()=>Promise<T>):Promise<T>{
 let pending=registrations.get(db);if(!pending){pending=new Map();registrations.set(db,pending);}
 const current=pending.get(key);if(current)return current;
 const task=operation();pending.set(key,task);
 try{return await task;}finally{if(pending.get(key)===task)pending.delete(key);}
}
