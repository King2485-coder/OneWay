import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import express from "express";
import { acquireAIWorkspace, aiWorkspaceOwnerKey, eraseAIWorkspace, withAIWorkspace } from "../src/services/quantumAIWorkspace";
import { exportAIWebsite, getAIToolJob, listAIArtifacts, purgeAIWorkspace, readAIArtifact, runAIWorker, startAITool } from "../src/services/quantumAITools";
import { quantumAIConfiguration } from "../src/services/quantumAI";
import { createQuantumAIService } from "../src/services/quantumAIService";
import { quantumAIGatewayRouter } from "../src/routes/quantumAIGateway";
import { purgeRemoteAIWorkspace, registerQuantumAIOrigin, resolveQuantumAIOrigin } from "../src/services/quantumAIConnection";
import { BURN_SUBSYSTEMS, executeBurnRequest } from "../src/services/OneWayBurnService";

let directory: string;
const originalFetch = global.fetch;
process.env.ONEWAY_AI_ENABLED = "true";
process.env.ONEWAY_AI_BASE_URL = "http://127.0.0.1:11434";
before(async () => { directory = await fs.mkdtemp(path.join(os.tmpdir(), "oneway-ai-deletion-test-")); process.env.ONEWAY_AI_WORKSPACE_DIR = directory; });
after(async () => { global.fetch = originalFetch; await fs.rm(directory, { recursive: true, force: true }); });
const revision = () => quantumAIConfiguration().revision!;
const deferred = <T = void>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };
async function exists(file: string) { try { await fs.stat(file); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; } }
async function listen(app: express.Express) { const server = app.listen(0, "127.0.0.1"); await new Promise<void>(r => server.once("listening", r)); return { base: `http://127.0.0.1:${(server.address() as any).port}`, close: async () => { server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); } }; }
async function syntheticWorkerExecutable() {
  const executable = path.join(directory, "synthetic-worker.cjs");
  await fs.writeFile(executable, `#!${process.execPath}\nconst fs=require('node:fs'),{spawn}=require('node:child_process');let data='';process.stdin.on('data',b=>data+=b);process.stdin.on('end',()=>{const x=JSON.parse(data);spawn(process.execPath,['-e',"const fs=require('node:fs'),path=require('node:path'),x="+JSON.stringify(x)+";setInterval(()=>{fs.mkdirSync(path.dirname(x.output),{recursive:true});fs.writeFileSync(x.output,'synthetic private descendant output');fs.appendFileSync(x.heartbeat,'tick\\\\n')},5)"],{stdio:'inherit'});fs.writeFileSync(x.pid,String(process.pid));setInterval(()=>{},1000)});`, { mode: 0o700 });
  return executable;
}

test("purge is owner-scoped, idempotent, durable across restart and rejects later content creation", async () => {
  const a = await exportAIWebsite("erase-alice", { title: "Alice", text: "# Private Alice\nOnly this owner.", consentRevision: revision() });
  const b = await exportAIWebsite("keep-bob", { title: "Bob", text: "# Private Bob\nKeep this owner.", consentRevision: revision() });
  assert.equal((await listAIArtifacts("erase-alice")).length, 1);
  await purgeAIWorkspace("erase-alice"); await purgeAIWorkspace("erase-alice");
  assert.equal(await exists(path.join(directory, aiWorkspaceOwnerKey("erase-alice"))), false);
  assert.equal(await exists(path.join(directory, ".deleted-owners", aiWorkspaceOwnerKey("erase-alice"))), true);
  await assert.rejects(readAIArtifact("erase-alice", a.id), /ai_workspace_unavailable/);
  await assert.rejects(exportAIWebsite("erase-alice", { title: "Late", text: "# Cannot return", consentRevision: revision() }), /ai_workspace_unavailable/);
  assert.equal((await readAIArtifact("keep-bob", b.id)).artifact.text, "# Private Bob\nKeep this owner.");
  const probe = spawnSync(process.execPath, ["--import", "tsx", "-e", `const{acquireAIWorkspace}=require('./src/services/quantumAIWorkspace.ts');(async()=>{try{await acquireAIWorkspace('erase-alice');process.exit(2)}catch(e){if(e.code!=='ai_workspace_unavailable')throw e;console.log('tombstone_rejected')}})()`], { cwd: process.cwd(), env: { ...process.env, ONEWAY_AI_WORKSPACE_DIR: directory }, encoding: "utf8" });
  assert.equal(probe.status, 0, probe.stderr); assert.match(probe.stdout, /tombstone_rejected/);
  await assert.rejects(eraseAIWorkspace("../../other"), /ai_workspace_unavailable/);
});

test("purge kills and waits for a blocked child worker before removing its output", async () => {
  const previous = process.env.ONEWAY_AI_DOCUMENT_PYTHON;
  const executable = await syntheticWorkerExecutable();
  process.env.ONEWAY_AI_DOCUMENT_PYTHON = executable;
  const owner = "blocked-worker", ownerDirectory = path.join(directory, aiWorkspaceOwnerKey(owner));
  const pidFile = path.join(directory, "synthetic-worker.pid");
  const heartbeat = path.join(directory, "synthetic-descendant-heartbeat");
  let workerFailure: unknown;
  try {
    const task = withAIWorkspace(owner, async signal => { await fs.mkdir(ownerDirectory); await runAIWorker(owner, { output: path.join(ownerDirectory, "output.txt"), pid: pidFile, heartbeat }, 10_000, signal); }).catch(error => { workerFailure = error; });
    for (let i = 0; i < 300 && !(await exists(pidFile)); i++) await new Promise(r => setTimeout(r, 5));
    assert.equal(await exists(pidFile), true);
    const pid = Number(await fs.readFile(pidFile, "utf8")); process.kill(pid, 0);
    for (let i = 0; i < 300 && !(await exists(heartbeat)); i++) await new Promise(r => setTimeout(r, 5));
    assert.equal(await exists(heartbeat), true);
    await purgeAIWorkspace(owner); await task;
    assert.match(String(workerFailure), /ai_workspace_unavailable/);
    assert.throws(() => process.kill(pid, 0), /ESRCH/);
    assert.equal(await exists(ownerDirectory), false);
    const stopped = await fs.readFile(heartbeat, "utf8");
    await new Promise(r => setTimeout(r, 50)); assert.equal(await fs.readFile(heartbeat, "utf8"), stopped); assert.equal(await exists(ownerDirectory), false);
  } finally { if (previous === undefined) delete process.env.ONEWAY_AI_DOCUMENT_PYTHON; else process.env.ONEWAY_AI_DOCUMENT_PYTHON = previous; }
});

test("after a service-process crash, surviving workers hold purge until supervised reconciliation", async () => {
  const executable = await syntheticWorkerExecutable(), owner = "restarted-orphan-worker";
  const ownerDirectory = path.join(directory, aiWorkspaceOwnerKey(owner));
  const pidFile = path.join(directory, "orphan-worker.pid"), heartbeat = path.join(directory, "orphan-worker-heartbeat");
  const input = { output: path.join(ownerDirectory, "output.txt"), pid: pidFile, heartbeat };
  const script = `const fs=require('node:fs');const{withAIWorkspace}=require('./src/services/quantumAIWorkspace.ts');const{runAIWorker}=require('./src/services/quantumAITools.ts');withAIWorkspace(${JSON.stringify(owner)},async signal=>{fs.mkdirSync(${JSON.stringify(ownerDirectory)});await runAIWorker(${JSON.stringify(owner)},${JSON.stringify(input)},10000,signal)}).catch(()=>process.exit(4));setInterval(()=>{if(fs.existsSync(${JSON.stringify(heartbeat)}))process.exit(0)},5);setTimeout(()=>process.exit(3),5000)`;
  const crashed = spawnSync(process.execPath, ["--import", "tsx", "-e", script], { cwd: process.cwd(), env: { ...process.env, ONEWAY_AI_DOCUMENT_PYTHON: executable, ONEWAY_AI_WORKSPACE_DIR: directory }, encoding: "utf8", timeout: 7000 });
  assert.equal(crashed.status, 0, crashed.stderr);
  const pid = Number(await fs.readFile(pidFile, "utf8"));
  try {
    process.kill(pid, 0); assert.equal(await exists(ownerDirectory), true);
    await assert.rejects(purgeAIWorkspace(owner), /AI worker cleanup unavailable/);
    assert.equal(await exists(ownerDirectory), true); process.kill(pid, 0);
    await assert.rejects(acquireAIWorkspace(owner), /ai_workspace_unavailable/);
    // The test supervisor owns this deliberately orphaned synthetic group.
    // Production code never guesses a recovered PID to perform this action.
    process.kill(-pid, "SIGKILL");
    for (let i = 0; i < 200; i++) { try { process.kill(-pid, 0); } catch { break; } await new Promise(r => setTimeout(r, 5)); }
    assert.throws(() => process.kill(-pid, 0), /ESRCH/);
    await purgeAIWorkspace(owner); assert.equal(await exists(ownerDirectory), false);
    const stopped = await fs.readFile(heartbeat, "utf8");
    await new Promise(r => setTimeout(r, 40)); assert.equal(await fs.readFile(heartbeat, "utf8"), stopped);
    await assert.rejects(acquireAIWorkspace(owner), /ai_workspace_unavailable/);
  } finally { try { process.kill(-pid, "SIGKILL"); } catch {} }
});

test("an unverifiable recorded process group holds cleanup and is never guessed or killed", async () => {
  const owner = "unverifiable-worker", nonce = "01234567-1234-1234-1234-123456789abc";
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
  assert.ok(child.pid);
  const records = path.join(directory, ".worker-groups", aiWorkspaceOwnerKey(owner));
  await fs.mkdir(records, { recursive: true });
  await fs.writeFile(path.join(records, nonce + ".json"), JSON.stringify({ version: 1, pid: child.pid, nonce }));
  try {
    await assert.rejects(purgeAIWorkspace(owner), /AI worker cleanup unavailable/);
    process.kill(child.pid!, 0);
    assert.equal(await exists(path.join(records, nonce + ".json")), true);
  } finally { process.kill(-child.pid!, "SIGKILL"); await new Promise<void>(r => child.once("close", () => r())); }
  await purgeAIWorkspace(owner); // Once the ambiguous group is gone, retry is safe.
});

test("registration failure never releases a private payload to an already-started worker", async () => {
  const owner = "failed-worker-registration", previous = process.env.ONEWAY_AI_DOCUMENT_PYTHON;
  const executable = path.join(directory, "registration-failure-worker.cjs"), ready = path.join(directory, "registration-ready"), payload = path.join(directory, "registration-payload");
  await fs.writeFile(executable, `#!${process.execPath}\nconst fs=require('node:fs');fs.writeFileSync(${JSON.stringify(ready)},String(process.pid));process.stdin.resume();process.stdin.on('data',()=>fs.writeFileSync(${JSON.stringify(payload)},'unexpected payload'));setInterval(()=>{},1000);`, { mode: 0o700 });
  const write = fs.writeFile, recordDirectory = path.join(directory, ".worker-groups", aiWorkspaceOwnerKey(owner));
  process.env.ONEWAY_AI_DOCUMENT_PYTHON = executable;
  (fs as any).writeFile = async (file: any, ...args: any[]) => {
    if (String(file).startsWith(recordDirectory + path.sep)) {
      for (let i = 0; i < 300 && !(await exists(ready)); i++) await new Promise(r => setTimeout(r, 5));
      assert.equal(await exists(ready), true); assert.equal(await exists(payload), false);
      throw Object.assign(new Error("synthetic persistence failure"), { code: "EIO" });
    }
    return (write as any)(file, ...args);
  };
  try {
    await assert.rejects(withAIWorkspace(owner, signal => runAIWorker(owner, { private: "synthetic-only" }, 10_000, signal)), /tool_unavailable/);
    assert.equal(await exists(payload), false);
    const pid = Number(await fs.readFile(ready, "utf8")); assert.throws(() => process.kill(pid, 0), /ESRCH/);
  } finally { (fs as any).writeFile = write; if (previous === undefined) delete process.env.ONEWAY_AI_DOCUMENT_PYTHON; else process.env.ONEWAY_AI_DOCUMENT_PYTHON = previous; }
});

test("a leaderless recorded group holds cleanup while its descendant can still write", async () => {
  const owner = "leaderless-recorded-worker", nonce = "11234567-1234-1234-1234-123456789abc";
  const ownerDirectory = path.join(directory, aiWorkspaceOwnerKey(owner)), heartbeat = path.join(directory, "leaderless-heartbeat");
  await fs.mkdir(ownerDirectory); await fs.writeFile(path.join(ownerDirectory, "keep.txt"), "synthetic private file");
  const childCode = `const fs=require('node:fs');setInterval(()=>fs.appendFileSync(${JSON.stringify(heartbeat)},'tick'),5)`;
  const leader = spawn(process.execPath, ["-e", `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(childCode)}],{stdio:'ignore'});process.exit(0)`], { detached: true, stdio: "ignore" });
  assert.ok(leader.pid); await new Promise<void>(r => leader.once("close", () => r()));
  const records = path.join(directory, ".worker-groups", aiWorkspaceOwnerKey(owner));
  await fs.mkdir(records, { recursive: true }); await fs.writeFile(path.join(records, nonce + ".json"), JSON.stringify({ version: 1, pid: leader.pid, nonce }));
  try {
    for (let i = 0; i < 300 && !(await exists(heartbeat)); i++) await new Promise(r => setTimeout(r, 5));
    assert.equal(await exists(heartbeat), true);
    await assert.rejects(purgeAIWorkspace(owner), /AI worker cleanup unavailable/);
    assert.equal(await exists(path.join(ownerDirectory, "keep.txt")), true);
  } finally { try { process.kill(-leader.pid!, "SIGKILL"); } catch {} }
  for (let i = 0; i < 200; i++) { try { process.kill(-leader.pid!, 0); } catch { break; } await new Promise(r => setTimeout(r, 5)); }
  await purgeAIWorkspace(owner); assert.equal(await exists(ownerDirectory), false);
});

test("purge aborts an active HTTP artifact download and denies subsequent serving", async () => {
  const secret = "download-service-fixture-" + "h".repeat(40), owner = "active-http-download";
  const artifact = await exportAIWebsite(owner, { title: "Synthetic download", text: "# Synthetic", consentRevision: revision() });
  const file = (await readAIArtifact(owner, artifact.id)).file;
  await fs.truncate(file, 512 * 1024 * 1024); // Sparse fixture keeps an actual download in progress.
  const service = await listen(createQuantumAIService({ secret }));
  let download: http.IncomingMessage | undefined;
  let received = 0;
  try {
    const firstChunk = deferred(); const closed = deferred();
    const request = http.get(service.base + `/api/quantum-ai/artifacts/${artifact.id}/content`, { headers: { authorization: "Bearer " + secret, "x-oneway-gateway-user": owner } }, response => {
      download = response;
      response.on("data", chunk => { received += chunk.length; response.pause(); firstChunk.resolve(); });
      response.on("error", () => {}); response.once("close", () => closed.resolve());
    });
    request.on("error", () => firstChunk.resolve());
    await firstChunk.promise; assert.equal(download?.statusCode, 200); assert.ok(received > 0);
    const result = await originalFetch(service.base + "/internal/ai-workspaces/purge", { method: "POST", headers: { authorization: "Bearer " + secret, "Content-Type": "application/json" }, body: JSON.stringify({ userId: owner }) });
    assert.equal(result.status, 204); download!.removeAllListeners("data"); download!.resume(); await closed.promise;
    assert.equal(download!.complete, false); assert.ok(received < 512 * 1024 * 1024);
    const retry = await originalFetch(service.base + `/api/quantum-ai/artifacts/${artifact.id}/content`, { headers: { authorization: "Bearer " + secret, "x-oneway-gateway-user": owner } });
    assert.equal(retry.status, 404); assert.equal(await exists(path.dirname(path.dirname(file))), false);
  } finally { download?.destroy(); await service.close(); }
});

test("purge aborts and drains a late writer before removal; no lease or file can return afterward", async () => {
  const entered = deferred(), finish = deferred(); let aborted = false;
  const ownerDirectory = path.join(directory, aiWorkspaceOwnerKey("late-writer"));
  const work = withAIWorkspace("late-writer", async signal => {
    await fs.mkdir(ownerDirectory, { recursive: true });
    signal.addEventListener("abort", () => { aborted = true; }); entered.resolve();
    await finish.promise;
    // An uncooperative external writer is still covered by the lease: cleanup
    // cannot report completion until this write ends and its directory is removed.
    await fs.writeFile(path.join(ownerDirectory, "late.txt"), "private late output");
  });
  await entered.promise; let purged = false;
  const purge = eraseAIWorkspace("late-writer").then(() => { purged = true; });
  for (let i = 0; i < 100 && !aborted; i++) await new Promise(r => setTimeout(r, 1));
  assert.equal(aborted, true); assert.equal(purged, false);
  await assert.rejects(acquireAIWorkspace("late-writer"), /ai_workspace_unavailable/);
  finish.resolve(); await work; await purge;
  assert.equal(await exists(ownerDirectory), false);
});

test("a delayed tool result cannot recreate its artifact, status file or in-memory result after purge", async () => {
  const entered = deferred(), finish = deferred();
  global.fetch = (async (url: any, options: any) => {
    if (String(url) !== "http://127.0.0.1:11434/api/chat") return originalFetch(url, options);
    entered.resolve(); await finish.promise; // Deliberately ignore abort, as a late provider can.
    return Response.json({ message: { content: "# Late website\n## About\nMust not survive." } });
  }) as typeof fetch;
  try {
    const job = await startAITool("late-tool", { kind: "website", prompt: "Synthetic site", consentRevision: revision() });
    await entered.promise;
    const purge = purgeAIWorkspace("late-tool"); finish.resolve(); await purge;
    assert.equal(await exists(path.join(directory, aiWorkspaceOwnerKey("late-tool"))), false);
    await assert.rejects(getAIToolJob("late-tool", job.id), /ai_workspace_unavailable/);
    await assert.rejects(listAIArtifacts("late-tool"), /ai_workspace_unavailable/);
  } finally { global.fetch = originalFetch; }
});

test("private cleanup requires the service key and exact body; public users cannot forward cleanup", async () => {
  const secret = "private-service-fixture-key-" + "x".repeat(40);
  const kept = await exportAIWebsite("http-keep", { title: "Keep", text: "# Keep", consentRevision: revision() });
  const erased = await exportAIWebsite("http-erase", { title: "Erase", text: "# Erase", consentRevision: revision() });
  const service = await listen(createQuantumAIService({ secret })); let forwarded = 0;
  const gatewayApp = express(); gatewayApp.use(express.json());
  gatewayApp.use("/ai", quantumAIGatewayRouter({ secret, serviceOrigin: "https://private.example.invalid", authenticate: (req, _res, next) => { (req as any).userId = "http-erase"; next(); }, forward: (async () => { forwarded++; return new Response(); }) as typeof fetch }));
  const gateway = await listen(gatewayApp);
  const call = (authorization: string, body: unknown) => originalFetch(service.base + "/internal/ai-workspaces/purge", { method: "POST", headers: { authorization, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  try {
    assert.equal((await call("Bearer end-user-token", { userId: "http-erase" })).status, 401);
    assert.equal((await call("Bearer " + secret, { userId: "http-erase", file: "/" })).status, 400);
    assert.equal((await call("Bearer " + secret, { userId: "../http-keep" })).status, 400);
    assert.equal((await readAIArtifact("http-erase", erased.id)).artifact.id, erased.id);
    const attack = await originalFetch(gateway.base + "/ai/internal/ai-workspaces/purge", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ userId: "http-keep" }) });
    assert.equal(attack.status, 404); assert.equal(forwarded, 0);
    assert.equal((await call("Bearer " + secret, { userId: "http-erase" })).status, 204);
    assert.equal((await call("Bearer " + secret, { userId: "http-erase" })).status, 204);
    assert.equal((await readAIArtifact("http-keep", kept.id)).artifact.id, kept.id);
    assert.equal((await originalFetch(service.base + `/api/quantum-ai/artifacts/${erased.id}/content`, { headers: { authorization: "Bearer " + secret, "x-oneway-gateway-user": "http-erase" } })).status, 404);
  } finally { await gateway.close(); await service.close(); }
});

test("cleanup uses only the configured or current authenticated gateway origin and rejects failures", async () => {
  const secret = "connection-fixture-" + "z".repeat(48); let calls = 0;
  registerQuantumAIOrigin(secret, "https://registered-test.trycloudflare.com", 100);
  assert.equal(resolveQuantumAIOrigin(secret, undefined, 120_100), "https://registered-test.trycloudflare.com");
  assert.equal(resolveQuantumAIOrigin(secret, undefined, 120_101), undefined);
  await assert.rejects(purgeRemoteAIWorkspace("synthetic-owner", { secret, now: 120_101, request: (async () => { calls++; return new Response(null, { status: 204 }); }) as typeof fetch }), /cleanup unavailable/);
  assert.equal(calls, 0);
  await assert.rejects(purgeRemoteAIWorkspace("synthetic-owner", { secret, serviceOrigin: "http://untrusted.test" }), /Invalid AI service origin/);
  const request: typeof fetch = async (url, options) => {
    calls++; assert.equal(String(url), "https://dedicated-ai.example.invalid/internal/ai-workspaces/purge");
    assert.equal(options?.method, "POST"); assert.equal(options?.redirect, "error");
    assert.deepEqual(JSON.parse(String(options?.body)), { userId: "synthetic-owner" });
    assert.equal((options?.headers as any).Authorization, "Bearer " + secret);
    return new Response(null, { status: calls === 1 ? 503 : 204 });
  };
  await assert.rejects(purgeRemoteAIWorkspace("synthetic-owner", { secret, serviceOrigin: "https://dedicated-ai.example.invalid", request }), /cleanup unavailable/);
  await purgeRemoteAIWorkspace("synthetic-owner", { secret, serviceOrigin: "https://dedicated-ai.example.invalid", request });
  assert.equal(calls, 2);
});

function burnFixture(status = "scheduled", scheduledFor = new Date(Date.now() - 1000), legalHoldStatus = "none") {
  const request: any = { id: "synthetic-burn", userId: "synthetic-burn-owner", status, scheduledFor, legalHoldStatus };
  const steps = new Map(BURN_SUBSYSTEMS.filter(s => s !== "ai_workspace" && s !== "private_productivity").map(subsystem => [subsystem as string, { subsystem, status: "pending", retryCount: 0 }]));
  const events: string[] = []; let deleted = false;
  const database: any = new Proxy({}, { get(_target, model: string) {
    if (model === "$transaction") return async (value: any) => typeof value === "function" ? value(database) : Promise.all(value);
    if (model === "$queryRawUnsafe") return async () => [];
    if (model === "$executeRawUnsafe") return async () => 0;
    if (model === "accountBurnRequest") return {
      findUnique: async () => ({ ...request }),
      updateMany: async ({ where, data }: any) => { if (where.status.in && !where.status.in.includes(request.status)) return { count: 0 }; if (where.legalHoldStatus?.not === request.legalHoldStatus) return { count: 0 }; Object.assign(request, data); return { count: 1 }; },
      update: async ({ data }: any) => { Object.assign(request, data); return { ...request }; },
    };
    if (model === "accountBurnStep") return {
      findUnique: async ({ where }: any) => steps.get(where.burnRequestId_subsystem.subsystem),
      upsert: async ({ create }: any) => { if (!steps.has(create.subsystem)) steps.set(create.subsystem, { ...create, status: "pending", retryCount: 0 }); return steps.get(create.subsystem); },
      update: async ({ where, data }: any) => { const step = steps.get(where.burnRequestId_subsystem.subsystem)!; assert.ok(step); Object.assign(step, data, { retryCount: step.retryCount + (data.retryCount?.increment ?? 0) }); return step; },
    };
    if (model === "accountBurnAuditLog") return { create: async ({ data }: any) => { events.push(data.event); } };
    return new Proxy({}, { get(_model, method: string) { return async () => { if (model === "user" && method === "delete") deleted = true; return method === "findMany" ? [] : {}; }; } });
  } });
  return { database, request, steps, events, deleted: () => deleted };
}

test("unavailable AI cleanup leaves a durable failed burn step and credentials intact; retry completes", async () => {
  const f = burnFixture(); let attempts = 0;
  const cleanup = async (userId: string) => { attempts++; assert.equal(userId, f.request.userId); if (attempts === 1) throw Error("AI workspace cleanup unavailable"); };
  await assert.rejects(executeBurnRequest(f.database, f.request.id, { purgeAIWorkspace: cleanup }), /cleanup unavailable/);
  assert.equal(f.request.status, "partially_completed"); assert.equal(f.steps.get("ai_workspace")?.status, "failed");
  assert.equal(f.steps.get("account_credentials")?.status, "pending"); assert.equal(f.deleted(), false); assert.equal(f.events.includes("burn.completed"), false);
  await executeBurnRequest(f.database, f.request.id, { purgeAIWorkspace: cleanup });
  assert.equal(attempts, 2); assert.equal(f.steps.get("ai_workspace")?.retryCount, 2);
  assert.equal(f.request.status, "completed"); assert.equal(f.deleted(), true); assert.equal(f.events.includes("burn.completed"), true);
});

test("a cleanup client deadline holds burn completion while server drain continues, then retry succeeds", async () => {
  const f = burnFixture(), secret = "deadline-cleanup-fixture-" + "q".repeat(40);
  const entered = deferred(), finish = deferred();
  const ownerDirectory = path.join(directory, aiWorkspaceOwnerKey(f.request.userId));
  const work = withAIWorkspace(f.request.userId, async () => { await fs.mkdir(ownerDirectory); entered.resolve(); await finish.promise; await fs.writeFile(path.join(ownerDirectory, "late.txt"), "synthetic"); });
  await entered.promise;
  const service = await listen(createQuantumAIService({ secret })); let deadlines = true;
  const cleanup = (userId: string) => purgeRemoteAIWorkspace(userId, {
    secret, serviceOrigin: "https://dedicated-ai.example.invalid", request: (async (_url, options) => {
      assert.ok(options?.signal); // Production caller always supplies its 30-second deadline.
      return originalFetch(service.base + "/internal/ai-workspaces/purge", { ...options, signal: deadlines ? AbortSignal.any([options!.signal!, AbortSignal.timeout(50)]) : options!.signal });
    }) as typeof fetch,
  });
  try {
    await assert.rejects(executeBurnRequest(f.database, f.request.id, { purgeAIWorkspace: cleanup }), /cleanup unavailable/);
    assert.equal(f.request.status, "partially_completed"); assert.equal(f.deleted(), false);
    assert.equal(f.steps.get("account_credentials")?.status, "pending");
    finish.resolve(); await work;
    deadlines = false; await executeBurnRequest(f.database, f.request.id, { purgeAIWorkspace: cleanup });
    assert.equal(f.request.status, "completed"); assert.equal(f.deleted(), true);
    assert.equal(await exists(ownerDirectory), false);
  } finally { finish.resolve(); await work; await service.close(); }
});

test("future, cancelled and legally held burns never call AI cleanup", async () => {
  for (const f of [burnFixture("cooling_off", new Date(Date.now() + 60_000)), burnFixture("cancelled"), burnFixture("scheduled", new Date(Date.now() - 1000), "active")]) {
    let attempts = 0; await executeBurnRequest(f.database, f.request.id, { purgeAIWorkspace: async () => { attempts++; } });
    assert.equal(attempts, 0); assert.equal(f.deleted(), false); assert.equal(f.steps.has("ai_workspace"), false);
  }
});


test("new productivity cleanup is added to old burn requests and failure prevents credential deletion until retry", async () => {
  const f = burnFixture(); let attempts = 0, ai = 0;
  const options = { purgeAIWorkspace: async () => { ai++; }, purgePrivateProductivity: async (owner: string) => {
    assert.equal(owner, f.request.userId); assert.equal(f.request.status, "in_progress");
    attempts++; if (attempts === 1) throw Error("cloud_deletion_pending");
  } };
  await assert.rejects(executeBurnRequest(f.database, f.request.id, options), /cloud_deletion_pending/);
  assert.equal(f.request.status,"partially_completed"); assert.equal(f.steps.get("private_productivity")?.status,"failed");
  assert.equal(f.deleted(),false); assert.equal(f.steps.get("account_credentials")?.status,"pending");
  await executeBurnRequest(f.database,f.request.id,options);
  assert.equal(attempts,2); assert.equal(ai,1); assert.equal(f.request.status,"completed"); assert.equal(f.deleted(),true);
});

test("new productivity tools are never purged during cooling-off, cancellation, legal hold or a lost claim", async () => {
  const raced = burnFixture(); const original=raced.database.accountBurnRequest;
  const database=new Proxy(raced.database,{get(target,key){if(key==="accountBurnRequest")return {...original,updateMany:async()=>({count:0})};return target[key]}});
  for (const f of [burnFixture("cooling_off",new Date(Date.now()+60_000)),burnFixture("cancelled"),burnFixture("scheduled",new Date(Date.now()-1000),"active"),{...raced,database}]) {
    let attempts=0; await executeBurnRequest(f.database,f.request.id,{purgeAIWorkspace:async()=>{},purgePrivateProductivity:async()=>{attempts++}});
    assert.equal(attempts,0); assert.equal(f.deleted(),false); assert.equal(f.steps.has("private_productivity"),false);
  }
});
