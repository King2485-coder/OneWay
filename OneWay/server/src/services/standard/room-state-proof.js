'use strict';
// Metadata-only, read-only Tuwunel API integration. Never requests a timeline,
// message, media item, device key, session token or cryptographic store.
const CHAT = 'm.megolm.v1.aes-sha2';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const fail = () => {throw new Error('standard_room_proof_unavailable');};
function origin(value) {
  const u = new URL(value);
  if (u.protocol !== 'https:' || u.username || u.password || u.pathname !== '/' || u.search || u.hash) fail();
  return u.origin;
}
const localID = (id, host) => typeof id === 'string' && id.length <= 255 && /^@[a-z0-9._=\/-]+:[^\s/]+$/.test(id) && id.slice(id.indexOf(':') + 1) === host;
const roomID = value => typeof value === 'string' && /^![^\s\x00-\x1f]{1,254}$/.test(value);
const integer = value => Number.isSafeInteger(value) && value >= 0 && value <= 1000;
async function boundedJSON(response, maximum) {
  if (response.status !== 200 || response.redirected || !response.headers.get('content-type')?.toLowerCase().startsWith('application/json')) fail();
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > maximum) fail();
  const reader = response.body?.getReader(); if (!reader) fail();
  const parts = []; let size = 0;
  for (;;) {
    const item = await reader.read(); if (item.done) break;
    size += item.value.length;
    if (size > maximum) {await reader.cancel(); fail();}
    parts.push(item.value);
  }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const part of parts) {bytes.set(part, offset); offset += part.length;}
  return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
}

/** The privileged credential is injected only into this separate read-only
 * adapter; it is never passed to ServerBridge or returned by this function. */
function createCurrentMatrixRoomProof({matrixOrigin, getAdminAuthorization = async () => null,
  formerProvisionerIDs = [], fetcher = fetch, now = () => Date.now(), timeoutMs = 5000,
  maximumBytes = 262144, ttlMs = 15000} = {}) {
  const fixedOrigin = origin(matrixOrigin), host = new URL(fixedOrigin).host;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10000 ||
      !Number.isSafeInteger(maximumBytes) || maximumBytes < 1024 || maximumBytes > 262144 ||
      !Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 15000 ||
      !Array.isArray(formerProvisionerIDs) || formerProvisionerIDs.length > 4 ||
      new Set(formerProvisionerIDs).size !== formerProvisionerIDs.length ||
      formerProvisionerIDs.some(id => !localID(id, host))) throw new Error('Invalid Standard room proof configuration');
  return async input => {
    try {
      const started = now();
      if (!input || origin(input.homeserverURL) !== fixedOrigin || !UUID.test(input.ownerID) || !UUID.test(input.peerID) || input.ownerID === input.peerID ||
          !Number.isSafeInteger(input.mappingRevision) || input.mappingRevision < 1 || !roomID(input.roomID) ||
          !localID(input.ownerMatrixID, host) || !localID(input.peerMatrixID, host) || input.ownerMatrixID === input.peerMatrixID ||
          !['read', 'sendText', 'callSignaling', 'verifyDevices', 'readReceipt', 'redact'].includes(input.operation) ||
          formerProvisionerIDs.includes(input.ownerMatrixID) || formerProvisionerIDs.includes(input.peerMatrixID)) return null;
      const authorization = await getAdminAuthorization();
      if (typeof authorization !== 'string' || !/^Bearer [!-~]{16,8192}$/.test(authorization)) return null;
      const url = new URL('/_synapse/admin/v1/rooms/' + encodeURIComponent(input.roomID) + '/state', fixedOrigin);
      const response = await fetcher(url, {method: 'GET', headers: {authorization, accept: 'application/json'}, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(timeoutMs)});
      const raw = await boundedJSON(response, maximumBytes);
      if (!Array.isArray(raw.state) || raw.state.length > 1024) return null;
      const state = new Map(), members = new Map();
      for (const event of raw.state) {
        if (!event || typeof event.type !== 'string' || typeof event.state_key !== 'string' || !event.content || Array.isArray(event.content) || typeof event.content !== 'object' || event.room_id !== undefined && event.room_id !== input.roomID) return null;
        const key = JSON.stringify([event.type, event.state_key]); if (state.has(key)) return null;
        state.set(key, event.content);
        if (event.type === 'm.room.member') {
          if (!localID(event.state_key, host) || !['join', 'leave', 'ban', 'invite', 'knock'].includes(event.content.membership)) return null;
          members.set(event.state_key, event.content.membership);
        }
      }
      const content = type => state.get(JSON.stringify([type, '']));
      if (content('m.room.encryption')?.algorithm !== CHAT || content('m.room.join_rules')?.join_rule !== 'invite' ||
          content('m.room.history_visibility')?.history_visibility !== 'joined' || content('m.room.create')?.['m.federate'] !== false) return null;
      // Ordinary mapped users may send encrypted events and redact their own
      // events; they may not change room security/membership/power policy.
      const power = content('m.room.power_levels'); if (!power || !power.users || !power.events) return null;
      const userLevel = id => power.users[id] ?? power.users_default ?? 0;
      const stateLevel = type => power.events[type] ?? power.state_default ?? 50;
      const levels = ['m.room.encryption', 'm.room.join_rules', 'm.room.history_visibility', 'm.room.power_levels'].map(stateLevel);
      if (levels.some(value => !integer(value) || value < 100) || ['invite', 'kick', 'ban'].some(key => !integer(power[key]) || power[key] < 100) ||
          [input.ownerMatrixID, input.peerMatrixID].some(id => !integer(userLevel(id)) || userLevel(id) >= Math.min(...levels, power.invite, power.kick, power.ban))) return null;
      for (const [id, membership] of members) {
        if (id === input.ownerMatrixID || id === input.peerMatrixID) continue;
        // A separately vetted former provisioning identity may only be left.
        if (membership !== 'leave' || !formerProvisionerIDs.includes(id)) return null;
      }
      const owner = members.get(input.ownerMatrixID), peer = members.get(input.peerMatrixID);
      const history = ['read', 'redact'].includes(input.operation);
      if (owner !== 'join' || !(peer === 'join' || history && peer === 'leave')) return null;
      const finished = now(); if (finished < started || finished - started >= ttlMs) return null;
      return {roomID: input.roomID, joinRule: 'invite', historyVisibility: 'joined', encryptionAlgorithm: CHAT,
        joinedMatrixUserIDs: [input.ownerMatrixID, ...(peer === 'join' ? [input.peerMatrixID] : [])],
        leftMatrixUserIDs: peer === 'leave' ? [input.peerMatrixID] : [], invitedMatrixUserIDs: [],
        revoked: false, checkedAt: new Date(finished).toISOString(), validUntil: new Date(started + ttlMs).toISOString()};
    } catch {return null;}
  };
}
module.exports = {createCurrentMatrixRoomProof};
