import {createRequire} from 'node:module';
import {requireAdmittedStandardConfiguration, sameAdmittedStandardConfiguration} from '../../../standard-runtime/ReleaseAdmission/standard-release-admission.mjs';
import {validateOperatorConfiguration} from '../../../standard-runtime/ServerBridge/standard-communications-bridge.mjs';
const require = createRequire(import.meta.url);
const {createCurrentMatrixRoomProof} = require('../../standard/room-state-proof.js');
const RAW = 'http://127.0.0.1:17631';

async function boundedJSON(result, maximum) {
  if (!(result instanceof Response) || result.status !== 200 || result.redirected ||
      !result.headers.get('content-type')?.toLowerCase().startsWith('application/json')) throw new Error('metadata_unavailable');
  const reader = result.body?.getReader(); if (!reader) throw new Error('metadata_unavailable');
  const chunks = []; let size = 0;
  for (;;) {const value = await reader.read(); if (value.done) break; size += value.value.length; if (size > maximum) {await reader.cancel(); throw new Error('metadata_bound');} chunks.push(value.value);}
  const bytes = new Uint8Array(size); let offset = 0; for (const value of chunks) {bytes.set(value, offset); offset += value.length;}
  return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
}
const flag = value => value === true || value === 1 ? true : value === false || value === 0 ? false : null;

/** Private GET-only metadata adapter, not lifecycle write enablement. Fixed
 * localhost dispatch preserves the reviewed room-state verifier unchanged. */
export function createLoopbackMatrixMetadata({getEffectiveConfiguration, readAuthorization = async () => null,
  fetcher = fetch, formerProvisionerIDs = [], now = () => Date.now()} = {}) {
  let enabled = true;
  try {requireAdmittedStandardConfiguration(getEffectiveConfiguration);} catch {enabled = false;}
  const current = async initial => {
    if (!enabled) throw new Error('metadata_unavailable');
    const value = await getEffectiveConfiguration();
    if (!sameAdmittedStandardConfiguration(initial, value, now())) throw new Error('metadata_unavailable');
    return validateOperatorConfiguration(value);
  };
  const get = async (pathname, initial, maximum = 262144) => {
    await current(initial);
    const authorization = await readAuthorization(initial);
    if (typeof authorization !== 'string' || !/^Bearer [!-~]{16,8192}$/.test(authorization)) throw new Error('metadata_unavailable');
    await current(initial);
    const result = await fetcher(new URL(pathname, RAW), {method: 'GET', headers: {authorization, accept: 'application/json'},
      redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5000)});
    const body = await boundedJSON(result, maximum);
    await current(initial); return body;
  };
  return Object.freeze({
    readUserMetadata: async (matrixUserID, initial) => {
      try {
        const cfg = await current(initial);
        if (![...cfg.accounts.values()].some(account => account.matrixUserID === matrixUserID)) return null;
        const body = await get('/_synapse/admin/v2/users/' + encodeURIComponent(matrixUserID), initial, 65536);
        const admin = flag(body.admin), locked = flag(body.locked), deactivated = flag(body.deactivated);
        return body.name === matrixUserID && admin !== null && locked !== null && deactivated !== null
          ? {userID: matrixUserID, admin, locked, deactivated} : null;
      } catch {return null;}
    },
    verifyRoom: async (input, initial) => {
      try {
        const cfg = await current(initial);
        const room = [...cfg.conversations.values()].find(value => value.enabled && value.roomID === input?.roomID &&
          value.oneWayUserIDs.includes(input.ownerID) && value.oneWayUserIDs.includes(input.peerID));
        if (!room || input.mappingRevision !== cfg.mappingRevision || input.ownerID === input.peerID ||
            input.ownerMatrixID !== cfg.accounts.get(input.ownerID)?.matrixUserID ||
            input.peerMatrixID !== cfg.accounts.get(input.peerID)?.matrixUserID || input.homeserverURL !== cfg.homeserverURL) return null;
        const proof = createCurrentMatrixRoomProof({matrixOrigin: cfg.homeserverURL, formerProvisionerIDs, now,
          getAdminAuthorization: async () => {await current(initial); return readAuthorization(initial);},
          fetcher: async (url, options) => {
            const expected = new URL(cfg.homeserverURL), requested = new URL(url);
            if (requested.origin !== expected.origin || options.method !== 'GET' ||
                requested.pathname !== '/_synapse/admin/v1/rooms/' + encodeURIComponent(input.roomID) + '/state' ||
                requested.search || requested.hash) throw new Error('metadata_unavailable');
            await current(initial);
            return fetcher(new URL(requested.pathname, RAW), options);
          }});
        const value = await proof(input);
        await current(initial); return value;
      } catch {return null;}
    },
  });
}

