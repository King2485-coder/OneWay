import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HASH = /^[a-f0-9]{64}$/;
const STATES = new Set(['RUNNING', 'COMPLETE', 'HELD', 'UNKNOWN']);
const PHASES = new Set(['CLAIMED', 'BEFORE_ACCOUNT_LOCK', 'ACCOUNT_LOCK_VERIFIED', 'BEFORE_ACCOUNT_DEACTIVATION',
  'ACCOUNT_DEACTIVATION_VERIFIED', 'BEFORE_SESSION_DEVICE_REVOCATION', 'SESSION_REVOCATION_VERIFIED',
  'PAIR_POLICY_VERIFIED', 'RECONCILIATION_REQUIRED']);
const denied = () => {throw new Error('standard_journal_unavailable');};
const uid = () => {if (typeof process.getuid !== 'function') denied(); return process.getuid();};
const stamp = s => [s.dev, s.ino, s.size, s.mode, s.uid, s.nlink, s.mtimeNs, s.ctimeNs].join(':');
const id = value => typeof value === 'string' && UUID.test(value) ? value : denied();

function directory(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || path.resolve(value) !== value || fs.realpathSync(value) !== value) denied();
  const s = fs.lstatSync(value);
  if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== uid() || (s.mode & 0o7777) !== 0o700) denied();
  return value;
}
function syncDirectory(value) {
  const fd = fs.openSync(value, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {if (!fs.fstatSync(fd).isDirectory()) denied(); fs.fsyncSync(fd);} finally {fs.closeSync(fd);}
}
function readRecord(dir) {
  directory(dir);
  const file = path.join(dir, 'state.json'), before = fs.lstatSync(file, {bigint: true});
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.uid !== BigInt(uid()) ||
      (before.mode & 0o7777n) !== 0o600n || before.size <= 0n || before.size > 65536n) denied();
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  let bytes;
  try {
    if (stamp(fs.fstatSync(fd, {bigint: true})) !== stamp(before)) denied();
    const b = Buffer.alloc(Number(before.size) + 1); let total = 0;
    while (total < b.length) {const n = fs.readSync(fd, b, total, b.length - total, null); if (!n) break; total += n;}
    if (BigInt(total) !== before.size || stamp(fs.fstatSync(fd, {bigint: true})) !== stamp(before)) denied();
    bytes = b.subarray(0, total);
  } finally {fs.closeSync(fd);}
  if (stamp(fs.lstatSync(file, {bigint: true})) !== stamp(before)) denied();
  const value = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
  if (!value || value.version !== 1 || !UUID.test(value.eventID) || !UUID.test(value.ownerID) ||
      !HASH.test(value.fingerprint) || !UUID.test(value.claimID) || !STATES.has(value.state) ||
      !Number.isSafeInteger(value.sequence) || value.sequence < 1 || !Array.isArray(value.history) ||
      value.history.length < 1 || value.history.length > 256) denied();
  return value;
}
function replaceRecord(dir, value) {
  directory(dir);
  const temporary = path.join(dir, 'pending-' + randomUUID() + '.json');
  const fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
    fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
  try {fs.writeFileSync(fd, JSON.stringify(value) + '\n'); fs.fsyncSync(fd);} finally {fs.closeSync(fd);}
  try {fs.renameSync(temporary, path.join(dir, 'state.json')); syncDirectory(dir);}
  catch (error) {try {fs.unlinkSync(temporary);} catch {} throw error;}
}
const held = Object.freeze({state: 'HELD'});

/** Private metadata journal only, never an authority source or event HTTP API.
 * Existing operator-created canonical owner-only directory is required.
 * Durable state is on disk. Process-local claim ownership merely prevents a
 * second caller/process from writing a claim it did not obtain. A crashed
 * in-progress claim is held for explicit reconciliation, never auto-retried. */
export function createDurableLifecycleJournal({directory: root, now = () => Date.now()} = {}) {
  const claims = new Map();
  try {directory(root);} catch {return Object.freeze({claimEvent: async () => held, recordEvent: async () => false, inspect: async () => held});}
  const eventDirectory = eventID => path.join(directory(root), id(eventID));
  return Object.freeze({
    claimEvent: async input => {
      try {
        const eventID = id(input?.eventID), ownerID = id(input?.ownerID), fingerprint = input?.fingerprint;
        if (!HASH.test(fingerprint)) denied();
        const dir = eventDirectory(eventID);
        try {fs.mkdirSync(dir, {mode: 0o700});}
        catch (error) {
          if (error.code !== 'EEXIST') throw error;
          const old = readRecord(dir);
          return old.eventID === eventID && old.ownerID === ownerID && old.fingerprint === fingerprint && old.state === 'COMPLETE'
            ? {state: 'COMPLETE', fingerprint} : held;
        }
        syncDirectory(root);
        const claimID = randomUUID(), time = now();
        if (!Number.isSafeInteger(time) || time < 0) denied();
        const value = {version: 1, eventID, ownerID, fingerprint, claimID, sequence: 1, state: 'RUNNING',
          history: [{phase: 'CLAIMED', state: 'RUNNING', atMilliseconds: time}]};
        replaceRecord(dir, value); claims.set(eventID, claimID);
        return {state: 'CLAIMED', fingerprint};
      } catch {return held;}
    },
    recordEvent: async input => {
      try {
        const eventID = id(input?.eventID), ownerID = id(input?.ownerID), dir = eventDirectory(eventID);
        if (!HASH.test(input?.fingerprint) || !PHASES.has(input?.phase) || !STATES.has(input?.state)) denied();
        const old = readRecord(dir);
        if (old.eventID !== eventID || old.ownerID !== ownerID || old.fingerprint !== input.fingerprint ||
            claims.get(eventID) !== old.claimID || old.history.length >= 256 || old.state !== 'RUNNING') denied();
        const time = now();
        if (!Number.isSafeInteger(time) || time < old.history.at(-1).atMilliseconds) denied();
        replaceRecord(dir, {...old, sequence: old.sequence + 1, state: input.state,
          history: [...old.history, {phase: input.phase, state: input.state, atMilliseconds: time}]});
        if (input.state !== 'RUNNING') claims.delete(eventID);
        return true;
      } catch {return false;}
    },
    inspect: async eventID => {
      try {
        const value = readRecord(eventDirectory(eventID));
        return {state: value.state, fingerprint: value.fingerprint, eventID: value.eventID,
          ownerID: value.ownerID, sequence: value.sequence};
      } catch {return held;}
    },
  });
}

