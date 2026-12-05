// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {verifyDwollaConnection} from '../src/services/wallet/verifyDwollaConnection';
import {DwollaWalletClient} from '../src/services/wallet/DwollaWalletClient';

test('pinned sandbox identity is verified without webhook credentials or field-encryption admission',async()=>{
 const accountId=randomUUID(),calls:{path:string;method:string}[]=[];
 const env={ONEWAY_DWOLLA_ENVIRONMENT:'sandbox',ONEWAY_DWOLLA_ACCOUNT_ID:accountId,
  ONEWAY_DWOLLA_CLIENT_ID:'synthetic-application',ONEWAY_DWOLLA_CLIENT_SECRET:'synthetic-private-secret',
  FIELD_ENCRYPTION_ENABLED:'false'};
 const result=await verifyDwollaConnection(env,config=>{
  assert.equal(config.allowSandboxMutations,false);
  assert.equal(config.environment,'sandbox');assert.equal(config.accountId,accountId);
  const client=new DwollaWalletClient({...config,fetch:async(input,init)=>{
   const url=new URL(String(input));assert.equal(url.origin,'https://api-sandbox.dwolla.com');
   calls.push({path:url.pathname,method:init?.method??'GET'});
   if(url.pathname==='/token')return new Response(JSON.stringify({access_token:'synthetic-token',token_type:'Bearer',expires_in:3599}),{status:200});
   if(url.pathname==='/')return new Response(JSON.stringify({_links:{account:{href:url.origin+'/accounts/'+accountId}}}),{status:200});
   throw new Error('Unexpected business-resource request');
  }});
  return client;
 });
 assert.deepEqual(calls,[{path:'/token',method:'POST'},{path:'/',method:'GET'}]);
 assert.equal(result.accountBindingVerified,true);assert.equal(result.executionEnabled,false);
 assert.equal(JSON.stringify(result).includes(accountId),false);assert.equal(JSON.stringify(result).includes(env.ONEWAY_DWOLLA_CLIENT_SECRET),false);
});

test('an absent or wrong pinned identity is not replaced by provider discovery',async()=>{
 const accountId=randomUUID(),env={ONEWAY_DWOLLA_ENVIRONMENT:'sandbox',ONEWAY_DWOLLA_ACCOUNT_ID:accountId,
  ONEWAY_DWOLLA_CLIENT_ID:'synthetic',ONEWAY_DWOLLA_CLIENT_SECRET:'synthetic'};
 for(const changed of [{ONEWAY_DWOLLA_ACCOUNT_ID:''},{ONEWAY_DWOLLA_ACCOUNT_ID:'application-key'},{ONEWAY_DWOLLA_ENVIRONMENT:'live'}]){
  let called=false;
  await assert.rejects(verifyDwollaConnection({...env,...changed},()=>{called=true;throw new Error('Must not connect');}),{code:'dwolla_connection_not_ready'});
  assert.equal(called,false);
 }
 for(const changed of [{ONEWAY_DWOLLA_CLIENT_ID:''},{ONEWAY_DWOLLA_CLIENT_SECRET:''}]){
  let called=false;
  await assert.rejects(verifyDwollaConnection({...env,...changed},()=>{called=true;throw new Error('Must not connect');}),{code:'dwolla_not_configured'});
  assert.equal(called,false);
 }
 await assert.rejects(verifyDwollaConnection(env,()=>({verifyAccountBinding:async()=>({environment:'sandbox',accountId:randomUUID()})})),{code:'dwolla_binding_mismatch'});
 await assert.rejects(verifyDwollaConnection(env,()=>({verifyAccountBinding:async()=>({environment:'production',accountId})})),{code:'dwolla_binding_mismatch'});
});
