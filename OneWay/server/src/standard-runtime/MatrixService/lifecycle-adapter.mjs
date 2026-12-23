import {createHash} from 'node:crypto';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TYPES = new Set(['accountDisabled', 'accountDeleted', 'sessionsRevoked', 'pairBlocked']);
class Held extends Error {}
const hold = () => { throw new Held('held'); };
const id = value => typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : hold();
const positive = value => Number.isSafeInteger(value) && value > 0;
const fresh = (proof, now) => Date.parse(proof?.checkedAt) <= now && now - Date.parse(proof?.checkedAt) <= 60_000 && Date.parse(proof?.validUntil) > now && Date.parse(proof?.validUntil) <= now + 60_000;
const flag = value => value === true || value === 1 ? true : value === false || value === 0 ? false : hold();
const deviceIDs = values => {
  if (!Array.isArray(values) || values.length > 1000 || values.some(value => typeof value !== 'string' || !/^[!-~]{1,255}$/.test(value)) || new Set(values).size !== values.length) hold();
  return [...values].sort();
};

export function normalizeLifecycleEvent(value) {
  if (!value || !TYPES.has(value.type) || !positive(value.accountVersion)) hold();
  const allowed = ['eventID', 'ownerID', 'accountVersion', 'type', 'peerID', 'scope', 'deviceIDs'];
  if (Object.keys(value).some(key => !allowed.includes(key))) hold();
  const result = {eventID: id(value.eventID), ownerID: id(value.ownerID), accountVersion: value.accountVersion, type: value.type};
  if (value.type === 'pairBlocked') { result.peerID = id(value.peerID); if (result.ownerID === result.peerID) hold(); }
  else if (value.peerID !== undefined) hold();
  if (value.type === 'sessionsRevoked') {
    if (!['all', 'devices'].includes(value.scope)) hold();
    result.scope = value.scope;
    if (value.scope === 'devices') { result.deviceIDs = deviceIDs(value.deviceIDs); if (!result.deviceIDs.length) hold(); }
    else if (value.deviceIDs !== undefined) hold();
  } else if (value.scope !== undefined || value.deviceIDs !== undefined) hold();
  return result;
}

async function boundedJSON(response, maximum) {
  if (response.status !== 200 || response.redirected || !response.headers.get('content-type')?.toLowerCase().startsWith('application/json')) hold();
  const length = Number(response.headers.get('content-length')); if (Number.isFinite(length) && length > maximum) hold();
  const reader = response.body?.getReader(); if (!reader) hold();
  const chunks = []; let size = 0;
  for (;;) { const result = await reader.read(); if (result.done) break; size += result.value.length; if (size > maximum) { await reader.cancel(); hold(); } chunks.push(result.value); }
  const bytes = new Uint8Array(size); let offset = 0; for (const part of chunks) { bytes.set(part, offset); offset += part.length; }
  return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
}

/**
 * Disabled-by-default Synapse-compatible administration adapter. No HTTP server
 * or event subscription is opened. Authoritative event validation, mapping and
 * a durable atomic journal must be injected before any mutation can execute.
 * It never resets an app's local keys or touches the preserved custom store.
 */
export function createMatrixLifecycleAdapter({enabled = false, writesEnabled = false, baseURL, serverName, getAdminAuthorization = async () => null, resolveMapping = async () => null, authorizeLifecycleEvent = async () => null, claimEvent = async () => null, recordEvent = async () => false, confirmPairPolicy = async () => null, fetcher = fetch, now = () => Date.now(), timeoutMs = 5000, maxResponseBytes = 65536} = {}) {
  let origin;
  if (enabled) {
    let url; try {url = new URL(baseURL);} catch {throw new Error('Matrix service origin is not configured');}
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash || typeof serverName !== 'string' || serverName !== url.host) throw new Error('Matrix service origin is not configured');
    origin = url.origin;
  }
  if (!positive(timeoutMs) || timeoutMs > 10_000 || !positive(maxResponseBytes) || maxResponseBytes > 262144) throw new Error('Invalid bounded Matrix service configuration');
  const localUser = value => {
    if (typeof value !== 'string' || !/^@[a-z0-9._=\/-]+:[^\s/]+$/.test(value) || value.length > 255 || value.slice(value.indexOf(':') + 1) !== serverName) hold();
    return value;
  };
  const request = async (path, {method = 'GET', body, counter, beforeWrite} = {}) => {
    if (!enabled || !origin || !path.startsWith('/_synapse/admin/')) hold();
    if (method !== 'GET' && !writesEnabled) hold();
    const authorization = await getAdminAuthorization();
    if (typeof authorization !== 'string' || !/^Bearer [!-~]{16,8192}$/.test(authorization)) hold();
    const url = new URL(path, origin); if (url.origin !== origin || url.search || url.hash) hold();
    if (method !== 'GET') await beforeWrite?.();
    if (counter) {counter.requests++; if (method !== 'GET') counter.writeStarted = true;}
    return boundedJSON(await fetcher(url, {method, headers: {authorization, accept: 'application/json', ...(body === undefined ? {} : {'content-type': 'application/json'})}, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(timeoutMs), ...(body === undefined ? {} : {body: JSON.stringify(body)})}), maxResponseBytes);
  };
  const userMetadata = async (matrixUserID, counter) => {
    localUser(matrixUserID);
    const raw = await request('/_synapse/admin/v2/users/' + encodeURIComponent(matrixUserID), {counter});
    if (raw.name !== matrixUserID) hold();
    return {userID: matrixUserID, admin: flag(raw.admin), locked: flag(raw.locked), deactivated: flag(raw.deactivated)};
  };
  const devices = async (matrixUserID, counter) => {
    const raw = await request('/_synapse/admin/v2/users/' + encodeURIComponent(matrixUserID) + '/devices', {counter});
    if (!Array.isArray(raw.devices)) hold();
    return deviceIDs(raw.devices.map(value => value?.device_id));
  };
  return {
    readUserMetadata: async matrixUserID => {
      if (!enabled) return null;
      try {return await userMetadata(matrixUserID);} catch {return null;}
    },
    reconcile: async value => {
      const counter = {requests: 0, writeStarted: false}; let event, fingerprint, claimed = false;
      const result = (state, code, extra = {}) => ({state, code, providerRequests: counter.requests, localCustomStoreTouched: false, erasureClaimed: false, ...extra});
      if (!enabled) return result('HELD', 'matrix_service_not_configured');
      if (!writesEnabled) return result('HELD', 'matrix_lifecycle_writes_not_authorized');
      const record = async (phase, state) => {if (!await recordEvent({eventID: event.eventID, fingerprint, ownerID: event.ownerID, phase, state})) hold();};
      try {
        event = normalizeLifecycleEvent(value);
        const mapping = await resolveMapping(event.ownerID);
        if (mapping?.ownerID !== event.ownerID || !positive(mapping.mappingRevision)) hold();
        const matrixUserID = localUser(mapping.matrixUserID);
        const expectedStatus = event.type === 'accountDisabled' ? 'disabled' : event.type === 'accountDeleted' ? 'deleted' : 'active';
        const verifyCurrentAuthority = async () => {
          const current = await resolveMapping(event.ownerID), proof = await authorizeLifecycleEvent(event);
          if (current?.ownerID !== event.ownerID || current.matrixUserID !== matrixUserID || current.mappingRevision !== mapping.mappingRevision || !proof || proof.verified !== true || proof.eventID !== event.eventID || proof.ownerID !== event.ownerID || proof.accountVersion !== event.accountVersion || proof.status !== expectedStatus || proof.mappingRevision !== mapping.mappingRevision || !fresh(proof, now())) hold();
          if (event.type === 'sessionsRevoked') {
            if (proof.sessionRevocationConfirmed !== true || proof.loginHeldDuringRevocation !== true) hold();
            if (event.scope === 'devices' && JSON.stringify(deviceIDs(proof.authorizedDeviceIDs)) !== JSON.stringify(event.deviceIDs)) hold();
          }
          if (event.type === 'pairBlocked' && (proof.peerID !== event.peerID || proof.currentPeerBlocked !== true)) hold();
        };
        await verifyCurrentAuthority();
        const beforeMutation = phase => async () => {await verifyCurrentAuthority(); await record(phase, 'RUNNING');};
        fingerprint = createHash('sha256').update(JSON.stringify({event, matrixUserID, mappingRevision: mapping.mappingRevision})).digest('hex');
        const claim = await claimEvent({eventID: event.eventID, ownerID: event.ownerID, fingerprint});
        if (claim?.state === 'COMPLETE' && claim.fingerprint === fingerprint) return result('ALREADY_COMPLETE', 'event_already_reconciled');
        if (claim?.state !== 'CLAIMED' || claim.fingerprint !== fingerprint) hold();
        claimed = true;
        if (event.type === 'pairBlocked') {
          const coverage = await confirmPairPolicy({event, mapping});
          if (!coverage || coverage.ownerID !== event.ownerID || coverage.peerID !== event.peerID || coverage.mappingRevision !== mapping.mappingRevision || !fresh(coverage, now()) || ['timelineDeliveryDenied', 'receiptsDenied', 'toDeviceDenied', 'preservedHistoryReads'].some(key => coverage[key] !== true)) hold();
          await verifyCurrentAuthority();
          await record('PAIR_POLICY_VERIFIED', 'COMPLETE');
          return result('COMPLETE', 'pair_policy_verified', {scope: 'exact_mapped_pair'});
        }
        let account = await userMetadata(matrixUserID, counter);
        if (account.admin) hold();
        if (event.type === 'accountDisabled' && !account.deactivated && !account.locked) {
          await request('/_synapse/admin/v2/users/' + encodeURIComponent(matrixUserID), {method: 'PUT', body: {locked: true}, counter, beforeWrite: beforeMutation('BEFORE_ACCOUNT_LOCK')});
          account = await userMetadata(matrixUserID, counter); if (!account.locked) hold();
          await record('ACCOUNT_LOCK_VERIFIED', 'RUNNING');
        }
        if (event.type === 'accountDeleted' && !account.deactivated) {
          await request('/_synapse/admin/v1/deactivate/' + encodeURIComponent(matrixUserID), {method: 'POST', body: {erase: false}, counter, beforeWrite: beforeMutation('BEFORE_ACCOUNT_DEACTIVATION')});
          account = await userMetadata(matrixUserID, counter); if (!account.deactivated) hold();
          await record('ACCOUNT_DEACTIVATION_VERIFIED', 'RUNNING');
        }
        const allDevices = await devices(matrixUserID, counter);
        const selected = event.type === 'sessionsRevoked' && event.scope === 'devices' ? event.deviceIDs.filter(value => allDevices.includes(value)) : allDevices;
        if (selected.length) {
          await request('/_synapse/admin/v2/users/' + encodeURIComponent(matrixUserID) + '/delete_devices', {method: 'POST', body: {devices: selected}, counter, beforeWrite: beforeMutation('BEFORE_SESSION_DEVICE_REVOCATION')});
        }
        const remaining = await devices(matrixUserID, counter);
        // Check every authorized target, including one absent at the first
        // snapshot. A concurrently recreated target must never count as gone.
        if (event.type === 'sessionsRevoked' && event.scope === 'devices' ? remaining.some(value => event.deviceIDs.includes(value)) : remaining.length > 0) hold();
        await verifyCurrentAuthority();
        await record('SESSION_REVOCATION_VERIFIED', 'COMPLETE');
        return result('COMPLETE', 'lifecycle_state_verified', {revokedDeviceCount: selected.length, roomMembershipMayChange: event.type === 'accountDeleted'});
      } catch {
        if (claimed) {try {await recordEvent({eventID: event.eventID, fingerprint, ownerID: event.ownerID, phase: 'RECONCILIATION_REQUIRED', state: counter.writeStarted ? 'UNKNOWN' : 'HELD'});} catch { /* Remain held; never retry a write here. */ }}
        return result(counter.writeStarted ? 'UNKNOWN' : 'HELD', counter.writeStarted ? 'matrix_lifecycle_reconciliation_required' : 'matrix_lifecycle_verification_required');
      }
    },
  };
}
