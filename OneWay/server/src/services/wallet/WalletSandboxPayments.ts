// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import {DwollaWalletClient,type DwollaTransferIntent} from './DwollaWalletClient';
import type {TransferIntent} from './WalletTransferLifecycle';
export const SANDBOX_PAYMENT_MAX_MINOR=100;
export type WalletPaymentProvider=Pick<DwollaWalletClient,'verifyAccountBinding'|'getCustomer'|'assertFundingSourceBelongsToCustomer'|'createTransfer'|'getTransfer'> & {environment:'sandbox'|'production';accountId:string};
/** Trusted server injection only; none of these functions are HTTP inputs. */
export type WalletSandboxExecution={enabled:(ownerId:string,recipientId:string,accountId:string)=>boolean;
 provider:(intent:TransferIntent)=>WalletPaymentProvider|null;
 register?:(input:{ownerId:string;intentId:string;providerTransferId:string|null;senderCustomerId:string;recipientCustomerId:string})=>Promise<unknown>};
export function sandboxPaymentEnabled(ownerId:string,recipientId:string,accountId:string,env:NodeJS.ProcessEnv=process.env){
 const ids=new Set(env.ONEWAY_DWOLLA_SANDBOX_USER_IDS?.split(',').map(s=>s.trim().toLowerCase()).filter(Boolean));
 return env.ONEWAY_DWOLLA_ENVIRONMENT==='sandbox'&&env.ONEWAY_DWOLLA_SANDBOX_EXECUTION_ENABLED==='true'&&
  env.ONEWAY_DWOLLA_ACCOUNT_ID?.trim().toLowerCase()===accountId&&ids.has(ownerId)&&ids.has(recipientId)&&ownerId!==recipientId;
}
export function sandboxPaymentOwnerEnabled(ownerId:string,env:NodeJS.ProcessEnv=process.env){
 return env.ONEWAY_DWOLLA_ENVIRONMENT==='sandbox'&&env.ONEWAY_DWOLLA_SANDBOX_EXECUTION_ENABLED==='true'&&
 Boolean(env.ONEWAY_DWOLLA_SANDBOX_USER_IDS?.split(',').map(s=>s.trim().toLowerCase()).includes(ownerId));
}
export function walletProviderIntent(intent:TransferIntent):DwollaTransferIntent {
 return{environment:intent.environment,accountId:intent.accountId,sourceFundingSourceId:intent.sourceId,destinationFundingSourceId:intent.destinationId,
 amountCents:intent.amountMinor,currency:'USD',idempotencyKey:intent.id,correlationId:intent.id};
}
export function defaultSandboxExecution():WalletSandboxExecution {
 return{enabled:sandboxPaymentEnabled,provider:intent=>{
  if(intent.environment!=='sandbox'||intent.amountMinor>SANDBOX_PAYMENT_MAX_MINOR||!sandboxPaymentEnabled(intent.ownerId,intent.recipientId,intent.accountId))return null;
  try{return new DwollaWalletClient({environment:'sandbox',accountId:intent.accountId,clientId:process.env.ONEWAY_DWOLLA_CLIENT_ID??'',
   clientSecret:process.env.ONEWAY_DWOLLA_CLIENT_SECRET??'',allowSandboxMutations:true});}catch{return null;}
 }};
}
