'use strict';
// Actual local handles, process/socket metadata and build-pinned executable
// identity only. No authority, credential content, account or DB is created.
const fs = require('node:fs'), crypto = require('node:crypto');
const {requireAdmittedStandardConfiguration, sameAdmittedStandardConfiguration} = require('../../standard-runtime/ReleaseAdmission/standard-release-admission.mjs');
const {validateOperatorConfiguration} = require('../../standard-runtime/ServerBridge/standard-communications-bridge.mjs');
const {inspectStandardPrivatePolicyListener} = require('./private-policy-listener');
const {requireDurablePolicyGuard} = require('./policy/durable-policy-guard.mjs');
const SOURCE = 'a5cef0cbd84a516c4cc4275891abbadfd352ee6b';
const INDEX = 'sha256:9f6c4e472b63fb0be4c81ad346c32cd596adc9a4370e7b455a7d4c481d869c42';
const MANIFEST = '/app/standard181-component.json', BINARY = '/usr/local/bin/tuwunel';
const SUPERVISOR = '/app/scripts/standard181-supervisor.cjs';
const SECRET = '/app/data/standard181/protected/registration-shared-secret';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const stamp = s => [s.dev, s.ino, s.size, s.mode, s.uid, s.nlink, s.mtimeNs, s.ctimeNs].join(':');
const fail = () => {throw new Error('standard_runtime_capability_unavailable');};
let binaryCache;
function regular(file, maximum, uid, modes) {
  const s = fs.lstatSync(file, {bigint: true});
  if (fs.realpathSync(file) !== file || !s.isFile() || s.isSymbolicLink() || s.nlink !== 1n ||
      s.uid !== BigInt(uid) || s.size < 1n || s.size > BigInt(maximum) ||
      modes && !modes.includes(Number(s.mode & 0o7777n))) fail();
  return s;
}
function protectedSecretMetadata() {
  for (const directory of ['/app/data/standard181', '/app/data/standard181/protected']) {
    const s = fs.lstatSync(directory);
    if (fs.realpathSync(directory) !== directory || !s.isDirectory() || s.isSymbolicLink() ||
        s.uid !== 1001 || (s.mode & 0o7777) !== 0o700) fail();
  }
  const s = regular(SECRET, 8192, 1001, [0o400, 0o600]);
  if (s.size < 16n) fail();
  return stamp(s);
}
function component() {
  const before = regular(MANIFEST, 16384, 0, [0o444]);
  const value = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  if (stamp(before) !== stamp(regular(MANIFEST, 16384, 0, [0o444])) || value.schemaVersion !== 1 ||
      value.sourceCommit !== SOURCE || value.imageIndexDigest !== INDEX || value.versionTag !== 'v2.1.1' ||
      value.serverName !== 'matrix-qa.oneway.is' || value.binaryPath !== BINARY ||
      !/^[a-f0-9]{64}$/.test(value.binarySHA256 ?? '') ||
      !/^[a-f0-9]{64}$/.test(value.supervisorSHA256 ?? '') || !/^[a-f0-9]{64}$/.test(value.matrixOptionsSHA256 ?? '')) fail();
  const binary = regular(BINARY, 268435456, 0);
  if ((binary.mode & 0o7022n) !== 0n || (binary.mode & 0o111n) === 0n || Number(binary.size) !== value.binaryBytes) fail();
  const key = stamp(binary) + ':' + value.binarySHA256;
  if (binaryCache !== key) {
    const fd = fs.openSync(BINARY, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const hash = crypto.createHash('sha256'), buffer = Buffer.alloc(1024 * 1024);
    try {
      if (stamp(fs.fstatSync(fd, {bigint: true})) !== stamp(binary)) fail();
      for (;;) {const count = fs.readSync(fd, buffer, 0, buffer.length, null); if (!count) break; hash.update(buffer.subarray(0, count));}
      if (stamp(fs.fstatSync(fd, {bigint: true})) !== stamp(binary) || hash.digest('hex') !== value.binarySHA256) fail();
    } finally {fs.closeSync(fd);}
    if (stamp(regular(BINARY, 268435456, 0)) !== stamp(binary)) fail();
    binaryCache = key;
  }
  const supervisor = regular(SUPERVISOR, 65536, 1001);
  if (sha(fs.readFileSync(SUPERVISOR)) !== value.supervisorSHA256 ||
      stamp(supervisor) !== stamp(regular(SUPERVISOR, 65536, 1001))) fail();
  const {MATRIX_OPTIONS} = require(SUPERVISOR);
  if (sha(JSON.stringify(MATRIX_OPTIONS)) !== value.matrixOptionsSHA256 ||
      !MATRIX_OPTIONS.includes('registration.shared_secret_file="' + SECRET + '"')) fail();
  return {value, args: [BINARY, ...MATRIX_OPTIONS.flatMap(v => ['-O', v])], binaryStamp: stamp(binary)};
}
function tcpListeners() {
  const entries = [];
  for (const table of ['tcp', 'tcp6']) {
    for (const line of fs.readFileSync('/proc/net/' + table, 'utf8').trim().split('\n').slice(1)) {
      const fields = line.trim().split(/\s+/);
      if (fields[3] === '0A') entries.push({table, local: fields[1], uid: fields[7], inode: fields[9]});
    }
  }
  return entries;
}
function actualPrivateProcess(expected) {
  if (process.platform !== 'linux' || process.arch !== 'x64' || process.getuid?.() !== 1001) fail();
  const listeners = tcpListeners(), endpoint = '0100007F:44DF';
  const raw = listeners.filter(v => v.local.endsWith(':44DF'));
  if (raw.length !== 1 || raw[0].table !== 'tcp' || raw[0].local !== endpoint || raw[0].uid !== '1001') fail();
  let result;
  for (const pid of fs.readdirSync('/proc').filter(v => /^\d+$/.test(v))) {
    try {
      if (fs.readlinkSync('/proc/' + pid + '/exe') !== BINARY) continue;
      const status = fs.readFileSync('/proc/' + pid + '/status', 'utf8');
      if (!/^Uid:\s+1001\s+1001\s+1001\s+1001$/m.test(status)) continue;
      // Exact known argv is compared only in memory and is never serialized.
      const args = fs.readFileSync('/proc/' + pid + '/cmdline').toString('utf8').split('\0').filter(Boolean);
      if (JSON.stringify(args) !== JSON.stringify(expected.args)) continue;
      const sockets = new Set();
      for (const fd of fs.readdirSync('/proc/' + pid + '/fd')) {
        try {const match = /^socket:\[(\d+)\]$/.exec(fs.readlinkSync('/proc/' + pid + '/fd/' + fd)); if (match) sockets.add(match[1]);} catch {}
      }
      const owned = listeners.filter(v => sockets.has(v.inode));
      if (owned.length !== 1 || owned[0].inode !== raw[0].inode || result) fail();
      result = {pid: Number(pid), inode: raw[0].inode};
    } catch (error) {if (error.message === 'standard_runtime_capability_unavailable') throw error;}
  }
  if (!result || stamp(regular(BINARY, 268435456, 0)) !== expected.binaryStamp) fail();
  return result;
}
function actualMount(application, runtime, listener, callbackHandler, guard) {
  try {requireDurablePolicyGuard(guard); if (guard.isAvailable() !== true) return false;} catch {return false;}
  if (runtime?.mode !== 'configured' || runtime.mutations?.mode !== 'configured' ||
      typeof runtime.middleware !== 'function' || !inspectStandardPrivatePolicyListener(listener, callbackHandler)) return false;
  const stack = application?._router?.stack;
  if (!Array.isArray(stack)) return false;
  const at = stack.findIndex(layer => layer.handle === runtime.middleware);
  // Express's query/initialization framework entries are the only predecessors.
  if (at < 0 || stack.slice(0, at).some(layer => !['query', 'expressInit'].includes(layer.name))) return false;
  const layer = stack[at];
  return layer.regexp instanceof RegExp && layer.regexp.test('/_matrix/client/v3/login') &&
    !layer.regexp.test('/_matrix-unrelated/client/v3/login');
}

function createActualStandardRuntimeReaders({getEffectiveConfiguration, application, policyRuntime,
  privatePolicyListener, callbackHandler, guard, now = () => Date.now()} = {}) {
  let provider;
  try {provider = requireAdmittedStandardConfiguration(getEffectiveConfiguration);} catch {}
  const capture = async () => {
    if (!provider) return null;
    try {
      const raw = await provider(), config = validateOperatorConfiguration(raw);
      return sameAdmittedStandardConfiguration(raw, raw, now()) && config.enabled && config.releaseAuthorized ? {raw, config} : null;
    } catch {return null;}
  };
  const inspect = async initial => {
    try {
      if (!initial || new URL(initial.config.homeserverURL).hostname !== 'matrix-qa.oneway.is') return null;
      const selected = component(), secret = protectedSecretMetadata();
      actualPrivateProcess(selected);
      const after = await capture();
      if (!after || !sameAdmittedStandardConfiguration(initial.raw, after.raw, now()) || secret !== protectedSecretMetadata()) return null;
      const checked = now();
      return {sourceCommit: SOURCE, serverName: 'matrix-qa.oneway.is', privateListenerOnly: true,
        registrationDisabled: true, roomCreationDisabled: true, sharedSecretRegistration: true,
        registrationSharedSecretFile: SECRET, checkedAtMilliseconds: checked, validUntilMilliseconds: checked + 30000};
    } catch {return null;}
  };
  return Object.freeze({
    readRuntimeCapability: async () => inspect(await capture()),
    readEnforcementReadiness: async ({owners, oneWayConversationID, mappingRevision} = {}) => {
      try {
        const initial = await capture();
        if (!initial || !Array.isArray(owners) || owners.length !== 2 || new Set(owners).size !== 2 ||
            owners.some(owner => !UUID.test(owner) || initial.config.accounts.get(owner)?.enabled !== true) ||
            !UUID.test(oneWayConversationID ?? '') || initial.config.mappingRevision !== mappingRevision ||
            !actualMount(application, policyRuntime, privatePolicyListener, callbackHandler, guard) || !await inspect(initial)) return null;
        const after = await capture();
        if (!after || !sameAdmittedStandardConfiguration(initial.raw, after.raw, now()) ||
            !actualMount(application, policyRuntime, privatePolicyListener, callbackHandler, guard)) return null;
        const checked = now();
        return {ready: true, owners: [...owners].sort(), oneWayConversationID, mappingRevision,
          checkedAtMilliseconds: checked, validUntilMilliseconds: checked + 30000};
      } catch {return null;}
    },
  });
}
module.exports = {createActualStandardRuntimeReaders};
