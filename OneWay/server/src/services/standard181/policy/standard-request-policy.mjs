import {requireAdmittedStandardConfiguration, sameAdmittedStandardConfiguration} from '../../../standard-runtime/ReleaseAdmission/standard-release-admission.mjs';
import {validateOperatorConfiguration} from '../../../standard-runtime/ServerBridge/standard-communications-bridge.mjs';
import {requireDurablePolicyGuard} from './durable-policy-guard.mjs';
import {isIP} from 'node:net';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const SESSION_FIELDS = ['ownerID', 'matrixUserID', 'matrixDeviceID', 'oneWaySessionID', 'bindingID',
  'bindingVersion', 'mappingRevision', 'accountVersion', 'sessionEpoch'];
const TO_DEVICE_TYPES = new Set(['m.room.encrypted', 'm.room_key_request', 'm.room_key.withheld',
  'm.key.verification.request', 'm.key.verification.ready', 'm.key.verification.start',
  'm.key.verification.accept', 'm.key.verification.key', 'm.key.verification.mac',
  'm.key.verification.done', 'm.key.verification.cancel']);
const STATE_TYPES = new Set(['m.room.create', 'm.room.encryption', 'm.room.member', 'm.room.join_rules',
  'm.room.history_visibility', 'm.room.power_levels', 'm.room.name', 'm.room.topic']);
// Exact SDK startup recovery metadata only; no arbitrary account-data write or
// dynamic secret-storage key access is introduced by this startup allowlist.
const STARTUP_ACCOUNT_DATA_TYPES = new Set(['m.key_backup', 'm.org.matrix.custom.backup_disabled',
  'm.secret_storage.default_key']);
const TURN_PATH = '/_matrix/client/v3/voip/turnServer';
const TURN_MAXIMUM_BYTES = 65536, TURN_MAXIMUM_TTL_SECONDS = 30;
const HEADERS = {'content-type': 'application/json', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff'};
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const ascii = (value, max = 255) => typeof value === 'string' && value.length >= 1 && value.length <= max && /^[!-~]+$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const fresh = (value, now) => Number.isSafeInteger(value?.checkedAtMilliseconds) &&
  Number.isSafeInteger(value?.validUntilMilliseconds) && value.checkedAtMilliseconds <= now &&
  now - value.checkedAtMilliseconds <= 60000 && value.validUntilMilliseconds > now &&
  value.validUntilMilliseconds <= now + 60000 && value.validUntilMilliseconds > value.checkedAtMilliseconds;
const response = (status, code) => new Response(JSON.stringify({errcode: status === 401 ? 'M_UNKNOWN_TOKEN' : 'M_FORBIDDEN', error: code}), {status, headers: HEADERS});
const held = () => response(503, 'OneWay Standard policy is unavailable.');
const denied = () => response(403, 'OneWay account or communication is unavailable.');
const fail = () => {throw new Error('standard_policy_unavailable');};
const unavailablePolicy = () => {
  const handler = async () => held();
  Object.defineProperty(handler, 'ready', {value: async () => false});
  return handler;
};

function segments(url) {
  return url.pathname.split('/').filter(Boolean).map(value => {
    const decoded = decodeURIComponent(value);
    if (!ascii(decoded) || /[%\\/\u0000-\u001f]/.test(decoded)) fail();
    return decoded;
  });
}
function route(request) {
  const url = new URL(request.url);
  if (url.username || url.password || url.hash || [...url.searchParams].some(([key]) => ['access_token', 'user_id'].includes(key)) ||
      [...new Set(url.searchParams.keys())].some(key => url.searchParams.getAll(key).length !== 1)) fail();
  const p = segments(url), method = request.method;
  if (method === 'GET' && url.pathname === '/_matrix/client/versions' && !url.search) return {kind: 'discovery', url};
  if (method === 'GET' && url.pathname === TURN_PATH && request.url === url.origin + TURN_PATH) return {kind: 'turn', url};
  if (p[0] !== '_matrix' || p[1] !== 'client' || !['v3', 'r0'].includes(p[2])) fail();
  const r = p.slice(3);
  if (method === 'POST' && r.length === 1 && ['login', 'refresh', 'logout'].includes(r[0]) && !url.search) return {kind: r[0], url};
  if (method === 'GET' && r.length === 1 && r[0] === 'sync') {
    const allowed = new Set(['since', 'timeout', 'full_state', 'filter', 'set_presence']);
    if ([...url.searchParams.keys()].some(key => !allowed.has(key))) fail();
    return {kind: 'sync', url};
  }
  if (r[0] === 'rooms' && r.length >= 3) {
    const roomID = r[1];
    if (!roomID.startsWith('!')) fail();
    if (method === 'PUT' && r.length === 5 && r[2] === 'send' && r[3] === 'm.room.encrypted' && !url.search) return {kind: 'delivery', roomID, url};
    if (method === 'POST' && r.length === 5 && r[2] === 'receipt' && ['m.read', 'm.read.private'].includes(r[3]) && !url.search) return {kind: 'delivery', roomID, url};
    if (method === 'POST' && r.length === 3 && r[2] === 'read_markers' && !url.search) return {kind: 'delivery', roomID, url};
    if (method === 'PUT' && r.length === 4 && r[2] === 'typing' && !url.search) return {kind: 'delivery', roomID, matrixUserID: r[3], url};
    if (method === 'PUT' && r.length === 5 && r[2] === 'redact' && !url.search) return {kind: 'ownRedaction', roomID, eventID: r[3], url};
    if (method === 'GET' && ((r.length === 3 && r[2] === 'messages') || (r.length === 4 && r[2] === 'event'))) {
      const allowed = r[2] === 'messages' ? new Set(['from', 'to', 'dir', 'limit', 'filter']) : new Set();
      if ([...url.searchParams.keys()].some(key => !allowed.has(key))) fail();
      return {kind: 'history', roomID, url};
    }
    fail(); // No client room/state/power/membership administration passthrough.
  }
  if (method === 'PUT' && r.length === 3 && r[0] === 'sendToDevice' && TO_DEVICE_TYPES.has(r[1]) && !url.search) return {kind: 'toDevice', url};
  if (method === 'GET' && r.length === 4 && r[0] === 'user' && r[2] === 'account_data' &&
      STARTUP_ACCOUNT_DATA_TYPES.has(r[3]) && !url.search) return {kind: 'own', matrixUserID: r[1], url};
  if (method === 'POST' && r.length === 2 && r[0] === 'keys' && ['query', 'claim'].includes(r[1]) && !url.search) return {kind: 'keyRecipients', recipientField: r[1] === 'query' ? 'device_keys' : 'one_time_keys', url};
  if (method === 'POST' && r.join('/') === 'keys/signatures/upload' && !url.search) return {kind: 'keySignatures', url};
  if (method === 'GET' && r.length === 2 && r[0] === 'keys' && r[1] === 'changes') return {kind: 'keyChanges', url};
  const simpleOwn = method === 'GET' && ((!url.search && r.length === 2 && r[0] === 'account' && r[1] === 'whoami') ||
    (!url.search && r.length === 1 && ['capabilities', 'devices'].includes(r[0])));
  const keyOwn = method === 'POST' && !url.search &&
    (r.join('/') === 'keys/upload' || r.join('/') === 'keys/device_signing/upload');
  const backupOwn = ['GET', 'POST', 'PUT'].includes(method) && r[0] === 'room_keys' &&
    ['version', 'keys'].includes(r[1]) && r.length <= 4 &&
    [...url.searchParams.keys()].every(key => key === 'version');
  if (simpleOwn || keyOwn || backupOwn) return {kind: 'own', url};
  fail();
}
async function bytes(value, maximum) {
  const body = value.body;
  if (!body) return new Uint8Array();
  const length = Number(value.headers.get('content-length'));
  if (Number.isFinite(length) && length > maximum) fail();
  const reader = body.getReader(), chunks = []; let size = 0;
  for (;;) {
    const item = await reader.read(); if (item.done) break;
    size += item.value.length;
    if (size > maximum) {await reader.cancel(); fail();}
    chunks.push(item.value);
  }
  const out = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) {out.set(chunk, offset); offset += chunk.length;}
  return out;
}
async function jsonBody(value, maximum) {
  const out = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(await bytes(value, maximum)));
  if (!object(out)) fail();
  return out;
}
function sameSession(a, b) {
  return !!a && !!b && SESSION_FIELDS.every(field => a[field] === b[field]);
}
function active(account, ownerID) {
  return account?.id === ownerID && account.accountStatus === 'active' &&
    account.loginDisabledAt === null && account.publicProfileHiddenAt === null;
}

function validTURNURI(value) {
  if (!ascii(value, 512) || value.length < 8 || /[\\/@%#]/.test(value)) return false;
  const parts = /^(turn|turns):([^?]+)(?:\?transport=(udp|tcp))?$/.exec(value);
  if (!parts) return false;
  const address = parts[2]; let host, port;
  if (address.startsWith('[')) {
    const match = /^\[([0-9a-fA-F:.]+)\](?::([0-9]{1,5}))?$/.exec(address);
    if (!match || isIP(match[1]) !== 6) return false;
    [, host, port] = match;
  } else {
    const match = /^([^:]+)(?::([0-9]{1,5}))?$/.exec(address);
    if (!match) return false;
    [, host, port] = match;
    if (host.length > 253 || !host.split('.').every(label => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label)) ||
        /^[0-9.]+$/.test(host) && isIP(host) !== 4) return false;
  }
  return port === undefined || Number(port) >= 1 && Number(port) <= 65535;
}
function turnLeaseDeadline(session, now) {
  const until = session?.leaseExpiresAtMilliseconds;
  return Number.isSafeInteger(until) && until > now && until <= now + 120000 &&
    session.validUntilMilliseconds <= until ? Math.min(until, session.validUntilMilliseconds) : null;
}
function turnTimingFits(timing, session, now) {
  const deadline = turnLeaseDeadline(session, now);
  return deadline !== null && (!timing || positive(timing.ttlSeconds) && timing.ttlSeconds <= TURN_MAXIMUM_TTL_SECONDS &&
    Number.isSafeInteger(timing.expiresAtMilliseconds) && timing.expiresAtMilliseconds > now &&
    timing.expiresAtMilliseconds <= Math.min(deadline, timing.initialLeaseDeadline) &&
    now + timing.ttlSeconds * 1000 <= Math.min(deadline, timing.initialLeaseDeadline) &&
    timing.expiresAtMilliseconds <= now + timing.ttlSeconds * 1000);
}
function turnResponseTiming(body, session, initialLeaseDeadline, now) {
  if (!object(body) || Object.keys(body).length !== 4 || Object.keys(body).some(key => !['username', 'password', 'uris', 'ttl'].includes(key)) ||
      !ascii(body.username, 512) || !ascii(body.password, 2048) || !Array.isArray(body.uris) || body.uris.length < 1 || body.uris.length > 8 ||
      new Set(body.uris).size !== body.uris.length || !body.uris.every(validTURNURI) || !positive(body.ttl) || body.ttl > TURN_MAXIMUM_TTL_SECONDS) fail();
  // This narrow profile accepts only the pinned upstream's owned shared-secret
  // username format. Static/unscoped/provider-cached credentials remain held.
  const suffix = ':' + session.matrixUserID;
  if (!body.username.endsWith(suffix)) fail();
  const expiry = body.username.slice(0, -suffix.length);
  if (!/^[1-9][0-9]{0,12}$/.test(expiry)) fail();
  const timing = {ttlSeconds: body.ttl, expiresAtMilliseconds: Number(expiry) * 1000, initialLeaseDeadline};
  if (!turnTimingFits(timing, session, now)) fail();
  return timing;
}

/** Mandatory mediation component only. No listener, credential loading, DB
 * import, provisioning or release authority. Dispatch is deployment-owned and
 * must target only the fixed private homeserver with no alternate client path.
 * The same durable guard must wrap authoritative status/contact/session commits;
 * otherwise cross-service block ordering is not established by this module. */
export function createStandardRequestPolicy({getEffectiveConfiguration, resolveSession = async () => null,
  readAccount = async () => null, mayCommunicate = async () => false, verifyRoom = async () => null,
  authorizeOwnedHistory = async () => null, authorizeOwnRedaction = async () => null, guard, handleLogin, handleRefresh, handleLogout,
  now = () => Date.now(), maximumBytes = 1024 * 1024} = {}) {
  try {requireAdmittedStandardConfiguration(getEffectiveConfiguration); requireDurablePolicyGuard(guard);}
  catch {return unavailablePolicy();}
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1024 || maximumBytes > 4 * 1024 * 1024) throw new Error('Invalid Standard policy bound');

  const config = async () => {
    const value = await getEffectiveConfiguration();
    if (!sameAdmittedStandardConfiguration(value, value, now())) fail();
    const parsed = validateOperatorConfiguration(value);
    if (!parsed.enabled || !parsed.releaseAuthorized) fail();
    return {value, parsed};
  };
  const context = async request => {
    const configuration = await config(), authorization = request.headers.get('authorization');
    if (typeof authorization !== 'string' || !/^Bearer [!-~]{1,8192}$/.test(authorization)) fail();
    const session = await resolveSession(authorization);
    if (!session || !UUID.test(session.ownerID) || !UUID.test(session.bindingID) ||
        !ascii(session.matrixUserID) || !ascii(session.matrixDeviceID) || !ascii(session.oneWaySessionID) ||
        !positive(session.bindingVersion) || !positive(session.mappingRevision) || !positive(session.accountVersion) ||
        !Number.isSafeInteger(session.sessionEpoch) || session.sessionEpoch < 0 || !fresh(session, now())) fail();
    const account = configuration.parsed.accounts.get(session.ownerID);
    if (!account?.enabled || account.matrixUserID !== session.matrixUserID || session.mappingRevision !== configuration.parsed.mappingRevision ||
        !active(await readAccount(session.ownerID), session.ownerID)) fail();
    return {...configuration, session};
  };
  const current = async (request, before) => {
    const after = await context(request);
    if (!sameAdmittedStandardConfiguration(before.value, after.value, now()) || !sameSession(before.session, after.session)) fail();
    return after;
  };
  const mappingFor = (ctx, roomID) => [...ctx.parsed.conversations.values()].find(item => item.enabled &&
    item.roomID === roomID && item.oneWayUserIDs.includes(ctx.session.ownerID));
  const pairMapping = (ctx, peerID) => ctx.parsed.conversations.get([ctx.session.ownerID, peerID].sort().join('/'));
  const turnMapping = ctx => {
    const mappings = [...ctx.parsed.conversations.values()].filter(item => item.enabled);
    return mappings.length === 1 && mappings[0].oneWayUserIDs.includes(ctx.session.ownerID) ? mappings[0] : null;
  };
  const roomProof = async (ctx, mapping, operation, allowLeft = false) => {
    const peerID = mapping.oneWayUserIDs.find(id => id !== ctx.session.ownerID);
    const peer = ctx.parsed.accounts.get(peerID), owner = ctx.parsed.accounts.get(ctx.session.ownerID);
    if (!peer || !owner) return false;
    const value = await verifyRoom({ownerID: owner.ownerID, peerID, ownerMatrixID: owner.matrixUserID,
      peerMatrixID: peer.matrixUserID, mappingRevision: mapping.mappingRevision, roomID: mapping.roomID,
      homeserverURL: ctx.parsed.homeserverURL, operation, now: now()}, ctx.value);
    const joined = [...(value?.joinedMatrixUserIDs ?? [])].sort(), expected = [owner.matrixUserID, peer.matrixUserID].sort();
    const left = value?.leftMatrixUserIDs ?? [];
    const membership = JSON.stringify(joined) === JSON.stringify(expected) && left.length === 0 ||
      allowLeft && joined.length === 1 && joined[0] === owner.matrixUserID && left.length === 1 && left[0] === peer.matrixUserID;
    const checked = Date.parse(value?.checkedAt), until = Date.parse(value?.validUntil);
    return value?.roomID === mapping.roomID && value.joinRule === 'invite' && value.historyVisibility === 'joined' &&
      value.encryptionAlgorithm === 'm.megolm.v1.aes-sha2' && Array.isArray(value.invitedMatrixUserIDs) &&
      value.invitedMatrixUserIDs.length === 0 && value.revoked === false && membership &&
      Number.isFinite(checked) && Number.isFinite(until) && checked <= now() && now() - checked <= 60000 && until > now() && until <= now() + 60000;
  };
  const delivery = async (ctx, mapping) => {
    if (!mapping?.enabled) return false;
    const peerID = mapping.oneWayUserIDs.find(id => id !== ctx.session.ownerID), peer = ctx.parsed.accounts.get(peerID);
    return peer?.enabled === true && active(await readAccount(peerID), peerID) &&
      await mayCommunicate(ctx.session.ownerID, peerID) === true && await roomProof(ctx, mapping, 'sendText');
  };
  const recipient = async (ctx, matrixUserID) => {
    if (matrixUserID === ctx.session.matrixUserID) return true;
    const peer = [...ctx.parsed.accounts.values()].find(item => item.matrixUserID === matrixUserID);
    return !!peer && await delivery(ctx, pairMapping(ctx, peer.ownerID));
  };
  const requestAllowed = async (request, selected, ctx) => {
    if (!ctx.parsed.privateChatAvailable && !ctx.parsed.privateCallsAvailable) return false;
    if (selected.matrixUserID && selected.matrixUserID !== ctx.session.matrixUserID) return false;
    if (selected.kind === 'turn') {
      const mapping = turnMapping(ctx);
      if (!ctx.parsed.privateCallsAvailable || !mapping || !turnTimingFits(selected.turnTiming, ctx.session, now())) return false;
      const peerID = mapping.oneWayUserIDs.find(id => id !== ctx.session.ownerID), peer = ctx.parsed.accounts.get(peerID);
      if (!peer?.enabled || !active(await readAccount(peerID), peerID) || await mayCommunicate(ctx.session.ownerID, peerID) !== true ||
          !await roomProof(ctx, mapping, 'callSignaling')) return false;
      return turnTimingFits(selected.turnTiming, ctx.session, now());
    }
    // A generic encrypted event cannot be classified as chat versus call by
    // reading ciphertext. Require both approved capabilities for this route.
    if (selected.kind === 'delivery') return ctx.parsed.privateChatAvailable && ctx.parsed.privateCallsAvailable && delivery(ctx, mappingFor(ctx, selected.roomID));
    if (selected.kind === 'ownRedaction') {
      const mapping = mappingFor(ctx, selected.roomID);
      if (!ctx.parsed.privateChatAvailable || !mapping || !await roomProof(ctx, mapping, 'redact', true)) return false;
      const proof = await authorizeOwnRedaction({ownerID: ctx.session.ownerID, roomID: mapping.roomID,
        mappingRevision: mapping.mappingRevision, eventID: selected.eventID,
        matrixUserID: ctx.session.matrixUserID, matrixDeviceID: ctx.session.matrixDeviceID,
        matrixAuthorization: request.headers.get('authorization')});
      return proof?.allowed === true && proof.ownerID === ctx.session.ownerID && proof.roomID === mapping.roomID &&
        proof.mappingRevision === mapping.mappingRevision && proof.eventID === selected.eventID && fresh(proof, now());
    }
    if (selected.kind === 'history') {
      if (!ctx.parsed.privateChatAvailable) return false;
      const mapping = mappingFor(ctx, selected.roomID);
      if (!mapping) return false;
      if (await delivery(ctx, mapping)) return true;
      if (!await roomProof(ctx, mapping, 'read', true)) return false;
      const proof = await authorizeOwnedHistory({ownerID: ctx.session.ownerID, roomID: mapping.roomID,
        mappingRevision: mapping.mappingRevision, method: request.method, pathAndQuery: selected.url.pathname + selected.url.search});
      return proof?.allowed === true && proof.ownerID === ctx.session.ownerID && proof.roomID === mapping.roomID &&
        proof.mappingRevision === mapping.mappingRevision && proof.method === request.method &&
        proof.pathAndQuery === selected.url.pathname + selected.url.search && fresh(proof, now());
    }
    for (const userID of selected.recipientIDs ?? []) if (!await recipient(ctx, userID)) return false;
    return true;
  };
  const allowedUsers = async ctx => {
    const users = new Set([ctx.session.matrixUserID]);
    for (const peer of ctx.parsed.accounts.values()) if (peer.ownerID !== ctx.session.ownerID && await delivery(ctx, pairMapping(ctx, peer.ownerID))) users.add(peer.matrixUserID);
    return users;
  };
  const filterSync = async (body, ctx) => {
    const users = await allowedUsers(ctx), joined = {};
    if (body.rooms?.join !== undefined && !object(body.rooms.join)) fail();
    for (const [roomID, room] of Object.entries(body.rooms?.join ?? {})) {
      const mapping = mappingFor(ctx, roomID);
      if (!ctx.parsed.privateChatAvailable || !ctx.parsed.privateCallsAvailable || !mapping || !await delivery(ctx, mapping) || !object(room)) continue;
      const members = new Set(mapping.oneWayUserIDs.map(id => ctx.parsed.accounts.get(id)?.matrixUserID));
      const events = room.timeline?.events;
      if (events !== undefined && !Array.isArray(events)) fail();
      const stateEvents = room.state?.events;
      if (stateEvents !== undefined && !Array.isArray(stateEvents)) fail();
      // Opaque encrypted/control event values remain byte-equivalent JSON values.
      // No ciphertext, key or signature value is interpreted by policy.
      joined[roomID] = {...room,
        ...(events === undefined ? {} : {timeline: {...room.timeline, events: events.filter(e => members.has(e?.sender) &&
          (e.type === 'm.room.encrypted' || e.type === 'm.room.redaction' &&
            ascii(e.redacts ?? e.content?.redacts) || STATE_TYPES.has(e.type) && typeof e.state_key === 'string'))}}),
        ...(stateEvents === undefined ? {} : {state: {...room.state, events: stateEvents.filter(e => STATE_TYPES.has(e?.type))}})};
    }
    if (body.to_device?.events !== undefined && !Array.isArray(body.to_device.events)) fail();
    const result = {};
    if (typeof body.next_batch !== 'string' || body.next_batch.length > 4096) fail();
    result.next_batch = body.next_batch;
    result.rooms = {join: joined};
    result.to_device = {events: (body.to_device?.events ?? []).filter(e => users.has(e?.sender) && TO_DEVICE_TYPES.has(e?.type))};
    for (const key of ['account_data', 'device_one_time_keys_count', 'device_unused_fallback_key_types']) if (body[key] !== undefined) result[key] = body[key];
    result.device_lists = {changed: (body.device_lists?.changed ?? []).filter(id => users.has(id)),
      left: (body.device_lists?.left ?? []).filter(id => users.has(id))};
    return result;
  };

  const handler = async (request, dispatch = async () => held()) => {
    let selected, initial;
    try {
      selected = route(request);
      initial = await config();
      if (['login', 'refresh', 'logout'].includes(selected.kind)) {
        const handler = selected.kind === 'login' ? handleLogin : selected.kind === 'refresh' ? handleRefresh : handleLogout;
        if (typeof handler !== 'function') return held();
        const result = selected.kind === 'logout'
          ? await handler({authorization: request.headers.get('authorization')})
          : await handler(await jsonBody(request.clone(), maximumBytes));
        if (!(result instanceof Response)) return held();
        const data = await bytes(result, maximumBytes), after = await config();
        if (!sameAdmittedStandardConfiguration(initial.value, after.value, now())) return held();
        return new Response(data, {status: result.status, headers: HEADERS});
      }
      if (selected.kind === 'discovery') {
        const result = await dispatch(request), data = await bytes(result, maximumBytes), after = await config();
        return sameAdmittedStandardConfiguration(initial.value, after.value, now())
          ? new Response(data, {status: result.status, headers: HEADERS}) : held();
      }
      const before = await context(request);
      if (!['GET', 'HEAD'].includes(request.method)) {
        // Consume only a bounded clone. The original request/body is forwarded
        // unchanged, and it is never cloned again after dispatch consumes it.
        if (['toDevice', 'keyRecipients', 'keySignatures'].includes(selected.kind)) {
          const body = await jsonBody(request.clone(), maximumBytes);
          const recipients = selected.kind === 'toDevice' ? body.messages : selected.kind === 'keySignatures' ? body : body[selected.recipientField];
          if (!object(recipients) || Object.keys(recipients).length < 1 || Object.keys(recipients).length > 64) return denied();
          for (const devices of Object.values(recipients)) {
            if (selected.recipientField === 'device_keys') {
              if (!Array.isArray(devices) || devices.length > 256 || devices.some(id => !ascii(id))) return denied();
            } else if (!object(devices) || Object.keys(devices).length < 1 || Object.keys(devices).length > 256 || Object.keys(devices).some(id => !ascii(id))) return denied();
          }
          selected.recipientIDs = Object.freeze(Object.keys(recipients));
        } else await bytes(request.clone(), maximumBytes);
      }
      const owners = new Set([before.session.ownerID]);
      if (selected.kind === 'turn') {
        const mapping = turnMapping(before);
        if (!mapping) return denied();
        mapping.oneWayUserIDs.forEach(owner => owners.add(owner));
        selected.initialLeaseDeadline = turnLeaseDeadline(before.session, now());
        if (selected.initialLeaseDeadline === null) return held();
      } else if (selected.roomID) {
        const mapping = mappingFor(before, selected.roomID);
        if (!mapping) return denied();
        mapping.oneWayUserIDs.forEach(owner => owners.add(owner));
      } else if (['sync', 'toDevice', 'keyRecipients', 'keySignatures', 'keyChanges'].includes(selected.kind)) {
        before.parsed.accounts.forEach(account => owners.add(account.ownerID));
      }
      if (owners.size > 64) return held();
      // Long polling must not hold status/session mutation locks while waiting.
      let upstream;
      if (selected.kind === 'sync') {
        upstream = await dispatch(request);
        if (!(upstream instanceof Response)) return held();
        upstream = {status: upstream.status, body: await jsonBody(upstream, maximumBytes)};
      }
      const operation = await guard.runForOwners([...owners], async () => {
        const ctx = await current(request, before);
        if (!await requestAllowed(request, selected, ctx)) return denied();
        if (selected.kind === 'turn' && !turnTimingFits(selected.turnTiming, (await current(request, ctx)).session, now())) return denied();
        let result;
        if (selected.kind === 'sync') {
          if (upstream.status !== 200) return held();
          result = new Response(JSON.stringify(await filterSync(upstream.body, ctx)), {status: 200, headers: HEADERS});
        } else {
          const raw = await dispatch(request);
          if (!(raw instanceof Response)) return held();
          if (selected.kind === 'turn') {
            if (raw.status !== 200 || raw.redirected || !raw.headers.get('content-type')?.toLowerCase().startsWith('application/json')) return held();
            const body = await jsonBody(raw, Math.min(maximumBytes, TURN_MAXIMUM_BYTES));
            selected.turnTiming = turnResponseTiming(body, ctx.session, selected.initialLeaseDeadline, now());
            result = new Response(JSON.stringify(body), {status: 200, headers: HEADERS});
          } else {
            const data = await bytes(raw, maximumBytes);
            if (selected.kind === 'keyChanges') {
            const body = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(data)), users = await allowedUsers(ctx);
            result = new Response(JSON.stringify({changed: (body.changed ?? []).filter(id => users.has(id)),
              left: (body.left ?? []).filter(id => users.has(id))}), {status: raw.status, headers: HEADERS});
            } else result = new Response(data, {status: raw.status, headers: HEADERS});
          }
        }
        const after = await current(request, ctx);
        if (!await requestAllowed(request, selected, selected.kind === 'turn' ? after : ctx)) return denied();
        // Denial-only session retirement does not wait for an owner guard.
        // Re-resolve after the final awaited pair proof and serialization.
        if (selected.kind === 'turn' && !turnTimingFits(selected.turnTiming, (await current(request, after)).session, now())) return denied();
        return result;
      });
      return operation.state === 'COMPLETE' ? operation.value : held();
    } catch {return held();}
  };
  // Allows the Express adapter to reject absent admission before consuming a
  // request body that may carry SDK credentials. Every real request rechecks.
  Object.defineProperty(handler, 'ready', {value: async () => {try {await config(); return true;} catch {return false;}}});
  return handler;
}

