import {normalizeLifecycleEvent} from '../../../standard-runtime/MatrixService/lifecycle-adapter.mjs';
import {requireAdmittedStandardConfiguration, sameAdmittedStandardConfiguration} from '../../../standard-runtime/ReleaseAdmission/standard-release-admission.mjs';
import {validateOperatorConfiguration} from '../../../standard-runtime/ServerBridge/standard-communications-bridge.mjs';

const fresh = (value, now) => Number.isSafeInteger(value?.checkedAtMilliseconds) &&
  Number.isSafeInteger(value?.validUntilMilliseconds) && value.checkedAtMilliseconds <= now &&
  now - value.checkedAtMilliseconds <= 60000 && value.validUntilMilliseconds > now &&
  value.validUntilMilliseconds <= now + 60000;
const active = (account, owner) => account?.id === owner && account.accountStatus === 'active' &&
  account.loginDisabledAt === null && account.publicProfileHiddenAt === null;
const fail = () => {throw new Error('standard_lifecycle_authority_unavailable');};

/** Private integration callbacks for the unchanged lifecycle adapter.
 * readAuthoritativeEvent MUST read a committed OneWay transactional outbox and
 * its current version/tombstone, never an HTTP body, client flag or this journal.
 * This module does not install that outbox or create authority from absence.
 * The request guard must also wrap the underlying account/contact/session
 * transactions; successful callbacks alone do not establish deployment coverage. */
export function createStandardLifecycleIntegration({getEffectiveConfiguration,
  readAuthoritativeEvent = async () => null, readAccount = async () => null,
  readSessionRevocation = async () => null, communicationBlocked = async () => false,
  journal, now = () => Date.now()} = {}) {
  let ready = true;
  try {requireAdmittedStandardConfiguration(getEffectiveConfiguration);}
  catch {ready = false;}
  const configuration = async () => {
    if (!ready) fail();
    const value = await getEffectiveConfiguration();
    if (!sameAdmittedStandardConfiguration(value, value, now())) fail();
    const parsed = validateOperatorConfiguration(value);
    if (!parsed.enabled || !parsed.releaseAuthorized) fail();
    return {value, parsed};
  };
  const resolveMapping = async ownerID => {
    try {
      const {parsed} = await configuration(), item = parsed.accounts.get(ownerID);
      return item ? {ownerID, matrixUserID: item.matrixUserID, mappingRevision: parsed.mappingRevision} : null;
    } catch {return null;}
  };
  const authorizeLifecycleEvent = async value => {
    try {
      const event = normalizeLifecycleEvent(value), before = await configuration();
      const mapped = before.parsed.accounts.get(event.ownerID);
      if (!mapped) fail();
      const record = await readAuthoritativeEvent(event.eventID);
      if (!record || record.committed !== true || record.currentAccountVersion !== event.accountVersion ||
          record.mappingRevision !== before.parsed.mappingRevision ||
          JSON.stringify(normalizeLifecycleEvent(record.event)) !== JSON.stringify(event)) fail();
      const account = await readAccount(event.ownerID);
      const status = event.type === 'accountDeleted' ? 'deleted' : event.type === 'accountDisabled' ? 'disabled' : 'active';
      if (status === 'deleted') {
        if (account !== null || record.deletionTombstone?.ownerID !== event.ownerID ||
            record.deletionTombstone?.accountVersion !== event.accountVersion) fail();
      } else if (status === 'disabled') {
        if (account?.id !== event.ownerID || account.accountStatus === 'active' && account.loginDisabledAt === null) fail();
      } else if (!active(account, event.ownerID)) fail();
      const proof = {verified: true, eventID: event.eventID, ownerID: event.ownerID,
        accountVersion: event.accountVersion, status, mappingRevision: before.parsed.mappingRevision};
      if (event.type === 'pairBlocked') {
        if (!before.parsed.accounts.has(event.peerID) ||
            !before.parsed.conversations.has([event.ownerID, event.peerID].sort().join('/')) ||
            await communicationBlocked(event.ownerID, event.peerID) !== true) fail();
        proof.peerID = event.peerID; proof.currentPeerBlocked = true;
      }
      if (event.type === 'sessionsRevoked') {
        const state = await readSessionRevocation(event);
        if (!fresh(state, now()) || state.ownerID !== event.ownerID || state.eventID !== event.eventID ||
            state.accountVersion !== event.accountVersion || state.confirmed !== true || state.loginHeld !== true ||
            state.scope !== event.scope) fail();
        if (event.scope === 'devices' && JSON.stringify([...(state.authorizedDeviceIDs ?? [])].sort()) !== JSON.stringify(event.deviceIDs)) fail();
        proof.sessionRevocationConfirmed = true; proof.loginHeldDuringRevocation = true;
        if (event.scope === 'devices') proof.authorizedDeviceIDs = [...state.authorizedDeviceIDs];
      }
      const after = await configuration();
      if (!sameAdmittedStandardConfiguration(before.value, after.value, now())) fail();
      const time = now();
      return {...proof, checkedAt: new Date(time).toISOString(), validUntil: new Date(time + 15000).toISOString()};
    } catch {return null;}
  };
  return Object.freeze({
    resolveMapping, authorizeLifecycleEvent,
    claimEvent: async input => typeof journal?.claimEvent === 'function' ? journal.claimEvent(input) : {state: 'HELD'},
    recordEvent: async input => typeof journal?.recordEvent === 'function' ? journal.recordEvent(input) : false,
  });
}

