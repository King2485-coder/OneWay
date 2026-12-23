import {requireAdmittedStandardConfiguration, sameAdmittedStandardConfiguration} from '../../../standard-runtime/ReleaseAdmission/standard-release-admission.mjs';
import {validateOperatorConfiguration, validatePrivacySettings} from '../../../standard-runtime/ServerBridge/standard-communications-bridge.mjs';
const RAW = 'http://127.0.0.1:17631';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const ascii = value => typeof value === 'string' && value.length >= 1 && value.length <= 255 && /^[!-~]+$/.test(value);
const fail = () => {throw new Error('standard_owned_history_unavailable');};
const active = (value, ownerID) => value?.id === ownerID && value.accountStatus === 'active' && value.loginDisabledAt === null && value.publicProfileHiddenAt === null;
const CONVERSATION_SELECT = {id: true, type: true, participants: {select: {userId: true}}, expirationMode: true, expirationDurationSeconds: true,
  allowForwarding: true, allowCopying: true, allowSavingAttachments: true, privacySettingsVersion: true};
async function boundedJSON(response) {
  if (!(response instanceof Response) || response.status !== 200 || response.redirected ||
      !response.headers.get('content-type')?.toLowerCase().startsWith('application/json')) fail();
  const reader = response.body?.getReader(); if (!reader) fail();
  const chunks = []; let size = 0;
  for (;;) {const value = await reader.read(); if (value.done) break; size += value.value.length;
    if (size > 262144) {await reader.cancel(); fail();} chunks.push(value.value);}
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) {bytes.set(chunk, offset); offset += chunk.length;}
  return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
}

/** Actual owner/history metadata binding, using the existing bridge's semantics:
 * a current active owner retains mapped joined history after a peer block/leave.
 * This does not authorize new delivery, change encryption or interpret content.
 * Caller must compose the real Prisma client/private metadata adapter under the
 * same owner guard. No Matrix/OneWay authorization value is persisted/returned. */
export function createOwnedHistoryMetadataReaders({getEffectiveConfiguration, db, metadata, fetcher = fetch, now = () => Date.now()} = {}) {
  let enabled = true;
  try {requireAdmittedStandardConfiguration(getEffectiveConfiguration);} catch {enabled = false;}
  const capture = async () => {
    if (!enabled) fail();
    const raw = await getEffectiveConfiguration(), config = validateOperatorConfiguration(raw);
    if (!sameAdmittedStandardConfiguration(raw, raw, now()) || !config.enabled || !config.releaseAuthorized || !config.privateChatAvailable) fail();
    return {raw, config};
  };
  const same = async initial => {
    const after = await capture();
    if (!sameAdmittedStandardConfiguration(initial.raw, after.raw, now())) fail();
    return after;
  };
  const owned = async (input, operation) => {
    const initial = await capture();
    if (!UUID.test(input?.ownerID ?? '') || !Number.isSafeInteger(input.mappingRevision) || input.mappingRevision !== initial.config.mappingRevision) fail();
    const owner = initial.config.accounts.get(input.ownerID);
    const mapping = [...initial.config.conversations.values()].find(value => value.enabled && value.roomID === input.roomID && value.oneWayUserIDs.includes(input.ownerID));
    if (!owner?.enabled || !mapping || !UUID.test(mapping.oneWayConversationID) || mapping.oneWayUserIDs.length !== 2) fail();
    const peerID = mapping.oneWayUserIDs.find(value => value !== input.ownerID), peer = initial.config.accounts.get(peerID);
    if (!peer || !active(await db?.user?.findUnique?.({where: {id: input.ownerID},
      select: {id: true, accountStatus: true, loginDisabledAt: true, publicProfileHiddenAt: true}}), input.ownerID)) fail();
    const conversation = await db?.conversation?.findUnique?.({where: {id: mapping.oneWayConversationID}, select: CONVERSATION_SELECT});
    if (conversation?.id !== mapping.oneWayConversationID || conversation.type !== 'direct' || !Array.isArray(conversation.participants) ||
        JSON.stringify(conversation.participants.map(value => value.userId).sort()) !== JSON.stringify([...mapping.oneWayUserIDs].sort())) fail();
    // Match the existing messages/privacy endpoint's null/default semantics,
    // then use the unchanged bridge validator rather than invent privacy flags.
    const privacySettings = validatePrivacySettings({expirationMode: conversation.expirationMode ?? 'off',
      expirationDurationSeconds: conversation.expirationDurationSeconds ?? null, allowForwarding: conversation.allowForwarding ?? true,
      allowCopying: conversation.allowCopying ?? true, allowSavingAttachments: conversation.allowSavingAttachments ?? true,
      version: conversation.privacySettingsVersion ?? 1});
    const proof = await metadata?.verifyRoom?.({ownerID: input.ownerID, peerID, ownerMatrixID: owner.matrixUserID,
      peerMatrixID: peer.matrixUserID, mappingRevision: mapping.mappingRevision, roomID: mapping.roomID,
      homeserverURL: initial.config.homeserverURL, operation, now: now()}, initial.raw);
    const joined = [...(proof?.joinedMatrixUserIDs ?? [])].sort(), left = proof?.leftMatrixUserIDs ?? [];
    const both = JSON.stringify(joined) === JSON.stringify([owner.matrixUserID, peer.matrixUserID].sort()) && left.length === 0;
    const former = joined.length === 1 && joined[0] === owner.matrixUserID && left.length === 1 && left[0] === peer.matrixUserID;
    const checked = Date.parse(proof?.checkedAt), until = Date.parse(proof?.validUntil);
    if (proof?.roomID !== mapping.roomID || proof.joinRule !== 'invite' || proof.historyVisibility !== 'joined' ||
        proof.encryptionAlgorithm !== 'm.megolm.v1.aes-sha2' || proof.revoked !== false || !Array.isArray(proof.invitedMatrixUserIDs) ||
        proof.invitedMatrixUserIDs.length || !(both || former) || !Number.isFinite(checked) || !Number.isFinite(until) ||
        checked > now() || now() - checked > 60000 || until <= now() || until > now() + 60000) fail();
    await same(initial); return {initial, owner, mapping, privacySettings, until, conversationStamp: JSON.stringify(conversation)};
  };
  const finish = async (input, value, scope) => {
    await same(value.initial);
    if (!active(await db.user.findUnique({where: {id: input.ownerID}, select: {id: true, accountStatus: true, loginDisabledAt: true, publicProfileHiddenAt: true}}), input.ownerID)) fail();
    if (JSON.stringify(await db.conversation.findUnique({where: {id: value.mapping.oneWayConversationID}, select: CONVERSATION_SELECT})) !== value.conversationStamp) fail();
    await same(value.initial);
    return {allowed: true, ownerID: input.ownerID, roomID: value.mapping.roomID, mappingRevision: value.mapping.mappingRevision,
      ...scope, checkedAtMilliseconds: now(), validUntilMilliseconds: Math.min(value.until, now() + 15000)};
  };
  const get = async (pathname, authorization) => boundedJSON(await fetcher(new URL(pathname, RAW), {method: 'GET',
    headers: {authorization, accept: 'application/json'}, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5000)}));
  return Object.freeze({
    async authorizeOwnedHistory(input) {
      try {
        const value = await owned(input, 'read');
        if (input.method !== 'GET' || typeof input.pathAndQuery !== 'string' || !input.pathAndQuery.startsWith('/_matrix/client/')) fail();
        const url = new URL(input.pathAndQuery, 'https://standard-policy.invalid'), parts = url.pathname.split('/').slice(1).map(decodeURIComponent);
        if (url.origin !== 'https://standard-policy.invalid' || url.hash || parts[0] !== '_matrix' || parts[1] !== 'client' ||
            !['v3', 'r0'].includes(parts[2]) || parts[3] !== 'rooms' || parts[4] !== value.mapping.roomID ||
            !(parts.length === 6 && parts[5] === 'messages' || parts.length === 7 && parts[5] === 'event' && ascii(parts[6]))) fail();
        return await finish(input, value, {method: input.method, pathAndQuery: input.pathAndQuery});
      } catch {return null;}
    },
    async authorizeOwnRedaction(input) {
      try {
        const value = await owned(input, 'redact');
        if (input.matrixUserID !== value.owner.matrixUserID || !ascii(input.matrixDeviceID) || !ascii(input.eventID) || !input.eventID.startsWith('$') ||
            typeof input.matrixAuthorization !== 'string' || !/^Bearer [!-~]{1,8192}$/.test(input.matrixAuthorization)) fail();
        const who = await get('/_matrix/client/v3/account/whoami', input.matrixAuthorization);
        if (who.user_id !== input.matrixUserID || who.device_id !== input.matrixDeviceID || who.is_guest === true) fail();
        await same(value.initial);
        const event = await get('/_matrix/client/v3/rooms/' + encodeURIComponent(value.mapping.roomID) + '/event/' + encodeURIComponent(input.eventID), input.matrixAuthorization);
        if (event.event_id !== input.eventID || event.room_id !== value.mapping.roomID || event.sender !== value.owner.matrixUserID || event.type !== 'm.room.encrypted') fail();
        return await finish(input, value, {eventID: input.eventID});
      } catch {return null;}
    },
  });
}
