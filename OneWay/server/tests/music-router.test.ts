import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import express from "express";
import jwt from "jsonwebtoken";
import type { ObjectStorage } from "../src/lib/storage/ObjectStorage";
import { MusicAssets, MUSIC_CHUNK_BYTES, inspectPCM } from "../src/services/music/MusicAssets";
import { MusicWorkspace, type MusicRelease, type MusicTrack, type VerifiedMusicEntitlement } from "../src/services/music/MusicWorkspace";
import { musicRouter } from "../src/routes/music";
import { decryptJson } from "../src/services/privacy/EncryptionService";
import { MUSIC_PRIVATE_TEST_MAX_MS, MUSIC_PRIVATE_TEST_MONEY_FLAGS } from "../src/services/music/MusicPrivateTestAccess";

const directory = mkdtempSync(join(tmpdir(), "oneway-music-router-"));
const owner = randomUUID(), reviewer = randomUUID(), buyer = randomUUID(), outsider = randomUUID(), notAdmitted = randomUUID(), secret = randomBytes(48).toString("hex");
process.env.DATABASE_URL = "file:" + join(directory, "router.db");
process.env.JWT_SECRET = secret; process.env.JWT_AUTH_REQUIRED = "true";
process.env.FIELD_ENCRYPTION_ENABLED = "true"; process.env.FIELD_ENCRYPTION_MASTER_KEY_BASE64 = randomBytes(32).toString("base64"); process.env.FIELD_HASH_KEY_BASE64 = randomBytes(32).toString("base64");
const now = Date.UTC(2026, 11, 12, 12);
class MemoryStorage implements ObjectStorage {
  readonly files = new Map<string, Buffer>();
  holdNext?: { entered(): void; released: Promise<void>; fail?: boolean };
  async put(key: string, body: Buffer | Readable) { assert.ok(Buffer.isBuffer(body)); this.files.set(key, Buffer.from(body as Buffer)); return { key, bytes: (body as Buffer).length }; }
  async read(key: string) { const hold = this.holdNext; this.holdNext = undefined; if (hold) { hold.entered(); await hold.released; if (hold.fail) throw new Error("synthetic storage unavailable"); } const bytes = this.files.get(key); return bytes ? { stream: Readable.from([bytes]), bytes: bytes.length, contentType: "application/octet-stream" } : null; }
  async delete(key: string) { this.files.delete(key); }
  async presignedUploadUrl(): Promise<string> { throw new Error("presigned access prohibited"); }
  async presignedDownloadUrl(): Promise<string> { throw new Error("presigned access prohibited"); }
}
function wav(seconds = 4): Buffer {
  const data = Buffer.alloc(seconds * 16000); for (let frame = 0; frame < data.length / 2; frame++) data.writeInt16LE(frame % 24000, frame * 2);
  const out = Buffer.alloc(44 + data.length); out.write("RIFF"); out.writeUInt32LE(out.length - 8, 4); out.write("WAVEfmt ", 8); out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22); out.writeUInt32LE(8000, 24); out.writeUInt32LE(16000, 28); out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34); out.write("data", 36); out.writeUInt32LE(data.length, 40); data.copy(out, 44); return out;
}
const source = wav(), png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7XcAAAAASUVORK5CYII=", "base64");
const store = new MemoryStorage();
let db: typeof import("../src/lib/db")["prisma"], assets: MusicAssets, workspace: MusicWorkspace, server: ReturnType<express.Express["listen"]>, base: string;
let entitlements: VerifiedMusicEntitlement[] = [], clock = now;
const token = (id: string) => jwt.sign({ sub: id }, secret, { algorithm: "HS256", expiresIn: 600 });
async function request(user: string | undefined, path: string, method = "GET", body?: unknown, extraHeaders: Record<string, string> = {}) {
  const raw = Buffer.isBuffer(body);
  return fetch(base + path, { method, headers: { ...(user ? { authorization: "Bearer " + token(user) } : {}), ...(body !== undefined ? { "content-type": raw ? "application/octet-stream" : "application/json" } : {}), ...extraHeaders }, body: body === undefined ? undefined : raw ? body as Buffer : JSON.stringify(body) });
}
async function json(user: string | undefined, path: string, method = "GET", body?: unknown) { const response = await request(user, path, method, body); return { status: response.status, data: await response.json() as any }; }
async function upload(bytes: Buffer, kind: "audio" | "evidence" | "artwork", mime: string, name: string) {
  const id = randomUUID(), created = await json(owner, "/assets", "POST", { id, kind, mime, name, byteCount: bytes.length }); assert.equal(created.status, 201, JSON.stringify(created.data));
  for (let offset = 0; offset < bytes.length; offset += MUSIC_CHUNK_BYTES) { const response = await request(owner, `/assets/${id}/chunk`, "PUT", bytes.subarray(offset, offset + MUSIC_CHUNK_BYTES), { "x-oneway-upload-offset": String(offset) }); assert.equal(response.status, 200, await response.text()); }
  const completed = await json(owner, `/assets/${id}/complete`, "POST", {}); assert.equal(completed.status, 200, JSON.stringify(completed.data)); return id;
}
let release: MusicRelease, track: MusicTrack, artworkId: string, evidenceId: string, audioId: string, privateEvidenceId: string;
before(async () => {
  db = (await import("../src/lib/db")).prisma;
  await db.$executeRawUnsafe(`CREATE TABLE "User" ("id" TEXT PRIMARY KEY,"accountStatus" TEXT NOT NULL DEFAULT 'active',"loginDisabledAt" DATETIME,"publicProfileHiddenAt" DATETIME,"passwordChangedAt" DATETIME)`);
  for (const id of [owner, reviewer, buyer, outsider, notAdmitted]) await db.$executeRawUnsafe(`INSERT INTO "User" ("id") VALUES (?)`, id);
  assets = new MusicAssets(db, store, { enabled: true, privateStorageConfigured: true });
  workspace = new MusicWorkspace(db, assets, { enabled: true, pilotUserIds: new Set([owner, reviewer, buyer, outsider]), reviewerIds: new Set([reviewer]), clock: () => clock, entitlementReader: async () => entitlements });
  const app = express(); app.use(express.json({ limit: "2mb" }));
  app.use("/api/music", musicRouter({ db, assets, workspace, cleanupIntervalMs: 60_000 }));
  app.use("/api/closed", musicRouter({ db, storage: store, enabled: false, privateStorageConfigured: false }));
  server = app.listen(0, "127.0.0.1"); await new Promise<void>((resolve) => server.once("listening", resolve)); base = "http://127.0.0.1:" + (server.address() as any).port + "/api/music";
});
after(async () => { if (server) { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); } await new Promise((resolve) => setTimeout(resolve, 30)); await db?.$disconnect(); rmSync(directory, { recursive: true, force: true }); });

test("all music routes require authenticated active and admitted users; closed configuration reports disabled", async () => {
  assert.equal((await request(undefined, "/workspace")).status, 401);
  assert.equal((await json(notAdmitted, "/catalog")).status, 403);
  const current = await json(owner, "/workspace"); assert.equal(current.status, 200); assert.equal(current.data.enabled, true); assert.equal(current.data.reviewer, false);
  assert.deepEqual(current.data.financialControls, { checkout: false, payouts: false, realTransfers: false });
  const closed = await fetch(base.replace("/api/music", "/api/closed") + "/workspace", { headers: { authorization: "Bearer " + token(owner) } });
  assert.equal(closed.status, 200); assert.equal((await closed.json() as any).enabled, false);
  assert.equal((await request(owner, "/purchases", "POST", { releaseId: randomUUID() })).status, 404);
  assert.equal((await request(owner, "/reviewers", "POST", { userId: owner })).status, 404);
});

test("HTTP upload is chunk bounded, owner scoped, signature inspected and private by default", async () => {
  artworkId = await upload(png, "artwork", "image/png", "private-cover.png"); evidenceId = await upload(Buffer.from("Recording and composition permission record."), "evidence", "text/plain", "private-grant.txt"); privateEvidenceId = await upload(Buffer.from("Unsubmitted private agreement."), "evidence", "text/plain", "not-submitted.txt"); audioId = await upload(source, "audio", "audio/wav", "full-original.wav");
  const own = await json(owner, `/assets/${audioId}`); assert.equal(own.status, 200); assert.equal(own.data.duration, 4); assert.equal(own.data.ownerId, undefined);
  assert.equal((await request(buyer, `/assets/${audioId}/content`)).status, 404);
  assert.equal((await request(reviewer, `/assets/${evidenceId}/content`)).status, 404);
  assert.equal((await request(reviewer, `/assets/${privateEvidenceId}`)).status, 404);
  const original = await request(owner, `/assets/${audioId}/content`); assert.equal(original.status, 200); assert.deepEqual(Buffer.from(await original.arrayBuffer()), source); assert.match(original.headers.get("cache-control")!, /no-store/); assert.equal(original.headers.get("x-content-type-options"), "nosniff");
  const id = randomUUID(); await json(owner, "/assets", "POST", { id, kind: "audio", name: "large.wav", mime: "audio/wav", byteCount: 2 * MUSIC_CHUNK_BYTES });
  assert.equal((await request(owner, `/assets/${id}/chunk`, "PUT", Buffer.alloc(MUSIC_CHUNK_BYTES + 1), { "x-oneway-upload-offset": "0" })).status, 413);
  assert.equal((await request(owner, `/assets/${id}/chunk`, "PUT", Buffer.from("x"), { "x-oneway-upload-offset": "-1" })).status, 400);
  assert.equal((await request(outsider, `/assets/${id}/chunk`, "PUT", Buffer.alloc(MUSIC_CHUNK_BYTES), { "x-oneway-upload-offset": "0" })).status, 404);
});

test("artist drafts cannot self approve, skip review, leak assets or accept stale revisions", async () => {
  assert.equal((await json(owner, "/artist", "PUT", { revision: 0, name: "Original Artist", bio: "Original recordings.", genre: "Soul" })).status, 200);
  const created = await json(owner, "/releases", "POST", { id: randomUUID() }); assert.equal(created.status, 201); release = created.data;
  track = { id: randomUUID(), title: "Original Track", audioAssetId: audioId, recordingOwner: "Private Recording Licensor", compositionOwner: "Private Composition Licensor", recordingEvidenceId: evidenceId, compositionEvidenceId: evidenceId, recordingAuthority: true, compositionAuthority: true, grants: { host: true, preview: true, download: true, playback: true }, previewStart: 1, previewDuration: 0.5, startsOn: "2026-12-12", endsOn: "2026-12-13", territory: "US", thirdParty: false };
  const edit = { revision: release.revision, title: "Original Release", kind: "single", priceMinor: 800, artworkAssetId: artworkId, tracks: [track] };
  const saved = await json(owner, `/releases/${release.id}`, "PUT", edit); assert.equal(saved.status, 200, JSON.stringify(saved.data)); release = saved.data;
  assert.equal((await json(owner, `/releases/${release.id}`, "PUT", edit)).status, 409);
  assert.equal((await json(owner, `/releases/${release.id}/publish`, "POST", { revision: release.revision })).status, 409);
  assert.equal((await json(owner, `/reviews/${release.id}/decision`, "POST", { revision: release.revision, decision: "approve", note: "self" })).status, 403);
  assert.equal((await json(outsider, `/releases/${release.id}`, "PUT", { ...edit, revision: release.revision })).status, 404);
  assert.equal((await json(owner, `/releases/${release.id}`, "PUT", { ...edit, revision: release.revision, ownerId: outsider })).status, 400);
  const submitted = await json(owner, `/releases/${release.id}/submit`, "POST", { revision: release.revision }); assert.equal(submitted.status, 200); release = submitted.data;
  const queue = await json(reviewer, "/reviews"); assert.equal(queue.status, 200); assert.equal(queue.data.releases[0].id, release.id);
  assert.equal((await request(reviewer, `/assets/${evidenceId}/content`)).status, 200);
  assert.equal((await request(reviewer, `/assets/${privateEvidenceId}/content`)).status, 404);
  assert.equal((await request(buyer, `/catalog/${release.id}/tracks/${track.id}/preview`)).status, 404);
  const approved = await json(reviewer, `/reviews/${release.id}/decision`, "POST", { revision: release.revision, decision: "approve", note: "Checked recording and composition evidence, requested uses, dates and U.S. territory." }); assert.equal(approved.status, 200); release = approved.data;
  assert.equal(release.status, "approved"); assert.equal((await json(buyer, "/catalog")).data.releases.length, 0);
  assert.equal((await request(reviewer, `/assets/${evidenceId}/content`)).status, 404);
  const published = await json(owner, `/releases/${release.id}/publish`, "POST", { revision: release.revision }); assert.equal(published.status, 200); release = published.data;
});

test("catalog omits private licensors and evidence; preview sends only bounded WAV frames", async () => {
  const catalog = await json(buyer, "/catalog"); assert.equal(catalog.status, 200); assert.equal(catalog.data.releases.length, 1);
  const text = JSON.stringify(catalog.data); assert.equal(text.includes(evidenceId), false); assert.equal(text.includes("Private Recording Licensor"), false); assert.equal(text.includes("Checked recording"), false); assert.equal(text.includes(audioId), false);
  const response = await request(buyer, `/catalog/${release.id}/tracks/${track.id}/preview`); assert.equal(response.status, 200);
  const preview = Buffer.from(await response.arrayBuffer()); assert.equal(inspectPCM(preview).duration, 0.5); assert.equal(preview.length, 8044); assert.deepEqual(preview.subarray(44), source.subarray(16044, 24044));
  assert.ok(preview.length < source.length); assert.equal(response.headers.get("content-type"), "audio/wav");
  assert.equal((await request(buyer, `/catalog/${release.id}/artwork`)).status, 200);
  assert.equal((await request(buyer, `/assets/${audioId}/content`)).status, 404);
});

test("library audio and artwork require current verified matching entitlements, never client receipt claims", async () => {
  const audioPath = `/library/${release.id}/tracks/${track.id}/audio`;
  assert.deepEqual((await json(buyer, "/library")).data.items, []);
  assert.equal((await request(buyer, audioPath)).status, 404); assert.equal((await request(buyer, `/library/${release.id}/artwork`)).status, 404);
  assert.equal((await request(buyer, audioPath + "?receipt=paid")).status, 400);
  const verified: VerifiedMusicEntitlement = { userId: buyer, releaseId: release.id, releaseRevision: release.revision, verified: true, revokedAt: null, receipt: { id: randomUUID(), createdAt: new Date(now).toISOString(), currency: "USD", totalMinor: 800 } };
  entitlements = [verified];
  const library = await json(buyer, "/library"); assert.equal(library.data.items.length, 1); assert.equal(library.data.items[0].playbackAllowed, true);
  const playback = await request(buyer, audioPath + "?download=false"); assert.equal(playback.status, 200); assert.match(playback.headers.get("content-disposition")!, /^inline;/); assert.equal(playback.headers.get("content-type"), "audio/wav"); assert.deepEqual(Buffer.from(await playback.arrayBuffer()), source);
  const content = await request(buyer, audioPath + "?download=true"); assert.equal(content.status, 200); assert.match(content.headers.get("content-disposition")!, /^attachment;/); assert.deepEqual(Buffer.from(await content.arrayBuffer()), source);
  assert.deepEqual((await json(buyer, "/workspace")).data.financialControls, { checkout: false, payouts: false, realTransfers: false });
  assert.equal((await request(buyer, `/library/${release.id}/artwork`)).status, 200);
  assert.equal((await request(outsider, audioPath)).status, 404);
  entitlements = [{ ...verified, revokedAt: new Date(now).toISOString() }]; assert.equal((await request(buyer, audioPath)).status, 404);
  entitlements = [{ ...verified, releaseRevision: release.revision - 1 }]; assert.equal((await request(buyer, audioPath)).status, 404);
  entitlements = [verified]; clock = Date.UTC(2026, 11, 14);
  assert.equal((await request(buyer, audioPath)).status, 404); assert.equal((await request(buyer, `/catalog/${release.id}/tracks/${track.id}/preview`)).status, 404);
  clock = now; entitlements = [];
});

async function withPrivateListeningTest(work: (policy: any) => Promise<void>) {
  const keys = ["ONEWAY_MUSIC_PRIVATE_TEST_ACCESS_ENABLED", "ONEWAY_MUSIC_PRIVATE_TEST_ACCESS_JSON", ...MUSIC_PRIVATE_TEST_MONEY_FLAGS];
  const previous = new Map(keys.map(key => [key, process.env[key]])), oldClock = clock;
  const [row] = await db.$queryRawUnsafe<{ sealedState: string }[]>('SELECT "sealedState" FROM "MusicReleaseV1" WHERE "id"=?', release.id);
  const state = decryptJson<any>(row.sealedState, { domain: "OneWay.Music.Release.1", id: release.id, owner, field: "state" });
  const policy = { version: 1, id: randomUUID(), userIds: [owner, buyer], releaseId: release.id, releaseRevision: release.revision,
    contentRevision: state.contentRevision, issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + MUSIC_PRIVATE_TEST_MAX_MS).toISOString() };
  clock = now; entitlements = [];
  process.env.ONEWAY_MUSIC_PRIVATE_TEST_ACCESS_ENABLED = "true";
  process.env.ONEWAY_MUSIC_PRIVATE_TEST_ACCESS_JSON = JSON.stringify(policy);
  for (const key of MUSIC_PRIVATE_TEST_MONEY_FLAGS) process.env[key] = "false";
  try { await work(policy); }
  finally {
    clock = oldClock; entitlements = [];
    for (const [key, value] of previous) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
}

test("private My Music delivers full inline and downloadable WAV only to its two accounts without a purchase or receipt", async () => {
  await withPrivateListeningTest(async policy => {
    const count = async () => (await db.$queryRawUnsafe<any[]>('SELECT * FROM "MusicPurchaseEntitlementV1"')).length;
    const before = await count();
    for (const member of [owner, buyer]) {
      const library = await json(member, "/library"); assert.equal(library.status, 200); assert.equal(library.data.items.length, 1);
      const item = library.data.items[0]; assert.equal(item.receipt, null); assert.deepEqual(item.privateTestAccess, { expiresAt: policy.expiresAt });
      assert.equal(JSON.stringify(item).includes(policy.id), false);
      for (const download of [false, true]) {
        const response = await request(member, `/library/${release.id}/tracks/${track.id}/audio?download=${download}`);
        assert.equal(response.status, 200); assert.match(response.headers.get("content-disposition")!, download ? /^attachment;/ : /^inline;/);
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), source);
      }
      const cover = await request(member, `/library/${release.id}/artwork`); assert.equal(cover.status, 200); await cover.arrayBuffer();
      assert.deepEqual((await json(member, "/workspace")).data.financialControls, { checkout: false, payouts: false, realTransfers: false });
    }
    assert.deepEqual((await json(outsider, "/library")).data.items, []);
    assert.equal((await request(outsider, `/library/${release.id}/tracks/${track.id}/audio`, "GET", undefined, { "X-OneWay-Private-Test-Access": JSON.stringify(policy) })).status, 404);
    assert.equal((await request(owner, "/private-test-access", "POST", policy)).status, 404);
    assert.equal((await request(owner, "/purchases", "POST", { releaseId: release.id, privateTestAccess: policy })).status, 404);
    assert.equal(await count(), before);
  });
});

test("private access expires during storage I/O without delivering original audio bytes", async () => {
  await withPrivateListeningTest(async () => {
    let enter!: () => void, releaseGate!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; }), released = new Promise<void>(resolve => { releaseGate = resolve; });
    store.holdNext = { entered: enter, released };
    const pending = request(buyer, `/library/${release.id}/tracks/${track.id}/audio?download=false`);
    await entered; clock = now + MUSIC_PRIVATE_TEST_MAX_MS; releaseGate();
    const response = await pending; assert.equal(response.status, 404);
    const body = Buffer.from(await response.arrayBuffer()); assert.equal(body.equals(source), false); assert.match(body.toString(), /music_entitlement_required/);
    assert.deepEqual((await json(buyer, "/library")).data.items, []);
  });
});

test("operator revocation and same-asset grant replacement are rechecked after storage I/O", async () => {
  await withPrivateListeningTest(async policy => {
    for (const replacement of [null, { ...policy, id: randomUUID() }]) {
      process.env.ONEWAY_MUSIC_PRIVATE_TEST_ACCESS_JSON = JSON.stringify(policy);
      let enter!: () => void, releaseGate!: () => void;
      const entered = new Promise<void>(resolve => { enter = resolve; }), released = new Promise<void>(resolve => { releaseGate = resolve; });
      store.holdNext = { entered: enter, released };
      const pending = request(buyer, `/library/${release.id}/tracks/${track.id}/audio?download=true`);
      await entered;
      if (replacement === null) delete process.env.ONEWAY_MUSIC_PRIVATE_TEST_ACCESS_JSON;
      else process.env.ONEWAY_MUSIC_PRIVATE_TEST_ACCESS_JSON = JSON.stringify(replacement);
      releaseGate();
      const response = await pending; assert.equal(response.status, replacement === null ? 404 : 409);
      const body = Buffer.from(await response.arrayBuffer()); assert.equal(body.equals(source), false); assert.ok(body.length < source.length);
    }
  });
});

test("editing a published release immediately removes catalog playback and invalidates approval", async () => {
  const edit = { revision: release.revision, title: release.title + " edited", kind: release.kind, priceMinor: release.priceMinor, artworkAssetId: release.artworkAssetId, tracks: release.tracks };
  const response = await json(owner, `/releases/${release.id}`, "PUT", edit); assert.equal(response.status, 200); release = response.data; assert.equal(release.status, "draft");
  assert.equal((await json(buyer, "/catalog")).data.releases.length, 0); assert.equal((await request(buyer, `/catalog/${release.id}/tracks/${track.id}/preview`)).status, 404);
  assert.equal((await json(owner, `/releases/${release.id}/publish`, "POST", { revision: release.revision })).status, 409);
});

test("reviewer identity cannot be supplied by a dev header or user-controlled role", async () => {
  assert.equal((await request(owner, "/reviews", "GET", undefined, { "x-oneway-role": "reviewer", "x-reviewer-id": reviewer })).status, 403);
  const previous = process.env.JWT_AUTH_REQUIRED; process.env.JWT_AUTH_REQUIRED = "false";
  try { const response = await request(undefined, "/reviews", "GET", undefined, { "x-dev-user-id": reviewer }); assert.equal(response.status, 403); assert.equal((await response.json() as any).error, "reviewer_session_required"); }
  finally { process.env.JWT_AUTH_REQUIRED = previous; }
  await db.$executeRawUnsafe(`UPDATE "User" SET "accountStatus"='suspended' WHERE "id"=?`, buyer);
  assert.equal((await request(buyer, "/workspace")).status, 401);
});

test("only an owner can cancel an incomplete upload; ready assets remain protected", async () => {
  const id = randomUUID();
  await json(owner, "/assets", "POST", { id, kind: "audio", name: "cancel.wav", mime: "audio/wav", byteCount: source.length });
  assert.equal((await request(owner, `/assets/${id}/chunk`, "PUT", source, { "x-oneway-upload-offset": "0" })).status, 200);
  const objectCount = store.files.size;
  assert.equal((await request(outsider, `/assets/${id}`, "DELETE")).status, 404);
  assert.equal((await request(owner, `/assets/${id}`, "DELETE")).status, 204);
  assert.equal(store.files.size, objectCount - 1);
  assert.equal((await request(owner, `/assets/${id}`)).status, 404);
  assert.equal((await request(owner, `/assets/${audioId}`, "DELETE")).status, 409);
  assert.equal((await request(owner, `/assets/${audioId}/content`)).status, 200);
});

test("heavy content reads fail fast globally and release quota after storage failure", async () => {
  let enter!: () => void, releaseGate!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; }), released = new Promise<void>((resolve) => { releaseGate = resolve; });
  store.holdNext = { entered: enter, released, fail: true };
  const first = request(owner, `/assets/${audioId}/content`); await entered;
  const second = await json(owner, `/assets/${audioId}/content`); assert.equal(second.status, 503); assert.equal(second.data.error, "music_busy");
  const completion = await json(owner, `/assets/${audioId}/complete`, "POST", {}); assert.equal(completion.status, 503); assert.equal(completion.data.error, "music_busy");
  releaseGate(); assert.equal((await first).status, 503);
  const next = await request(owner, `/assets/${audioId}/content`); assert.equal(next.status, 200); await next.arrayBuffer();
});

test("disconnected content requests hold no queue and release the slot when their work settles", async () => {
  let enter!: () => void, releaseGate!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; }), released = new Promise<void>((resolve) => { releaseGate = resolve; });
  store.holdNext = { entered: enter, released };
  const controller = new AbortController();
  const first = fetch(base + `/assets/${audioId}/content`, { headers: { authorization: "Bearer " + token(owner) }, signal: controller.signal }).catch(() => null);
  await entered; controller.abort(); await first;
  assert.equal((await request(owner, `/assets/${audioId}/content`)).status, 503);
  releaseGate(); await new Promise((resolve) => setTimeout(resolve, 10));
  const next = await request(owner, `/assets/${audioId}/content`); assert.equal(next.status, 200); await next.arrayBuffer();
});

test("owner original reads revalidate account revocation and deletion after storage I/O", async () => {
  const assetId = await upload(source, "audio", "audio/wav", "owner-revocation-test.wav");
  for (const action of ["disable", "delete"] as const) {
    let enter!: () => void, releaseGate!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; }), released = new Promise<void>(resolve => { releaseGate = resolve; });
    store.holdNext = { entered: enter, released };
    const pending = request(owner, `/assets/${assetId}/content`);
    await entered;
    try {
      if (action === "disable") await db.$executeRawUnsafe('UPDATE "User" SET "loginDisabledAt"=CURRENT_TIMESTAMP WHERE "id"=?', owner);
      else await db.$executeRawUnsafe('DELETE FROM "User" WHERE "id"=?', owner);
      releaseGate();
      const response = await pending, body = Buffer.from(await response.arrayBuffer());
      assert.equal(response.status, 403, action + " must revoke a pending owner read before bytes are delivered");
      assert.equal(body.equals(source), false); assert.ok(body.length < source.length);
      assert.match(body.toString(), /music_account_unavailable/);
    } finally {
      releaseGate(); await pending.catch(() => undefined);
      if (action === "disable") await db.$executeRawUnsafe('UPDATE "User" SET "loginDisabledAt"=NULL WHERE "id"=?', owner);
    }
  }
});
