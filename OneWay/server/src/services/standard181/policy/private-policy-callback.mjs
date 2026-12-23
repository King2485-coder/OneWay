import {requireAdmittedStandardConfiguration, sameAdmittedStandardConfiguration} from '../../../standard-runtime/ReleaseAdmission/standard-release-admission.mjs';
import {createCallbackBearerVerifier, createOneWayMatrixPolicyCallbacks, createOneWayPolicyStateReaders} from '../../../standard-runtime/MatrixService/policy-callbacks.mjs';
import {createOneWayDatabasePolicyReaders} from './express-adapter.mjs';

const held = () => new Response('{"errcode":"M_FORBIDDEN","error":"OneWay Standard policy is unavailable."}', {status: 503, headers: {'content-type': 'application/json', 'cache-control': 'no-store'}});

/** Mount only on the separate bounded127.0.0.1:17632 callback receiver.
 * Read-only user role inspection does not enable lifecycle administration. */
export function createStandardPrivatePolicyHandler({getEffectiveConfiguration, db, mayCommunicate,
  metadata, readCallbackToken = async () => null, now = () => Date.now()} = {}) {
  let enabled = true;
  try {requireAdmittedStandardConfiguration(getEffectiveConfiguration);} catch {enabled = false;}
  const readers = createOneWayDatabasePolicyReaders({db, mayCommunicate});
  return async request => {
    try {
      if (!enabled) return held();
      const initial = await getEffectiveConfiguration();
      if (!sameAdmittedStandardConfiguration(initial, initial, now())) return held();
      const state = createOneWayPolicyStateReaders({...readers,
        readMatrixAccount: user => metadata?.readUserMetadata(user, initial) ?? null,
        mappingRevision: async () => (await getEffectiveConfiguration())?.mappingRevision, now});
      const handler = createOneWayMatrixPolicyCallbacks({...state, now,
        getConfiguration: async () => initial,
        verifyAuthorization: createCallbackBearerVerifier(() => readCallbackToken(initial))});
      const result = await handler(request);
      if (result.status === 200 && !sameAdmittedStandardConfiguration(initial, await getEffectiveConfiguration(), now())) return held();
      return result;
    } catch {return held();}
  };
}

