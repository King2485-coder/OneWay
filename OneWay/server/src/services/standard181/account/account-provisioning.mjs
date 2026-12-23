import{createHash,createHmac}from'node:crypto';
import{createContext,createMatrixHTTP,UUID,identifier,integer,fresh,bearer,held,localUser}from'./admitted-context.mjs';
import{requireDurablePolicyGuard}from'../policy/durable-policy-guard.mjs';
import{requireSetupJournal}from'./durable-setup-journal.mjs';
const sha=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const PIN='a5cef0cbd84a516c4cc4275891abbadfd352ee6b';
const fail=()=>{throw Error('account_provisioning_unavailable');};
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).every(k=>keys.includes(k));
const active=v=>v?.accountStatus==='active'&&v.loginDisabledAt===null&&v.publicProfileHiddenAt===null;

/** All writes disabled by default. No password reset/upsert/impersonation,
 * cryptographic store access, retry-after-uncertainty or client-admin grant. */
export function createStandardAccountProvisioner({enabled=false,writesEnabled=false,getEffectiveConfiguration,matrixOrigin,allowedHosts,
 guard,journal,readSessionState=async()=>null,authenticateOwner=async()=>null,readAccount=async()=>null,authorizePlan=async()=>null,
 readRegistrationCapability=async()=>null,getRegistrationSharedSecret=async()=>null,
 getAdminAuthorization=async()=>null,getProvisionerAuthorization=async()=>null,provisionerUserID,
 commitRoomMapping=async()=>false,fetcher=fetch,now=()=>Date.now()}={}){
 const context=createContext({enabled,getEffectiveConfiguration,now});let lock,records,http;
 try{if(enabled){lock=requireDurablePolicyGuard(guard);records=requireSetupJournal(journal);http=createMatrixHTTP({matrixOrigin,allowedHosts,fetcher});}}catch{}
 const run=async(owners,action)=>{if(!enabled||!writesEnabled||!lock||!records||!http)return held();
  try{const result=await lock.runForOwners(owners,action);return result.state==='COMPLETE'?result.value:held();}catch{return held();}};
 const validPlan=async(initial,input,kind,owners)=>{
  if(!UUID.test(input.operationID??'')||!integer(input.mappingRevision)||input.mappingRevision!==initial.config.mappingRevision)return null;
  const identity=await authenticateOwner(input.oneWayAuthorization);
  if(identity?.ownerID!==input.ownerID||!fresh(identity,now())||!integer(identity.oneWayExpiresAtMilliseconds)||identity.oneWayExpiresAtMilliseconds<=now())return null;
  for(const id of owners)if(!context.account(initial,id)||!active(await readAccount(id)))return null;
  const plan=await authorizePlan({operationID:input.operationID,kind,ownerID:input.ownerID,owners:[...owners],
    mappingRevision:input.mappingRevision,oneWayConversationID:input.oneWayConversationID});
  if(plan?.authorized!==true||plan.operationID!==input.operationID||plan.kind!==kind||plan.mappingRevision!==input.mappingRevision||
    JSON.stringify([...(plan.owners??[])].sort())!==JSON.stringify([...owners].sort())||!fresh(plan,now())||!await context.same(initial))return null;
  return plan;
 };
 const current=async(initial,input,kind,owners)=>!!await context.same(initial)&&!!await validPlan(initial,input,kind,owners);
 const admin=async(initial)=>{if(!await context.same(initial))fail();const token=await getAdminAuthorization();if(!bearer(token)||!await context.same(initial))fail();return token;};
 const inspectUser=async(initial,id)=>{
  const auth=await admin(initial),raw=await http.request('/_synapse/admin/v2/users/'+encodeURIComponent(id),{authorization:auth,statuses:[200,404]});
  if(!await context.same(initial))fail();
  if(raw.status===404){if(raw.value.errcode!=='M_NOT_FOUND')fail();return null;}
  if(raw.value.name!==id||![false,0].includes(raw.value.admin)||![false,0].includes(raw.value.locked)||![false,0].includes(raw.value.deactivated))fail();
  return raw.value;
 };
 const requestWrite=async(initial,input,kind,owners,fingerprint,step,pathname,options)=>{
  if(!await current(initial,input,kind,owners)||!records.intent(input.operationID,fingerprint,step))fail();
  const result=await http.request(pathname,{...options,method:'POST'});
  if(!await current(initial,input,kind,owners))fail();return result;
 };
 const roomStateValid=(raw,owners,roomID,former)=>{
  if(!Array.isArray(raw?.state)||raw.state.length>1024)return false;const state=new Map(),members=new Map();
  for(const event of raw.state){if(!event||typeof event.type!=='string'||typeof event.state_key!=='string'||!event.content||
    event.room_id!==undefined&&event.room_id!==roomID)return false;const key=JSON.stringify([event.type,event.state_key]);if(state.has(key))return false;state.set(key,event.content);
    if(event.type==='m.room.member')members.set(event.state_key,event.content.membership);}
  const c=t=>state.get(JSON.stringify([t,'']));
  const power=c('m.room.power_levels');
  if(c('m.room.encryption')?.algorithm!=='m.megolm.v1.aes-sha2'||c('m.room.join_rules')?.join_rule!=='invite'||
    c('m.room.history_visibility')?.history_visibility!=='joined'||c('m.room.create')?.['m.federate']!==false||c('m.room.create')?.room_version!=='11'||
    c('m.room.guest_access')?.guest_access!=='forbidden'||!power)return false;
  const levels=['m.room.encryption','m.room.join_rules','m.room.history_visibility','m.room.power_levels'].map(t=>power.events?.[t]??power.state_default??50);
  if(levels.some(v=>!integer(v)||v<100)||['invite','kick','ban'].some(k=>!integer(power[k])||power[k]<100))return false;
  for(const id of owners)if(members.get(id)!=='join'||!integer(power.users?.[id]??power.users_default??0)||
    (power.users?.[id]??power.users_default??0)>=100)return false;
  for(const[id,membership]of members)if(!owners.includes(id)&&!(id===former&&membership==='leave'))return false;
  return true;
 };
 return Object.freeze({
  async inspectMappedAccount(input){
   if(!UUID.test(input?.ownerID??''))return held();
   return run([input.ownerID],async()=>{
    const initial=await context.capture();if(!initial)return held();
    const identity=await authenticateOwner(input.oneWayAuthorization),mapping=context.account(initial,input.ownerID);
    if(identity?.ownerID!==input.ownerID||!fresh(identity,now())||!integer(identity.oneWayExpiresAtMilliseconds)||identity.oneWayExpiresAtMilliseconds<=now()||
      !mapping||input.mappingRevision!==undefined&&input.mappingRevision!==initial.config.mappingRevision||!active(await readAccount(input.ownerID)))return held();
    try{
      const existing=await inspectUser(initial,mapping.matrixUserID),capability=existing?null:await readRegistrationCapability();
      const ownerState=await readSessionState(input.ownerID,identity.oneWaySessionID);
      const consent=records.accountConsents(input.ownerID,initial.config.mappingRevision).some(x=>x.authenticatedOwnerSessionHash===identity.oneWaySessionID&&x.ownerAccountVersion===ownerState?.accountVersion&&x.ownerConsentExpiresAtMilliseconds>now());
      if(!await context.same(initial))return held();
      return{state:'READY',ownerID:input.ownerID,matrixUserID:mapping.matrixUserID,homeserverURL:http.origin,mappingRevision:initial.config.mappingRevision,
        existingAccount:!!existing,setupConsentRecorded:consent,registrationAvailable:!existing&&capability?.supported===true&&capability.sharedSecretRegistration===true&&
          capability.sourceCommit===PIN&&capability.serverName===new URL(http.origin).host&&fresh(capability,now())};
    }catch{return held();}
   });
  },
  async registerMappedAccount(input){
   if(!UUID.test(input?.ownerID??''))return held();
   return run([input.ownerID],async()=>{
    const initial=await context.capture();if(!initial||!exact(input,['operationID','ownerID','mappingRevision','oneWayAuthorization','standardPassword','useExistingAccount'])||
      !(input.useExistingAccount===true&&input.standardPassword===undefined||input.useExistingAccount===undefined&&typeof input.standardPassword==='string'&&input.standardPassword.length>=12&&input.standardPassword.length<=4096&&!input.standardPassword.includes('\0')))return held();
    const plan=await validPlan(initial,input,'REGISTER_ACCOUNT',[input.ownerID]),mapping=context.account(initial,input.ownerID);
    if(!plan||!mapping||!localUser(mapping.matrixUserID,http.origin))return held();
    const metadata={operationID:input.operationID,kind:'REGISTER_ACCOUNT',owners:[input.ownerID],mappingRevision:input.mappingRevision,matrixUserID:mapping.matrixUserID,
      ...(plan.authenticatedOwnerSessionHash?{authenticatedOwnerSessionHash:plan.authenticatedOwnerSessionHash,
        ownerAccountVersion:plan.ownerAccountVersion,authenticatedOwnerIssuedAtMilliseconds:plan.authenticatedOwnerIssuedAtMilliseconds,ownerConsentExpiresAtMilliseconds:plan.ownerConsentExpiresAtMilliseconds}:{})};
    const fingerprint=sha(metadata),claim=records.claim({...metadata,fingerprint});
    if(claim.state==='ALREADY_COMPLETE')return{state:'COMPLETE',...claim.result};
    if(claim.state!=='CLAIMED')return held();
    let sent=false;
    try{
     if(await inspectUser(initial,mapping.matrixUserID)){
      const result={ownerID:input.ownerID,matrixUserID:mapping.matrixUserID,created:false,setupConsentRecorded:true};
      records.finish(input.operationID,fingerprint,'COMPLETE',result);return{state:'COMPLETE',...result};
     }
     if(input.useExistingAccount===true){records.finish(input.operationID,fingerprint,'REJECTED');return held();}
     const capability=await readRegistrationCapability();
     if(capability?.supported!==true||capability.sharedSecretRegistration!==true||capability.sourceCommit!==PIN||
       capability.serverName!==new URL(http.origin).host||!fresh(capability,now())||!await current(initial,input,'REGISTER_ACCOUNT',[input.ownerID]))fail();
     const secret=await getRegistrationSharedSecret({operationID:input.operationID,ownerID:input.ownerID});
     if(typeof secret!=='string'||Buffer.byteLength(secret)<32||Buffer.byteLength(secret)>4096||secret.includes('\0')||
       !await current(initial,input,'REGISTER_ACCOUNT',[input.ownerID]))fail();
     const username=mapping.matrixUserID.slice(1,mapping.matrixUserID.indexOf(':'));
     const challenge=await http.request('/_synapse/admin/v1/register');
     if(!identifier(challenge.value?.nonce,256)||!await current(initial,input,'REGISTER_ACCOUNT',[input.ownerID]))fail();
     // Published Synapse-compatible registration authentication, implemented
     // by Node's established HMAC API; not a new protocol or release signer.
     const mac=createHmac('sha1',secret).update([challenge.value.nonce,username,input.standardPassword,'notadmin'].join('\0')).digest('hex');
     if(!records.intent(input.operationID,fingerprint,'REGISTER_SUBMIT')||!await current(initial,input,'REGISTER_ACCOUNT',[input.ownerID]))fail();
     sent=true;
     const raw=await http.request('/_synapse/admin/v1/register',{method:'POST',body:{nonce:challenge.value.nonce,username,
       password:input.standardPassword,admin:false,inhibit_login:true,mac},statuses:[200,400,403,409,429]});
     if(!await current(initial,input,'REGISTER_ACCOUNT',[input.ownerID]))fail();
     if(raw.status!==200){records.finish(input.operationID,fingerprint,'REJECTED');return held('registration_not_accepted');}
     if(raw?.status!==200||raw.value.user_id!==mapping.matrixUserID||['access_token','refresh_token','device_id'].some(k=>raw.value[k]!==undefined))fail();
     if(!await inspectUser(initial,mapping.matrixUserID)||!await current(initial,input,'REGISTER_ACCOUNT',[input.ownerID]))fail();
     const result={ownerID:input.ownerID,matrixUserID:mapping.matrixUserID,created:true,setupConsentRecorded:true};
     if(!records.finish(input.operationID,fingerprint,'COMPLETE',result))fail();return{state:'COMPLETE',...result};
    }catch{records.finish(input.operationID,fingerprint,sent?'UNKNOWN':'REJECTED');return{state:sent?'UNKNOWN':'HELD',code:'registration_requires_reconciliation'};}
   });
  },
  async provisionRoom(input){
   if(!UUID.test(input?.ownerID??'')||!UUID.test(input?.peerID??'')||input.ownerID===input.peerID)return held();
   return run([input.ownerID,input.peerID],async()=>{
    const initial=await context.capture(),owners=[input.ownerID,input.peerID].sort();
    if(!initial||!exact(input,['operationID','ownerID','peerID','mappingRevision','oneWayConversationID','oneWayAuthorization'])||!UUID.test(input.oneWayConversationID??''))return held();
    const plan=await validPlan(initial,input,'CREATE_ROOM',owners);
    if(!plan||plan.oneWayConversationID!==input.oneWayConversationID||plan.enforcementReady!==true||!localUser(provisionerUserID,http.origin))return held();
    const mapped=owners.map(id=>context.account(initial,id)?.matrixUserID);
    if(mapped.some(id=>!localUser(id,http.origin))||mapped.includes(provisionerUserID))return held();
    const existing=initial.config.conversations.get(owners.join('/'));
    if(existing?.enabled)return held('existing_room_mapping_preserved');
    const metadata={operationID:input.operationID,kind:'CREATE_ROOM',owners,matrixUsers:mapped,
      mappingRevision:input.mappingRevision,oneWayConversationID:input.oneWayConversationID};
    const fingerprint=sha(metadata),claim=records.claim({...metadata,fingerprint});
    if(claim.state==='ALREADY_COMPLETE')return{state:'COMPLETE',...claim.result};
    if(claim.state!=='CLAIMED')return held();
    let sent=false,roomID;
    try{
     for(const id of mapped)if(!await inspectUser(initial,id))fail();
     const authorization=await getProvisionerAuthorization();if(!bearer(authorization)||!await current(initial,input,'CREATE_ROOM',owners))fail();
     const who=await http.request('/_matrix/client/v3/account/whoami',{authorization});
     if(who.value.user_id!==provisionerUserID||!identifier(who.value.device_id)||!await current(initial,input,'CREATE_ROOM',owners))fail();
     const levels={users:{[provisionerUserID]:100,...Object.fromEntries(mapped.map(id=>[id,0]))},events:{},users_default:0,events_default:0,
       state_default:100,invite:100,kick:100,ban:100,redact:100};
     sent=true;
     const made=await requestWrite(initial,input,'CREATE_ROOM',owners,fingerprint,'CREATE_ROOM','/_matrix/client/v3/createRoom',{authorization,body:{
      room_version:'11',visibility:'private',preset:'private_chat',is_direct:true,creation_content:{'m.federate':false},invite:mapped,
      power_level_content_override:levels,initial_state:[
       {type:'m.room.encryption',state_key:'',content:{algorithm:'m.megolm.v1.aes-sha2'}},
       {type:'m.room.join_rules',state_key:'',content:{join_rule:'invite'}},
       {type:'m.room.history_visibility',state_key:'',content:{history_visibility:'joined'}},
       {type:'m.room.guest_access',state_key:'',content:{guest_access:'forbidden'}}]}});
     roomID=made.value.room_id;if(typeof roomID!=='string'||!/^![^\s\x00-\x1f]{1,254}$/.test(roomID))fail();
     const adminAuthorization=await admin(initial);
     for(let i=0;i<mapped.length;i++)await requestWrite(initial,input,'CREATE_ROOM',owners,fingerprint,i===0?'JOIN_OWNER':'JOIN_PEER',
       '/_synapse/admin/v1/join/'+encodeURIComponent(roomID),{authorization:adminAuthorization,body:{user_id:mapped[i]}});
     await requestWrite(initial,input,'CREATE_ROOM',owners,fingerprint,'LEAVE_PROVISIONER','/_matrix/client/v3/rooms/'+encodeURIComponent(roomID)+'/leave',{authorization,body:{}});
     const readback=await http.request('/_synapse/admin/v1/rooms/'+encodeURIComponent(roomID)+'/state',{authorization:await admin(initial)});
     if(!roomStateValid(readback.value,mapped,roomID,provisionerUserID)||!await current(initial,input,'CREATE_ROOM',owners)||
       !records.intent(input.operationID,fingerprint,'COMMIT_MAPPING'))fail();
     const result={oneWayUserIDs:owners,oneWayConversationID:input.oneWayConversationID,roomID,mappingRevision:input.mappingRevision+1,
       formerProvisionerIDs:[provisionerUserID],enabled:true};
     if(!await commitRoomMapping({expectedMappingRevision:input.mappingRevision,operationID:input.operationID,mapping:result}))fail();
     if(!records.finish(input.operationID,fingerprint,'COMPLETE',result))fail();
     return{state:'COMPLETE',...result};
    }catch{records.finish(input.operationID,fingerprint,sent?'UNKNOWN':'REJECTED');return{state:sent?'UNKNOWN':'HELD',code:'room_setup_requires_reconciliation',...(roomID?{roomID}:{})};}
   });
  },
 });
}

