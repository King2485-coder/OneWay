// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import express,{type RequestHandler} from 'express';
import type {PrismaClient} from '@prisma/client';
import {financialAccountAuth} from '../middleware/financialAccountAuth';
import {isFieldEncryptionEnabled} from '../services/privacy/EncryptionService';
import {DwollaPreparationError,dwollaPreparationReadiness,requireDwollaWebhookSetup,receiveDwollaWebhook} from '../services/wallet/DwollaWebhookInbox';

type Dependencies={db:PrismaClient;environment?:()=>NodeJS.ProcessEnv;encryptionReady?:()=>boolean;clock?:()=>number};
export function dwollaWalletWebhookRouter(deps:Dependencies){
 const router=express.Router(),environment=deps.environment??(()=>process.env),encrypted=deps.encryptionReady??isFieldEncryptionEnabled;
 router.post('/',express.raw({type:['application/json','application/vnd.dwolla.v1.hal+json'],limit:65536}),(req,res,next)=>{
  void (async()=>{
   res.set('Cache-Control','no-store');
   const setup=requireDwollaWebhookSetup(environment(),encrypted());
   if(!Buffer.isBuffer(req.body))throw new DwollaPreparationError(415,'dwolla_raw_json_required');
   const header=req.headers['x-request-signature-sha-256'];
   const result=await receiveDwollaWebhook(deps.db,setup,req.body,typeof header==='string'?header:undefined,(deps.clock??Date.now)());
   res.status(result.duplicate?200:202).json(result);
  })().catch(next);
 });
 router.use(((error,_req,res,_next)=>{
  if(error instanceof DwollaPreparationError){res.status(error.status).json({error:error.code});return;}
  if(error?.type==='entity.too.large'){res.status(413).json({error:'dwolla_event_too_large'});return;}
  res.status(503).json({error:'dwolla_notification_temporarily_unavailable'});
 }) as express.ErrorRequestHandler);
 return router;
}
export function dwollaWalletReadinessRouter(deps:Omit<Dependencies,'db'>&{authenticate?:RequestHandler}={}){
 const router=express.Router();router.use(deps.authenticate??financialAccountAuth);
 router.get('/readiness',(_req,res)=>{
  res.set('Cache-Control','private, no-store');
  res.json({ok:true,readiness:dwollaPreparationReadiness((deps.environment??(()=>process.env))(),(deps.encryptionReady??isFieldEncryptionEnabled)())});
 });return router;
}
