import {createHash} from 'node:crypto';
import {createStandardSessionSetup, STANDARD_SESSION_PATHS} from './session-bootstrap.mjs';
import {bearer, UUID, createContext, fixedOrigin} from './admitted-context.mjs';
import {requireDurableSessionRegistry} from './durable-session-registry.mjs';
import {requireDurablePolicyGuard} from '../policy/durable-policy-guard.mjs';
const sha = value => createHash('sha256').update(value).digest('hex');
const selection=Object.freeze({id:true,accountStatus:true,loginDisabledAt:true,publicProfileHiddenAt:true,passwordChangedAt:true,updatedAt:true});
const milliseconds = value => value instanceof Date && Number.isSafeInteger(value.getTime()) ? value.getTime() : null;

/** Exact existing Prisma User metadata only; no password/identity/private store
 * field is selected. State versions come from actual database timestamps. */
export function createOneWaySessionReaders({db,registry,now=()=>Date.now()}={}) {
  const metadata=async ownerID=>{
    if(!UUID.test(ownerID??'') || typeof db?.user?.findUnique!=='function')return null;
    try{return await db.user.findUnique({where:{id:ownerID},select:selection});}catch{return null;}
  };
  return {
    async readAccount(ownerID){
      const value=await metadata(ownerID);
      return value?.id===ownerID ? {id:value.id,accountStatus:value.accountStatus,loginDisabledAt:value.loginDisabledAt,
        publicProfileHiddenAt:value.publicProfileHiddenAt}:null;
    },
    async readSessionState(ownerID,_oneWaySessionID){
      const value=await metadata(ownerID),version=milliseconds(value?.updatedAt),epoch=value?.passwordChangedAt===null?0:milliseconds(value?.passwordChangedAt);
      if(value?.id!==ownerID || version===null || epoch===null)return null;
      return {active:value.accountStatus==='active' && value.loginDisabledAt===null && value.publicProfileHiddenAt===null,
        accountVersion:version,sessionEpoch:epoch,checkedAtMilliseconds:now(),validUntilMilliseconds:now()+30000};
    },
    async authenticatedProof(req,authorization,{allowRevoked=false}={}){
      const expected=req?.headers?.authorization;
      // req.userId/authMode/password version come only from the existing
      // successful JWT middleware. Never use a cached profile/body identifier.
      if(req?.authMode!=='jwt' || !UUID.test(req.userId??'') || !bearer(expected) || authorization!==expected ||
          !Number.isSafeInteger(req.validatedJWTIssuedAtMilliseconds)||req.validatedJWTIssuedAtMilliseconds<0||req.validatedJWTIssuedAtMilliseconds>now()||
          !Number.isSafeInteger(req.validatedJWTExpiresAtMilliseconds) || req.validatedJWTExpiresAtMilliseconds<=now())return null;
      const value=await metadata(req.userId),passwordVersion=value?.passwordChangedAt===null?null:milliseconds(value?.passwordChangedAt);
      if(value?.id!==req.userId || value.accountStatus!=='active' || value.loginDisabledAt!==null ||
          value.publicProfileHiddenAt!==null || passwordVersion===null && value.passwordChangedAt!==null ||
          req.validatedPasswordVersion!==passwordVersion)return null;
      if(registry&&!allowRevoked){try{requireDurableSessionRegistry(registry);if(registry.isOneWaySessionRevoked(req.userId,sha(expected),req.validatedJWTIssuedAtMilliseconds))return null;}catch{return null;}}
      return {ownerID:req.userId,oneWaySessionID:sha(expected),oneWayIssuedAtMilliseconds:req.validatedJWTIssuedAtMilliseconds,oneWayExpiresAtMilliseconds:req.validatedJWTExpiresAtMilliseconds,
        checkedAtMilliseconds:now(),validUntilMilliseconds:Math.min(now()+30000,req.validatedJWTExpiresAtMilliseconds)};
    },
  };
}

/** Executable router factory for the existing server. No listener/admin route.
 * Root wires the real Express Router, unchanged JWT middleware, Prisma client
 * and selected explicit session options. No option or service is discovered. */
export function createOneWayAccountSetupRouter({Router,authenticate,db,sessionOptions,now=()=>Date.now()}={}) {
  if(typeof Router!=='function' || typeof authenticate!=='function')throw new Error('Existing authenticated router required');
  const router=Router();
  let ready=false;
  try{ready=sessionOptions?.enabled===true && sessionOptions.writesEnabled===true &&
    !!requireDurableSessionRegistry(sessionOptions.registry) && !!requireDurablePolicyGuard(sessionOptions.guard) &&
    !!fixedOrigin(sessionOptions.matrixOrigin,sessionOptions.allowedHosts);}catch{}
  const context=createContext({enabled:ready,getEffectiveConfiguration:sessionOptions?.getEffectiveConfiguration,now});
  const readiness=async(req,res,next)=>{
    if(!ready){res.status(503).json({error:'standard_session_setup_unavailable'});return;}
    if(req.path!==STANDARD_SESSION_PATHS.revoke && !await context.capture()){
      res.status(503).json({error:'standard_session_setup_unavailable'});return;
    }
    next();
  };
  const readers=createOneWaySessionReaders({db,registry:sessionOptions?.registry,now});
  const handle=(method,expectedKeys)=>async(req,res)=>{
    if(req.authMode!=='jwt'){res.status(401).json({error:'authentication_required'});return;}
    const body=req.body;
    if(!body || typeof body!=='object' || Array.isArray(body) || Object.keys(body).some(k=>!expectedKeys.includes(k)) ||
        body.ownerID!==req.userId){res.status(403).json({error:'standard_owner_mismatch'});return;}
    const service=createStandardSessionSetup({...sessionOptions,...readers,now,
      authenticateOwner:authorization=>readers.authenticatedProof(req,authorization,{allowRevoked:method==='revokeOwnerSession'})});
    const value=await service[method]({...body,oneWayAuthorization:req.headers.authorization});
    if(!['READY','REVOKED'].includes(value?.state)){res.status(503).json({error:'standard_session_setup_unavailable'});return;}
    const {state,...metadata}=value;
    res.set({'cache-control':'private, no-store'}).status(200).json(state==='REVOKED'?{revoked:true}:metadata);
  };
  router.post(STANDARD_SESSION_PATHS.bootstrap,readiness,authenticate,handle('beginBootstrap',['ownerID','mappingRevision','deviceName']));
  router.post(STANDARD_SESSION_PATHS.bind,readiness,authenticate,handle('bindExistingSession',['ownerID','mappingRevision','matrixAccessToken','matrixDeviceID']));
  router.post(STANDARD_SESSION_PATHS.revoke,readiness,authenticate,handle('revokeOwnerSession',['ownerID','mappingRevision','matrixAccessToken','matrixDeviceID']));
  return router;
}


/** Mount only after existing genuine readiness and successful JWT auth. */
export function createStandardOneWayRevocationCheck({db,registry,now=()=>Date.now()}={}){
 const readers=createOneWaySessionReaders({db,registry,now});
 return async(req,res,next)=>{if(!await readers.authenticatedProof(req,req.headers?.authorization)){
   res.status(403).json({error:'standard_session_retired'});return;}next();};
}
