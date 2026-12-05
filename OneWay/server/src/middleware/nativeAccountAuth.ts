// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import type {RequestHandler} from 'express';
import type {AuthenticatedRequest} from './auth';

/** Encryption identities belong to server-authenticated accounts. General app
 * development bearers must not create/replace encryption directories, even on
 * a development backend. Isolated relay fixtures inject their own authenticator
 * and are not mounted by the production entry point. */
export function nativeAccountAuthentication(authenticate:RequestHandler):RequestHandler {
  return (req,res,next)=>{
    try {
      const result=authenticate(req,res,error=>{
        if(error){next(error);return;}
        const actor=req as AuthenticatedRequest;
        if(actor.authMode!=='jwt'||!actor.userId){res.status(401).json({error:'native_account_sign_in_required'});return;}
        next();
      });
      if(result&&typeof (result as Promise<unknown>).catch==='function')
        void (result as Promise<unknown>).catch(next);
    } catch(error){next(error);}
  };
}
