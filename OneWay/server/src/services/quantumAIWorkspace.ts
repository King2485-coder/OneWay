import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { QuantumAIError } from "./quantumAI";
import { quantumAIToolSettings } from "./quantumAIToolSettings";

type WorkspaceState = {
  tail: Promise<void>;
  deleting: boolean;
  leases: Set<AbortController>;
  drained: Set<() => void>;
  purge?: Promise<void>;
};
const states = new Map<string, WorkspaceState>();
const OWNER = /^[A-Za-z0-9_:.\-]{1,64}$/;
const NONCE = /^[0-9a-f-]{36}$/;
async function syncDirectory(directory: string) {
  const handle = await fs.open(directory, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}
function workerGroupExists(pid: number): boolean {
  try { process.kill(-pid, 0); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
}
/** Persist before releasing the worker's stdin payload, including across a Node crash. */
export async function registerAIWorker(user: string, pid: number, nonce: string) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || !NONCE.test(nonce)) throw new Error("AI worker registration unavailable");
  const { root } = workspace(user), owner = aiWorkspaceOwnerKey(user);
  await assertAIWorkspaceActive(user);
  const parent = path.join(root, ".worker-groups"), directory = path.join(parent, owner), record = path.join(directory, nonce + ".json");
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await fs.writeFile(record, JSON.stringify({ version: 1, pid, nonce }), { flag: "wx", mode: 0o600, flush: true });
  await syncDirectory(directory); await syncDirectory(parent); await syncDirectory(root);
  return async () => {
    // Descendants can outlive a leader. Keep their record unless the whole group
    // is gone; a later purge must reconcile it before reporting completion.
    if (!workerGroupExists(pid)) { await fs.rm(record, { force: true }); await syncDirectory(directory); }
  };
}
async function stopRegisteredWorkers(user: string) {
  const { root } = workspace(user), directory = path.join(root, ".worker-groups", aiWorkspaceOwnerKey(user));
  let records: string[];
  try { records = await fs.readdir(directory); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  for (const name of records) {
    if (!/^[0-9a-f-]{36}\.json$/.test(name)) throw new Error("AI worker cleanup unavailable");
    const record = path.join(directory, name), bytes = await fs.readFile(record);
    if (bytes.length > 512) throw new Error("AI worker cleanup unavailable");
    const value = JSON.parse(bytes.toString("utf8"));
    if (value.version !== 1 || !Number.isSafeInteger(value.pid) || value.pid <= 1 || !NONCE.test(value.nonce) || name !== value.nonce + ".json") throw new Error("AI worker cleanup unavailable");
    // A record surviving a service restart is not an OS process handle. Even
    // matching command/nonce snapshots cannot eliminate numeric PID reuse.
    // Current-process leases already stopped their owned children; any remaining
    // live or ambiguous group requires supervised operator reconciliation.
    if (workerGroupExists(value.pid)) throw new Error("AI worker cleanup unavailable");
    await fs.rm(record, { force: true }); await syncDirectory(directory);
  }
  await fs.rmdir(directory);
}

export function aiWorkspaceOwnerKey(user: string): string {
  if (!OWNER.test(user)) throw new QuantumAIError(404, "ai_workspace_unavailable");
  return createHash("sha256").update(user).digest("hex");
}
function workspace(user: string) {
  const root = quantumAIToolSettings().root, owner = aiWorkspaceOwnerKey(user);
  const key = path.join(root, owner);
  let state = states.get(key);
  if (!state) { state = { tail: Promise.resolve(), deleting: false, leases: new Set(), drained: new Set() }; states.set(key, state); }
  return { root, directory: key, marker: path.join(root, ".deleted-owners", owner), state };
}
async function exclusive<T>(state: WorkspaceState, operation: () => Promise<T>): Promise<T> {
  const prior = state.tail;
  let unlock!: () => void;
  state.tail = new Promise<void>(resolve => { unlock = resolve; });
  await prior;
  try { return await operation(); } finally { unlock(); }
}
async function checkMarker(marker: string, state: WorkspaceState): Promise<void> {
  if (state.deleting) throw new QuantumAIError(404, "ai_workspace_unavailable");
  try { await fs.lstat(marker); state.deleting = true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (state.deleting) throw new QuantumAIError(404, "ai_workspace_unavailable");
}

/** A lease covers every write or response stream; purge aborts and drains them first. */
export async function acquireAIWorkspace(user: string) {
  const { marker, state } = workspace(user), controller = new AbortController();
  await exclusive(state, async () => { await checkMarker(marker, state); state.leases.add(controller); });
  let released = false;
  return { signal: controller.signal, release() {
    if (released) return;
    released = true; state.leases.delete(controller);
    if (!state.leases.size) { for (const resolve of state.drained) resolve(); state.drained.clear(); }
  } };
}
export async function withAIWorkspace<T>(user: string, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const lease = await acquireAIWorkspace(user);
  try { lease.signal.throwIfAborted(); return await operation(lease.signal); }
  finally { lease.release(); }
}
export async function assertAIWorkspaceActive(user: string): Promise<void> {
  const { marker, state } = workspace(user);
  await exclusive(state, () => checkMarker(marker, state));
}

/** Internal account deletion only. A durable, content-free marker survives restart. */
export async function eraseAIWorkspace(user: string): Promise<void> {
  const { root, directory, marker, state } = workspace(user);
  if (state.purge) return state.purge;
  const operation = (async () => {
    await exclusive(state, async () => {
      state.deleting = true;
      await fs.mkdir(path.join(root, ".deleted-owners"), { recursive: true, mode: 0o700 });
      try { await fs.writeFile(marker, "deleted\n", { flag: "wx", mode: 0o600, flush: true }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      await syncDirectory(path.dirname(marker)); await syncDirectory(root);
      for (const lease of state.leases) lease.abort();
    });
    if (state.leases.size) await new Promise<void>(resolve => { state.drained.add(resolve); });
    await stopRegisteredWorkers(user);
    // No leased operation can recreate files after this point. New leases are
    // refused by both the in-memory state and the persistent marker.
    await fs.rm(directory, { recursive: true, force: true });
  })();
  state.purge = operation;
  try { await operation; } finally { state.purge = undefined; }
}
