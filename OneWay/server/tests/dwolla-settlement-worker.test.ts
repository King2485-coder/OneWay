import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {startDwollaSettlementWorker} from '../src/services/wallet/DwollaSettlementWorker';
const configured={ONEWAY_DWOLLA_ENVIRONMENT:'sandbox',ONEWAY_DWOLLA_ACCOUNT_ID:randomUUID(),ONEWAY_DWOLLA_CLIENT_ID:'test-client',
 ONEWAY_DWOLLA_CLIENT_SECRET:'test-secret',ONEWAY_DWOLLA_WEBHOOK_SECRET:randomBytes(48).toString('hex')};
test('settlement worker stays closed for production, missing keys, malformed binding or absent secret',async()=>{
 for(const env of [{},{...configured,ONEWAY_DWOLLA_ENVIRONMENT:'production',ONEWAY_DWOLLA_LIVE_ENABLED:'true'},
  {...configured,ONEWAY_DWOLLA_ACCOUNT_ID:'unknown'},{...configured,ONEWAY_DWOLLA_WEBHOOK_SECRET:''},
  {...configured,ONEWAY_DWOLLA_CLIENT_SECRET:''}]){
  let calls=0;const worker=startDwollaSettlementWorker({} as any,{runImmediately:false,environment:()=>env,encryptionReady:()=>true,
   clientFactory:()=>{calls++;throw Error();},runBatch:async()=>{calls++;return{} as any;}});
  try{assert.equal((await worker.run()).ran,false);assert.equal(calls,0);}finally{worker.stop();}
 }
 let calls=0;const worker=startDwollaSettlementWorker({} as any,{runImmediately:false,environment:()=>configured,encryptionReady:()=>false,
  clientFactory:()=>{calls++;throw Error();}});
 try{assert.equal((await worker.run()).ran,false);assert.equal(calls,0);}finally{worker.stop();}
});
test('overlapping refreshes share one read-only batch and stop prevents new work',async()=>{
 let release!:()=>void,calls=0,factories=0;
 const hold=new Promise<void>(done=>{release=done;});
 const worker=startDwollaSettlementWorker({} as any,{runImmediately:false,environment:()=>configured,encryptionReady:()=>true,
  clientFactory:config=>{factories++;assert.equal(config.environment,'sandbox');assert.equal(config.allowSandboxMutations,false);return{} as any;},
  runBatch:async(_db,setup,_client,options)=>{calls++;assert.equal(setup.accountId,configured.ONEWAY_DWOLLA_ACCOUNT_ID);assert.equal(options?.limit,20);await hold;return{} as any;}});
 try{
  const first=worker.run(),second=worker.run();assert.equal(first,second);assert.equal(calls,1);release();
  assert.equal((await first).ran,true);assert.equal((await worker.run()).ran,true);assert.equal(calls,2);assert.equal(factories,1);
  worker.stop();assert.equal((await worker.run()).ran,false);assert.equal(calls,2);
 }finally{release();worker.stop();}
});
test('failed reads defer safely without replaying a transfer or leaking provider detail',async()=>{
 let reports=0,calls=0,notices=0;const worker=startDwollaSettlementWorker({} as any,{runImmediately:false,environment:()=>configured,encryptionReady:()=>true,
  clientFactory:()=>({} as any),runBatch:async()=>{calls++;throw Error('sensitive provider response');},onError:()=>{reports++;},deliverNotices:async()=>{notices++;}});
 try{assert.equal((await worker.run()).ran,false);assert.equal(calls,1);assert.equal(reports,1);assert.equal(notices,1);}
 finally{worker.stop();}
});
test('slow alert delivery cannot block settlement reads or start competing alert batches',async()=>{
 let settlements=0,notices=0,release!:()=>void;
 const held=new Promise<void>(done=>{release=done;});
 const worker=startDwollaSettlementWorker({} as any,{runImmediately:false,environment:()=>configured,encryptionReady:()=>true,
  clientFactory:()=>({} as any),runBatch:async()=>{settlements++;return{} as any;},deliverNotices:async()=>{notices++;await held;}});
 try{
  assert.equal((await worker.run()).ran,true);assert.equal((await worker.run()).ran,true);
  assert.equal(settlements,2);assert.equal(notices,1);
 }finally{release();worker.stop();}
});
