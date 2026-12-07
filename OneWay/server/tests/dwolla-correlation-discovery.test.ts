import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DwollaWalletClient} from '../src/services/wallet/DwollaWalletClient';
const account=randomUUID(),owner=randomUUID(),peer=randomUUID(),correlation=randomUUID(),source=randomUUID(),destination=randomUUID();
const origin='https://api-sandbox.dwolla.com',main=randomUUID(),debit=randomUUID();
const json=(data:unknown)=>new Response(JSON.stringify(data),{status:200,headers:{'Content-Type':'application/json'}});
const resource=(id:string)=>({id,status:'pending',amount:{value:'1.00',currency:'USD'},correlationId:correlation,
 _links:{self:{href:origin+'/transfers/'+id},source:{href:origin+'/customers/'+owner},destination:{href:origin+'/customers/'+peer},
 'source-funding-source':{href:origin+'/funding-sources/'+source},'destination-funding-source':{href:origin+'/funding-sources/'+destination}}});
const list=()=>({total:2,_embedded:{transfers:[resource(main),resource(debit)]},_links:{}});
function fixture(collection:unknown=list(),mutate?:(value:any)=>any){
 const calls:{path:string;method:string}[]=[];
 const client=new DwollaWalletClient({environment:'sandbox',accountId:account,clientId:'fixture-client',clientSecret:'fixture-secret',
  fetch:async(input,init)=>{const url=new URL(String(input));assert.equal(url.origin,origin);assert.equal(init?.redirect,'error');calls.push({path:url.pathname,method:init?.method??'GET'});
   if(url.pathname==='/token')return json({access_token:'test-token',token_type:'bearer',expires_in:3600});
   if(url.pathname==='/')return json({_links:{account:{href:origin+'/accounts/'+account}}});
   if(url.pathname===`/customers/${owner}/transfers`){assert.equal(url.searchParams.get('correlationId'),correlation);assert.equal(url.searchParams.get('limit'),'10');return json(collection);}
   assert.match(url.pathname,/^\/transfers\//);const value=resource(url.pathname.split('/')[2]);return json(mutate?mutate(value):value);
  }});
 return{client,calls};
}
test('correlation recovery fetches each exact owned candidate and never posts a transfer',async()=>{
 const f=fixture(),values=await f.client.listCustomerTransfers(owner,correlation);
 assert.deepEqual(values.map(v=>v.id),[main,debit]);assert.ok(values.every(v=>v.correlationId===correlation));
 assert.equal(f.calls.filter(c=>c.method==='POST').length,1);assert.equal(f.calls.find(c=>c.method==='POST')!.path,'/token');
});
test('missing counts, pagination, duplicate identifiers and oversized searches cannot prove uniqueness',async()=>{
 for(const data of [
  {...list(),total:undefined},{...list(),total:'2'},{...list(),total:1},{...list(),total:2.5},
  {...list(),_links:{next:null}},{...list(),_links:{next:{href:''}}},
  {total:2,_embedded:{transfers:[resource(main),resource(main)]}},
  {total:11,_embedded:{transfers:Array.from({length:11},()=>resource(randomUUID()))}},
 ]){
  const f=fixture(data);await assert.rejects(f.client.listCustomerTransfers(owner,correlation),{code:'dwolla_incomplete_transfer_search'});
  assert.equal(f.calls.some(c=>c.path.startsWith('/transfers/')),false);
 }
});
test('foreign or changed correlations and customer membership are refused after authoritative reads',async()=>{
 const changedList=list();changedList._embedded.transfers[0].correlationId=randomUUID();
 await assert.rejects(fixture(changedList).client.listCustomerTransfers(owner,correlation),{code:'dwolla_transfer_search_mismatch'});
 for(const mutate of [
  (v:any)=>({...v,correlationId:randomUUID()}),
  (v:any)=>({...v,_links:{...v._links,source:{href:origin+'/customers/'+randomUUID()},destination:{href:origin+'/customers/'+randomUUID()}}}),
 ])await assert.rejects(fixture(list(),mutate).client.listCustomerTransfers(owner,correlation),{code:'dwolla_transfer_search_mismatch'});
});
test('zero authoritative results remain empty and malformed input never reaches the provider',async()=>{
 const f=fixture({total:0,_embedded:{transfers:[]}});assert.deepEqual(await f.client.listCustomerTransfers(owner,correlation),[]);
 const before=f.calls.length;await assert.rejects(f.client.listCustomerTransfers(owner,correlation+'?other=true'),{code:'dwolla_invalid_identifier'});
 assert.equal(f.calls.length,before);
});
