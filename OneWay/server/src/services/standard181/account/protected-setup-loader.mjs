// Account-setup-only derivative of independently reviewed bootstrap9ae8d07b.
// Genuine admission, all protected reads/trust rules and verifier remain identical.
// Deployment configuration only. No signing, trust enrollment, HTTP listener,
// account provisioning or network discovery. Secrets are never read at startup.
import fs from 'node:fs';
import path from 'node:path';
import {TextDecoder} from 'node:util';
import {validateOperatorConfiguration, validatedOrigin} from '../../../standard-runtime/ServerBridge/standard-communications-bridge.mjs';
import {createProtectedArtifactBindingReader, readProtectedStandardApproval, createStandardReleaseAdmission,
  createAdmittedStandardConfiguration, sameAdmittedStandardConfiguration} from '../../../standard-runtime/ReleaseAdmission/standard-release-admission.mjs';

const ENV = Object.freeze({
  publicOrigin: 'ONEWAY_STANDARD_PUBLIC_ORIGIN',
  oneWayAPIOrigin: 'ONEWAY_STANDARD_API_ORIGIN',
  matrixOrigin: 'ONEWAY_STANDARD_MATRIX_ORIGIN',
  operatorFile: 'ONEWAY_STANDARD_OPERATOR_FILE',
  trustFile: 'ONEWAY_STANDARD_RELEASE_TRUST_FILE',
  reviewedEvidenceDirectory: 'ONEWAY_STANDARD_REVIEWED_EVIDENCE_DIR',
  reviewedArtifactDirectory: 'ONEWAY_STANDARD_REVIEWED_ARTIFACT_DIR',
  metadataAuthorizationFile: 'ONEWAY_STANDARD_MATRIX_METADATA_AUTH_FILE',
});
const OPERATOR_FIELDS = ['enabled', 'homeserverURL', 'mappingRevision', 'ttlSeconds', 'accounts', 'conversations',
  'releaseAuthorized', 'privateChatAvailable', 'privateCallsAvailable', 'maxTextUTF8Bytes', 'maxAttachmentBytes'];
const ACCOUNT_FIELDS = ['ownerID', 'matrixUserID', 'enabled', 'revokedAt'];
const CONVERSATION_FIELDS = ['oneWayUserIDs', 'roomID', 'oneWayConversationID', 'mappingRevision', 'enabled', 'revokedAt'];
const unavailable = () => {throw new Error('standard_bootstrap_unavailable');};
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const onlyFields = (value, fields) => object(value) && Object.keys(value).every(key => fields.includes(key));
const exactFields = (value, fields) => onlyFields(value, fields) && Object.keys(value).length === fields.length;
const stamp = value => ['dev', 'ino', 'size', 'mode', 'uid', 'nlink', 'mtimeNs', 'ctimeNs'].map(k => String(value[k])).join(':');
const uid = () => {if (typeof process.getuid !== 'function') unavailable(); return BigInt(process.getuid());};
const safeMode = (s, directory) => (s.mode & 0o7777n) === (directory ? 0o700n : 0o400n) || !directory && (s.mode & 0o7777n) === 0o600n;

function canonical(value) {
  if (typeof value !== 'string' || !value || value.length > 4096 || value.includes('\0') || !path.isAbsolute(value) ||
      path.resolve(value) !== value || fs.realpathSync(value) !== value) unavailable();
  return value;
}
function directoryInfo(value) {
  const name = canonical(value), s = fs.lstatSync(name, {bigint: true});
  if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== uid() || !safeMode(s, true)) unavailable();
  return {name, s};
}
function fileInfo(value, maximum) {
  const name = canonical(value), parent = directoryInfo(path.dirname(name)), s = fs.lstatSync(name, {bigint: true});
  if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1n || s.uid !== uid() || !safeMode(s, false) ||
      s.size <= 0n || s.size > BigInt(maximum)) unavailable();
  return {name, s, parent};
}
function protectedBytes(value, maximum) {
  const before = fileInfo(value, maximum);
  const fd = fs.openSync(before.name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  let bytes;
  try {
    const opened = fs.fstatSync(fd, {bigint: true});
    if (stamp(opened) !== stamp(before.s)) unavailable();
    const buffer = Buffer.alloc(Number(opened.size) + 1);
    let count = 0;
    while (count < buffer.length) {
      const n = fs.readSync(fd, buffer, count, buffer.length - count, null);
      if (!n) break;
      count += n;
    }
    if (BigInt(count) !== opened.size || stamp(fs.fstatSync(fd, {bigint: true})) !== stamp(opened)) unavailable();
    bytes = buffer.subarray(0, count);
  } finally {fs.closeSync(fd);}
  const after = fileInfo(value, maximum);
  if (stamp(before.s) !== stamp(after.s) || stamp(before.parent.s) !== stamp(after.parent.s)) unavailable();
  return bytes;
}
function protectedJSON(value, maximum) {
  return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(protectedBytes(value, maximum)));
}
function operatorValue(file, matrixOrigin) {
  const value = protectedJSON(file, 1024 * 1024);
  if (!onlyFields(value, OPERATOR_FIELDS) || typeof value.enabled !== 'boolean') unavailable();
  if (!value.enabled) return {enabled: false};
  if (!Array.isArray(value.accounts) || !Array.isArray(value.conversations) ||
      value.accounts.some(item => !onlyFields(item, ACCOUNT_FIELDS)) ||
      value.conversations.some(item => !onlyFields(item, CONVERSATION_FIELDS))) unavailable();
  const parsed = validateOperatorConfiguration(value);
  if (parsed.homeserverURL !== matrixOrigin) unavailable();
  return value;
}
function trustValue(file) {
  const value = protectedJSON(file, 80 * 1024);
  if (!exactFields(value, ['enabled', 'keys']) || typeof value.enabled !== 'boolean' || !Array.isArray(value.keys) || value.keys.length > 8) unavailable();
  const ids = new Set();
  for (const key of value.keys) {
    if (!exactFields(key, ['kid', 'publicKeyPEM', 'approvedScopes']) || typeof key.kid !== 'string' ||
        !/^[A-Za-z0-9._-]{1,128}$/.test(key.kid) || ids.has(key.kid) ||
        typeof key.publicKeyPEM !== 'string' || key.publicKeyPEM.length > 8192 ||
        !key.publicKeyPEM.startsWith('-----BEGIN PUBLIC KEY-----') || key.publicKeyPEM.includes('PRIVATE KEY') ||
        !Array.isArray(key.approvedScopes) || !key.approvedScopes.length ||
        new Set(key.approvedScopes).size !== key.approvedScopes.length ||
        key.approvedScopes.some(scope => !['production', 'owner-qa'].includes(scope))) unavailable();
    ids.add(key.kid);
  }
  return value;
}
function availableAccountMapping(value) {
  const parsed = validateOperatorConfiguration(value);
  // Account bootstrap precedes first-room creation. No conversation is invented;
  // private conversation traffic continues through its separate normal host.
  return parsed.enabled && parsed.releaseAuthorized && (parsed.privateChatAvailable || parsed.privateCallsAvailable) &&
    [...parsed.accounts.values()].some(account => account.enabled);
}

/**
 * Captures only explicitly named nonsecret deployment origins and protected
 * paths. The public trust path is deployment-pinned separately from operator
 * JSON; its independent control/read-only mount is part of the documented TCB.
 * Every invocation reloads current operator/trust/evidence state. A missing,
 * unsafe, disabled or unadmitted configuration returns null before auth/DB work.
 * No credential file is opened until a fresh unchanged-verifier admission lease
 * exists, and the same lease/configuration is rechecked before returning it.
 */
export function createProtectedAccountSetupSources(environment = process.env, {now = () => Date.now()} = {}) {
  let fixed, getOperatorConfiguration, getTrustConfiguration, effective;
  try {
    fixed = Object.fromEntries(Object.entries(ENV).map(([key, name]) => [key, environment[name]]));
    for (const key of ['publicOrigin', 'oneWayAPIOrigin', 'matrixOrigin']) fixed[key] = validatedOrigin(fixed[key]);
    for (const key of ['operatorFile', 'trustFile', 'reviewedEvidenceDirectory', 'reviewedArtifactDirectory', 'metadataAuthorizationFile']) {
      const value = fixed[key];
      if (typeof value !== 'string' || !path.isAbsolute(value) || path.resolve(value) !== value || value.includes('\0')) unavailable();
    }
    const selectedFiles = [fixed.operatorFile, fixed.trustFile, fixed.metadataAuthorizationFile];
    if (new Set(selectedFiles).size !== 3 || path.dirname(fixed.operatorFile) === path.dirname(fixed.trustFile)) unavailable();
    fixed = Object.freeze(fixed);
    getOperatorConfiguration = async () => {try {return operatorValue(fixed.operatorFile, fixed.matrixOrigin);} catch {return {enabled: false};}};
    getTrustConfiguration = async () => {try {return trustValue(fixed.trustFile);} catch {return null;}};
    const artifacts = createProtectedArtifactBindingReader({directory: fixed.reviewedArtifactDirectory});
    const admission = createStandardReleaseAdmission({getTrustConfiguration,
      readApprovalBundle: () => readProtectedStandardApproval(fixed.reviewedEvidenceDirectory),
      readActualArtifactBinding: artifacts, now});
    effective = createAdmittedStandardConfiguration({getOperatorConfiguration, getAdmission: admission, now});
  } catch {return null;}

  const ready = async () => {
    try {
      const value = await effective();
      if (!sameAdmittedStandardConfiguration(value, value, now()) || !availableAccountMapping(value)) return null;
      return value;
    } catch {return null;}
  };
  const authorizationFor = initial => async () => {
    try {
      const before = await ready();
      if (!sameAdmittedStandardConfiguration(initial, before, now())) return null;
      const bytes = protectedBytes(fixed.metadataAuthorizationFile, 8201);
      const header = new TextDecoder('utf-8', {fatal: true}).decode(bytes);
      const match = /^Bearer [!-~]{16,8192}(?:\r?\n)?$/.exec(header);
      if (!match || match[0].length !== header.length) return null;
      const after = await ready();
      if (!sameAdmittedStandardConfiguration(initial, after, now()) || !sameAdmittedStandardConfiguration(before, after, now())) return null;
      return header.replace(/\r?\n$/, '');
    } catch {return null;}
  };
  return Object.freeze({
    publicOrigin:fixed.publicOrigin,oneWayAPIOrigin:fixed.oneWayAPIOrigin,matrixOrigin:fixed.matrixOrigin,
    getOperatorConfiguration,getTrustConfiguration,reviewedEvidenceDirectory:fixed.reviewedEvidenceDirectory,
    reviewedArtifactDirectory:fixed.reviewedArtifactDirectory,now,
    async getSetupReadiness(){
      try{const initial=await ready();if(!initial)return null;
        fileInfo(fixed.metadataAuthorizationFile,8201);directoryInfo(fixed.reviewedEvidenceDirectory);directoryInfo(fixed.reviewedArtifactDirectory);
        return initial;}catch{return null;}
    },
    async getMatrixAdminAuthorization(){const initial=await ready();return initial?authorizationFor(initial)():null;},
  });
}
/** Backward-compatible request loader. The synchronous sources above permit
 * immutable startup composition; sources convey no admission by themselves. */
export function createProtectedAccountSetupLoader(environment=process.env,options={}){
 const selected=createProtectedAccountSetupSources(environment,options);
 return async()=>selected&&await selected.getSetupReadiness()?selected:null;
}
export const STANDARD_SETUP_ENVIRONMENT = ENV;
// Shared protected-reader policy for the separately selected setup dependencies.
export {protectedBytes as readProtectedSetupBytes, protectedJSON as readProtectedSetupJSON,
  fileInfo as inspectProtectedSetupFile, directoryInfo as inspectProtectedSetupDirectory};
