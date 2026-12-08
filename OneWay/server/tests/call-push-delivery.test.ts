import test from "node:test";
import assert from "node:assert/strict";
import { createServer, connect, type ClientHttp2Session } from "node:http2";
import { EventEmitter, once } from "node:events";
import { generateKeyPairSync } from "node:crypto";
import { APNsHTTP2Provider, type APNsNotification, type APNsSendResult } from "../src/services/APNsHTTP2Provider";
import { VoIPPushService } from "../src/services/VoIPPushService";

const call = (userId = "fixture") => ({ userId, callId: "synthetic-call", callerId: "synthetic-caller", hasVideo: true });
const success = (device: string): APNsSendResult => ({ sent: [{ device }], failed: [] });
const failure = (reason: string): APNsSendResult => ({ sent: [], failed: [{ device: "synthetic-token", response: { reason } }] });
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
async function until(check: () => boolean) { for (let i=0; i<100 && !check(); i++) await tick(); assert.ok(check()); }
class FakeProvider {
  notes: APNsNotification[] = [];
  action: (note: APNsNotification, token: string) => Promise<APNsSendResult> = async (_, token) => success(token);
  async send(note: APNsNotification, token: string | string[]) { this.notes.push(note); return this.action(note, String(token)); }
  shutdown() {}
}
function fixture(environment: "sandbox" | "production" = "production") {
  const sandbox = new FakeProvider(), production = new FakeProvider(), removed: string[] = [];
  const tokens = { get: async (userId: string) => ({ userId, environment, voipToken: "synthetic-token", updatedAt: Date.now() }),
    remove: async (token: string) => { removed.push(token); } };
  const service = new VoIPPushService(tokens, { bundleId: "com.example.fixture", providers: new Map([["sandbox", sandbox], ["production", production]]) });
  return { service, sandbox, production, tokens, removed };
}
test("call tokens choose their own environment, preserve silent CallKit payload and enqueue expiry", async () => {
  for (const environment of ["production", "sandbox"] as const) {
    const f = fixture(environment);
    try {
      const now = Math.floor(Date.now()/1000); await f.service.send(call());
      const provider = f[environment]; await until(() => provider.notes.length === 1);
      const note = provider.notes[0]; assert.equal(note.topic, "com.example.fixture.voip"); assert.equal(note.pushType, "voip");
      assert.equal(note.priority, 10); assert.ok(note.expiry >= now + 29 && note.expiry <= now + 31);
      assert.equal((note.payload.aps as any).sound, undefined); assert.equal(note.payload.eventType, "incoming_oneway_call");
      assert.equal(f[environment === "production" ? "sandbox" : "production"].notes.length, 0);
    } finally { f.service.shutdown(); }
  }
});
test("a blocked community alert and first ring cannot hold the next ring behind them", async () => {
  const f = fixture(); let release!: () => void; const held = new Promise<void>((resolve) => { release = resolve; });
  f.production.action = async (note, token) => { if (note.pushType === "alert" || f.production.notes.length === 2) await held; return success(token); };
  try {
    await f.service.sendCommunityMessage({ userId: "fixture", communityId: "group", communityName: "Synthetic", messageId: "message", senderHandle: "fixture", senderDisplayName: "Fixture", body: "test" });
    await until(() => f.production.notes.length === 1);
    await f.service.send(call("first")); await until(() => f.production.notes.length === 2);
    await f.service.send(call("second")); await until(() => f.production.notes.length === 3);
    assert.equal(f.production.notes[2].pushType, "voip");
  } finally { release(); f.service.shutdown(); }
});
test("call delivery concurrency is bounded and shutdown drops queued work", async () => {
  const f = fixture(); let release!: () => void; const held = new Promise<void>((resolve) => { release = resolve; });
  f.production.action = async (_, token) => { await held; return success(token); };
  for (let i=0;i<9;i++) await f.service.send(call(String(i)));
  await until(() => f.production.notes.length === 4); await tick(); assert.equal(f.production.notes.length, 4);
  f.service.shutdown(); release(); await tick(); assert.equal(f.production.notes.length, 4);
});
test("provider configuration errors preserve valid tokens while explicit invalid tokens are removed", async () => {
  for (const reason of ["BadTopic", "BadCertificateEnvironment", "BadDeviceToken", "Unregistered"]) {
    const f = fixture(); f.production.action = async () => failure(reason);
    try {
      await f.service.send(call()); await until(() => f.production.notes.length === 1); await tick();
      assert.equal(f.removed.length, ["BadDeviceToken", "Unregistered"].includes(reason) ? 1 : 0);
    } finally { f.service.shutdown(); }
  }
});
test("missing credential environment neither reroutes nor removes the token", async () => {
  const f = fixture(), removed = f.removed;
  const service = new VoIPPushService(f.tokens, { bundleId: "com.example.fixture", providers: new Map([["sandbox", f.sandbox]]) });
  await service.send(call()); await tick(); await tick();
  assert.equal(f.sandbox.notes.length, 0); assert.equal(removed.length, 0); service.shutdown(); f.service.shutdown();
});
test("a rejected community topic cannot delete the incoming-call token", async () => {
  const f = fixture(); f.production.action = async () => failure("BadDeviceToken");
  try {
    await f.service.sendCommunityMessage({ userId: "fixture", communityId: "group", communityName: "Synthetic", messageId: "message", senderHandle: "fixture", senderDisplayName: "Fixture", body: "test" });
    await until(() => f.production.notes.length === 1); await tick(); assert.equal(f.removed.length, 0);
  } finally { f.service.shutdown(); }
});
test("shutdown cancels scheduled soft-failure retries", async () => {
  const f = fixture(); f.production.action = async () => failure("NetworkError");
  await f.service.send(call()); await until(() => f.production.notes.length === 1); await tick(); f.service.shutdown();
  await new Promise((resolve) => setTimeout(resolve, 1100)); assert.equal(f.production.notes.length, 1);
});

const privateKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const note: APNsNotification = { topic: "com.example.fixture.voip", pushType: "voip", priority: 10, expiry: Math.floor(Date.now()/1000)+30, payload: { aps: { "content-available": 1 } } };
test("HTTP/2 reuses a warm connection and a stalled stream cannot block a healthy ring", async () => {
  const server = createServer(); const sessions = new Set<any>(); let opens = 0;
  server.on("session", (s) => { sessions.add(s); s.on("close", () => sessions.delete(s)); });
  server.on("stream", (stream, headers) => {
    stream.on("error", () => {});
    if (String(headers[":path"]).endsWith("stall")) return;
    stream.respond({ ":status": 200 }); stream.end();
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address() as any;
  const provider = new APNsHTTP2Provider({ production: true, token: { key: privateKey, keyId: "fixture", teamId: "fixture" } }, {
    open: ((authority: string) => { assert.equal(authority, "https://api.push.apple.com"); opens++; return connect(`http://127.0.0.1:${address.port}`); }) as typeof connect,
    connectionTimeoutMs: 1000, requestTimeoutMs: 40,
  });
  try {
    const [stalled, healthy] = await Promise.all([provider.send(note, "stall"), provider.send(note, "healthy")]);
    assert.equal(healthy.sent.length, 1); assert.equal(stalled.failed[0].response?.reason, "NetworkTimeout");
    assert.equal((await provider.send(note, "next-ring")).sent.length, 1); assert.equal(opens, 1);
  } finally { provider.shutdown(); for (const s of sessions) s.destroy(); server.close(); await once(server, "close"); }
});
test("HTTP/2 connection establishment has a deadline and destroys the failed session", async () => {
  let destroyed = false;
  const session = new EventEmitter() as any;
  session.setTimeout = () => {}; session.destroy = () => { destroyed = true; session.emit("close"); };
  const provider = new APNsHTTP2Provider({ token: { key: privateKey, keyId: "fixture", teamId: "fixture" } }, {
    open: (() => session as ClientHttp2Session) as typeof connect, connectionTimeoutMs: 10,
  });
  // Keep a test-owned timer alive because production deadlines are unref'ed.
  const keepAlive = setTimeout(() => {}, 1000);
  try { await assert.rejects(provider.send(note, "fixture"), /apns_connection_timeout/); assert.equal(destroyed, true); }
  finally { clearTimeout(keepAlive); provider.shutdown(); }
});
