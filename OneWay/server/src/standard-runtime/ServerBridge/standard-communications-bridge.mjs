/**
 * Metadata and permission bridge only. This module never contacts Matrix,
 * handles Matrix access tokens, sends messages, or reads cryptographic stores.
 */
export const STANDARD_PREFIX = '/api/communications/standard';
export const MAX_TEXT_UTF8_BYTES = 4096;
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const CHAT = 'm.megolm.v1.aes-sha2';
const TO_DEVICE = 'm.olm.v1.curve25519-aes-sha2';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPERATIONS = new Set(['read', 'sendText', 'callSignaling', 'verifyDevices', 'readReceipt', 'redact']);
const OWNED_HISTORY_OPERATIONS = new Set(['read', 'redact']);
const BOOLEAN_PRIVACY = ['allowForwarding', 'allowCopying', 'allowSavingAttachments'];
const HEADERS = {'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, no-store', 'pragma': 'no-cache', 'x-content-type-options': 'nosniff'};
const SAFE_ERROR_CODES = new Set(['invalid_identifier', 'invalid_operator_configuration', 'privacy_settings_unavailable', 'permission_verification_expired', 'authentication_required', 'invalid_request', 'standard_not_configured', 'account_not_active', 'standard_account_unavailable', 'standard_release_not_authorized', 'standard_operation_unavailable', 'invalid_peer', 'conversation_unavailable', 'communication_not_permitted', 'room_verification_required', 'upstream_verification_unavailable']);

export class StandardBridgeError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}
const fail = (status, code) => { throw new StandardBridgeError(status, code); };
const integer = (value, minimum = 1) => Number.isSafeInteger(value) && value >= minimum;
const exactTrue = value => value === true;
const uuid = value => typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : fail(400, 'invalid_identifier');
const response = (body, status = 200) => new Response(JSON.stringify(body), {status, headers: HEADERS});

export function validatedOrigin(value) {
  let url; try { url = new URL(value); } catch { fail(503, 'invalid_operator_configuration'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) fail(503, 'invalid_operator_configuration');
  return url.origin;
}

function matrixID(value, serverName) {
  if (typeof value !== 'string' || value.length > 255 || !/^@[a-z0-9._=\/-]+:[^\s/]+$/.test(value)) fail(503, 'invalid_operator_configuration');
  if (value.slice(value.indexOf(':') + 1) !== serverName) fail(503, 'invalid_operator_configuration');
  return value;
}

function roomID(value) {
  if (typeof value !== 'string' || !/^![^\s\u0000-\u001f]{1,254}$/.test(value)) fail(503, 'invalid_operator_configuration');
  return value;
}

export function validateOperatorConfiguration(input = {}) {
  if (input.enabled !== true) return {enabled: false};
  const homeserverURL = validatedOrigin(input.homeserverURL);
  const serverName = new URL(homeserverURL).host;
  if (!integer(input.mappingRevision) || !Array.isArray(input.accounts) || !Array.isArray(input.conversations)) fail(503, 'invalid_operator_configuration');
  if (input.maxTextUTF8Bytes !== undefined && input.maxTextUTF8Bytes !== MAX_TEXT_UTF8_BYTES || input.maxAttachmentBytes !== undefined && input.maxAttachmentBytes !== MAX_ATTACHMENT_BYTES) fail(503, 'invalid_operator_configuration');
  const ttlSeconds = input.ttlSeconds ?? 15;
  if (!integer(ttlSeconds) || ttlSeconds > 60) fail(503, 'invalid_operator_configuration');
  const accounts = new Map(), matrixUsers = new Set();
  for (const account of input.accounts) {
    const ownerID = uuid(account.ownerID), matrixUserID = matrixID(account.matrixUserID, serverName);
    if (accounts.has(ownerID) || matrixUsers.has(matrixUserID)) fail(503, 'invalid_operator_configuration');
    accounts.set(ownerID, {ownerID, matrixUserID, enabled: account.enabled === true && account.revokedAt == null});
    matrixUsers.add(matrixUserID);
  }
  const conversations = new Map(), rooms = new Set();
  for (const item of input.conversations) {
    if (!Array.isArray(item.oneWayUserIDs) || item.oneWayUserIDs.length !== 2) fail(503, 'invalid_operator_configuration');
    const members = item.oneWayUserIDs.map(uuid).sort();
    if (members[0] === members[1] || members.some(id => !accounts.has(id))) fail(503, 'invalid_operator_configuration');
    const key = members.join('/'), mappedRoomID = roomID(item.roomID);
    if (conversations.has(key) || rooms.has(mappedRoomID) || item.mappingRevision !== input.mappingRevision) fail(503, 'invalid_operator_configuration');
    const oneWayConversationID = uuid(item.oneWayConversationID);
    conversations.set(key, {oneWayUserIDs: members, roomID: mappedRoomID, oneWayConversationID, mappingRevision: input.mappingRevision, enabled: item.enabled === true && item.revokedAt == null});
    rooms.add(mappedRoomID);
  }
  return {enabled: true, homeserverURL, serverName, mappingRevision: input.mappingRevision, ttlSeconds, accounts, conversations,
    releaseAuthorized: exactTrue(input.releaseAuthorized), privateChatAvailable: exactTrue(input.privateChatAvailable), privateCallsAvailable: exactTrue(input.privateCallsAvailable)};
}

export function validatePrivacySettings(value) {
  if (!value || !['off', 'after_read'].includes(value.expirationMode) || !integer(value.version) || BOOLEAN_PRIVACY.some(k => typeof value[k] !== 'boolean')) fail(503, 'privacy_settings_unavailable');
  const duration = value.expirationDurationSeconds;
  if (duration !== null && !integer(duration, 0) || duration > 30 * 24 * 60 * 60 || value.expirationMode === 'after_read' && duration === null) fail(503, 'privacy_settings_unavailable');
  return {expirationMode: value.expirationMode, expirationDurationSeconds: duration, allowForwarding: value.allowForwarding, allowCopying: value.allowCopying, allowSavingAttachments: value.allowSavingAttachments, version: value.version};
}

function liveProof(proof, now) {
  const checked = Date.parse(proof?.checkedAt), until = Date.parse(proof?.validUntil);
  if (!Number.isFinite(checked) || !Number.isFinite(until) || checked > now || now - checked > 60_000 || until <= now || until > now + 60_000 || until <= checked) fail(403, 'permission_verification_expired');
  return until;
}

function validatedAuthorization(value) {
  if (typeof value !== 'string' || value.length > 8192 || !/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/i.test(value)) fail(401, 'authentication_required');
  return value;
}
const authorizationHeader = request => validatedAuthorization(request.headers.get('authorization'));

/**
 * All callbacks are trusted deployment code. Missing callbacks deny access.
 * `getConfiguration` is called for every request so revocations are not cached.
 * `authenticate` must verify the actual active OneWay owner on every request.
 * `authorizePeer` must recheck OneWay membership, permissions and privacy.
 * `verifyRoom` must independently recheck current encrypted Matrix membership.
 * Owned read/redact may retain the active owner's history after the exact
 * mapped peer leaves; fresh explicit left-member proof is required for that
 * case. All new outbound/contact operations still require both joined users.
 */
export function createStandardCommunicationsBridge({getConfiguration = () => ({enabled: false}), authenticate = async () => null, authorizePeer = async () => null, verifyRoom = async () => null, now = () => Date.now()} = {}) {
  return async function handleStandardRequest(request) {
    try {
      const url = new URL(request.url);
      if (!url.pathname.startsWith(STANDARD_PREFIX + '/')) return response({error: 'not_found'}, 404);
      if (request.method !== 'GET') return response({error: 'method_not_allowed'}, 405);
      if (url.username || url.password || request.headers.has('x-dev-user-id')) fail(400, 'invalid_request');
      const isAccount = url.pathname === STANDARD_PREFIX + '/account';
      const isConversationList = url.pathname === STANDARD_PREFIX + '/conversations';
      const match = url.pathname.match(new RegExp('^' + STANDARD_PREFIX + '/conversations/([^/]+)$'));
      if (!isAccount && !isConversationList && !match) return response({error: 'not_found'}, 404);
      const allowedQuery = isAccount || isConversationList ? [] : ['operation', 'video'];
      for (const key of url.searchParams.keys()) if (!allowedQuery.includes(key) || url.searchParams.getAll(key).length !== 1) fail(400, 'invalid_request');
      if ((isAccount || isConversationList) && url.searchParams.size) fail(400, 'invalid_request');
      const operation = url.searchParams.get('operation') ?? 'read', video = url.searchParams.get('video') ?? '0';
      if (!OPERATIONS.has(operation) || !['0', '1'].includes(video) || operation !== 'callSignaling' && video !== '0') fail(400, 'invalid_request');
      const config = validateOperatorConfiguration(await getConfiguration());
      if (!config.enabled) fail(503, 'standard_not_configured');
      const authorization = authorizationHeader(request), checkedNow = now();
      const identity = await authenticate({authorization, now: checkedNow});
      if (!identity || identity.active !== true || identity.deleted === true || identity.disabled === true) fail(401, 'account_not_active');
      const ownerID = uuid(identity.ownerID), owner = config.accounts.get(ownerID);
      if (!owner?.enabled) fail(403, 'standard_account_unavailable');
      if (isAccount) return response({ownerID, homeserverURL: config.homeserverURL, matrixUserID: owner.matrixUserID, edition: 'standard', chatAlgorithm: CHAT, toDeviceAlgorithm: TO_DEVICE, callSignalingVersion: '1', callMediaProtocol: 'DTLS-SRTP', homeserverConfigured: true, endToEndEncryptionRequired: true, releaseAuthorized: config.releaseAuthorized, privateChatAvailable: config.privateChatAvailable, privateCallsAvailable: config.privateCallsAvailable, mappingRevision: config.mappingRevision, maxTextUTF8Bytes: MAX_TEXT_UTF8_BYTES, maxAttachmentBytes: MAX_ATTACHMENT_BYTES});
      if (!config.releaseAuthorized) fail(503, 'standard_release_not_authorized');
      if (isConversationList) {
        if (!config.privateChatAvailable && !config.privateCallsAvailable) fail(503, 'standard_operation_unavailable');
        const peerIDs = [...config.conversations.values()].filter(item => item.enabled && item.oneWayUserIDs.includes(ownerID)).map(item => item.oneWayUserIDs.find(id => id !== ownerID)).filter(id => config.accounts.has(id)).sort();
        return response({peerIDs});
      }
      const operationAvailable = operation === 'verifyDevices' ? config.privateChatAvailable || config.privateCallsAvailable : operation === 'callSignaling' ? config.privateCallsAvailable : config.privateChatAvailable;
      if (!operationAvailable) fail(503, 'standard_operation_unavailable');
      let peerID; try { peerID = uuid(decodeURIComponent(match[1])); } catch { fail(400, 'invalid_identifier'); }
      if (peerID === ownerID) fail(400, 'invalid_peer');
      const peer = config.accounts.get(peerID), mapping = config.conversations.get([ownerID, peerID].sort().join('/'));
      if (!peer || !mapping?.enabled || !OWNED_HISTORY_OPERATIONS.has(operation) && !peer.enabled) fail(403, 'conversation_unavailable');
      const permission = await authorizePeer({authorization, ownerID, peerID, oneWayConversationID: mapping.oneWayConversationID, operation, video: video === '1', now: checkedNow});
      if (!permission || permission.ownerID !== ownerID || permission.peerID !== peerID || permission.accountActive !== true || permission.conversationMember !== true || permission.revoked === true) fail(403, 'communication_not_permitted');
      if (!OWNED_HISTORY_OPERATIONS.has(operation) && permission.peerActive !== true || ['sendText', 'readReceipt'].includes(operation) && permission.canMessage !== true || operation === 'verifyDevices' && permission.canMessage !== true && permission.canCall !== true) fail(403, 'communication_not_permitted');
      if (operation === 'callSignaling' && (permission.canCall !== true || video === '1' && permission.canVideo !== true)) fail(403, 'communication_not_permitted');
      const permissionUntil = liveProof(permission, now()), privacySettings = validatePrivacySettings(permission.privacySettings);
      const proof = await verifyRoom({ownerID, peerID, roomID: mapping.roomID, ownerMatrixID: owner.matrixUserID, peerMatrixID: peer.matrixUserID, mappingRevision: mapping.mappingRevision, homeserverURL: config.homeserverURL, operation, now: now()});
      const expectedMembers = [owner.matrixUserID, peer.matrixUserID].sort();
      const leftMembers = proof?.leftMatrixUserIDs === undefined ? [] : proof.leftMatrixUserIDs;
      const bothJoined = Array.isArray(proof?.joinedMatrixUserIDs) && JSON.stringify([...proof.joinedMatrixUserIDs].sort()) === JSON.stringify(expectedMembers) && Array.isArray(leftMembers) && leftMembers.length === 0;
      const ownedHistoryAfterPeerLeft = OWNED_HISTORY_OPERATIONS.has(operation) && Array.isArray(proof?.joinedMatrixUserIDs) && proof.joinedMatrixUserIDs.length === 1 && proof.joinedMatrixUserIDs[0] === owner.matrixUserID && Array.isArray(proof.leftMatrixUserIDs) && proof.leftMatrixUserIDs.length === 1 && proof.leftMatrixUserIDs[0] === peer.matrixUserID;
      if (!proof || proof.roomID !== mapping.roomID || proof.revoked === true || proof.joinRule !== 'invite' || proof.historyVisibility !== 'joined' || proof.encryptionAlgorithm !== CHAT || !bothJoined && !ownedHistoryAfterPeerLeft || !Array.isArray(proof.invitedMatrixUserIDs) || proof.invitedMatrixUserIDs.length !== 0) fail(403, 'room_verification_required');
      const proofUntil = liveProof(proof, now()), responseNow = now();
      const validUntil = Math.min(permissionUntil, proofUntil, checkedNow + config.ttlSeconds * 1000);
      if (validUntil <= responseNow) fail(403, 'permission_verification_expired');
      // Allowlist every response field. Callback/provider keys and credentials
      // cannot escape through accidental object spreading.
      return response({conversationID: peerID, ownerID, peerID, roomID: mapping.roomID, ownerMatrixID: owner.matrixUserID, peerMatrixID: peer.matrixUserID, mappingRevision: mapping.mappingRevision, validUntil: new Date(validUntil).toISOString(), privacySettings, canMessage: permission.canMessage === true, canCall: permission.canCall === true, canVideo: permission.canVideo === true});
    } catch (error) {
      return error instanceof StandardBridgeError && SAFE_ERROR_CODES.has(error.code) && [400, 401, 403, 404, 405, 503].includes(error.status) ? response({error: error.code}, error.status) : response({error: 'standard_temporarily_unavailable'}, 503);
    }
  };
}

async function boundedJSON(response, maxBytes) {
  if (response.status !== 200 || response.redirected || !response.headers.get('content-type')?.toLowerCase().startsWith('application/json')) fail(response.status === 401 ? 401 : 503, response.status === 401 ? 'account_not_active' : 'upstream_verification_unavailable');
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) fail(503, 'upstream_verification_unavailable');
  const reader = response.body?.getReader(); if (!reader) fail(503, 'upstream_verification_unavailable');
  const parts = []; let size = 0;
  try {
    for (;;) { const {done, value} = await reader.read(); if (done) break; size += value.length; if (size > maxBytes) { await reader.cancel(); fail(503, 'upstream_verification_unavailable'); } parts.push(value); }
    const bytes = new Uint8Array(size); let offset = 0; for (const value of parts) { bytes.set(value, offset); offset += value.length; }
    return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
  } catch (error) { if (error instanceof StandardBridgeError) throw error; fail(503, 'upstream_verification_unavailable'); }
}

/**
 * Adapts only existing OneWay GET APIs. Tokens remain request-scoped variables;
 * they are never logged, cached, written to disk or included in any response.
 * The active-account guarantee depends on the existing upstream JWT middleware.
 */
export function createOneWayUpstreamAuthorization({baseURL, fetcher = fetch, timeoutMs = 5000, maxResponseBytes = 65536, now = () => Date.now()} = {}) {
  const origin = validatedOrigin(baseURL);
  if (!integer(timeoutMs) || timeoutMs > 10_000 || !integer(maxResponseBytes) || maxResponseBytes > 262144) throw new Error('Invalid bounded upstream configuration');
  const get = async (path, authorization) => {
    validatedAuthorization(authorization);
    const url = new URL(path, origin);
    if (url.origin !== origin || !path.startsWith('/api/')) fail(503, 'upstream_verification_unavailable');
    try {
      const result = await fetcher(url.href, {method: 'GET', headers: {authorization, accept: 'application/json'}, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(timeoutMs)});
      return await boundedJSON(result, maxResponseBytes);
    } catch (error) { if (error instanceof StandardBridgeError) throw error; fail(503, 'upstream_verification_unavailable'); }
  };
  return {
    authenticate: async ({authorization}) => {
      const profile = await get('/api/auth/me', authorization);
      const ownerID = uuid(profile.userId);
      if (profile.accountStatus !== undefined && profile.accountStatus !== 'active' || profile.loginDisabledAt != null) fail(401, 'account_not_active');
      return {ownerID, active: true, deleted: false, disabled: false};
    },
    authorizePeer: async ({authorization, ownerID, peerID, oneWayConversationID, operation}) => {
      uuid(ownerID); uuid(peerID); uuid(oneWayConversationID);
      if (OWNED_HISTORY_OPERATIONS.has(operation)) {
        // Reading an owned history is not permission to send. Account blocks or
        // a hidden/deleted peer profile must not erase the owner's history.
        const privacy = await get('/api/messages/conversations/' + encodeURIComponent(oneWayConversationID) + '/privacy', authorization);
        let permissions = null;
        try { permissions = await get('/api/communication-hub/peers/' + encodeURIComponent(peerID), authorization); } catch { /* Unknown send permissions stay false; membership was verified separately. */ }
        const checked = now();
        const validPermissions = permissions?.unavailable === false && ['canMessage', 'canCall', 'canVideo'].every(key => typeof permissions[key] === 'boolean');
        return {ownerID, peerID, accountActive: true, peerActive: false, conversationMember: true, revoked: false,
          canMessage: validPermissions && permissions.canMessage, canCall: validPermissions && permissions.canCall, canVideo: validPermissions && permissions.canVideo,
          privacySettings: validatePrivacySettings(privacy.privacy), checkedAt: new Date(checked).toISOString(), validUntil: new Date(checked + 15_000).toISOString()};
      }
      const [profile, permissions, privacy] = await Promise.all([
        get('/api/social/profiles/by-user/' + encodeURIComponent(peerID), authorization),
        get('/api/communication-hub/peers/' + encodeURIComponent(peerID), authorization),
        get('/api/messages/conversations/' + encodeURIComponent(oneWayConversationID) + '/privacy', authorization),
      ]);
      if (profile?.profile?.userId !== peerID || profile.profile.accountStatus !== undefined && profile.profile.accountStatus !== 'active' || permissions.unavailable !== false || typeof permissions.canMessage !== 'boolean' || typeof permissions.canCall !== 'boolean' || typeof permissions.canVideo !== 'boolean') fail(403, 'communication_not_permitted');
      const checked = now();
      return {ownerID, peerID, accountActive: true, peerActive: true, conversationMember: true, revoked: false, canMessage: permissions.canMessage, canCall: permissions.canCall, canVideo: permissions.canVideo, privacySettings: validatePrivacySettings(privacy.privacy), checkedAt: new Date(checked).toISOString(), validUntil: new Date(checked + 15_000).toISOString()};
    },
  };
}

/** Optional Node HTTP adapter. It accepts GETs only and consumes no body. */
export function createNodeStandardHandler(bridge, {publicOrigin} = {}) {
  const origin = validatedOrigin(publicOrigin);
  return async (incoming, outgoing) => {
    try {
      const url = new URL(incoming.url || '/', origin);
      if (url.origin !== origin) { outgoing.writeHead(400, HEADERS); outgoing.end(JSON.stringify({error: 'invalid_request'})); return; }
      const headers = new Headers();
      for (const name of ['authorization', 'x-dev-user-id']) if (typeof incoming.headers[name] === 'string') headers.set(name, incoming.headers[name]);
      const request = new Request(url, {method: incoming.method, headers});
      const result = await bridge(request);
      outgoing.writeHead(result.status, Object.fromEntries(result.headers));
      outgoing.end(Buffer.from(await result.arrayBuffer()));
    } catch { outgoing.writeHead(503, HEADERS); outgoing.end(JSON.stringify({error: 'standard_temporarily_unavailable'})); }
  };
}
