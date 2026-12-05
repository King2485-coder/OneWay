// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import express from 'express';

/** Express 4 must forward rejected financial handlers to a redacted response. */
export function walletFinancialRouter():express.Router {
 const router=express.Router();
 for(const method of ['get','post','put','patch','delete','head','options'] as const){
  const original=(router[method] as Function).bind(router);
  (router as any)[method]=(path:any,...handlers:any[])=>original(path,...handlers.map(wrap));
 }
 return router;
}
function wrap(handler:any):any {
 if(Array.isArray(handler))return handler.map(wrap);
 if(typeof handler!=='function'||handler.length===4)return handler;
 return (req:express.Request,res:express.Response,next:express.NextFunction)=>{
  try{Promise.resolve(handler(req,res,next)).catch(next);}catch(error){next(error);}
 };
}
export const walletFinancialErrorBoundary:express.ErrorRequestHandler=(_error,_req,res,next)=>{
 if(res.headersSent){next(_error);return;}
 res.status(503).json({ok:false,error:'wallet_service_temporarily_unavailable',message:'Wallet is temporarily unavailable. Try again later.'});
};
