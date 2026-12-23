'use strict';
const {createOneWayStandardAdmittedServices} = require('../../standard-runtime/ReleaseAdmission/host-wiring.mjs');
const {createOneWayUpstreamAuthorization, createNodeStandardHandler} = require('../../standard-runtime/ServerBridge/standard-communications-bridge.mjs');
const {createCurrentMatrixRoomProof} = require('./room-state-proof');
const {createOneWayPolicyStateReaders} = require('../../standard-runtime/MatrixService/policy-callbacks.mjs');

const held = (_req, res) => {res.writeHead(503, {'content-type': 'application/json', 'cache-control': 'private, no-store'}); res.end('{"error":"standard_not_configured"}');};
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const ownedHistory = operation => operation === 'read' || operation === 'redact';

// The live /auth/me contract does not include loginDisabledAt. Standard must
// independently read only the authoritative account metadata it needs. Reads
// are fresh and fail closed; these checks never write or expose account data.
function createActiveAccountCheck(database) {
  return async ownerID => {
    try {
      if (typeof ownerID !== 'string' || !UUID.test(ownerID) || typeof database?.user?.findUnique !== 'function') return false;
      const account = await database.user.findUnique({where: {id: ownerID},
        select: {id: true, accountStatus: true, loginDisabledAt: true}});
      return account?.id === ownerID && account.accountStatus === 'active' && account.loginDisabledAt === null;
    } catch {return false;}
  };
}

/** Deployment-owned options only, never an HTTP registration/configuration
 * route. No environment/key discovery, listener, signing, or activation. */
function createExistingOneWayStandardServices(options = {}) {
  const {publicOrigin, oneWayAPIOrigin, matrixOrigin, getMatrixAdminAuthorization, formerProvisionerIDs,
    getOperatorConfiguration = async () => ({enabled: false}), getTrustConfiguration = async () => null,
    reviewedArtifactDirectory, reviewedEvidenceDirectory, oneWayFetcher = fetch, matrixFetcher = fetch,
    policy = {}, lifecycle = {}, policyDatabase, mayCommunicate, now = () => Date.now()} = options;
  if (!publicOrigin || !oneWayAPIOrigin || !matrixOrigin) return Object.freeze({handleStandardHTTP: held,
    handlePolicyRequest: async () => new Response('{}', {status: 503}),
    reconcileLifecycle: async () => ({state: 'HELD', code: 'standard_not_configured'})});
  const upstream = createOneWayUpstreamAuthorization({baseURL: oneWayAPIOrigin, fetcher: oneWayFetcher, now});
  const roomProof = createCurrentMatrixRoomProof({matrixOrigin, getAdminAuthorization: getMatrixAdminAuthorization,
    formerProvisionerIDs, fetcher: matrixFetcher, now});
  const activeAccount = createActiveAccountCheck(policyDatabase);
  const activeParticipants = async input => await activeAccount(input.ownerID) &&
    (ownedHistory(input.operation) || await activeAccount(input.peerID));
  const authenticate = async input => {
    const identity = await upstream.authenticate(input);
    return identity && await activeAccount(identity.ownerID) ? identity : null;
  };
  const authorizePeer = async input => {
    if (!await activeParticipants(input)) return null;
    const permission = await upstream.authorizePeer(input);
    return permission && await activeParticipants(input) ? permission : null;
  };
  const verifyRoom = async input => {
    if (!await activeParticipants(input)) return null;
    const proof = await roomProof(input);
    // Keep the original proof timestamps. A later account check cannot renew
    // the existing permission/room observation or extend its validity window.
    return proof && await activeParticipants(input) ? proof : null;
  };
  let services;
  // These are the actual existing server's metadata fields/contact predicate.
  // No chat preview/message/password/key reader participates in callbacks.
  const readers = policyDatabase?.user?.findUnique && typeof mayCommunicate === 'function'
    ? createOneWayPolicyStateReaders({
      readAccount: ownerID => policyDatabase.user.findUnique({where: {id: ownerID}, select: {id: true, accountStatus: true, loginDisabledAt: true, publicProfileHiddenAt: true}}),
      mayCommunicate: (ownerID, peerID) => mayCommunicate(policyDatabase, ownerID, peerID),
      readMatrixAccount: matrixUserID => services.lifecycle.readUserMetadata(matrixUserID),
      mappingRevision: async () => (await getOperatorConfiguration())?.mappingRevision, now}) : {};
  services = createOneWayStandardAdmittedServices({getOperatorConfiguration, getTrustConfiguration,
    reviewedArtifactDirectory, reviewedEvidenceDirectory, authenticate, authorizePeer, verifyRoom, policy: {...policy, ...readers},
    lifecycle: {...lifecycle, baseURL: matrixOrigin, serverName: new URL(matrixOrigin).host,
      getAdminAuthorization: getMatrixAdminAuthorization, fetcher: matrixFetcher}, now});
  return Object.freeze({handleStandardHTTP: createNodeStandardHandler(services.standard, {publicOrigin}),
    // Mount only on the separately authenticated private callback receiver;
    // never expose lifecycle administration as a public request route.
    handlePolicyRequest: services.policy, reconcileLifecycle: services.lifecycle.reconcile});
}
module.exports = {createExistingOneWayStandardServices};
