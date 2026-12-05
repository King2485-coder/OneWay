// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import type {RequestHandler} from 'express';
import jwt from 'jsonwebtoken';
import {authMiddleware,type AuthenticatedRequest} from './auth';

/** Financial data never accepts a development identity. The original verified
 * password epoch also has to match when an earlier epoch was cleared to null. */
export const financialAccountAuth:RequestHandler=(req,res,next)=>{
 void authMiddleware(req,res,error=>{
  if(error){next(error);return;}
  const authenticated=req as AuthenticatedRequest;
  if(authenticated.authMode!=='jwt'||authenticated.validatedPasswordVersion===undefined){
   res.status(401).json({ok:false,error:'financial_account_sign_in_required'});return;
  }
  // The general middleware has already verified this exact bearer signature.
  const token=String(req.headers.authorization||'').replace(/^Bearer\s+/i,'');
  const claims=jwt.decode(token);
  if(!claims||typeof claims==='string'||(claims.pwd!==undefined&&claims.pwd!==null&&typeof claims.pwd!=='number')||
     (claims.pwd??null)!==authenticated.validatedPasswordVersion){
   res.status(401).json({ok:false,error:'session_expired'});return;
  }
  void (async()=>{
   // The generic guard checks accountStatus. Financial reads must also stop
   // when login is disabled, and must not race a reset after its first check.
   const {prisma}=require('../lib/db');
   const active=await prisma.user.findUnique({where:{id:authenticated.userId},select:{accountStatus:true,loginDisabledAt:true,passwordChangedAt:true}});
   if(!active||active.accountStatus!=='active'||active.loginDisabledAt){res.status(401).json({ok:false,error:'account_not_active'});return;}
   if((active.passwordChangedAt?.getTime()??null)!==authenticated.validatedPasswordVersion){res.status(401).json({ok:false,error:'session_expired'});return;}
   next();
  })().catch(next);
 }).catch(next);
};
