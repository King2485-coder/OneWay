import {createProtectedArtifactBindingReader, createStandardReleaseAdmission, readProtectedStandardApproval, createAdmittedStandardBridge, createAdmittedStandardConfiguration, sameAdmittedStandardConfiguration} from './standard-release-admission.mjs';
import {validateOperatorConfiguration} from '../ServerBridge/standard-communications-bridge.mjs';
import {createOneWayMatrixPolicyCallbacks} from '../MatrixService/policy-callbacks.mjs';
import {createMatrixLifecycleAdapter} from '../MatrixService/lifecycle-adapter.mjs';

/** Prepared host entry point. No automatic mounting, environment/key reads,
 * listener, signing or configuration writes. Missing connections stay closed. */
export function createOneWayStandardAdmittedServices({getOperatorConfiguration, getTrustConfiguration, reviewedArtifactDirectory, reviewedEvidenceDirectory, authenticate, authorizePeer, verifyRoom, policy = {}, lifecycle = {}, now = () => Date.now()} = {}) {
  const readActualArtifactBinding = createProtectedArtifactBindingReader({directory: reviewedArtifactDirectory});
  const getAdmission = createStandardReleaseAdmission({getTrustConfiguration, readApprovalBundle: () => readProtectedStandardApproval(reviewedEvidenceDirectory), readActualArtifactBinding, now});
  const getEffectiveConfiguration = createAdmittedStandardConfiguration({getOperatorConfiguration, getAdmission, now});
  const standard = createAdmittedStandardBridge({getEffectiveConfiguration, authenticate, authorizePeer, verifyRoom, now});
  const policyHandler = async request => {
    let initial;
    const handler = createOneWayMatrixPolicyCallbacks({...policy, getConfiguration: async () => (initial = await getEffectiveConfiguration()), now});
    const result = await handler(request);
    if (result.status === 200 && !sameAdmittedStandardConfiguration(initial, await getEffectiveConfiguration(), now())) return new Response('{"errcode":"M_FORBIDDEN","error":"OneWay communication policy is unavailable."}', {status: 503, headers: {'content-type': 'application/json', 'cache-control': 'no-store'}});
    return result;
  };
  // The same closed, fresh provider gates lifecycle identity selection and
  // authority checks before every existing adapter write. Writes still need
  // their independent explicit authorization and durable event journal.
  const authorizedConfiguration = async initial => {
    try {
      const current = await getEffectiveConfiguration();
      if (!sameAdmittedStandardConfiguration(initial, current, now())) return null;
      const config = validateOperatorConfiguration(current);
      if (!config.enabled || !config.releaseAuthorized) return null;
      return config;
    } catch {return null;}
  };
  const lifecycleFor = initial => {
    const mapping = async ownerID => {
      const config = await authorizedConfiguration(initial), item = config?.accounts.get(ownerID);
      return item ? {ownerID: item.ownerID, matrixUserID: item.matrixUserID, mappingRevision: config.mappingRevision} : null;
    };
    return createMatrixLifecycleAdapter({...lifecycle,
      getAdminAuthorization: async () => {
        if (!await authorizedConfiguration(initial)) return null;
        return typeof lifecycle.getAdminAuthorization === 'function' ? lifecycle.getAdminAuthorization() : null;
      }, resolveMapping: mapping,
      authorizeLifecycleEvent: async event => {
        if (!await mapping(event.ownerID)) return null;
        return typeof lifecycle.authorizeLifecycleEvent === 'function' ? lifecycle.authorizeLifecycleEvent(event) : null;
      }, now});
  };
  const guardedLifecycle = Object.freeze({
    readUserMetadata: async matrixUserID => {
      const initial = await getEffectiveConfiguration(), config = await authorizedConfiguration(initial);
      if (!config || ![...config.accounts.values()].some(item => item.matrixUserID === matrixUserID)) return null;
      const result = await lifecycleFor(initial).readUserMetadata(matrixUserID);
      return await authorizedConfiguration(initial) ? result : null;
    },
    reconcile: async event => {
      const initial = await getEffectiveConfiguration();
      const result = await lifecycleFor(initial).reconcile(event);
      if (['COMPLETE', 'ALREADY_COMPLETE'].includes(result.state) && !await authorizedConfiguration(initial)) return {...result, state: 'UNKNOWN', code: 'standard_admission_changed_during_lifecycle'};
      return result;
    },
  });
  return Object.freeze({standard, policy: policyHandler, lifecycle: guardedLifecycle});
}

export function createOneWayStandardAdmittedHost(options = {}) {
  return createOneWayStandardAdmittedServices(options).standard;
}
