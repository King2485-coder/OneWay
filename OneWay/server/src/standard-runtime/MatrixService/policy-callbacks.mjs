import {timingSafeEqual} from 'node:crypto';
import {validateOperatorConfiguration} from '../ServerBridge/standard-communications-bridge.mjs';

const PREFIX = '/callbacks/';
const HEADERS = {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff'};
const CALLBACKS = new Set(['check_login_for_spam', 'check_event_for_spam', 'user_may_invite', 'user_may_join_room', 'accept_make_join', 'user_may_create_room', 'user_may_create_room_alias', 'user_may_publish_room', 'federated_user_may_invite']);
const NEVER_NORMAL_CLIENT = new Set(['user_may_create_room', 'user_may_create_room_alias', 'user_may_publish_room', 'federated_user_may_invite']);
const verdict = (allow, unavailable = false) => new Response(JSON.stringify(allow ? {} : {errcode: 'M_FORBIDDEN', error: unavailable ? 'OneWay communication policy is unavailable.' : 'OneWay account or communication unavailable.'}), {status: allow ? 200 : unavailable ? 503 : 403, headers: HEADERS});
const fresh = (proof, now) => typeof proof?.checkedAt === 'string' && typeof proof?.validUntil === 'string' && Date.parse(proof.checkedAt) <= now && now - Date.parse(proof.checkedAt) <= 60_000 && Date.parse(proof.validUntil) > now && Date.parse(proof.validUntil) <= now + 60_000;

/** A standard bearer-secret verifier; the credential provider is injected and
 * called per request. No credential is loaded, generated, retained or logged. */
export function createCallbackBearerVerifier(getExpectedToken = async () => null) {
  return async authorization => {
    const expected = await getExpectedToken();
    if (typeof expected !== 'string' || expected.length < 16 || expected.length > 8192 || !/^[!-~]+$/.test(expected) || typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) return false;
    const actualBytes = Buffer.from(authorization.slice(7)), expectedBytes = Buffer.from(expected);
    return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
  };
}

async function boundedBody(request, maximum) {
  const length = Number(request.headers.get('content-length'));
  if (Number.isFinite(length) && length > maximum) throw new Error('body_limit');
  const reader = request.body?.getReader(); if (!reader) throw new Error('missing_body');
  const chunks = []; let size = 0;
  for (;;) { const result = await reader.read(); if (result.done) break; size += result.value.length; if (size > maximum) {await reader.cancel(); throw new Error('body_limit');} chunks.push(result.value); }
  const bytes = new Uint8Array(size); let offset = 0; for (const chunk of chunks) {bytes.set(chunk, offset); offset += chunk.length;}
  const body = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
  if (!body || Array.isArray(body) || typeof body !== 'object') throw new Error('invalid_body');
  return body;
}

/** Metadata-only Tuwunel/synapse-http-antispam callback implementation.
 * Missing configuration/authentication/authoritative readers denies actions.
 * Only ordinary mapped users belong here; server-admin callback bypass must be
 * excluded and verified by deployment, not assumed from this handler. */
export function createOneWayMatrixPolicyCallbacks({getConfiguration = () => ({enabled: false}), verifyAuthorization = async () => false, readAccountState = async () => null, readPairState = async () => null, now = () => Date.now(), maxBodyBytes = 65536} = {}) {
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1024 || maxBodyBytes > 262144) throw new Error('Invalid callback body bound');
  return async request => {
    try {
      const url = new URL(request.url), callback = url.pathname.slice(PREFIX.length);
      if (request.method !== 'POST' || !url.pathname.startsWith(PREFIX) || !CALLBACKS.has(callback) || url.search || !request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) return verdict(false);
      if (!await verifyAuthorization(request.headers.get('authorization'))) return verdict(false);
      const config = validateOperatorConfiguration(await getConfiguration());
      if (!config.enabled || !config.releaseAuthorized) return verdict(false, true);
      const body = await boundedBody(request, maxBodyBytes);
      if (NEVER_NORMAL_CLIENT.has(callback)) return verdict(false);
      const byMatrix = new Map([...config.accounts.values()].map(value => [value.matrixUserID, value]));
      const accountFor = matrixUserID => typeof matrixUserID === 'string' ? byMatrix.get(matrixUserID) : null;
      const activeAccount = async account => {
        if (!account?.enabled) return false;
        const proof = await readAccountState({ownerID: account.ownerID, matrixUserID: account.matrixUserID});
        return proof?.ownerID === account.ownerID && proof.active === true && proof.deleted === false && proof.disabled === false && proof.matrixUserIsAdmin === false && fresh(proof, now());
      };
      if (callback === 'check_login_for_spam') return verdict(await activeAccount(accountFor(body.user_id)));
      let sender, target, requestedRoomID;
      if (callback === 'check_event_for_spam') {
        // Ciphertext is never inspected or retained. Plaintext message/state
        // traffic from ordinary clients is not accepted in managed rooms.
        if (body.event?.type !== 'm.room.encrypted' || body.event.state_key !== undefined) return verdict(false);
        sender = body.event.sender; requestedRoomID = body.event.room_id;
      } else if (callback === 'user_may_invite') {
        if (typeof body.invitee !== 'string') return verdict(false);
        sender = body.inviter; target = body.invitee; requestedRoomID = body.room_id;
      } else {
        sender = body.user; requestedRoomID = body.room;
      }
      const account = accountFor(sender), mapping = [...config.conversations.values()].find(value => value.enabled && value.roomID === requestedRoomID);
      if (!account || !mapping || !mapping.oneWayUserIDs.includes(account.ownerID) || !await activeAccount(account)) return verdict(false);
      const peerID = mapping.oneWayUserIDs.find(value => value !== account.ownerID), peer = config.accounts.get(peerID);
      if (!peer?.enabled || target !== undefined && target !== peer.matrixUserID) return verdict(false);
      const proof = await readPairState({ownerID: account.ownerID, peerID, roomID: mapping.roomID, mappingRevision: mapping.mappingRevision});
      return verdict(proof?.ownerID === account.ownerID && proof.peerID === peerID && proof.ownerActive === true && proof.peerActive === true && proof.connectionApproved === true && proof.blocked === false && proof.mappingRevision === mapping.mappingRevision && fresh(proof, now()));
    } catch { return verdict(false, true); }
  };
}

/** Reuses deployment-supplied OneWay readers and current Matrix role facts;
 * does not reproduce OneWay's contact/block rules or query a database itself. */
export function createOneWayPolicyStateReaders({readAccount = async () => null, mayCommunicate = async () => false, readMatrixAccount = async () => null, mappingRevision, now = () => Date.now()} = {}) {
  const stamp = () => {const value = now(); return {checkedAt: new Date(value).toISOString(), validUntil: new Date(value + 15_000).toISOString()};};
  const active = value => value?.accountStatus === 'active' && value.loginDisabledAt === null && value.publicProfileHiddenAt === null;
  return {
    readAccountState: async ({ownerID, matrixUserID}) => {
      const [account, matrix] = await Promise.all([readAccount(ownerID), readMatrixAccount(matrixUserID)]);
      return {ownerID, active: account?.id === ownerID && active(account) && matrix?.userID === matrixUserID && matrix.locked === false && matrix.deactivated === false, deleted: !account, disabled: !!account && !active(account), matrixUserIsAdmin: matrix?.admin !== false, ...stamp()};
    },
    readPairState: async ({ownerID, peerID, mappingRevision: requestedRevision}) => {
      const [owner, peer, allowed] = await Promise.all([readAccount(ownerID), readAccount(peerID), mayCommunicate(ownerID, peerID)]);
      const currentRevision = typeof mappingRevision === 'function' ? await mappingRevision() : mappingRevision;
      const ownerActive = owner?.id === ownerID && active(owner), peerActive = peer?.id === peerID && active(peer);
      return {ownerID, peerID, ownerActive, peerActive, connectionApproved: ownerActive && peerActive && allowed === true && currentRevision === requestedRevision, blocked: allowed !== true, mappingRevision: currentRevision, ...stamp()};
    },
  };
}
