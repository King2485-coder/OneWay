// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {draftTransfer,transferDigest,authorizeTransfer,beginTransferSubmission,markTransferAmbiguous,cancelTransfer,reconcileTransfer,type TransferIntent} from '../src/services/wallet/WalletTransferLifecycle';
const intent=():TransferIntent=>({id:randomUUID(),ownerId:randomUUID(),recipientId:randomUUID(),amountMinor:1234,currency:'USD',environment:'sandbox',accountId:randomUUID(),sourceId:randomUUID(),destinationId:randomUUID(),requestId:null});
const now=1000000;
const authorized=()=>{const draft=draftTransfer(intent());return authorizeTransfer(draft,{id:randomUUID(),ownerId:draft.intent.ownerId,intentDigest:draft.digest,expiresAt:now+10000},now);};
test('intent snapshots are copied and immutable, with exact canonical field-order digests',()=>{
 const input=intent(),state=draftTransfer(input);input.amountMinor=999;
 assert.equal(state.intent.amountMinor,1234);assert.ok(Object.isFrozen(state.intent));
 assert.equal(state.digest,transferDigest({...state.intent}));
 assert.notEqual(state.digest,transferDigest({...state.intent,amountMinor:1235}));
 assert.equal((state as any).executionEnabled,undefined);
});
test('invalid amounts, identities, currency and environment cannot become drafts',()=>{
 const base=intent();
 for(const changed of [{amountMinor:0},{amountMinor:1.5},{amountMinor:1000001},{amountMinor:Infinity},{ownerId:base.recipientId},{destinationId:base.sourceId},{currency:'EUR'},{environment:'live'},{sourceId:'bank-name'},{requestId:'invalid'}])
  assert.throws(()=>draftTransfer({...base,...changed} as any),{code:'transfer_intent_invalid'});
});
test('authorization is bound to the payer and complete intent and has a short expiry',()=>{
 const d=draftTransfer(intent()),proof={id:randomUUID(),ownerId:d.intent.ownerId,intentDigest:d.digest,expiresAt:now+10000};
 for(const changed of [{ownerId:d.intent.recipientId},{intentDigest:transferDigest({...d.intent,amountMinor:1})},{expiresAt:now},{expiresAt:now+300001},{id:'biometric-success'}])
  assert.throws(()=>authorizeTransfer(d,{...proof,...changed},now),{code:'transfer_authorization_invalid'});
 assert.throws(()=>beginTransferSubmission(d,now),{code:'transfer_authorization_required'});
 assert.throws(()=>beginTransferSubmission(authorizeTransfer(d,proof,now),proof.expiresAt),{code:'transfer_authorization_required'});
});
test('ambiguous submission cannot be resubmitted or canceled as if nothing happened',()=>{
 const s=beginTransferSubmission(authorized(),now),unknown=markTransferAmbiguous(s);
 assert.equal(unknown.status,'unknown');assert.equal(markTransferAmbiguous(unknown),unknown);
 for(const state of [s,unknown]){
  assert.throws(()=>beginTransferSubmission(state,now),{code:'transfer_authorization_required'});
  assert.throws(()=>cancelTransfer(state,state.intent.ownerId),{code:'transfer_cannot_cancel'});
 }
});
test('owner cancellation clears approval and cannot be resurrected by provider events',()=>{
 const a=authorized();assert.throws(()=>cancelTransfer(a,a.intent.recipientId),{code:'transfer_not_owned'});
 const c=cancelTransfer(a,a.intent.ownerId);assert.equal(c.authorizationId,null);assert.equal(c.authorizationExpiresAt,null);
 assert.equal(cancelTransfer(c,c.intent.ownerId),c);
 assert.throws(()=>reconcileTransfer(c,{intent:c.intent,providerTransferId:randomUUID(),status:'settled'}),{code:'transfer_not_submitted'});
});
test('observations require the exact account, environment, parties, funding sources and cents',()=>{
 const s=beginTransferSubmission(authorized(),now),id=randomUUID();
 for(const changed of [{accountId:randomUUID()},{environment:'production'},{amountMinor:1},{sourceId:randomUUID()},{destinationId:randomUUID()},{recipientId:randomUUID()},{requestId:randomUUID()}])
  assert.throws(()=>reconcileTransfer(s,{intent:{...s.intent,...changed} as any,providerTransferId:id,status:'settled'}),{code:'transfer_observation_mismatch'});
 const pending=reconcileTransfer(s,{intent:s.intent,providerTransferId:id,status:'pending'});
 assert.throws(()=>reconcileTransfer(pending,{intent:s.intent,providerTransferId:randomUUID(),status:'settled'}),{code:'transfer_observation_mismatch'});
});
test('out-of-order settlement and late returns cannot double-credit or resurrect a transfer',()=>{
 const s=markTransferAmbiguous(beginTransferSubmission(authorized(),now)),providerTransferId=randomUUID();
 const observe=(state:typeof s,status:'pending'|'settled'|'failed'|'returned')=>reconcileTransfer(state,{intent:s.intent,providerTransferId,status});
 const paid=observe(s,'settled');assert.equal(observe(paid,'settled'),paid);
 assert.throws(()=>observe(paid,'pending'),{code:'transfer_stale_observation'});
 const returned=observe(paid,'returned');assert.equal(observe(returned,'returned'),returned);
 assert.throws(()=>observe(returned,'settled'),{code:'transfer_stale_observation'});
 const earlyReturn=observe(s,'returned');assert.equal(earlyReturn.status,'returned');
 const failed=observe(s,'failed');assert.throws(()=>observe(failed,'settled'),{code:'transfer_stale_observation'});
});
test('mutating authenticated intent metadata is detected before lifecycle changes',()=>{
 const s=authorized(),forged={...s,intent:{...s.intent,amountMinor:999}};
 assert.throws(()=>beginTransferSubmission(forged,now),{code:'transfer_state_invalid'});
 assert.throws(()=>cancelTransfer(forged,s.intent.ownerId),{code:'transfer_state_invalid'});
});
