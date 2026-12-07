// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
// Payment-domain rules only: no HTTP, credentials, ledger posting or execution grant.
import {createHash} from 'node:crypto';
export type TransferIntent = Readonly<{
 id:string; ownerId:string; recipientId:string; amountMinor:number; currency:'USD';
 environment:'sandbox'|'production'; accountId:string;
 sourceId:string; destinationId:string; requestId:string|null;
}>;
export type TransferStatus='draft'|'authorized'|'submitting'|'unknown'|'pending'|'settled'|'failed'|'returned'|'canceled';
export type TransferState=Readonly<{intent:TransferIntent;digest:string;status:TransferStatus;revision:number;
 authorizationId:string|null;authorizationExpiresAt:number|null;providerTransferId:string|null}>;
export type TransferAuthorization=Readonly<{id:string;ownerId:string;intentDigest:string;expiresAt:number}>;
export class WalletTransferRuleError extends Error {constructor(readonly code:string){super(code);}}
const refuse=(code:string):never=>{throw new WalletTransferRuleError(code);};
const uuid=(value:unknown)=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
export function transferIntent(value:TransferIntent):TransferIntent {
 if(!value||!['id','ownerId','recipientId','accountId','sourceId','destinationId'].every(key=>uuid(value[key as keyof TransferIntent]))||
  (value.requestId!==null&&!uuid(value.requestId))||value.ownerId===value.recipientId||value.sourceId===value.destinationId||
  value.currency!=='USD'||!Number.isSafeInteger(value.amountMinor)||value.amountMinor<1||value.amountMinor>1000000||
  !['sandbox','production'].includes(value.environment))return refuse('transfer_intent_invalid');
 // Copy an explicit field list; callers cannot smuggle execution flags into the intent.
 return Object.freeze({id:value.id,ownerId:value.ownerId,recipientId:value.recipientId,amountMinor:value.amountMinor,currency:value.currency,
  environment:value.environment,accountId:value.accountId,sourceId:value.sourceId,destinationId:value.destinationId,requestId:value.requestId});
}
export function transferDigest(value:TransferIntent):string {
 return createHash('sha256').update('OneWay.Wallet.TransferIntent.1\n'+JSON.stringify(transferIntent(value))).digest('hex');
}
export function draftTransfer(value:TransferIntent):TransferState {
 const intent=transferIntent(value);return Object.freeze({intent,digest:transferDigest(intent),status:'draft',revision:0,
  authorizationId:null,authorizationExpiresAt:null,providerTransferId:null});
}
function checked(state:TransferState){
 if(!state||transferDigest(state.intent)!==state.digest||!Number.isSafeInteger(state.revision)||state.revision<0||
  !['draft','authorized','submitting','unknown','pending','settled','failed','returned','canceled'].includes(state.status))refuse('transfer_state_invalid');
}
function advance(state:TransferState,changes:Partial<TransferState>):TransferState {
 if(state.revision===Number.MAX_SAFE_INTEGER)return refuse('transfer_revision_exhausted');
 return Object.freeze({...state,...changes,revision:state.revision+1});
}
/** This proof must come from a future server authentication verifier. Never
 * accept it as a request body, derive it from a local biometric result, or use
 * this domain function itself as evidence that payment execution is approved. */
export function authorizeTransfer(state:TransferState,proof:TransferAuthorization,now:number):TransferState {
 checked(state);
 if(state.status!=='draft')return refuse('transfer_not_draft');
 if(!proof||!uuid(proof.id)||proof.ownerId!==state.intent.ownerId||proof.intentDigest!==state.digest||
  !Number.isSafeInteger(now)||!Number.isSafeInteger(proof.expiresAt)||proof.expiresAt<=now||proof.expiresAt>now+300000)
  return refuse('transfer_authorization_invalid');
 return advance(state,{status:'authorized',authorizationId:proof.id,authorizationExpiresAt:proof.expiresAt});
}
/** Must be durably committed before submitting a provider request. A restart
 * after this point needs reconciliation, never an automatic second POST. */
export function beginTransferSubmission(state:TransferState,now:number):TransferState {
 checked(state);
 if(state.status!=='authorized'||!uuid(state.authorizationId)||!Number.isSafeInteger(now)||
  !Number.isSafeInteger(state.authorizationExpiresAt)||state.authorizationExpiresAt!<=now)return refuse('transfer_authorization_required');
 return advance(state,{status:'submitting'});
}
export function markTransferAmbiguous(state:TransferState):TransferState {
 checked(state);if(state.status==='unknown')return state;
 if(state.status!=='submitting')return refuse('transfer_not_submitting');
 return advance(state,{status:'unknown'});
}
/** Persist the returned resource ID before any follow-up network operation.
 * A creation response identifies a transfer; it is not settlement evidence. */
export function recordTransferSubmission(state:TransferState,providerTransferId:string):TransferState {
 checked(state);
 if(state.status!=='submitting'||!uuid(providerTransferId)||
  (state.providerTransferId!==null&&state.providerTransferId!==providerTransferId))return refuse('transfer_submission_mismatch');
 if(state.providerTransferId===providerTransferId)return state;
 return advance(state,{providerTransferId});
}
export function cancelTransfer(state:TransferState,ownerId:string):TransferState {
 checked(state);if(ownerId!==state.intent.ownerId)return refuse('transfer_not_owned');
 if(state.status==='canceled')return state;
 if(!['draft','authorized'].includes(state.status))return refuse('transfer_cannot_cancel');
 return advance(state,{status:'canceled',authorizationId:null,authorizationExpiresAt:null});
}
export type TransferObservation=Readonly<{intent:TransferIntent;providerTransferId:string;status:'pending'|'settled'|'failed'|'returned'}>;
/** A signed notification is a trigger for a provider read, not an observation.
 * The future reconciliation worker must supply authoritative, fully matched
 * provider resource data here. This reducer never changes a ledger balance. */
export function reconcileTransfer(state:TransferState,observation:TransferObservation):TransferState {
 checked(state);
 if(!observation||!uuid(observation.providerTransferId)||transferDigest(observation.intent)!==state.digest||
  !['pending','settled','failed','returned'].includes(observation.status)||
  (state.providerTransferId!==null&&state.providerTransferId!==observation.providerTransferId))return refuse('transfer_observation_mismatch');
 if(!['submitting','unknown','pending','settled','failed','returned'].includes(state.status))return refuse('transfer_not_submitted');
 const allowed:Record<string,string[]>={submitting:['pending','settled','failed','returned'],unknown:['pending','settled','failed','returned'],
  pending:['pending','settled','failed','returned'],settled:['settled','returned'],failed:['failed'],returned:['returned']};
 if(!allowed[state.status].includes(observation.status))return refuse('transfer_stale_observation');
 if(state.status===observation.status&&state.providerTransferId===observation.providerTransferId)return state;
 return advance(state,{status:observation.status,providerTransferId:observation.providerTransferId});
}
