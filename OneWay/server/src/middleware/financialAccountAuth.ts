// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import type {RequestHandler} from 'express';
import jwt from 'jsonwebtoken';
import {authMiddleware,type AuthenticatedRequest} from './auth';

type FinancialCredential={userId:string;passwordVersion:number|null};
/** Financial operations require the application's actual expiring HS256 session.
 * A valid signature without an expiry is not a payment credential. */
export function verifyFinancialCredential(header:unknown,secret=process.env.JWT_SECRET,now=Date.now()):FinancialCredential|null {
 if(typeof header!=='string'||!secret||!Number.isSafeInteger(now)||now<0)return null;
 const matched=/^Bearer ([^\s]{1,8192})$/.exec(header);if(!matched)return null;
 try{
  const claims=jwt.verify(matched[1],secret,{algorithms:['HS256'],clockTimestamp:Math.floor(now/1000)});
  if(!claims||typeof claims==='string'||typeof claims.sub!=='string'||
   !/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(claims.sub)||
   !Number.isSafeInteger(claims.exp)||claims.exp!<=Math.floor(now/1000)||
   (claims.pwd!==undefined&&claims.pwd!==null&&(!Number.isSafeInteger(claims.pwd)||claims.pwd<0)))return null;
  return{userId:claims.sub.toLowerCase(),passwordVersion:claims.pwd??null};
 }catch{return null;}
}

/** Financial data never accepts a development identity. The original verified
 * password epoch also has to match when an earlier epoch was cleared to null. */
export const financialAccountAuth:RequestHandler=(req,res,next)=>{
 const credential=verifyFinancialCredential(req.headers.authorization);
 if(!credential){res.status(401).json({ok:false,error:'financial_account_sign_in_required'});return;}
 void authMiddleware(req,res,error=>{
  if(error){next(error);return;}
  const authenticated=req as AuthenticatedRequest;
  if(authenticated.authMode!=='jwt'||authenticated.validatedPasswordVersion===undefined||authenticated.userId!==credential.userId){
   res.status(401).json({ok:false,error:'financial_account_sign_in_required'});return;
  }
  if(credential.passwordVersion!==authenticated.validatedPasswordVersion){
   res.status(401).json({ok:false,error:'session_expired'});return;
  }
  void (async()=>{
   // The generic guard checks accountStatus. Financial reads must also stop
   // when login is disabled, and must not race a reset after its first check.
   const {prisma}=require('../lib/db');
   const active=await prisma.user.findUnique({where:{id:authenticated.userId},select:{accountStatus:true,loginDisabledAt:true,publicProfileHiddenAt:true,passwordChangedAt:true}});
   if(!active||active.accountStatus!=='active'||active.loginDisabledAt||active.publicProfileHiddenAt){res.status(401).json({ok:false,error:'account_not_active'});return;}
   if((active.passwordChangedAt?.getTime()??null)!==authenticated.validatedPasswordVersion){res.status(401).json({ok:false,error:'session_expired'});return;}
   next();
  })().catch(next);
 }).catch(next);
};
