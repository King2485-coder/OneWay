// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import type {PrismaClient} from '@prisma/client';
import {persistMerchantSnapshot} from './MerchantLifecycle';
import {retrieveMerchant,stripeEnvironment} from './StripeMerchant';

/** Accounts v2 lifecycle notifications are platform-scoped thin events, not
 * connected-account payment snapshots. No payment event belongs on this route. */
export const ACCOUNT_EVENT_TYPES = [
 'v2.core.account.created','v2.core.account.updated','v2.core.account.closed',
 'v2.core.account[configuration.merchant].updated',
 'v2.core.account[configuration.merchant].capability_status_updated',
 'v2.core.account[defaults].updated','v2.core.account[identity].updated',
 'v2.core.account[requirements].updated','v2.core.account[future_requirements].updated',
] as const;
const types=new Set<string>(ACCOUNT_EVENT_TYPES);
export const isAccountEventType=(type:unknown):type is string=>typeof type==='string'&&types.has(type);
const accountID=(value:unknown):value is string=>typeof value==='string'&&/^acct_[A-Za-z0-9]{1,128}$/.test(value);
export function accountEventsPlatformID():string{
 const value=process.env.STRIPE_ACCOUNT_EVENTS_PLATFORM_ID?.trim();
 if(!accountID(value))throw new Error('stripe_account_events_not_configured');
 return value;
}
/** The URL is never followed. Read current state by the validated related ID
 * and a fixed SDK resource path; include/query variations carry no authority. */
export function accountEventReference(event:Record<string,any>):string{
 const mode=stripeEnvironment();
 if(!['production','live','sandbox','test','development','local'].includes(mode)||typeof event.livemode!=='boolean'||event.livemode!==['production','live'].includes(mode))throw new Error('stripe_account_event_mode_mismatch');
 if(event.object!=='v2.core.event'||!isAccountEventType(event.type)||typeof event.id!=='string'||!/^evt_[A-Za-z0-9_]{1,200}$/.test(event.id))throw new Error('stripe_account_event_shape_invalid');
 // This dedicated destination is "Your account". Never use a connected or
 // organization context from a notification to choose provider credentials.
 if((event.context!==undefined&&event.context!==null)||(event.account!==undefined&&event.account!==null))throw new Error('stripe_account_event_scope_invalid');
 const related=event.related_object;
 if(related?.type!=='v2.core.account'||!accountID(related.id))throw new Error('stripe_account_event_reference_invalid');
 return related.id;
}
type Binding={id:string;sellerUserId:string;shopId:string|null;stripeAccountId:string;disconnectedAt:string|null;ownerId:string|null;accountStatus:string|null};
type Reader={accounts:{retrieve:()=>Promise<Record<string,any>>};v2:{core:{accounts:{retrieve:(id:string,input?:Record<string,unknown>)=>Promise<Record<string,any>>}}}};
const pending=new WeakMap<PrismaClient,Map<string,Promise<boolean>>>();
async function binding(db:PrismaClient,id:string):Promise<Binding|null>{
 const rows=await db.$queryRawUnsafe<Binding[]>(`SELECT p.id,p.sellerUserId,p.shopId,p.stripeAccountId,p.disconnectedAt,s.ownerId,u.accountStatus FROM SellerPaymentAccount p LEFT JOIN Storefront s ON s.id=p.shopId LEFT JOIN User u ON u.id=p.sellerUserId WHERE p.stripeAccountId=? LIMIT 2`,id);
 if(rows.length>1)throw new Error('stripe_account_event_binding_ambiguous');
 const row=rows[0];
 if(!row||row.disconnectedAt||row.accountStatus!=='active')return null;
 if(!row.shopId||row.ownerId!==row.sellerUserId)throw new Error('stripe_account_event_owner_mismatch');
 return row;
}
/** A valid notification requests a current provider read; it never supplies
 * capabilities, requirements, identity fields or a local readiness boolean. */
export async function refreshMerchantAccountEvent(db:PrismaClient,event:Record<string,any>,stripe:Reader):Promise<boolean>{
 const id=accountEventReference(event),expectedPlatform=accountEventsPlatformID();
 let work=pending.get(db);if(!work){work=new Map();pending.set(db,work);}
 const previous=work.get(id),task=(previous??Promise.resolve()).catch(()=>false).then(async()=>{
  const before=await binding(db,id);if(!before)return false;
  const platform=await stripe.accounts.retrieve();
  if(platform.id!==expectedPlatform||id===expectedPlatform)throw new Error('stripe_account_event_platform_mismatch');
  const account=await retrieveMerchant(stripe as any,id);
  if(account.id!==id||account.object!=='v2.core.account'||account.livemode!==event.livemode)throw new Error('stripe_account_event_provider_mismatch');
  if(account.metadata?.oneWaySellerUserId!==before.sellerUserId||account.metadata?.oneWayShopId!==before.shopId)throw new Error('stripe_account_event_owner_mismatch');
  const after=await binding(db,id);if(!after)return false;
  if(after.id!==before.id||after.sellerUserId!==before.sellerUserId||after.shopId!==before.shopId)throw new Error('stripe_account_event_binding_changed');
  await persistMerchantSnapshot(db,account);return true;
 });work.set(id,task);
 try{return await task;}finally{if(work.get(id)===task)work.delete(id);}
}
