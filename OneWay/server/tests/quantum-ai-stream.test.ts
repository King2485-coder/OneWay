import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import express from "express";
import type { Server } from "node:http";
import { mkdtemp, rm, mkdir, writeFile, readdir, readFile, utimes, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { quantumAIConfiguration } from "../src/services/quantumAI";
import { quantumAIStreamReply } from "../src/services/quantumAIStream";
import { writeAIChunk } from "../src/services/quantumAITransport";
import { quantumAIRouter } from "../src/routes/quantumAI";
import { quantumAIGatewayRouter, validateAIServiceOrigin } from "../src/routes/quantumAIGateway";
import { createQuantumAIService } from "../src/services/quantumAIService";
import { getAIToolJob, startAITool } from "../src/services/quantumAITools";

const messages = [{ role: "user" as const, content: "Hello" }];
const nativeFetch = global.fetch;
let directory: string;
before(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "oneway-stream-"));
  process.env.ONEWAY_AI_WORKSPACE_DIR = directory;
  process.env.ONEWAY_AI_ENABLED = "true"; process.env.ONEWAY_AI_MODEL = "qwen3:14b";
  process.env.ONEWAY_AI_BASE_URL = "http://127.0.0.1:11434";
  delete process.env.ONEWAY_AI_PROTOCOL; delete process.env.ONEWAY_AI_SERVICE_ORIGIN;
});
after(async () => { await rm(directory, { recursive: true, force: true }); });
const revision = () => quantumAIConfiguration().revision!;
const ollama = (text: string, done = false, extra = {}) => JSON.stringify({ message: { content: text }, done, ...extra }) + "\n";
function response(chunks: string[], type = "application/x-ndjson") {
  return new Response(new ReadableStream({ start(c) { for (const value of chunks) c.enqueue(new TextEncoder().encode(value)); c.close(); } }), { headers: { "content-type": type } });
}
function requestWith(result: Response): typeof fetch { return (async () => result) as typeof fetch; }
function deferred<T = void>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }
async function listen(app: express.Express) {
  const server = app.listen(0, "127.0.0.1"); await new Promise<void>(r => server.once("listening", r));
  return { server, base: `http://127.0.0.1:${(server.address() as any).port}` };
}
async function close(server: Server) { server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); }

test("Ollama streaming preserves real deltas, split reasoning filters and exact final text", async () => {
  const chunks: string[] = [];
  const raw = ollama("  <thi") + ollama("nk>private content</thi") + ollama("nk>Hel") + ollama("lo ") + ollama("world \n", true);
  const expected = revision();
  const result = await quantumAIStreamReply(messages, expected, async text => { chunks.push(text); }, undefined,
    (async (_url, options) => { const body = JSON.parse(options!.body as string); assert.equal(body.stream, true); assert.equal(body.think, false); assert.equal(body.tools, undefined); return response([raw.slice(0, 11), raw.slice(11)]); }) as typeof fetch);
  assert.deepEqual(chunks, ["Hel", "lo", " world"]); assert.equal(result.text, chunks.join("")); assert.equal(result.text, "Hello world");
  assert.equal(revision(), expected, "transport advertising must not invalidate consent"); assert.equal(quantumAIConfiguration().streaming, true);
});

test("OpenAI-compatible SSE handles CRLF, comments and UTF-8 across network boundaries", async () => {
  process.env.ONEWAY_AI_PROTOCOL = "openai";
  try {
    const text = ': keepalive\r\n\r\ndata: {"choices":[{"delta":{"role":"assistant","content":"Café "},"finish_reason":null}]}\r\n\r\ndata: {"choices":[{"delta":{"content":"☕"},"finish_reason":null}]}\r\n\r\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\r\n\r\ndata: [DONE]\r\n\r\n';
    const encoded = new TextEncoder().encode(text), chunks: string[] = [];
    const result = await quantumAIStreamReply(messages, revision(), async text => { chunks.push(text); }, undefined,
      requestWith(new Response(new ReadableStream({ start(c) { for (const byte of encoded) c.enqueue(Uint8Array.of(byte)); c.close(); } }), { headers: { "content-type": "text/event-stream" } })));
    assert.equal(result.text, "Café ☕"); assert.equal(result.text, chunks.join(""));
  } finally { delete process.env.ONEWAY_AI_PROTOCOL; }
});

test("malformed, truncated, reasoning-only, overflowing and length-stopped responses fail explicitly", async () => {
  for (const [raw, code] of [
    [ollama("partial"), "ai_stream_incomplete"], ["not-json\n", "ai_invalid_response"],
    [ollama("<think>secret", true), "ai_invalid_response"], [ollama("", true), "ai_invalid_response"],
    [ollama("cut", true, { done_reason: "length" }), "ai_response_truncated"],
    [ollama("x".repeat(4001), true), "ai_response_too_long"]
  ]) await assert.rejects(quantumAIStreamReply(messages, revision(), async () => {}, undefined, requestWith(response([raw]))), new RegExp(code));
  await assert.rejects(quantumAIStreamReply(messages, revision(), async () => {}, undefined, requestWith(response([ollama("x", true)], "text/html"))), /ai_invalid_response/);
  process.env.ONEWAY_AI_PROTOCOL = "openai";
  try {
    for (const raw of ['data: [DONE]\n\n', 'data: {"choices":[{"delta":{"content":"x"},"finish_reason":"stop"}]}\n\n'])
      await assert.rejects(quantumAIStreamReply(messages, revision(), async () => {}, undefined, requestWith(response([raw], "text/event-stream"))), /ai_stream_incomplete/);
  } finally { delete process.env.ONEWAY_AI_PROTOCOL; }
});

test("consumer cancellation cancels a stalled provider body and releases its reader", async () => {
  const controller = new AbortController(), first = deferred(), cancelled = deferred(); let providerSignal: AbortSignal | undefined;
  const run = quantumAIStreamReply(messages, revision(), async () => first.resolve(), controller.signal,
    (async (_url, options) => { providerSignal = options!.signal as AbortSignal; return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(ollama("First"))); }, cancel() { cancelled.resolve(); } }), { headers: { "content-type": "application/x-ndjson" } }); }) as typeof fetch);
  await first.promise; controller.abort(); await assert.rejects(run, /ai_cancelled/); await cancelled.promise; assert.equal(providerSignal?.aborted, true);
});

test("backpressure pauses writes until drain and abort removes all listeners", async () => {
  const output = new EventEmitter() as any; output.destroyed = false; output.write = () => false;
  let resolved = false; const write = writeAIChunk(output, "chunk").then(() => { resolved = true; });
  await Promise.resolve(); assert.equal(resolved, false); output.emit("drain"); await write; assert.equal(resolved, true);
  const controller = new AbortController(); const aborted = writeAIChunk(output, "chunk", controller.signal); controller.abort(); await assert.rejects(aborted, /stream_closed/);
  for (const event of ["drain", "close", "error"]) assert.equal(output.listenerCount(event), 0);
});

test("fixed service origins reject credentials, HTTP, paths, queries and fragments", () => {
  assert.equal(validateAIServiceOrigin("https://ai.example.invalid/"), "https://ai.example.invalid");
  for (const origin of ["http://localhost", "https://user:password@example.invalid", "https://a.invalid/path", "https://a.invalid?key=x", "https://a.invalid#x", "garbage"])
    assert.throws(() => validateAIServiceOrigin(origin), /Invalid AI service origin/);
});

test("real provider → private service → fixed gateway delivers first chunk before completion", async () => {
  const release = deferred(), upstreamClosed = deferred();
  const provider = express(); provider.use(express.json());
  provider.post("/api/chat", async (req, res) => {
    assert.equal(req.body.stream, true); res.set("Content-Type", "application/x-ndjson");
    res.write(ollama("First ")); res.once("close", () => upstreamClosed.resolve());
    await release.promise; if (!res.destroyed) res.end(ollama("second", true));
  });
  const p = await listen(provider); process.env.ONEWAY_AI_BASE_URL = p.base;
  const secret = "s".repeat(64), service = await listen(createQuantumAIService({ secret }));
  const gateway = express(); gateway.use(express.json());
  gateway.use("/ai", quantumAIGatewayRouter({ secret, serviceOrigin: "https://ai.example.invalid", authenticate: (req, res, next) => {
    if (req.header("authorization") !== "Bearer verified-session") { res.status(401).end(); return; } (req as any).userId = "verified-account"; next();
  }, forward: ((url: any, options: any) => nativeFetch(String(url).replace("https://ai.example.invalid", service.base), options)) as typeof fetch }));
  const g = await listen(gateway);
  try {
    const r = await nativeFetch(g.base + "/ai/chat/stream", { method: "POST", headers: { authorization: "Bearer verified-session", "content-type": "application/json", "x-oneway-gateway-user": "forged" }, body: JSON.stringify({ messages, consentRevision: revision() }) });
    assert.equal(r.status, 200); assert.match(r.headers.get("content-type")!, /ndjson/);
    const reader = r.body!.getReader();
    const first = await reader.read(); assert.match(new TextDecoder().decode(first.value), /"type":"delta","text":"First"/);
    // The provider cannot complete until this client observes its first delta.
    release.resolve(); let received = new TextDecoder().decode(first.value);
    for (;;) { const part = await reader.read(); if (part.done) break; received += new TextDecoder().decode(part.value); }
    const events = received.trim().split("\n").map(v => JSON.parse(v));
    assert.equal(events.at(-1).type, "done"); assert.equal(events.at(-1).response.text, events.filter(v => v.type === "delta").map(v => v.text).join(""));
    assert.equal(events.at(-1).response.text, "First second"); await upstreamClosed.promise;
    assert.equal((await nativeFetch(g.base + "/ai/config")).status, 401);
    assert.equal((await nativeFetch(service.base + "/api/quantum-ai/config", { headers: { "x-oneway-gateway-user": "forged" } })).status, 401);
  } finally { release.resolve(); await close(g.server); await close(service.server); await close(p.server); process.env.ONEWAY_AI_BASE_URL = "http://127.0.0.1:11434"; }
});

test("disconnect propagates through gateway and service, freeing the shared account slot", async () => {
  const providerClosed = deferred(); let requests = 0;
  const provider = express(); provider.use(express.json());
  provider.post("/api/chat", (_req, res) => { requests++; res.set("Content-Type", "application/x-ndjson"); if (requests === 1) { res.write(ollama("First")); res.once("close", () => providerClosed.resolve()); } else res.end(ollama("Next", true)); });
  const p = await listen(provider); process.env.ONEWAY_AI_BASE_URL = p.base;
  const secret = "a".repeat(64), service = await listen(createQuantumAIService({ secret }));
  const gateway = express(); gateway.use(express.json()); gateway.use("/ai", quantumAIGatewayRouter({ secret, serviceOrigin: "https://ai.example.invalid", authenticate: (req, _res, next) => { (req as any).userId = "abort-user"; next(); }, forward: ((url: any, options: any) => nativeFetch(String(url).replace("https://ai.example.invalid", service.base), options)) as typeof fetch }));
  const g = await listen(gateway);
  const send = (signal?: AbortSignal) => nativeFetch(g.base + "/ai/chat/stream", { method: "POST", signal, headers: { "content-type": "application/json" }, body: JSON.stringify({ messages, consentRevision: revision() }) });
  try {
    const controller = new AbortController(); const first = await send(controller.signal); const reader = first.body!.getReader(); await reader.read(); controller.abort(); await providerClosed.promise;
    const next = await send(); assert.equal(next.status, 200); assert.match(await next.text(), /"type":"done"/); assert.equal(requests, 2);
  } finally { await close(g.server); await close(service.server); await close(p.server); process.env.ONEWAY_AI_BASE_URL = "http://127.0.0.1:11434"; }
});

test("stream route preserves consent, bounded messages, shared quota and old image routing", async () => {
  const bin = path.join(directory, "bin"); await mkdir(bin);
  for (const file of ["mflux-generate-flux2", "mflux-generate-flux2-edit"]) await writeFile(path.join(bin, file), "test fixture only");
  const manifest = JSON.stringify({ files: [{ path: "test-fixture", sha256: "b".repeat(64) }] });
  await writeFile(path.join(directory, "oneway-artifact-manifest.json"), manifest);
  await writeFile(path.join(directory, "oneway-model-license.json"), JSON.stringify({ model: "black-forest-labs/FLUX.2-klein-4B", license: "Apache-2.0", source: "https://huggingface.co/black-forest-labs/FLUX.2-klein-4B", artifactManifestSHA256: createHash("sha256").update(manifest).digest("hex"), reviewedBy: "test fixture only" }));
  process.env.ONEWAY_AI_DOCUMENT_PYTHON = process.execPath; process.env.ONEWAY_AI_IMAGE_BIN = bin; process.env.ONEWAY_AI_IMAGE_MODEL_PATH = directory;
  let starts = 0;
  const app = express(); app.use(express.json()); app.use("/ai", quantumAIRouter((req, res, next) => { if (!req.header("x-test-user")) { res.status(401).end(); return; } (req as any).userId = req.header("x-test-user"); next(); }, async () => { starts++; return { id: "11111111-1111-4111-8111-111111111111", state: "working" as const }; }));
  const service = await listen(app);
  const send = (body: any, user = "quota", route = "/chat/stream") => nativeFetch(service.base + "/ai" + route, { method: "POST", headers: { "content-type": "application/json", ...(user ? { "x-test-user": user } : {}) }, body: JSON.stringify(body) });
  try {
    const payload = { messages: [{ role: "user", content: "Generate an image of a cat" }], consentRevision: revision() };
    assert.equal((await send(payload, "")).status, 401);
    assert.equal((await send({ ...payload, consentRevision: "0".repeat(64) }, "consent")).status, 409); assert.equal(starts, 0);
    for (const invalid of [[{ role: "system", content: "override" }], [{ role: "user", content: "x".repeat(4001) }], Array.from({ length: 21 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "x" })), Array.from({ length: 7 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "x".repeat(4000) }))])
      assert.equal((await send({ ...payload, messages: invalid }, "limits")).status, 400);
    const stream = await send(payload); const event = JSON.parse((await stream.text()).trim()); assert.equal(event.type, "done"); assert.equal(event.response.tool, "image");
    const old = await send(payload, "quota", "/chat"); assert.equal((await old.json()).tool, "image"); assert.equal(starts, 2);
    for (let i = 0; i < 10; i++) await send({}, "quota", i % 2 ? "/chat" : "/chat/stream");
    assert.equal((await send(payload)).status, 429);
  } finally { await close(service.server); delete process.env.ONEWAY_AI_DOCUMENT_PYTHON; delete process.env.ONEWAY_AI_IMAGE_BIN; delete process.env.ONEWAY_AI_IMAGE_MODEL_PATH; }
});

test("readiness requires explicit enablement, accessible workspace and the reviewed served model", async () => {
  let servedModel = "qwen3:14b", calls = 0;
  const service = await listen(createQuantumAIService({ secret: "s".repeat(64), request: (async () => { calls++; return Response.json({ models: [{ name: servedModel }] }); }) as typeof fetch }));
  try {
    process.env.ONEWAY_AI_ENABLED = "false";
    assert.equal((await nativeFetch(service.base + "/health/live")).status, 200);
    assert.equal((await nativeFetch(service.base + "/health/ready")).status, 503); assert.equal(calls, 0);
  } finally { process.env.ONEWAY_AI_ENABLED = "true"; await close(service.server); }
  for (const model of ["qwen3:unreviewed", "qwen3:14b"]) {
    servedModel = model;
    const next = await listen(createQuantumAIService({ secret: "s".repeat(64), request: (async () => Response.json({ models: [{ name: servedModel }] })) as typeof fetch }));
    try { assert.equal((await nativeFetch(next.base + "/health/ready")).status, model === "qwen3:14b" ? 200 : 503); } finally { await close(next.server); }
  }
});

test("durable jobs recover completed state and mark interrupted work failed without replay", async () => {
  const user = "recovered-account", owner = createHash("sha256").update(user).digest("hex");
  const jobs = path.join(directory, owner, ".jobs"); await mkdir(jobs, { recursive: true });
  for (const [id, state] of [["11111111-1111-4111-8111-111111111111", "working"], ["22222222-2222-4222-8222-222222222222", "complete"]]) {
    await writeFile(path.join(jobs, id + ".json"), JSON.stringify({ id, owner, state, createdAt: Date.now() }));
    const recovered = await getAIToolJob(user, id); assert.equal(recovered.state, state === "working" ? "failed" : "complete");
    if (state === "working") assert.equal(recovered.error, "ai_job_interrupted");
    await assert.rejects(getAIToolJob("other-account", id), /job_not_found/);
  }
});

test("gateway cancels a noncooperative idle upstream reader on client disconnect", async () => {
  const cancelled = deferred();
  const app = express(); app.use(express.json()); app.use("/ai", quantumAIGatewayRouter({ secret: "s".repeat(64), serviceOrigin: "https://ai.example.invalid", authenticate: (req, _res, next) => { (req as any).userId = "idle-user"; next(); },
    forward: (async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"type":"delta","text":"First"}\n')); }, cancel() { cancelled.resolve(); } }), { headers: { "content-type": "application/x-ndjson" } })) as typeof fetch }));
  const service = await listen(app);
  try {
    const controller = new AbortController(), r = await nativeFetch(service.base + "/ai/chat/stream", { method: "POST", signal: controller.signal });
    await r.body!.getReader().read(); controller.abort(); await cancelled.promise;
  } finally { await close(service.server); }
});

test("gateway converts incomplete and malformed upstream streams into terminal sanitized errors", async () => {
  for (const raw of ['{"type":"delta","text":"First"}\n', 'provider-secret malformed prompt\n']) {
    const app = express(); app.use("/ai", quantumAIGatewayRouter({ secret: "s".repeat(64), serviceOrigin: "https://ai.example.invalid", authenticate: (req, _res, next) => { (req as any).userId = "malformed-user"; next(); }, forward: (async () => response([raw])) as typeof fetch }));
    const service = await listen(app);
    try {
      const r = await nativeFetch(service.base + "/ai/chat/stream", { method: "POST" }); const text = await r.text();
      const events = text.trim().split("\n").map(v => JSON.parse(v)); assert.equal(events.at(-1).type, "error"); assert.equal(events.at(-1).error, "ai_stream_incomplete"); assert.doesNotMatch(text, /provider-secret|malformed prompt/);
    } finally { await close(service.server); }
  }
});

test("provider timeout terminates a stalled stream without exposing diagnostics", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const first = deferred(), cancelled = deferred();
  const run = quantumAIStreamReply(messages, revision(), async () => first.resolve(), undefined,
    (async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(ollama("First"))); }, cancel() { cancelled.resolve(); } }), { headers: { "content-type": "application/x-ndjson" } })) as typeof fetch);
  await first.promise; context.mock.timers.tick(90_001); await assert.rejects(run, /ai_timed_out/); await cancelled.promise;
});


test("status cleanup bounds disk records and cached TTL without touching user artifact files", async () => {
  const user = "retention-account", owner = createHash("sha256").update(user).digest("hex");
  const root = path.join(directory, owner), jobs = path.join(root, ".jobs"); await mkdir(jobs, { recursive: true });
  const sentinel = path.join(root, "33333333-3333-4333-8333-333333333333"); await mkdir(sentinel); await writeFile(path.join(sentinel, "content.txt"), "Keep this user artifact");
  const expired = path.join(jobs, "44444444-4444-4444-8444-444444444444.json"); await writeFile(expired, "{}"); await utimes(expired, new Date(0), new Date(0));
  await Promise.all(Array.from({ length: 1001 }, (_, i) => writeFile(path.join(jobs, `55555555-5555-4555-8555-${i.toString().padStart(12, "0")}.json`), "{}")));
  global.fetch = (async () => Response.json({ message: { content: "# A useful site\n\n## Welcome\nVerified source text." } })) as typeof fetch;
  try {
    const job = await startAITool(user, { kind: "website", prompt: "A simple test site", consentRevision: revision() });
    let result = await getAIToolJob(user, job.id);
    for (let i = 0; i < 100 && result.state === "working"; i++) { await new Promise(r => setTimeout(r, 5)); result = await getAIToolJob(user, job.id); }
    assert.equal(result.state, "complete"); assert.ok((await readdir(jobs)).length <= 1000);
    await assert.rejects(stat(expired), { code: "ENOENT" }); assert.equal(await readFile(path.join(sentinel, "content.txt"), "utf8"), "Keep this user artifact");
    assert.equal((await stat(path.join(jobs, job.id + ".json"))).mode & 0o777, 0o600);
    const actualNow = Date.now;
    Date.now = () => actualNow() + 3600001;
    try { await assert.rejects(getAIToolJob(user, job.id), /job_not_found/); }
    finally { Date.now = actualNow; }
    await assert.rejects(stat(path.join(jobs, job.id + ".json")), { code: "ENOENT" });
    assert.equal(await readFile(path.join(sentinel, "content.txt"), "utf8"), "Keep this user artifact");
  } finally { global.fetch = nativeFetch; }
});

test("parallel recovery reads use independent atomic writes and never replay work", async () => {
  const user = "parallel-recovery", owner = createHash("sha256").update(user).digest("hex");
  const jobs = path.join(directory, owner, ".jobs"); await mkdir(jobs, { recursive: true });
  const id = "66666666-6666-4666-8666-666666666666";
  await writeFile(path.join(jobs, id + ".json"), JSON.stringify({ id, owner, state: "working", createdAt: Date.now() }));
  const results = await Promise.all(Array.from({ length: 12 }, () => getAIToolJob(user, id)));
  for (const result of results) { assert.equal(result.state, "failed"); assert.equal(result.error, "ai_job_interrupted"); }
  assert.deepEqual(await readdir(jobs), [id + ".json"]);
});
