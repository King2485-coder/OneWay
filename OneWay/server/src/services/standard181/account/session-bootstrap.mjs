import {createHash, randomUUID} from 'node:crypto';
import {createContext, createMatrixHTTP, fresh, bearer, UUID, identifier, integer, held, localUser} from './admitted-context.mjs';
import {requireDurableSessionRegistry} from './durable-session-registry.mjs';
import {requireDurablePolicyGuard} from '../policy/durable-policy-guard.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const HASH = /^[a-f0-9]{64}$/;
const response = (status, body) => new Response(JSON.stringify(body), {status, headers:{'content-type':'application/json','cache-control':'private, no-store'}});
const fail = () => {throw new Error('standard_session_unavailable');};
const exact = (v,keys) => !!v && typeof v==='object' && !Array.isArray(v) && Object.keys(v).every(k=>keys.includes(k));
const leaseMs = 120000;
export const STANDARD_SESSION_PATHS = Object.freeze({
  bootstrap:'/api/communications/standard/session-bootstrap',
  bind:'/api/communications/standard/session-bindings',
  revoke:'/api/communications/standard/session-revoke',
});
export function createStandardSessionSetup({
  enabled=false, writesEnabled=false, getEffectiveConfiguration, matrixOrigin, allowedHosts,
  registry, guard, authenticateOwner=async()=>null, readAccount=async()=>null,
  readSessionState=async()=>null, readMatrixAccountRole=async()=>null,
  fetcher=fetch, now=()=>Date.now(),
}={}) {
  const context=createContext({enabled,getEffectiveConfiguration,now});
  let store,lock,http;
  try {if(enabled){store=requireDurableSessionRegistry(registry);lock=requireDurablePolicyGuard(guard);http=createMatrixHTTP({matrixOrigin,allowedHosts,fetcher});}}catch{}
  const currentAccount = async (ownerID,oneWaySessionID,oneWayIssuedAtMilliseconds) => {
    if(!store || !UUID.test(ownerID??'') || !HASH.test(oneWaySessionID??'') || store.isOneWaySessionRevoked(ownerID,oneWaySessionID,oneWayIssuedAtMilliseconds))return null;
    const account=await readAccount(ownerID);
    if(account?.id!==ownerID || account.accountStatus!=='active' || account.loginDisabledAt!==null || account.publicProfileHiddenAt!==null)return null;
    const state=await readSessionState(ownerID,oneWaySessionID);
    return state?.active===true && integer(state.accountVersion) && integer(state.sessionEpoch) && fresh(state,now()) ? {...state,ownerSessionEpoch:store.ownerRevocationState(ownerID).sessionEpoch}:null;
  };
  const authorized = async (initial,record) => {
    if(!integer(record.oneWayExpiresAtMilliseconds) || record.oneWayExpiresAtMilliseconds<=now())return null;
    const current=await context.same(initial),mapping=context.account(current,record.ownerID);
    if(!current || !mapping || current.config.homeserverURL!==http?.origin || current.config.mappingRevision!==record.mappingRevision || mapping.matrixUserID!==record.matrixUserID)return null;
    const state=await currentAccount(record.ownerID,record.oneWaySessionID,record.oneWayIssuedAtMilliseconds);
    return state && state.accountVersion===record.accountVersion && state.sessionEpoch===record.sessionEpoch && state.ownerSessionEpoch===record.ownerSessionEpoch && await context.same(initial) ? current:null;
  };
  const owner = async (initial,authorization,ownerID,mappingRevision) => {
    if(!bearer(authorization) || !UUID.test(ownerID??'') || !integer(mappingRevision))return null;
    const mapping=context.account(initial,ownerID);
    if(!mapping || mappingRevision!==initial.config.mappingRevision || initial.config.homeserverURL!==http?.origin)return null;
    const identity=await authenticateOwner(authorization);
    if(identity?.ownerID!==ownerID || !HASH.test(identity.oneWaySessionID??'') || !fresh(identity,now()) ||
        !integer(identity.oneWayExpiresAtMilliseconds) || identity.oneWayExpiresAtMilliseconds<=now())return null;
    const state=await currentAccount(ownerID,identity.oneWaySessionID,identity.oneWayIssuedAtMilliseconds);
    if(!state || !await context.same(initial))return null;
    return {ownerID,matrixUserID:mapping.matrixUserID,mappingRevision,oneWaySessionID:identity.oneWaySessionID,
      accountVersion:state.accountVersion,sessionEpoch:state.sessionEpoch,ownerSessionEpoch:state.ownerSessionEpoch,oneWayIssuedAtMilliseconds:identity.oneWayIssuedAtMilliseconds,oneWayExpiresAtMilliseconds:identity.oneWayExpiresAtMilliseconds};
  };
  const normalRole = async (initial,record) => {
    if(!await authorized(initial,record))return false;
    const role=await readMatrixAccountRole(record.matrixUserID);
    return role?.matrixUserID===record.matrixUserID && role.admin===false && role.locked===false && role.deactivated===false &&
      fresh(role,now()) && !!await authorized(initial,record);
  };
  const run = async (owners,action) => {
    if(!enabled || !writesEnabled || !store || !lock || !http)return held();
    try {const r=await lock.runForOwners(owners,action);return r.state==='COMPLETE'?r.value:held();}
    catch{return held();}
  };
  const whoami = async authorization => {
    const r=await http.request('/_matrix/client/v3/account/whoami',{authorization});
    if(!localUser(r.value?.user_id,http.origin) || !identifier(r.value.device_id) || r.value.is_guest===true)fail();
    return r.value;
  };
  const bindingRecord = (record,token,deviceID,refreshToken) => ({
    bindingID:randomUUID(),bindingVersion:1,ownerID:record.ownerID,matrixUserID:record.matrixUserID,matrixDeviceID:deviceID,
    oneWaySessionID:record.oneWaySessionID,mappingRevision:record.mappingRevision,accountVersion:record.accountVersion,sessionEpoch:record.sessionEpoch,ownerSessionEpoch:record.ownerSessionEpoch,oneWayIssuedAtMilliseconds:record.oneWayIssuedAtMilliseconds,
    tokenHash:sha(token),...(refreshToken?{refreshHash:sha(refreshToken)}:{}),oneWayExpiresAtMilliseconds:record.oneWayExpiresAtMilliseconds,
    leaseExpiresAtMilliseconds:Math.min(now()+leaseMs,record.oneWayExpiresAtMilliseconds),
  });
  const publicBinding = record => ({ownerID:record.ownerID,matrixUserID:record.matrixUserID,matrixDeviceID:record.matrixDeviceID,
    mappingRevision:record.mappingRevision,bindingID:record.bindingID,bindingVersion:record.bindingVersion,
    leaseExpiresAtMilliseconds:record.leaseExpiresAtMilliseconds});
  const loginResult = (value,expectedUser,expectedDevice) => {
    if(value?.user_id!==expectedUser || value.device_id!==expectedDevice || !identifier(value.access_token,8192) ||
        value.refresh_token!==undefined && !identifier(value.refresh_token,8192) ||
        value.expires_in_ms!==undefined && (!integer(value.expires_in_ms)||value.expires_in_ms===0))fail();
    // No response well_known routing override or extra provider fields escape.
    return {user_id:value.user_id,device_id:value.device_id,access_token:value.access_token,
      ...(value.refresh_token?{refresh_token:value.refresh_token}:{}),
      ...(value.expires_in_ms?{expires_in_ms:value.expires_in_ms}:{}),
      ...(value.home_server===new URL(http.origin).host?{home_server:value.home_server}:{})};
  };
  return Object.freeze({
    async beginBootstrap(input) {
      if(!UUID.test(input?.ownerID??''))return held();
      return run([input.ownerID],async()=>{
        const initial=await context.capture();if(!initial)return held();
        if(!exact(input,['ownerID','mappingRevision','deviceName','oneWayAuthorization']) || typeof input.deviceName!=='string' ||
            !input.deviceName.length || input.deviceName.length>128 || /[\x00-\x1f\x7f]/.test(input.deviceName))return held();
        const record=await owner(initial,input.oneWayAuthorization,input.ownerID,input.mappingRevision);
        if(!record || !await normalRole(initial,record))return held();
        const bootstrap={...record,bootstrapID:randomUUID(),deviceID:randomUUID(),deviceName:input.deviceName,
          state:'PENDING',expiresAtMilliseconds:Math.min(now()+60000,record.oneWayExpiresAtMilliseconds)};
        if(!await authorized(initial,record) || !store.createBootstrap(bootstrap))return held();
        return {state:'READY',bootstrapID:bootstrap.bootstrapID,ownerID:record.ownerID,matrixUserID:record.matrixUserID,
          homeserverURL:http.origin,mappingRevision:record.mappingRevision,deviceID:bootstrap.deviceID,
          expiresAtMilliseconds:bootstrap.expiresAtMilliseconds};
      });
    },
    async handleLogin(body) {
      let reservation;
      try {if(!store || !UUID.test(body?.device_id??''))return response(503,{errcode:'M_FORBIDDEN',error:'Standard session setup is unavailable.'});reservation=store.peekBootstrap(body.device_id);}catch{}
      if(!reservation)return response(503,{errcode:'M_FORBIDDEN',error:'Standard session setup is unavailable.'});
      const result=await run([reservation.ownerID],async()=>{
        const initial=await context.capture();if(!initial || !await authorized(initial,reservation))return held();
        if(!exact(body,['type','identifier','password','device_id','initial_device_display_name','refresh_token']) ||
            body.type!=='m.login.password' || !exact(body.identifier,['type','user']) || body.identifier.type!=='m.id.user' ||
            body.identifier.user!==reservation.matrixUserID || typeof body.password!=='string' || !body.password.length ||
            body.password.length>4096 || body.password.includes('\0') ||
            body.initial_device_display_name!==reservation.deviceName ||
            body.refresh_token!==undefined && typeof body.refresh_token!=='boolean' || !await normalRole(initial,reservation))return held();
        const claim=store.claimBootstrap(body.device_id);if(!claim)return held();
        let sent=false;
        try {
          if(!await authorized(initial,reservation))fail();
          sent=true;
          const raw=await http.request('/_matrix/client/v3/login',{method:'POST',body,statuses:[200,400,401,403,429]});
          if(raw.status!==200){store.finishBootstrap(body.device_id,claim.claimID,'REJECTED');return response(raw.status,{errcode:'M_FORBIDDEN',error:'Standard sign-in was not accepted.'});}
          const login=loginResult(raw.value,reservation.matrixUserID,reservation.deviceID);
          if(!await authorized(initial,reservation))fail();
          const checked=await whoami('Bearer '+login.access_token);
          if(checked.user_id!==reservation.matrixUserID || checked.device_id!==reservation.deviceID || !await authorized(initial,reservation))fail();
          const binding=bindingRecord(reservation,'Bearer '+login.access_token,reservation.deviceID,login.refresh_token);
          if(!store.commitLogin(reservation.deviceID,claim.claimID,binding))fail();
          // Durable binding exists before the SDK can receive this token and
          // spawn its automatic E2EE initialization requests.
          return response(200,login);
        }catch{store.finishBootstrap(body.device_id,claim.claimID,sent?'UNKNOWN':'REJECTED');return held();}
      });
      return result instanceof Response?result:response(503,{errcode:'M_FORBIDDEN',error:'Standard session setup is unavailable.'});
    },
    async bindExistingSession(input) {
      if(!UUID.test(input?.ownerID??''))return held();
      return run([input.ownerID],async()=>{
        const initial=await context.capture();if(!initial || !exact(input,['ownerID','mappingRevision','matrixAccessToken','matrixDeviceID','oneWayAuthorization']) ||
            !identifier(input.matrixAccessToken,8192) || !identifier(input.matrixDeviceID))return held();
        const record=await owner(initial,input.oneWayAuthorization,input.ownerID,input.mappingRevision);
        if(!record || !await normalRole(initial,record))return held();
        const authorization='Bearer '+input.matrixAccessToken,identity=await whoami(authorization);
        if(identity.user_id!==record.matrixUserID || identity.device_id!==input.matrixDeviceID || !await authorized(initial,record))return held();
        const binding=bindingRecord(record,authorization,input.matrixDeviceID);
        if(!store.bindExisting(binding))return held();
        const saved=store.findByTokenHash(sha(authorization));
        return saved?{state:'READY',...publicBinding(saved)}:held();
      });
    },
    async resolveSession(authorization) {
      try {
        if(!enabled || !store || !http || !bearer(authorization))return null;
        const record=store.findByTokenHash(sha(authorization)),initial=await context.capture();
        if(!record || !initial || !integer(record.leaseExpiresAtMilliseconds) || record.leaseExpiresAtMilliseconds<=now() ||
            record.leaseExpiresAtMilliseconds>now()+leaseMs || !await authorized(initial,record))return null;
        const identity=await whoami(authorization);
        if(identity.user_id!==record.matrixUserID || identity.device_id!==record.matrixDeviceID || !await authorized(initial,record))return null;
        return {...publicBinding(record),oneWaySessionID:record.oneWaySessionID,accountVersion:record.accountVersion,sessionEpoch:record.sessionEpoch,
          checkedAtMilliseconds:now(),validUntilMilliseconds:Math.min(now()+60000,record.leaseExpiresAtMilliseconds)};
      }catch{return null;}
    },
    async handleRefresh(body) {
      let record;
      try {if(!store || !exact(body,['refresh_token']) || !identifier(body.refresh_token,8192))fail();record=store.findByRefreshHash(sha(body.refresh_token));}catch{}
      if(!record)return response(503,{errcode:'M_FORBIDDEN',error:'Standard session refresh is unavailable.'});
      const result=await run([record.ownerID],async()=>{
        const initial=await context.capture();
        if(!initial || !integer(record.leaseExpiresAtMilliseconds) || record.leaseExpiresAtMilliseconds<=now() ||
            record.leaseExpiresAtMilliseconds>now()+leaseMs || !await authorized(initial,record))return held();
        const raw=await http.request('/_matrix/client/v3/refresh',{method:'POST',body});
        if(!identifier(raw.value?.access_token,8192) || raw.value.refresh_token!==undefined && !identifier(raw.value.refresh_token,8192) ||
            !await authorized(initial,record))return held();
        const authorization='Bearer '+raw.value.access_token,identity=await whoami(authorization);
        if(identity.user_id!==record.matrixUserID || identity.device_id!==record.matrixDeviceID || !await authorized(initial,record))return held();
        // Matrix refresh does not extend the OneWay-authorized binding lease.
        const update={tokenHash:sha(authorization),...(raw.value.refresh_token?{refreshHash:sha(raw.value.refresh_token)}:{})};
        if(!store.rotate(record.bindingID,record.bindingVersion,update))return held();
        return response(200,{access_token:raw.value.access_token,...(raw.value.refresh_token?{refresh_token:raw.value.refresh_token}:{}),
          ...(integer(raw.value.expires_in_ms)&&raw.value.expires_in_ms>0?{expires_in_ms:raw.value.expires_in_ms}:{})});
      });
      return result instanceof Response?result:response(503,{errcode:'M_FORBIDDEN',error:'Standard session refresh is unavailable.'});
    },
    async revokeOwnerSessions(input){
      if(!enabled||!writesEnabled||!store||!lock||!UUID.test(input?.ownerID??'')||input.reason!=='safety-kill-switch')return held();
      try{const r=await lock.runForOwners([input.ownerID],async()=>{
        const identity=await authenticateOwner(input.oneWayAuthorization);
        if(identity?.ownerID!==input.ownerID||!HASH.test(identity.oneWaySessionID??'')||!fresh(identity,now())||
          !integer(identity.oneWayExpiresAtMilliseconds)||identity.oneWayExpiresAtMilliseconds<=now()||
          !integer(identity.oneWayIssuedAtMilliseconds)||identity.oneWayIssuedAtMilliseconds>now())return held();
        const result=store.revokeOwnerSessions(input.ownerID);return result?{state:'REVOKED',...result}:held();
      });return r.state==='COMPLETE'?r.value:held();}catch{return held();}
    },
    async revokeOwnerSession(input) {
      // Denial-only local revocation deliberately does not require an open
      // release gate or reachable Matrix server. Existing JWT auth still does.
      if(!enabled || !writesEnabled || !store || !lock || !UUID.test(input?.ownerID??'') ||
          !exact(input,['ownerID','mappingRevision','matrixAccessToken','matrixDeviceID','oneWayAuthorization']) ||
          (input.matrixAccessToken!==undefined&&!identifier(input.matrixAccessToken,8192)))return held();
      try {
        // Denial persists through the registry allocation transaction rather
        // than waiting for an owner guard held by an upstream bind/login.
        // Each token-committing registry operation checks this tombstone inside
        // that SAME allocation transaction before committing a new binding.
        {
          const identity=await authenticateOwner(input.oneWayAuthorization);
          const exactMatrixScope=['matrixAccessToken','matrixDeviceID','mappingRevision'].some(k=>input[k]!==undefined);
          const record=exactMatrixScope&&identifier(input.matrixAccessToken,8192)?store.findAnyByTokenHash(sha('Bearer '+input.matrixAccessToken),identity?.oneWaySessionID):null;
          if(identity?.ownerID!==input.ownerID || !HASH.test(identity.oneWaySessionID??'') || !fresh(identity,now()) ||
              !integer(identity.oneWayExpiresAtMilliseconds)||identity.oneWayExpiresAtMilliseconds<=now()||
              (exactMatrixScope&&(!record||record.ownerID!==input.ownerID||record.oneWaySessionID!==identity.oneWaySessionID||
              record.matrixDeviceID!==input.matrixDeviceID||record.mappingRevision!==input.mappingRevision)))return held();
          return store.revokeOneWaySession(input.ownerID,identity.oneWaySessionID)?{state:'REVOKED'}:held();
        }
      }catch{return held();}
    },
    async handleLogout({authorization}={}) {
      // Policy route logout is a local denial first. SDK/server-token cleanup is
      // forwarded only while genuinely admitted; failure cannot undo denial.
      let record;
      try {if(!store || !bearer(authorization))fail();record=store.findByTokenHash(sha(authorization));}catch{}
      if(!record || !lock)return response(503,{errcode:'M_FORBIDDEN',error:'Standard sign-out is unavailable.'});
      try {
        const r=await lock.runForOwners([record.ownerID],async()=>{
          if(!store.revoke(record.bindingID,record.bindingVersion))return held();
          const initial=await context.capture();
          if(initial && await authorized(initial,record))try{await http.request('/_matrix/client/v3/logout',{method:'POST',authorization,body:{}});}catch{}
          return response(200,{});
        });return r.state==='COMPLETE' && r.value instanceof Response?r.value:response(503,{errcode:'M_FORBIDDEN',error:'Standard sign-out is unavailable.'});
      }catch{return response(503,{errcode:'M_FORBIDDEN',error:'Standard sign-out is unavailable.'});}
    },
  });
}

