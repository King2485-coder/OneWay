// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DwollaWalletClient,DwollaWalletError} from '../src/services/wallet/DwollaWalletClient';
const origin='https://api-sandbox.dwolla.com',account=randomUUID(),main=randomUUID(),debit=randomUUID(),credit=randomUUID(),bank=randomUUID(),customer=randomUUID();
const json=(v:unknown)=>new Response(JSON.stringify(v),{status:200});
function fixture(resource:(url:URL)=>unknown){const calls:{url:URL;method:string}[]=[];const client=new DwollaWalletClient({environment:'sandbox',accountId:account,clientId:'synthetic-client',clientSecret:'synthetic-secret',fetch:async(input,init)=>{const url=new URL(String(input));assert.equal(url.origin,origin);assert.equal(init?.redirect,'error');calls.push({url,method:init?.method??'GET'});if(url.pathname==='/token'){assert.equal(new Headers(init?.headers).get('Accept'),'application/json');return json({access_token:'synthetic-token',token_type:'Bearer',expires_in:3599});}assert.equal(init?.method,'GET');assert.equal(new Headers(init?.headers).get('Accept'),'application/vnd.dwolla.v1.hal+json');if(url.pathname==='/')return json({_links:{account:{href:origin+'/accounts/'+account}}});return json(resource(url));}});return{client,calls};}
const transfer=()=>({id:main,status:'processed',amount:{value:'1.00',currency:'USD'},correlationId:randomUUID(),_links:{self:{href:origin+'/transfers/'+main},source:{href:origin+'/customers/'+customer},destination:{href:origin+'/customers/'+randomUUID()},'source-funding-source':{href:origin+'/funding-sources/'+bank},'destination-funding-source':{href:origin+'/funding-sources/'+randomUUID()},'funding-transfer':{href:origin+'/transfers/'+debit},'funded-transfer':{href:origin+'/transfers/'+credit}}});
test('readonly transfer parser preserves reciprocal chain IDs and rejects foreign or untyped extra transfer links',async()=>{
 const f=fixture(()=>transfer()),value=await f.client.getTransfer(main);assert.equal(value.fundingTransferId,debit);assert.equal(value.fundedTransferId,credit);assert.equal(value.sourceCustomerId,customer);assert.equal(value.sourceFundingSourceId,bank);assert.ok(f.calls.every(c=>c.method==='GET'||c.url.pathname==='/token'));
 for(const modify of [(v:any)=>v._links['funded-transfer'].href='https://api.dwolla.com/transfers/'+credit,(v:any)=>v._links['unexpected-leg']={href:origin+'/transfers/'+randomUUID()}]){const raw=transfer();modify(raw);const bad=fixture(()=>raw);await assert.rejects(bad.client.getTransfer(main),e=>e instanceof DwollaWalletError);}
});
test('historical membership uses explicit removed=true; removed banks are never authorized for new transfer execution',async()=>{
 const raw={_links:{},_embedded:{'funding-sources':[{id:bank,status:'unverified',type:'bank',name:'Synthetic returned bank',removed:true}]}},f=fixture(url=>{assert.ok(['?removed=true','?removed=false'].includes(url.search));return raw;});
 const owned=await f.client.listFundingSources(customer,true);assert.equal(owned[0].customerId,customer);assert.equal(owned[0].removed,true);assert.equal(f.calls.at(-1)!.url.search,'?removed=true');
 await assert.rejects(f.client.assertFundingSourceBelongsToCustomer(bank,customer),{code:'dwolla_funding_source_not_owned'});assert.equal(f.calls.at(-1)!.url.search,'?removed=false');
 const bad=fixture(()=>raw);await assert.rejects(bad.client.listFundingSources(customer,'true' as any),{code:'dwolla_invalid_configuration'});assert.equal(bad.calls.length,0);
});
test('ACH failure read requires canonical exact failure resource, code, failed bank and customer',async()=>{
 const raw=()=>({code:'R03',_links:{self:{href:origin+'/transfers/'+credit+'/failure'},'failed-funding-source':{href:origin+'/funding-sources/'+bank},customer:{href:origin+'/customers/'+customer}}});
 const f=fixture(()=>raw());assert.deepEqual(await f.client.getTransferFailure(credit),{transferId:credit,code:'R03',failedFundingSourceId:bank,customerId:customer});
 for(const modify of [(v:any)=>v.code='R03-late',(v:any)=>v._links.self.href=origin+'/transfers/'+main+'/failure',(v:any)=>v._links['failed-funding-source'].href='https://evil.test/funding-sources/'+bank,(v:any)=>delete v._links.customer]){const value=raw();modify(value);const bad=fixture(()=>value);await assert.rejects(bad.client.getTransferFailure(credit),e=>e instanceof DwollaWalletError);}
});
test('actual removed-only true collection cannot hide active bank ownership during recovery',async()=>{
 const balance=randomUUID(),active=[{id:bank,type:'bank',status:'verified',name:'Actual-shape synthetic bank',removed:false},{id:balance,type:'balance',status:'verified',name:'Balance',removed:false}];
 const f=fixture(url=>({_links:{customer:{href:origin+'/customers/'+customer}},_embedded:{'funding-sources':url.search==='?removed=false'?active:[]}}));
 const sources=await f.client.listFundingSources(customer,true);assert.deepEqual(sources.map(s=>s.id),[bank,balance]);assert.ok(sources.every(s=>s.customerId===customer&&!s.removed));assert.deepEqual(f.calls.filter(c=>c.url.pathname.endsWith('/funding-sources')).map(c=>c.url.search),['?removed=false','?removed=true']);assert.ok(f.calls.every(c=>c.method==='GET'||c.url.pathname==='/token'));
});
test('historical union retains active and removed banks and deduplicates identical cross-page records',async()=>{
 const old=randomUUID(),active={id:bank,type:'bank',status:'verified',name:'Synthetic active bank',removed:false},removed={id:old,type:'bank',status:'unverified',name:'Synthetic returned bank',removed:true};
 const f=fixture(url=>({_embedded:{'funding-sources':url.search==='?removed=false'?[active]:[active,removed]}}));
 const sources=await f.client.listFundingSources(customer,true);assert.equal(sources.length,2);assert.equal(sources[0].removed,false);assert.equal(sources[1].removed,true);assert.ok(sources.every(s=>s.customerId===customer));
 const setup=fixture(url=>{assert.equal(url.search,'?removed=false');return{_embedded:{'funding-sources':[active]}};});await setup.client.listFundingSources(customer);assert.equal(setup.calls.filter(c=>c.url.pathname.endsWith('/funding-sources')).length,1);
});
test('historical union rejects conflicts, duplicate pages, malformed pagination, foreign owners and oversized union',async()=>{
 const entry={id:bank,type:'bank',status:'verified',name:'Synthetic bank',removed:false};
 for(const historical of [
  {_embedded:{'funding-sources':[{...entry,removed:true}]}},
  {_embedded:{'funding-sources':[{...entry,name:'Different same-ID bank'}]}},
  {_embedded:{'funding-sources':[entry,entry]}},
  {_links:{next:{}},_embedded:{'funding-sources':[]}},
  {_links:{next:null},_embedded:{'funding-sources':[]}},
  {total:1,_embedded:{'funding-sources':[]}},
  {_links:{customer:{href:origin+'/customers/'+randomUUID()}},_embedded:{'funding-sources':[]}},
  {_embedded:{'funding-sources':[{...entry,_links:{customer:{href:origin+'/customers/'+randomUUID()}}}]}},
  {_embedded:{'funding-sources':Array.from({length:200},()=>({...entry,id:randomUUID(),removed:true}))}},
 ]){
  const f=fixture(url=>url.search==='?removed=false'?{_embedded:{'funding-sources':[entry]}}:historical);await assert.rejects(f.client.listFundingSources(customer,true),e=>e instanceof DwollaWalletError);assert.ok(f.calls.every(c=>c.method==='GET'||c.url.pathname==='/token'));
 }
 for(const badActive of [{_links:{next:{}},_embedded:{'funding-sources':[entry]}},{_embedded:{'funding-sources':[entry,entry]}}]){
  const f=fixture(()=>badActive);await assert.rejects(f.client.listFundingSources(customer,true));assert.equal(f.calls.filter(c=>c.url.pathname.endsWith('/funding-sources')).length,1);
 }
});
