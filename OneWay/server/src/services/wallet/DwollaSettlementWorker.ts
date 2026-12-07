// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import type {PrismaClient} from '@prisma/client';
import {DwollaWalletClient,type DwollaWalletClientConfig} from './DwollaWalletClient';
import {requireDwollaWebhookSetup} from './DwollaWebhookInbox';
import {runDwollaSettlementBatch} from './DwollaSettlementReconciliation';
import {isFieldEncryptionEnabled} from '../privacy/EncryptionService';
import {logger} from '../../lib/logger';

type Options={environment?:()=>NodeJS.ProcessEnv;encryptionReady?:()=>boolean;clock?:()=>number;
 clientFactory?:(config:DwollaWalletClientConfig)=>DwollaWalletClient;runBatch?:typeof runDwollaSettlementBatch;
 runImmediately?:boolean;onError?:()=>void;deliverNotices?:()=>Promise<unknown>};
/** Read-only sandbox catch-up. It grants no customer admission or transfer
 * execution. Durable per-record leases also protect independent instances. */
export function startDwollaSettlementWorker(db:PrismaClient,options:Options={}){
 let stopped=false,inFlight:Promise<{ran:boolean}>|null=null,noticeInFlight:Promise<unknown>|null=null;
 let cached:{key:string;client:DwollaWalletClient}|null=null;
 const environment=options.environment??(()=>process.env),encrypted=options.encryptionReady??isFieldEncryptionEnabled;
 const factory=options.clientFactory??(config=>new DwollaWalletClient(config));
 const runBatch=options.runBatch??runDwollaSettlementBatch;
 function deliverNotices(){
  if(stopped||noticeInFlight||!options.deliverNotices)return;
  // A slow notification provider must not delay authoritative settlement reads.
  noticeInFlight=Promise.resolve().then(options.deliverNotices).catch(()=>{
   if(options.onError)options.onError();else logger.warn({provider:'dwolla',environment:'sandbox'},'[wallet] alert delivery deferred');
  }).finally(()=>{noticeInFlight=null;});
 }
 function run():Promise<{ran:boolean}>{
  if(stopped)return Promise.resolve({ran:false});
  if(inFlight)return inFlight;
  inFlight=(async()=>{
   const env=environment();
   // Production remains closed even if a configuration flag is mis-set.
   if(env.ONEWAY_DWOLLA_ENVIRONMENT!=='sandbox'||!encrypted())return{ran:false};
   let setup;try{setup=requireDwollaWebhookSetup(env,true);}catch{return{ran:false};}
   if(!env.ONEWAY_DWOLLA_CLIENT_ID?.trim()||!env.ONEWAY_DWOLLA_CLIENT_SECRET)return{ran:false};
   const config:DwollaWalletClientConfig={environment:'sandbox',accountId:setup.accountId,
    clientId:env.ONEWAY_DWOLLA_CLIENT_ID.trim(),clientSecret:env.ONEWAY_DWOLLA_CLIENT_SECRET,allowSandboxMutations:false};
   const key=JSON.stringify(config);
   if(!cached||cached.key!==key)cached={key,client:factory(config)};
   try{await runBatch(db,setup,cached.client,{limit:20,clock:options.clock??Date.now});}
   finally{deliverNotices();}
   return{ran:true};
  })().catch(()=>{
   // Neither provider payloads nor credentials belong in operational logs.
   if(options.onError)options.onError();else logger.warn({provider:'dwolla',environment:'sandbox'},'[wallet] settlement refresh deferred');
   return{ran:false};
  }).finally(()=>{inFlight=null;});
  return inFlight;
 }
 const timer=setInterval(()=>{void run();},30000);timer.unref?.();
 if(options.runImmediately!==false)void run();
 return{run,stop(){stopped=true;clearInterval(timer);cached=null;}};
}
