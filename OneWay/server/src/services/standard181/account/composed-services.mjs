import {createProtectedArtifactBindingReader,readProtectedStandardApproval,createStandardReleaseAdmission,
  createAdmittedStandardConfiguration} from '../../../standard-runtime/ReleaseAdmission/standard-release-admission.mjs';
import {createContext,createMatrixHTTP,bearer} from './admitted-context.mjs';
import {createStandardSessionSetup} from './session-bootstrap.mjs';
import {createOneWayAccountSetupRouter,createOneWaySessionReaders,createStandardOneWayRevocationCheck} from './oneway-http-adapter.mjs';
import {createPrivateMatrixFetcher} from './private-matrix-fetch.mjs';
import {createOneWayAccountProvisioningRouter} from './provisioning-http-adapter.mjs';
import {createStandardAccountProvisioner} from './account-provisioning.mjs';
import {createOneWayRoomSetupRouter} from './room-setup-driver.mjs';

/** Composition only. This creates the real core-branded provider from existing
 * verifier factories; it cannot mint or relabel approval. Missing sources deny.
 * Account/policy/old host must import the SAME deployed standard-runtime path. */
export function createAccountSetupGraph({
  deployment={}, enabled=false,writesEnabled=false, registry,guard,db,
  readMatrixAccountRole,fetcher=fetch,now=()=>Date.now(),allowedHosts,coHosted=false,provisioning={},mayCommunicate,
}={}) {
  const getOperatorConfiguration=deployment.getOperatorConfiguration??(async()=>({enabled:false}));
  const getTrustConfiguration=deployment.getTrustConfiguration??(async()=>null);
  const artifacts=createProtectedArtifactBindingReader({directory:deployment.reviewedArtifactDirectory});
  const admission=createStandardReleaseAdmission({getTrustConfiguration,
    readApprovalBundle:()=>readProtectedStandardApproval(deployment.reviewedEvidenceDirectory),
    readActualArtifactBinding:artifacts,now});
  const getEffectiveConfiguration=createAdmittedStandardConfiguration({getOperatorConfiguration,getAdmission:admission,now});
  const context=createContext({enabled,getEffectiveConfiguration,now});
  const dispatch=coHosted?createPrivateMatrixFetcher({enabled,publicOrigin:deployment.matrixOrigin,allowedHosts,getEffectiveConfiguration,fetcher,now}):fetcher;
  let http;try{http=createMatrixHTTP({matrixOrigin:deployment.matrixOrigin,allowedHosts,fetcher:dispatch});}catch{}
  const role=readMatrixAccountRole??(async matrixUserID=>{
    try{
      const initial=await context.capture();if(!initial || !http || initial.config.homeserverURL!==http.origin ||
          ![...initial.config.accounts.values()].some(x=>x.enabled&&x.matrixUserID===matrixUserID))return null;
      const authorization=await deployment.getMatrixAdminAuthorization?.();
      if(!bearer(authorization) || !await context.same(initial))return null;
      const raw=await http.request('/_synapse/admin/v2/users/'+encodeURIComponent(matrixUserID),{authorization});
      if(raw.value?.name!==matrixUserID || ['admin','locked','deactivated'].some(k=>![true,false,0,1].includes(raw.value[k])) ||
          !await context.same(initial))return null;
      return {matrixUserID,admin:raw.value.admin===true||raw.value.admin===1,locked:raw.value.locked===true||raw.value.locked===1,
        deactivated:raw.value.deactivated===true||raw.value.deactivated===1,
        checkedAtMilliseconds:now(),validUntilMilliseconds:now()+30000};
    }catch{return null;}
  });
  const readers=createOneWaySessionReaders({db,registry:registry,now});
  const options={enabled,writesEnabled,getEffectiveConfiguration,matrixOrigin:deployment.matrixOrigin,allowedHosts,
    registry,guard,...readers,readMatrixAccountRole:role,fetcher:dispatch,now};
  const gatewaySessions=createStandardSessionSetup(options);
  // Setup-only dispatch is never a public Matrix/admin proxy. Only the exact
  // plan/intent/readback coordinator receives its provisioning endpoints.
  const setupDispatch=coHosted?createPrivateMatrixFetcher({enabled,publicOrigin:deployment.matrixOrigin,allowedHosts,
    getEffectiveConfiguration,fetcher,now,allowProvisioningWrites:true}):fetcher;
  // The factory receives THIS real branded provider. An authority wrapper
  // closure is deliberately not accepted by the unchanged canonical core.
  const provisioningDependencies=typeof provisioning==='function'?provisioning({getEffectiveConfiguration}):provisioning;
  const provisioningOptions={...(provisioningDependencies??{}),enabled,writesEnabled,getEffectiveConfiguration,matrixOrigin:deployment.matrixOrigin,allowedHosts,
    guard,registry,...readers,getAdminAuthorization:deployment.getMatrixAdminAuthorization,fetcher:setupDispatch,now};
  return Object.freeze({
    getEffectiveConfiguration,gatewaySessions,matrixFetcher:dispatch,
    createRevocationMiddleware(){return createStandardOneWayRevocationCheck({db,registry,now});},
    async revokeOwnerSessions({request,ownerID,reason}={}){
      if(request?.userId!==ownerID||reason!=='safety-kill-switch')return{state:'HELD'};
      const identity=await readers.authenticatedProof(request,request.headers?.authorization,{allowRevoked:true});
      if(!identity)return{state:'HELD'};
      return createStandardSessionSetup({...options,authenticateOwner:async authorization=>authorization===request.headers.authorization?identity:null})
        .revokeOwnerSessions({ownerID,reason,oneWayAuthorization:request.headers.authorization});
    },
    createHTTPRouter({Router,authenticate}={}) {
      return createOneWayAccountSetupRouter({Router,authenticate,db,sessionOptions:options,now});
    },
    createProvisioningHTTPRouter({Router,authenticate}={}){
      return createOneWayAccountProvisioningRouter({Router,authenticate,db,options:provisioningOptions,now});
    },
    createRoomHTTPRouter({Router,authenticate}={}){
      return createOneWayRoomSetupRouter({Router,authenticate,db,mayCommunicate,options:provisioningOptions,now});
    },
    createRoomProvisioner({authenticateOwner,authorizePlan,commitRoomMapping}={}){
      return createStandardAccountProvisioner({...provisioningOptions,authenticateOwner,authorizePlan,commitRoomMapping});
    },
  });
}

