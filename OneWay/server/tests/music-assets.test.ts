import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { ObjectStorage } from "../src/lib/storage/ObjectStorage";
import { MusicAssets, MusicAssetError, MUSIC_CHUNK_BYTES, excerptPCM, inspectPCM, validateDocument } from "../src/services/music/MusicAssets";

const directory = mkdtempSync(join(tmpdir(), "oneway-music-assets-"));
process.env.DATABASE_URL = "file:" + join(directory, "assets.db");
process.env.FIELD_ENCRYPTION_ENABLED = "true";
process.env.FIELD_ENCRYPTION_MASTER_KEY_BASE64 = randomBytes(32).toString("base64");
process.env.FIELD_HASH_KEY_BASE64 = randomBytes(32).toString("base64");
class MemoryStorage implements ObjectStorage {
  readonly files = new Map<string, Buffer>();
  async put(key: string, body: Buffer | Readable) { assert.ok(Buffer.isBuffer(body)); this.files.set(key, Buffer.from(body as Buffer)); return { key, bytes: (body as Buffer).length }; }
  async read(key: string) { const bytes = this.files.get(key); return bytes ? { stream: Readable.from([bytes]), bytes: bytes.length, contentType: "application/octet-stream" } : null; }
  async delete(key: string) { this.files.delete(key); }
  async presignedUploadUrl(): Promise<string> { throw new Error("music must never presign"); }
  async presignedDownloadUrl(): Promise<string> { throw new Error("music must never presign"); }
}
function wav(seconds = 2): Buffer {
  const data = Buffer.alloc(Math.round(seconds * 8000) * 2);
  for (let i = 0; i < data.length / 2; i++) data.writeInt16LE(i % 24000, i * 2);
  const out = Buffer.alloc(44 + data.length); out.write("RIFF"); out.writeUInt32LE(out.length - 8, 4); out.write("WAVEfmt ", 8); out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22); out.writeUInt32LE(8000, 24); out.writeUInt32LE(16000, 28); out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34); out.write("data", 36); out.writeUInt32LE(data.length, 40); data.copy(out, 44); return out;
}
let db: typeof import("../src/lib/db")["prisma"], assets: MusicAssets;
const store = new MemoryStorage(), owner = randomUUID(), outsider = randomUUID();
before(async () => {
  db = (await import("../src/lib/db")).prisma;
  await db.$executeRawUnsafe(`CREATE TABLE "User" ("id" TEXT PRIMARY KEY,"accountStatus" TEXT NOT NULL DEFAULT 'active',"loginDisabledAt" DATETIME,"publicProfileHiddenAt" DATETIME,"passwordChangedAt" DATETIME)`);
  await db.$executeRawUnsafe(`INSERT INTO "User" ("id") VALUES (?),(?)`, owner, outsider);
  const disabled = new MusicAssets(db, store, { enabled: false, privateStorageConfigured: true });
  await disabled.cleanupDeletedObjects();
  assert.deepEqual(await db.$queryRawUnsafe(`SELECT "name" FROM sqlite_master WHERE "name" LIKE 'MusicAsset%'`), []);
  assets = new MusicAssets(db, store, { enabled: true, privateStorageConfigured: true }); await assets.init();
});
after(async () => { await db?.$disconnect(); rmSync(directory, { recursive: true, force: true }); });
async function upload(bytes: Buffer, kind: "audio" | "evidence" | "artwork" = "audio", mime = "audio/wav", name = "private-original.wav", user = owner) {
  const id = randomUUID();
  await assets.create(user, { id, kind, mime, name, byteCount: bytes.length });
  for (let offset = 0; offset < bytes.length; offset += MUSIC_CHUNK_BYTES) await assets.appendChunk(user, id, offset, bytes.subarray(offset, offset + MUSIC_CHUNK_BYTES));
  return assets.complete(user, id);
}
const code = (value: string) => (error: unknown) => error instanceof MusicAssetError && error.code === value;

test("chunked assets persist private metadata and encrypted objects across service restart", async () => {
  const bytes = wav(90), result = await upload(bytes);
  assert.equal(result.duration, 90); assert.equal(result.receivedBytes, bytes.length); assert.equal(result.state, "ready");
  const [row] = await db.$queryRawUnsafe<{ metadata: string }[]>(`SELECT "metadata" FROM "MusicAsset" WHERE "id"=?`, result.id);
  assert.equal(row.metadata.includes("private-original.wav"), false);
  for (const blob of store.files.values()) { const envelope = JSON.parse(blob.toString("utf8")); assert.equal(envelope.alg, "aes-256-gcm"); assert.equal(blob.includes(bytes.subarray(0, 100).toString("base64")), false); }
  const restarted = new MusicAssets(db, store, { enabled: true, privateStorageConfigured: true });
  assert.deepEqual((await restarted.readInternal(owner, result.id)).bytes, bytes);
  assert.deepEqual(await restarted.lookup(outsider, result.id), null);
});

test("matching chunk retries are idempotent and conflicting or out-of-order retries fail", async () => {
  const bytes = wav(90), id = randomUUID(), first = bytes.subarray(0, MUSIC_CHUNK_BYTES);
  const input = { id, kind: "audio", name: "retry.wav", mime: "audio/wav", byteCount: bytes.length };
  await assets.create(owner, input); await assets.appendChunk(owner, id, 0, first);
  assert.equal((await assets.appendChunk(owner, id, 0, first)).receivedBytes, first.length);
  const changed = Buffer.from(first); changed[100] ^= 1;
  await assert.rejects(assets.appendChunk(owner, id, 0, changed), code("upload_chunk_conflict"));
  await assert.rejects(assets.appendChunk(owner, id, 2 * MUSIC_CHUNK_BYTES, Buffer.from("x")), code("upload_offset_conflict"));
  await assert.rejects(assets.appendChunk(outsider, id, 0, first), code("asset_not_found"));
  await assert.rejects(assets.create(outsider, input), code("asset_not_found"));
  await assert.rejects(assets.create(owner, { ...input, name: "changed.wav" }), code("asset_conflict"));
  assert.equal((await assets.create(owner, input)).receivedBytes, first.length);
  await assert.rejects(assets.complete(owner, id), code("asset_incomplete"));
  await assets.appendChunk(owner, id, first.length, bytes.subarray(first.length)); await assets.complete(owner, id);
  assert.equal((await assets.appendChunk(owner, id, 0, first)).state, "ready");
});

test("server inspects PCM WAV and generates only the authorized excerpt with a fresh header", async () => {
  const source = wav(8), record = await upload(source);
  assert.equal(inspectPCM(source).duration, 8);
  const preview = await assets.excerpt(owner, record.id, 2, 1.5);
  assert.equal(inspectPCM(preview).duration, 1.5);
  assert.deepEqual(preview.subarray(44), source.subarray(44 + 32000, 44 + 56000));
  assert.equal(preview.length, 24044); assert.ok(preview.length < source.length);
  assert.throws(() => excerptPCM(source, -1, 1), code("invalid_preview_bounds"));
  assert.throws(() => excerptPCM(source, 7, 2), code("invalid_preview_bounds"));
  assert.throws(() => excerptPCM(source, 0, 0), code("invalid_preview_bounds"));
  const malformed = Buffer.from(source); malformed.writeUInt32LE(1, 4);
  assert.throws(() => inspectPCM(malformed), code("invalid_pcm_wav"));
  const compressed = Buffer.from(source); compressed.writeUInt16LE(3, 20);
  assert.throws(() => inspectPCM(compressed), code("unsupported_pcm_wav"));
  const badRate = Buffer.from(source); badRate.writeUInt32LE(1, 28);
  assert.throws(() => inspectPCM(badRate), code("unsupported_pcm_wav"));
});

test("unsupported MIME, empty or oversized assets and extra ownership fields fail closed", async () => {
  for (const body of [
    { id: randomUUID(), kind: "audio", name: "song.mp3", mime: "audio/mpeg", byteCount: 100 },
    { id: randomUUID(), kind: "audio", name: "empty.wav", mime: "audio/wav", byteCount: 0 },
    { id: randomUUID(), kind: "audio", name: "big.wav", mime: "audio/wav", byteCount: 100 * MUSIC_CHUNK_BYTES + 1 },
    { id: randomUUID(), kind: "evidence", name: "big.pdf", mime: "application/pdf", byteCount: 10 * MUSIC_CHUNK_BYTES + 1 },
    { id: randomUUID(), kind: "artwork", name: "bad.jpg", mime: "image/jpeg", byteCount: 10, ownerId: outsider },
  ]) await assert.rejects(assets.create(owner, body), (error: unknown) => error instanceof MusicAssetError && error.status === 400);
  await assert.rejects(upload(Buffer.from("not a wav")), code("invalid_pcm_wav"));
});

test("evidence signatures and UTF-8 text are inspected before ready state", async () => {
  const text = Buffer.from("Permission for this original recording.\n");
  assert.equal((await upload(text, "evidence", "text/plain", "permission.txt")).state, "ready");
  const pdf = Buffer.from("%PDF-1.7\nSynthetic evidence\n%%EOF\n");
  assert.equal((await upload(pdf, "evidence", "application/pdf", "permission.pdf")).state, "ready");
  assert.throws(() => validateDocument(Buffer.from("<script>x</script>"), "image/png"), code("invalid_asset_signature"));
  assert.throws(() => validateDocument(Buffer.from([0xff, 0xfe, 0]), "text/plain"), code("invalid_asset_signature"));
});

test("owner deletion cascades metadata and queues physical encrypted-object cleanup", async () => {
  const deletedOwner = randomUUID(); await db.$executeRawUnsafe(`INSERT INTO "User" ("id") VALUES (?)`, deletedOwner);
  const record = await upload(wav(1), "audio", "audio/wav", "delete-me.wav", deletedOwner);
  const beforeSize = store.files.size;
  await db.$executeRawUnsafe(`DELETE FROM "User" WHERE "id"=?`, deletedOwner);
  assert.equal(await assets.lookup(deletedOwner, record.id), null);
  const chunks = await db.$queryRawUnsafe<unknown[]>(`SELECT * FROM "MusicAssetChunk" WHERE "assetId"=?`, record.id); assert.equal(chunks.length, 0);
  await assets.cleanupDeletedObjects(); assert.equal(store.files.size, beforeSize - 1);
});

test("expired incomplete uploads release quota without touching ready assets", async () => {
  const pending = randomUUID(); await assets.create(owner, { id: pending, kind: "audio", name: "abandoned.wav", mime: "audio/wav", byteCount: 100 });
  await db.$executeRawUnsafe(`UPDATE "MusicAsset" SET "createdAt"=datetime('now','-2 days') WHERE "id"=?`, pending);
  await assets.cleanupDeletedObjects(); assert.equal(await assets.lookup(owner, pending), null);
});

test("feature, encryption and private-storage configuration are mandatory", async () => {
  for (const instance of [new MusicAssets(db, store, { enabled: false, privateStorageConfigured: true }), new MusicAssets(db, store, { enabled: true, privateStorageConfigured: false }), new MusicAssets(db, null, { enabled: true, privateStorageConfigured: true })]) {
    assert.equal(instance.enabled(), false); await assert.rejects(instance.init(), code("music_unavailable"));
  }
  await db.$executeRawUnsafe(`UPDATE "User" SET "accountStatus"='suspended' WHERE "id"=?`, outsider);
  await assert.rejects(assets.create(outsider, { id: randomUUID(), kind: "audio", name: "x.wav", mime: "audio/wav", byteCount: 50 }), code("account_not_active"));
});

test("unknown persisted asset state fails closed instead of being repaired on completion", async () => {
  const record = await upload(wav(1));
  await db.$executeRawUnsafe(`UPDATE "MusicAsset" SET "state"='unknown' WHERE "id"=?`, record.id);
  await assert.rejects(assets.lookup(owner, record.id), code("music_asset_state_unavailable"));
  await assert.rejects(assets.complete(owner, record.id), code("music_asset_state_unavailable"));
  await assert.rejects(assets.readInternal(owner, record.id), code("music_asset_state_unavailable"));
});

test("feature rollback still removes deleted-account objects without enabling feature reads or writes", async () => {
  const deletedOwner = randomUUID(); await db.$executeRawUnsafe(`INSERT INTO "User" ("id") VALUES (?)`, deletedOwner);
  const uploaded = await upload(wav(1), "audio", "audio/wav", "rollback-delete.wav", deletedOwner);
  const beforeSize = store.files.size;
  const disabled = new MusicAssets(db, store, { enabled: false, privateStorageConfigured: true });
  assert.equal(disabled.enabled(), false); assert.equal(disabled.housekeepingEnabled(), true);
  await db.$executeRawUnsafe(`DELETE FROM "User" WHERE "id"=?`, deletedOwner);
  await disabled.cleanupDeletedObjects();
  assert.equal(store.files.size, beforeSize - 1);
  await assert.rejects(disabled.lookup(owner, uploaded.id), code("music_unavailable"));
  await assert.rejects(disabled.readInternal(owner, uploaded.id), code("music_unavailable"));
  await assert.rejects(disabled.create(owner, { id: randomUUID(), kind: "audio", name: "off.wav", mime: "audio/wav", byteCount: 100 }), code("music_unavailable"));
  assert.equal(disabled.enabled(), false);
});
