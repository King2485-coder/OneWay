import{createStandardAccountProvisioner}from'./account-provisioning.mjs';
import{createOneWaySessionReaders}from'./oneway-http-adapter.mjs';
import{createContext,UUID,integer,fresh,held}from'./admitted-context.mjs';
import{requireSetupJournal}from'./durable-setup-journal.mjs';
import{requireDurableSessionRegistry}from'./durable-session-registry.mjs';
export const STANDARD_ROOM_SETUP_PATH='/api/communications/standard/account-room-setup';
export function createOneWayRoomSetupDriver({request,db,mayCommunicate,options,now=()=>Date.now()}={}){
 const readers=createOneWaySessionReaders({db,registry:options?.registry,now}),context=createContext({enabled:options?.enabled,getEffectiveConfiguration:options?.getEffectiveConfiguration,now});
 let journal,registry;try{journal=requireSetupJournal(options.journal);registry=requireDurableSessionRegistry(options.registry);}catch{}
 const pair=async(peerID,conversationID)=>{
  if(!journal||!registry||request?.authMode!=='jwt'||!UUID.test(request.userId??'')||!UUID.test(peerID??'')||peerID===request.userId||typeof mayCommunicate!=='function')return null;
  const proof=await readers.authenticatedProof(request,request.headers.authorization),initial=await context.capture();
  if(!proof||!initial||!context.account(initial,request.userId)||!context.account(initial,peerID))return null;
  let records;
  const select={id:true,type:true,participants:{select:{userId:true}}};
  if(conversationID){
   if(!UUID.test(conversationID))return null;
   const value=await db.conversation.findUnique({where:{id:conversationID},select});records=value?[value]:[];
  }else records=await db.conversation.findMany({where:{type:'direct',AND:[
   {participants:{some:{userId:request.userId}}},{participants:{some:{userId:peerID}}}]},select,take:2});
  const owners=[request.userId,peerID].sort();
  if(records.length!==1||records[0].type!=='direct'||JSON.stringify(records[0].participants.map(x=>x.userId).sort())!==JSON.stringify(owners)||
   !await mayCommunicate(db,owners[0],owners[1])||!await mayCommunicate(db,owners[1],owners[0]))return null;
  for(const ownerID of owners){
   const state=await readers.readSessionState(ownerID,'consent-check');
   const consenting=journal.accountConsents(ownerID,initial.config.mappingRevision).some(x=>
    x.ownerAccountVersion===state?.accountVersion&&x.ownerConsentExpiresAtMilliseconds>now()&&
    /^[a-f0-9]{64}$/.test(x.authenticatedOwnerSessionHash??'')&&!registry.isOneWaySessionRevoked(ownerID,x.authenticatedOwnerSessionHash,x.authenticatedOwnerIssuedAtMilliseconds));
   if(!state?.active||!consenting)return null;
  }
  if(!await context.same(initial))return null;
  return{initial,proof,owners,conversation:records[0]};
 };
 return Object.freeze({
  async inspect(peerID){
   try{const value=await pair(peerID);if(!value)return held();
    const enforcement=await options.readEnforcementReadiness?.({owners:value.owners,oneWayConversationID:value.conversation.id,
      mappingRevision:value.initial.config.mappingRevision});
    const mapped=value.initial.config.conversations.get(value.owners.join('/'));
    const enforcementReady=enforcement?.ready===true&&fresh(enforcement,now())&&enforcement.oneWayConversationID===value.conversation.id&&
      enforcement.mappingRevision===value.initial.config.mappingRevision&&JSON.stringify([...(enforcement.owners??[])].sort())===JSON.stringify(value.owners);
    return{state:'READY',ownerID:request.userId,peerID,oneWayConversationID:value.conversation.id,
      mappingRevision:value.initial.config.mappingRevision,canProvisionRoom:!mapped?.enabled&&enforcementReady&&!journal.roomScopePending(value.owners,value.conversation.id),roomAlreadyMapped:!!mapped?.enabled};
   }catch{return held();}
  },
  async execute(plan){
   try{
    const value=await pair(plan.peerID,plan.oneWayConversationID);
    if(!value||plan.ownerID!==request.userId||plan.mappingRevision!==value.initial.config.mappingRevision)return held();
    const coordinator=createStandardAccountProvisioner({...options,...readers,now,
     authenticateOwner:auth=>readers.authenticatedProof(request,auth),
     authorizePlan:async intent=>{
      const current=await pair(plan.peerID,plan.oneWayConversationID);if(!current||intent.operationID!==plan.operationID||intent.kind!=='CREATE_ROOM')return null;
      const enforcement=await options.readEnforcementReadiness?.({owners:current.owners,oneWayConversationID:current.conversation.id,mappingRevision:plan.mappingRevision});
      if(enforcement?.ready!==true||!fresh(enforcement,now())||enforcement.oneWayConversationID!==current.conversation.id||
        enforcement.mappingRevision!==plan.mappingRevision||JSON.stringify([...(enforcement.owners??[])].sort())!==JSON.stringify(current.owners))return null;
      return{...intent,authorized:true,enforcementReady:true,oneWayConversationID:current.conversation.id,
       checkedAtMilliseconds:now(),validUntilMilliseconds:Math.min(enforcement.validUntilMilliseconds,current.proof.oneWayExpiresAtMilliseconds)};
     }});
    return coordinator.provisionRoom({...plan,oneWayAuthorization:request.headers.authorization});
   }catch{return held();}
  },
 });
}
/** Mount at app root before the old Standard wildcard. Peer UUID is not a
 * conversation UUID: GET resolves the unique actual server direct-pair row. */
export function createOneWayRoomSetupRouter({Router,authenticate,db,mayCommunicate,options,now=()=>Date.now()}={}){
 if(typeof Router!=='function'||typeof authenticate!=='function')throw Error('Existing JWT router required');
 const router=Router(),context=createContext({enabled:options?.enabled,getEffectiveConfiguration:options?.getEffectiveConfiguration,now});
 const ready=async(_req,res,next)=>{if(!options?.writesEnabled||!await context.capture()){res.status(503).json({error:'standard_room_setup_unavailable'});return;}next();};
 router.get(STANDARD_ROOM_SETUP_PATH,ready,authenticate,async(req,res)=>{
  const driver=createOneWayRoomSetupDriver({request:req,db,mayCommunicate,options,now}),value=await driver.inspect(req.query?.peerID);
  if(value.state!=='READY'){res.status(503).json({error:'standard_room_setup_unavailable'});return;}
  const{state,...metadata}=value;res.set({'cache-control':'private, no-store'}).json(metadata);
 });
 router.post(STANDARD_ROOM_SETUP_PATH,ready,authenticate,async(req,res)=>{
  const body=req.body;
  if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(k=>!['ownerID','peerID','oneWayConversationID','mappingRevision','operationID'].includes(k))||
    body.ownerID!==req.userId||!UUID.test(body.operationID??'')||!integer(body.mappingRevision)){res.status(403).json({error:'standard_owner_mismatch'});return;}
  const value=await createOneWayRoomSetupDriver({request:req,db,mayCommunicate,options,now}).execute(body);
  if(value.state!=='COMPLETE'){res.status(value.state==='UNKNOWN'?409:503).json({error:value.state==='UNKNOWN'?'standard_room_setup_requires_reconciliation':'standard_room_setup_unavailable'});return;}
  res.set({'cache-control':'private, no-store'}).json({ownerID:req.userId,peerID:body.peerID,oneWayConversationID:value.oneWayConversationID,
    roomID:value.roomID,mappingRevision:value.mappingRevision});
 });return router;
}

