import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {AsyncLocalStorage} from 'node:async_hooks';

const guards = new WeakSet();
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const hold = () => {throw new Error('standard_policy_guard_held');};
function directory(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || path.resolve(value) !== value || fs.realpathSync(value) !== value) hold();
  const s = fs.lstatSync(value);
  if (!s.isDirectory() || s.isSymbolicLink() || typeof process.getuid !== 'function' ||
      s.uid !== process.getuid() || (s.mode & 0o7777) !== 0o700) hold();
  return value;
}
function sync(dir) {
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {if (!fs.fstatSync(fd).isDirectory()) hold(); fs.fsyncSync(fd);} finally {fs.closeSync(fd);}
}
function marker(dir, expected) {
  directory(dir);
  const p = path.join(dir, 'claim.json'), s = fs.lstatSync(p);
  if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1 || s.uid !== process.getuid() ||
      (s.mode & 0o7777) !== 0o600 || s.size < 1 || s.size > 1024) hold();
  const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const actual = fs.fstatSync(fd);
    if (actual.dev !== s.dev || actual.ino !== s.ino || actual.size !== s.size || !actual.isFile()) hold();
    const bytes = Buffer.alloc(s.size + 1); let total = 0;
    while (total < bytes.length) {const n = fs.readSync(fd, bytes, total, bytes.length - total, null); if (!n) break; total += n;}
    const after = fs.fstatSync(fd);
    if (total !== s.size || after.size !== s.size || after.mtimeMs !== s.mtimeMs || after.ctimeMs !== s.ctimeMs) hold();
    const value = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes.subarray(0, total)));
    if (value.claimID !== expected.claimID || value.ownerID !== expected.ownerID) hold();
  } finally {fs.closeSync(fd);}
}

/** A conservative private inter-process guard. All relevant Standard requests
 * and trusted OneWay block/status/session mutations must share this guard.
 * A process crash leaves its lock held for explicit reconciliation; there is
 * no timeout-based takeover and no claim that unrelated mutators are covered. */
export function createDurablePolicyGuard({directory: root} = {}) {
  const context = new AsyncLocalStorage();
  const value = Object.freeze({
    isAvailable: () => {try {directory(root); fs.accessSync(root, fs.constants.W_OK); return true;} catch {return false;}},
    runForOwners: async (owners, action) => {
      const claimed = [];
      let result, completed = false, clean = true;
      try {
        directory(root);
        if (!Array.isArray(owners) || owners.length < 1 || owners.length > 64 ||
            owners.some(owner => typeof owner !== 'string' || !UUID.test(owner)) ||
            typeof action !== 'function') hold();
        const selected = [...new Set(owners)].sort();
        const outer = context.getStore();
        if (outer?.active) {
          // Reuse only this exact live guard context and an already covered
          // owner subset. Never expand a held owner set or inherit a completed
          // request's authority through a detached asynchronous task.
          if (selected.some(owner => !outer.owners.has(owner))) hold();
          for (const entry of outer.claims) marker(entry.dir, entry);
          return {state: 'COMPLETE', value: await action()};
        }
        // Detached work with an inactive inherited context must acquire fresh
        // durable ownership; it cannot reuse the completed request's claim.
        for (const ownerID of selected) {
          const dir = path.join(root, 'owner-' + ownerID);
          fs.mkdirSync(dir, {mode: 0o700});
          const claimID = randomUUID();
          const file = path.join(dir, 'claim.json');
          const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
            fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
          try {fs.writeFileSync(fd, JSON.stringify({ownerID, claimID}) + '\n'); fs.fsyncSync(fd);}
          finally {fs.closeSync(fd);}
          sync(dir); sync(root);
          claimed.push({dir, file, ownerID, claimID});
        }
        const scope = {owners: new Set(selected), claims: claimed, active: true};
        try {result = await context.run(scope, action);} finally {scope.active = false;}
        completed = true;
      } catch {completed = false;}
      finally {
        for (const entry of claimed.reverse()) {
          try {marker(entry.dir, entry); fs.unlinkSync(entry.file); fs.rmdirSync(entry.dir); sync(root);}
          catch {clean = false;}
        }
      }
      return completed && clean ? {state: 'COMPLETE', value: result} : {state: 'HELD', code: 'standard_policy_guard_unavailable'};
    },
  });
  guards.add(value);
  return value;
}
export function requireDurablePolicyGuard(value) {
  if (!guards.has(value)) throw new Error('standard_durable_policy_guard_required');
  return value;
}

