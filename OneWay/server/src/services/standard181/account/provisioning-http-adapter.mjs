import{createStandardAccountProvisioner}from'./account-provisioning.mjs';
import{createOneWaySessionReaders}from'./oneway-http-adapter.mjs';
import{createContext,UUID,integer}from'./admitted-context.mjs';
export const STANDARD_ACCOUNT_SETUP_PATH='/api/communications/standard/account-setup';
/** Owner-chosen Standard credential endpoint. Registration credential is supplied
 * only by the separate server operator provider and never returned to a client.
 * Existing users are never reset. No route is mounted automatically. */
export function createOneWayAccountProvisioningRouter({Router,authenticate,db,options,now=()=>Date.now()}={}){
 if(typeof Router!=='function'||typeof authenticate!=='function')throw Error('Existing authenticated router required');
 const router=Router(),readers=createOneWaySessionReaders({db,registry:options?.registry,now});
 const context=createContext({enabled:options?.enabled===true,getEffectiveConfiguration:options?.getEffectiveConfiguration,now});
 const readiness=async(_req,res,next)=>{if(!options?.writesEnabled||!await context.capture()){res.status(503).json({error:'standard_account_setup_unavailable'});return;}next();};
 const service=req=>createStandardAccountProvisioner({...options,...readers,now,
  authenticateOwner:authorization=>readers.authenticatedProof(req,authorization),
  authorizePlan:async plan=>{
   const proof=await readers.authenticatedProof(req,req.headers.authorization),state=await readers.readAccount(req.userId);
   if(proof?.ownerID!==req.userId||state?.accountStatus!=='active'||state.loginDisabledAt!==null||state.publicProfileHiddenAt!==null||
     plan.kind!=='REGISTER_ACCOUNT'||plan.ownerID!==req.userId||plan.operationID!==req.body?.operationID||
     plan.mappingRevision!==req.body?.mappingRevision)return null;
   const current=await readers.readSessionState(req.userId,proof.oneWaySessionID);if(!current?.active)return null;
   return{...plan,authorized:true,authenticatedOwnerSessionHash:proof.oneWaySessionID,authenticatedOwnerIssuedAtMilliseconds:proof.oneWayIssuedAtMilliseconds,ownerAccountVersion:current.accountVersion,
    ownerConsentExpiresAtMilliseconds:proof.oneWayExpiresAtMilliseconds,checkedAtMilliseconds:now(),validUntilMilliseconds:Math.min(now()+30000,proof.oneWayExpiresAtMilliseconds)};
  }});
 router.get(STANDARD_ACCOUNT_SETUP_PATH,readiness,authenticate,async(req,res)=>{
  if(req.authMode!=='jwt'||!UUID.test(req.userId??'')||req.query?.mappingRevision!==undefined&&
    (typeof req.query.mappingRevision!=='string'||!/^\d+$/.test(req.query.mappingRevision))){
   res.status(403).json({error:'standard_owner_mismatch'});return;}
  const revision=req.query?.mappingRevision===undefined?undefined:Number(req.query.mappingRevision);
  if(revision!==undefined&&(!integer(revision)||revision<1)){res.status(400).json({error:'invalid_mapping_revision'});return;}
  const result=await service(req).inspectMappedAccount({ownerID:req.userId,mappingRevision:revision,oneWayAuthorization:req.headers.authorization});
  if(result.state!=='READY'){res.status(503).json({error:'standard_account_setup_unavailable'});return;}
  const{state,...metadata}=result;res.set({'cache-control':'private, no-store'}).json(metadata);
 });
 router.post(STANDARD_ACCOUNT_SETUP_PATH,readiness,authenticate,async(req,res)=>{
  const body=req.body;
  if(req.authMode!=='jwt'||!body||typeof body!=='object'||Array.isArray(body)||
    Object.keys(body).some(k=>!['ownerID','mappingRevision','operationID','newStandardPassword','useExistingAccount'].includes(k))||
    body.ownerID!==req.userId||!UUID.test(body.operationID??'')||!integer(body.mappingRevision)){
   res.status(403).json({error:'standard_owner_mismatch'});return;}
  const result=await service(req).registerMappedAccount({ownerID:body.ownerID,mappingRevision:body.mappingRevision,operationID:body.operationID,
   standardPassword:body.newStandardPassword,useExistingAccount:body.useExistingAccount,oneWayAuthorization:req.headers.authorization});
  if(result.state!=='COMPLETE'){res.status(result.state==='UNKNOWN'?409:503).json({error:result.state==='UNKNOWN'?'standard_setup_requires_reconciliation':'standard_account_setup_unavailable'});return;}
  const{state,...metadata}=result;res.set({'cache-control':'private, no-store'}).json(metadata);
 });return router;
}

