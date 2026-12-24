import {createHash, createPublicKey, verify} from 'node:crypto';
import {constants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync} from 'node:fs';
import {isAbsolute, join, resolve} from 'node:path';
import {createStandardCommunicationsBridge} from '../ServerBridge/standard-communications-bridge.mjs';

const HASH = /^[a-f0-9]{64}$/;
const COMMIT = /^[a-f0-9]{40}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ARTIFACT_KEYS = ['serverSourceCommit', 'serverArtifactSHA256', 'iosExecutableSHA256', 'iosPackageSHA256', 'standardSDKManifestSHA256', 'homeserverImageSHA256', 'policyBundleSHA256', 'profileManifestSHA256'];
const REPORTS = {security: 'security-review.pdf', export: 'export-determination.pdf', binaryLicensing: 'binary-provenance.json'};
const admitted = new WeakSet();
const artifactReaders = new WeakSet();
const configurationProviders = new WeakSet();
const configurationLeases = new WeakMap();
const deny = () => {throw new Error('standard_admission_unavailable');};
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const integer = value => Number.isSafeInteger(value) && value >= 0;
const exactKeys = (value, expected) => value && !Array.isArray(value) && typeof value === 'object' && Object.keys(value).length === expected.length && Object.keys(value).every(key => expected.includes(key));
const canonicalBytes = (text, bound) => {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/.test(text)) deny();
  const bytes = Buffer.from(text, 'base64url');
  if (bytes.length > bound || bytes.toString('base64url') !== text) deny();
  return bytes;
};
const compactJSON = bytes => {
  const text = new TextDecoder('utf-8', {fatal: true}).decode(bytes), value = JSON.parse(text);
  // This bounded approval profile requires compact ordinary JSON. The JWS
  // signature is verified over its original encoded segments, never reencoded
  // JSON. This restriction also rejects duplicate members and ambiguous input.
  if (JSON.stringify(value) !== text) deny();
  return value;
};
const artifactBinding = value => {
  if (!exactKeys(value, ARTIFACT_KEYS) || typeof value.serverSourceCommit !== 'string' || !COMMIT.test(value.serverSourceCommit) || ARTIFACT_KEYS.slice(1).some(key => typeof value[key] !== 'string' || !HASH.test(value[key]))) deny();
  return Object.fromEntries(ARTIFACT_KEYS.map(key => [key, value[key]]));
};

function validateClaims(value, actualArtifacts, now) {
  if (!exactKeys(value, ['version', 'purpose', 'audience', 'profile', 'issuedAtMilliseconds', 'scope', 'capabilities', 'artifacts', 'security', 'export', 'binaryLicensing']) || ![1, 2].includes(value.version) || value.purpose !== 'oneway-standard-release' || value.audience !== 'urn:oneway:standard:release:v1' || value.profile !== 'OneWayStandard' || !integer(value.issuedAtMilliseconds) || value.issuedAtMilliseconds > now) deny();
  if (!exactKeys(value.capabilities, ['privateChat', 'privateCalls']) || typeof value.capabilities.privateChat !== 'boolean' || typeof value.capabilities.privateCalls !== 'boolean' || !value.capabilities.privateChat && !value.capabilities.privateCalls) deny();
  const artifacts = artifactBinding(value.artifacts), actual = artifactBinding(actualArtifacts);
  if (ARTIFACT_KEYS.some(key => artifacts[key] !== actual[key])) deny();
  let scope;
  if (value.scope?.kind === 'production') {
    if (!exactKeys(value.scope, ['kind', 'accounts']) || value.scope.accounts !== 'all-compatible-direct-accounts') deny();
    scope = {...value.scope};
  } else if (value.scope?.kind === 'owner-qa') {
    const s = value.scope;
    if (!exactKeys(s, ['kind', 'users', 'startsAtMilliseconds', 'expiresAtMilliseconds']) || !Array.isArray(s.users) || s.users.length !== 2 || new Set(s.users).size !== 2 || s.users.some(id => typeof id !== 'string' || !UUID.test(id) || id === '00000000-0000-0000-0000-000000000000') || !integer(s.startsAtMilliseconds) || !integer(s.expiresAtMilliseconds) || s.startsAtMilliseconds > now || s.expiresAtMilliseconds <= now || s.expiresAtMilliseconds <= s.startsAtMilliseconds || s.expiresAtMilliseconds - s.startsAtMilliseconds > 2 * 60 * 60 * 1000) deny();
    scope = {...s, users: Object.freeze([...s.users])};
  } else deny();
  if (!exactKeys(value.security, ['approved', 'scope', 'reportSHA256', 'openCritical', 'openHigh', 'openMedium']) || value.security.approved !== true || value.security.scope !== scope.kind || !HASH.test(value.security.reportSHA256) || [value.security.openCritical, value.security.openHigh, value.security.openMedium].some(number => number !== 0)) deny();
  if (!exactKeys(value.export, ['approved', 'scope', 'reportSHA256']) || value.export.approved !== true || value.export.scope !== scope.kind || !HASH.test(value.export.reportSHA256)) deny();
  if (value.version === 1) {
    // Existing permissive-only approvals retain their original meaning.
    if (!exactKeys(value.binaryLicensing, ['permissiveOnly', 'scope', 'reportSHA256']) || value.binaryLicensing.permissiveOnly !== true || value.binaryLicensing.scope !== scope.kind || !HASH.test(value.binaryLicensing.reportSHA256)) deny();
  } else {
    // Proposal only: the authorized reviewer must bind the actual compliance
    // report and artifacts. This does not infer a grant or verify source delivery.
    const licensing = value.binaryLicensing;
    if (!exactKeys(licensing, ['approved', 'policy', 'obligationsSatisfied', 'scope', 'reportSHA256']) || licensing.approved !== true || licensing.policy !== 'permissive-plus-reviewed-MPL-2.0-v1' || licensing.obligationsSatisfied !== true || licensing.scope !== scope.kind || !HASH.test(licensing.reportSHA256)) deny();
  }
  return {scope: Object.freeze(scope), artifacts: Object.freeze(artifacts)};
}

/** Published compact JWS verification only (RFC7515 + fully specified Ed25519
 * identifier RFC9864). No signing/key generation/authority registration exists
 * here. All injected readers default absent and are evaluated per invocation. */
export function createStandardReleaseAdmission({getTrustConfiguration = async () => null, readApprovalBundle = async () => null, readActualArtifactBinding = async () => null, now = () => Date.now()} = {}) {
  return async () => {
    try {
      // A caller-provided collection of hash strings is not proof of the
      // deployed artifact snapshot. Require the protected hashing reader.
      if (!artifactReaders.has(readActualArtifactBinding)) return null;
      const [trust, bundle, actual] = await Promise.all([getTrustConfiguration(), readApprovalBundle(), readActualArtifactBinding()]);
      if (!exactKeys(trust, ['enabled', 'keys']) || trust.enabled !== true || !Array.isArray(trust.keys) || !trust.keys.length || trust.keys.length > 8 || !bundle || typeof bundle.jws !== 'string' || bundle.jws.length > 32768 || !bundle.reports) return null;
      const parts = bundle.jws.split('.'); if (parts.length !== 3) return null;
      const header = compactJSON(canonicalBytes(parts[0], 1024));
      if (!exactKeys(header, ['alg', 'kid', 'typ']) || header.alg !== 'Ed25519' || header.typ !== 'oneway-standard-release+jws' || typeof header.kid !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(header.kid)) return null;
      const seen = new Set(); let selected;
      for (const key of trust.keys) {
        if (!exactKeys(key, ['kid', 'publicKeyPEM', 'approvedScopes']) || typeof key.kid !== 'string' || seen.has(key.kid) || !Array.isArray(key.approvedScopes) || !key.approvedScopes.length || key.approvedScopes.some(scope => !['production', 'owner-qa'].includes(scope))) return null;
        seen.add(key.kid); if (key.kid === header.kid) selected = key;
      }
      if (!selected || typeof selected.publicKeyPEM !== 'string' || selected.publicKeyPEM.length > 8192 || !selected.publicKeyPEM.startsWith('-----BEGIN PUBLIC KEY-----')) return null;
      const publicKey = createPublicKey(selected.publicKeyPEM), signature = canonicalBytes(parts[2], 64);
      if (publicKey.asymmetricKeyType !== 'ed25519' || signature.length !== 64 || !verify(null, Buffer.from(parts[0] + '.' + parts[1], 'ascii'), publicKey, signature)) return null;
      const checkedAtMilliseconds = now();
      const claims = compactJSON(canonicalBytes(parts[1], 16384));
      const validated = validateClaims(claims, actual, checkedAtMilliseconds);
      if (!selected.approvedScopes.includes(validated.scope.kind)) return null;
      for (const key of Object.keys(REPORTS)) {
        const report = bundle.reports[key];
        if (!Buffer.isBuffer(report) || report.length === 0 || report.length > 8 * 1024 * 1024 || sha(report) !== claims[key].reportSHA256) return null;
      }
      const result = Object.freeze({...validated, capabilities: Object.freeze({...claims.capabilities}), checkedAtMilliseconds, admissionSHA256: sha(bundle.jws)});
      admitted.add(result); return result;
    } catch { return null; }
  };
}

function protectedStat(path, directory = false) {
  const value = lstatSync(path, {bigint: true});
  const mode = Number(value.mode) & 0o7777;
  if (!process.getuid || Number(value.uid) !== process.getuid() || value.isSymbolicLink() || (directory ? !value.isDirectory() || mode !== 0o700 : !value.isFile() || value.nlink !== 1n || ![0o400, 0o600].includes(mode))) deny();
  return value;
}
const stamp = values => values.map(value => [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].join(':')).join('|');
function protectedRead(path, maximum) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || ![0o400, 0o600].includes(info.mode & 0o7777) || info.size < 1 || info.size > maximum) deny();
    const bytes = Buffer.alloc(info.size + 1); let count = 0;
    while (count < bytes.length) {const n = readSync(fd, bytes, count, bytes.length - count, null); if (!n) break; count += n;}
    if (count !== info.size) deny();
    const after = fstatSync(fd);
    if (after.dev !== info.dev || after.ino !== info.ino || after.size !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) deny();
    return bytes.subarray(0, count);
  } finally {closeSync(fd);}
}

/** Optional protected genuine-evidence reader. The caller supplies the reviewed
 * directory. This function never discovers directories, reads environment or
 * credential stores, signs approval, or generates authority keys. */
export function readProtectedStandardApproval(directory) {
  try {
    if (typeof directory !== 'string' || !isAbsolute(directory) || resolve(directory) !== directory || realpathSync(directory) !== directory) return null;
    const names = ['approval.jws', ...Object.values(REPORTS)], paths = [directory, ...names.map(name => join(directory, name))];
    const before = paths.map((path, index) => protectedStat(path, index === 0));
    const jws = new TextDecoder('utf-8', {fatal: true}).decode(protectedRead(paths[1], 32768));
    const reports = Object.fromEntries(Object.entries(REPORTS).map(([key, name]) => [key, protectedRead(join(directory, name), 8 * 1024 * 1024)]));
    const after = paths.map((path, index) => protectedStat(path, index === 0));
    if (stamp(before) !== stamp(after)) return null;
    return {jws, reports};
  } catch { return null; }
}

const ARTIFACT_FILES = {
  serverArtifactSHA256: ['server-artifact.bin', 512 * 1024 * 1024],
  iosExecutableSHA256: ['ios-executable.bin', 256 * 1024 * 1024],
  iosPackageSHA256: ['ios-package.ipa', 512 * 1024 * 1024],
  standardSDKManifestSHA256: ['standard-sdk-manifest.json', 8 * 1024 * 1024],
  homeserverImageSHA256: ['homeserver-image-index.json', 8 * 1024 * 1024],
  policyBundleSHA256: ['standard-policy-bundle.bin', 64 * 1024 * 1024],
  profileManifestSHA256: ['standard-profile-manifest.json', 8 * 1024 * 1024],
};

function hashProtectedFile(path, maximum) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const value = fstatSync(fd);
    if (!value.isFile() || value.nlink !== 1 || value.uid !== process.getuid?.() || ![0o400, 0o600].includes(value.mode & 0o7777) || value.size < 1 || value.size > maximum) deny();
    const bytes = Buffer.alloc(65536), hash = createHash('sha256'); let total = 0;
    for (;;) {const n = readSync(fd, bytes, 0, bytes.length, null); if (!n) break; total += n; if (total > value.size || total > maximum) deny(); hash.update(bytes.subarray(0, n));}
    const after = fstatSync(fd);
    if (total !== value.size || after.dev !== value.dev || after.ino !== value.ino || after.size !== value.size || after.mtimeMs !== value.mtimeMs || after.ctimeMs !== value.ctimeMs) deny();
    return hash.digest('hex');
  } finally {closeSync(fd);}
}

/** Hashes bounded actual release artifacts, not operator-provided hash strings.
 * Use only on a separately protected immutable release snapshot produced and
 * verified by the build/deployment pipeline. It does not discover or copy app,
 * server, SDK, report or key files and is not device/runtime attestation. */
export function createProtectedArtifactBindingReader({directory} = {}) {
  let cached;
  const reader = () => {
    try {
      if (typeof directory !== 'string' || !isAbsolute(directory) || resolve(directory) !== directory || realpathSync(directory) !== directory) return null;
      const paths = [directory, join(directory, 'server-source-commit.txt'), ...Object.values(ARTIFACT_FILES).map(([name]) => join(directory, name))];
      const before = paths.map((path, index) => protectedStat(path, index === 0)), currentStamp = stamp(before);
      if (cached?.stamp === currentStamp) return cached.value;
      const commit = new TextDecoder('utf-8', {fatal: true}).decode(protectedRead(paths[1], 40));
      if (!COMMIT.test(commit)) return null;
      const value = {serverSourceCommit: commit};
      for (const [key, [name, bound]] of Object.entries(ARTIFACT_FILES)) value[key] = hashProtectedFile(join(directory, name), bound);
      const after = paths.map((path, index) => protectedStat(path, index === 0));
      if (stamp(after) !== currentStamp) return null;
      const result = Object.freeze(artifactBinding(value)); cached = {stamp: currentStamp, value: result}; return result;
    } catch {cached = undefined; return null;}
  };
  artifactReaders.add(reader); return reader;
}

/** Mount THIS admitted wrapper in the real host. Operator flags request
 * availability; only a fresh verified, exact-artifact admission can grant it.
 * The frozen metadata bridge remains unchanged and must not be mounted raw. */
export function createAdmittedStandardConfiguration({getOperatorConfiguration = () => ({enabled: false}), getAdmission = async () => null, now = () => Date.now()} = {}) {
  const provider = async () => {
    let operator, proof;
    try {operator = await getOperatorConfiguration(); proof = await getAdmission();} catch {operator = {enabled: false};}
    const current = now();
    const authorized = admitted.has(proof) && proof.checkedAtMilliseconds <= current && current - proof.checkedAtMilliseconds <= 1000 && (proof.scope.kind !== 'owner-qa' || proof.scope.startsAtMilliseconds <= current && proof.scope.expiresAtMilliseconds > current);
    const config = {...operator, releaseAuthorized: authorized && operator?.releaseAuthorized === true, privateChatAvailable: authorized && operator?.privateChatAvailable === true && proof.capabilities.privateChat, privateCallsAvailable: authorized && operator?.privateCallsAvailable === true && proof.capabilities.privateCalls};
    if (authorized && proof.scope.kind === 'owner-qa') {
      const users = new Set(proof.scope.users);
      config.accounts = (operator.accounts ?? []).filter(account => users.has(account.ownerID));
      config.conversations = (operator.conversations ?? []).filter(room => room.oneWayUserIDs?.length === 2 && room.oneWayUserIDs.every(id => users.has(id)));
    }
    // Return metadata configuration only; never expose the approval, reports,
    // signature, trust roots or actual-artifact reader to a policy consumer.
    const value = structuredClone(config);
    if (authorized && config.releaseAuthorized) configurationLeases.set(value, {
      approval: proof.admissionSHA256,
      deadline: proof.scope.kind === 'owner-qa' ? proof.scope.expiresAtMilliseconds : Infinity,
      scope: JSON.stringify(proof.scope), configuration: JSON.stringify(value),
    });
    return value;
  };
  configurationProviders.add(provider);
  return provider;
}

/** Consumers may accept only this process-local factory's provider, never a
 * caller's function returning an operator-authored 'approved' configuration. */
export function requireAdmittedStandardConfiguration(provider) {
  if (!configurationProviders.has(provider)) throw new Error('standard_admission_configuration_required');
  return provider;
}

/** Process-local completion check. A new approval or mapping cannot promote
 * a request that began with a different authorization, even for the same IDs. */
export function sameAdmittedStandardConfiguration(before, after, now = Date.now()) {
  const a = configurationLeases.get(before), b = configurationLeases.get(after);
  return !!a && !!b && a.deadline > now && b.deadline > now &&
    a.approval === b.approval && a.scope === b.scope && a.configuration === b.configuration;
}

export function createAdmittedStandardBridge({getOperatorConfiguration, getAdmission, getEffectiveConfiguration, authenticate, authorizePeer, verifyRoom, now = () => Date.now()} = {}) {
  const provider = getEffectiveConfiguration === undefined
    ? createAdmittedStandardConfiguration({getOperatorConfiguration, getAdmission, now})
    : requireAdmittedStandardConfiguration(getEffectiveConfiguration);
  return async request => {
    let initial;
    const handler = createStandardCommunicationsBridge({getConfiguration: async () => (initial = await provider()), authenticate, authorizePeer, verifyRoom, now});
    const result = await handler(request);
    if (initial?.releaseAuthorized === true && result.status < 400) {
      const current = await provider();
      if (!sameAdmittedStandardConfiguration(initial, current, now())) return new Response('{"error":"standard_release_not_authorized"}', {status: 503, headers: {'content-type': 'application/json', 'cache-control': 'private, no-store'}});
    }
    return result;
  };
}
