import fs from 'node:fs';
import path from 'node:path';
import {requireAdmittedStandardConfiguration, sameAdmittedStandardConfiguration} from '../../../standard-runtime/ReleaseAdmission/standard-release-admission.mjs';

const fail = () => {throw new Error('standard_private_authorization_unavailable');};
function protectedText(file, maximum) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || path.resolve(file) !== file || fs.realpathSync(file) !== file) fail();
  const directory = path.dirname(file), parent = fs.lstatSync(directory), before = fs.lstatSync(file, {bigint: true});
  if (typeof process.getuid !== 'function' || !parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== process.getuid() ||
      (parent.mode & 0o7777) !== 0o700 || !before.isFile() || before.isSymbolicLink() || before.nlink !== 1n ||
      before.uid !== BigInt(process.getuid()) || ![0o400n, 0o600n].includes(before.mode & 0o7777n) ||
      before.size <= 0n || before.size > BigInt(maximum)) fail();
  const stamp = s => [s.dev, s.ino, s.size, s.mode, s.uid, s.nlink, s.mtimeNs, s.ctimeNs].join(':');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  let out;
  try {
    if (stamp(fs.fstatSync(fd, {bigint: true})) !== stamp(before)) fail();
    const bytes = Buffer.alloc(Number(before.size) + 1); let count = 0;
    while (count < bytes.length) {const n = fs.readSync(fd, bytes, count, bytes.length - count, null); if (!n) break; count += n;}
    if (BigInt(count) !== before.size || stamp(fs.fstatSync(fd, {bigint: true})) !== stamp(before)) fail();
    out = new TextDecoder('utf-8', {fatal: true}).decode(bytes.subarray(0, count));
  } finally {fs.closeSync(fd);}
  const afterParent = fs.lstatSync(directory);
  if (stamp(fs.lstatSync(file, {bigint: true})) !== stamp(before) || afterParent.dev !== parent.dev || afterParent.ino !== parent.ino ||
      afterParent.mode !== parent.mode || afterParent.uid !== parent.uid || fs.realpathSync(file) !== file) fail();
  return out;
}

/** Explicit existing operator credential paths only. The signer private key,
 * SDK key stores, provider discovery and authority enrollment do not occur. */
export function createAdmittedAuthorizationReaders({getEffectiveConfiguration, metadataAuthorizationFile, callbackTokenFile, now = () => Date.now()} = {}) {
  let enabled = true;
  try {requireAdmittedStandardConfiguration(getEffectiveConfiguration);} catch {enabled = false;}
  const read = async (initial, file, kind) => {
    try {
      if (!enabled) fail();
      const before = await getEffectiveConfiguration();
      if (!sameAdmittedStandardConfiguration(initial, before, now())) fail();
      const text = protectedText(file, 8201), value = text.replace(/\r?\n$/, '');
      if (kind === 'metadata' ? !/^Bearer [!-~]{16,8192}$/.test(value) : !/^[!-~]{16,8192}$/.test(value)) fail();
      const after = await getEffectiveConfiguration();
      if (!sameAdmittedStandardConfiguration(initial, after, now()) || !sameAdmittedStandardConfiguration(before, after, now())) fail();
      return value;
    } catch {return null;}
  };
  return Object.freeze({
    readMetadataAuthorization: initial => read(initial, metadataAuthorizationFile, 'metadata'),
    readCallbackToken: initial => read(initial, callbackTokenFile, 'callback'),
  });
}

