import type { PrismaClient, Prisma } from "@prisma/client";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { TextDecoder } from "node:util";
import type { ObjectStorage } from "../../lib/storage/ObjectStorage";
import { decryptJson, decryptString, encryptJson, encryptString, isFieldEncryptionEnabled } from "../privacy/EncryptionService";

export const MUSIC_CHUNK_BYTES = 1024 * 1024;
const AUDIO_LIMIT = 100 * MUSIC_CHUNK_BYTES;
const DOCUMENT_LIMIT = 10 * MUSIC_CHUNK_BYTES;
const OWNER_BYTES = 500 * MUSIC_CHUNK_BYTES;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
type DB = PrismaClient | Prisma.TransactionClient;
export type MusicAssetKind = "audio" | "evidence" | "artwork";
export type MusicAsset = { id: string; kind: MusicAssetKind; name: string; mime: string; byteCount: number; receivedBytes: number; state: "uploading" | "ready"; duration: number | null };
export type MusicAssetRecord = MusicAsset & { ownerId: string };
type Row = { id: string; ownerId: string; kind: MusicAssetKind; byteCount: number | bigint; receivedBytes: number | bigint; state: "uploading" | "ready"; duration: number | null; metadata: string };
type ChunkRow = { assetId: string; ownerId: string; offset: number | bigint; metadata: string };
type ChunkMetadata = { key: string; digest: string; byteCount: number };
export class MusicAssetError extends Error { constructor(public readonly status: number, public readonly code: string) { super(code); } }
function fail(status: number, code: string): never { throw new MusicAssetError(status, code); }
const assetContext = (owner: string, id: string) => `music-asset:${owner}:${id}:metadata`;
const chunkContext = (owner: string, id: string, offset: number) => `music-asset:${owner}:${id}:chunk:${offset}`;
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const safeName = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= 180 && !/[\x00-\x1f\x7f/\\]/.test(value);
const allowedMimes = (kind: MusicAssetKind): readonly string[] => kind === "audio" ? ["audio/wav", "audio/x-wav", "audio/wave"] : kind === "artwork" ? ["image/png", "image/jpeg"] : ["application/pdf", "image/png", "image/jpeg", "text/plain"];

export class MusicAssets {
  private initializing?: Promise<void>;
  private readonly configured: boolean;
  private readonly featureEnabled?: boolean;
  constructor(private readonly db: PrismaClient, private readonly storage: ObjectStorage | null, options: { privateStorageConfigured?: boolean; enabled?: boolean } = {}) {
    this.configured = options.privateStorageConfigured ?? process.env.ONEWAY_MUSIC_PRIVATE_STORAGE_CONFIRMED === "true";
    this.featureEnabled = options.enabled;
  }
  housekeepingEnabled(): boolean { return this.configured && !!this.storage && isFieldEncryptionEnabled(); }
  enabled(): boolean { return (this.featureEnabled ?? process.env.ONEWAY_MUSIC_ENABLED === "true") && this.housekeepingEnabled(); }
  private requireEnabled() { if (!this.enabled()) fail(503, "music_unavailable"); }
  async init(): Promise<void> {
    this.requireEnabled();
    if (!this.initializing) this.initializing = this.initialize().catch((error) => { this.initializing = undefined; throw error; });
    await this.initializing;
  }
  private schemaStatements(): string[] {
    return [
      `CREATE TABLE IF NOT EXISTS "MusicAsset" ("id" TEXT PRIMARY KEY,"ownerId" TEXT NOT NULL,"kind" TEXT NOT NULL,"byteCount" INTEGER NOT NULL,"receivedBytes" INTEGER NOT NULL DEFAULT 0,"state" TEXT NOT NULL DEFAULT 'uploading',"duration" REAL,"metadata" TEXT NOT NULL,"createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,FOREIGN KEY("ownerId") REFERENCES "User"("id") ON DELETE CASCADE)`,
      `CREATE INDEX IF NOT EXISTS "MusicAsset_owner_idx" ON "MusicAsset"("ownerId")`,
      `CREATE TABLE IF NOT EXISTS "MusicAssetChunk" ("assetId" TEXT NOT NULL,"ownerId" TEXT NOT NULL,"offset" INTEGER NOT NULL,"metadata" TEXT NOT NULL,PRIMARY KEY("assetId","offset"),FOREIGN KEY("assetId") REFERENCES "MusicAsset"("id") ON DELETE CASCADE,FOREIGN KEY("ownerId") REFERENCES "User"("id") ON DELETE CASCADE)`,
      `CREATE TABLE IF NOT EXISTS "MusicAssetGarbage" ("assetId" TEXT NOT NULL,"ownerId" TEXT NOT NULL,"offset" INTEGER NOT NULL,"metadata" TEXT NOT NULL,PRIMARY KEY("assetId","offset"))`,
      `CREATE TRIGGER IF NOT EXISTS "MusicAssetChunk_delete_objects" AFTER DELETE ON "MusicAssetChunk" BEGIN INSERT OR IGNORE INTO "MusicAssetGarbage" ("assetId","ownerId","offset","metadata") VALUES (OLD."assetId",OLD."ownerId",OLD."offset",OLD."metadata"); END`,
    ];
  }
  private async verifyStatement(sql: string): Promise<boolean> {
    const name = sql.match(/^CREATE (?:TABLE|TRIGGER) IF NOT EXISTS "([^"]+)"/)?.[1];
    if (!name) return true;
    const [schema] = await this.db.$queryRawUnsafe<{ sql: string }[]>(`SELECT "sql" FROM sqlite_master WHERE "name"=?`, name);
    if (!schema) return false;
    const normalize = (value: string) => value.replace(/IF NOT EXISTS /g, "").replace(/[\s;]/g, "").toLowerCase();
    if (normalize(schema.sql) !== normalize(sql)) fail(503, "music_asset_schema_conflict");
    return true;
  }
  private async initialize() {
    for (const sql of this.schemaStatements()) {
      await this.db.$executeRawUnsafe(sql);
      if (!await this.verifyStatement(sql)) fail(503, "music_asset_schema_conflict");
    }
    await this.cleanupDeletedObjects();
  }
  private async active(owner: string, db: DB = this.db) {
    if (!UUID.test(owner)) fail(401, "account_not_active");
    const rows = await db.$queryRawUnsafe<{ id: string }[]>(`SELECT "id" FROM "User" WHERE "id"=? AND "accountStatus"='active' AND "loginDisabledAt" IS NULL AND "publicProfileHiddenAt" IS NULL LIMIT 1`, owner);
    if (!rows.length) fail(401, "account_not_active");
  }
  private dto(row: Row): MusicAssetRecord {
    const metadata = decryptJson<{ name: string; mime: string }>(row.metadata, assetContext(row.ownerId, row.id));
    const byteCount = Number(row.byteCount), receivedBytes = Number(row.receivedBytes), duration = row.duration == null ? null : Number(row.duration);
    if (!UUID.test(row.id) || !UUID.test(row.ownerId) || !["audio", "evidence", "artwork"].includes(row.kind) || !["uploading", "ready"].includes(row.state) || !Number.isSafeInteger(byteCount) || byteCount < 1 || byteCount > (row.kind === "audio" ? AUDIO_LIMIT : DOCUMENT_LIMIT) || !Number.isSafeInteger(receivedBytes) || receivedBytes < 0 || receivedBytes > byteCount || !metadata || !safeName(metadata.name) || typeof metadata.mime !== "string" || !allowedMimes(row.kind).includes(metadata.mime) || (row.state === "ready" && receivedBytes !== byteCount) || (row.kind === "audio" && row.state === "ready" ? !Number.isFinite(duration) || duration! <= 0 : duration !== null)) fail(503, "music_asset_state_unavailable");
    return { id: row.id, ownerId: row.ownerId, kind: row.kind, name: metadata.name, mime: metadata.mime, byteCount, receivedBytes, state: row.state, duration };
  }
  async lookup(owner: string, id: string, tx?: Prisma.TransactionClient): Promise<MusicAssetRecord | null> {
    await this.init();
    if (!UUID.test(id) || !UUID.test(owner)) return null;
    const rows = await (tx ?? this.db).$queryRawUnsafe<Row[]>(`SELECT * FROM "MusicAsset" WHERE "id"=? AND "ownerId"=? LIMIT 1`, id, owner);
    return rows[0] ? this.dto(rows[0]) : null;
  }
  async create(owner: string, input: unknown): Promise<MusicAsset> {
    await this.init(); await this.active(owner); await this.cleanupDeletedObjects();
    if (!input || typeof input !== "object" || Array.isArray(input)) fail(400, "invalid_asset");
    const body = input as Record<string, unknown>;
    if (Object.keys(body).some((key) => !["id", "kind", "name", "mime", "byteCount"].includes(key))) fail(400, "invalid_asset");
    const { id, kind, name, mime, byteCount } = body;
    if (typeof id !== "string" || !UUID.test(id) || !["audio", "evidence", "artwork"].includes(String(kind)) || !safeName(name) || typeof mime !== "string" || !Number.isSafeInteger(byteCount) || Number(byteCount) < 1 || Number(byteCount) > (kind === "audio" ? AUDIO_LIMIT : DOCUMENT_LIMIT)) fail(400, "invalid_asset");
    const allowed = allowedMimes(kind as MusicAssetKind);
    if (!allowed.includes(mime)) fail(400, "unsupported_asset_type");
    return this.db.$transaction(async (tx) => {
      await this.active(owner, tx);
      const prior = await tx.$queryRawUnsafe<Row[]>(`SELECT * FROM "MusicAsset" WHERE "id"=? LIMIT 1`, id);
      if (prior[0]) {
        if (prior[0].ownerId !== owner) fail(404, "asset_not_found");
        const old = this.dto(prior[0]);
        if (old.kind !== kind || old.name !== name || old.mime !== mime || old.byteCount !== byteCount) fail(409, "asset_conflict");
        return this.publicDTO(old);
      }
      const [usage] = await tx.$queryRawUnsafe<{ count: number | bigint; bytes: number | bigint; pending: number | bigint }[]>(`SELECT COUNT(*) AS "count",COALESCE(SUM("byteCount"),0) AS "bytes",COALESCE(SUM(CASE WHEN "state"='uploading' THEN 1 ELSE 0 END),0) AS "pending" FROM "MusicAsset" WHERE "ownerId"=?`, owner);
      if (Number(usage.count) >= 200 || Number(usage.bytes) + Number(byteCount) > OWNER_BYTES || Number(usage.pending) >= 10) fail(429, "asset_quota_exceeded");
      await tx.$executeRawUnsafe(`INSERT INTO "MusicAsset" ("id","ownerId","kind","byteCount","metadata") VALUES (?,?,?,?,?)`, id, owner, String(kind), Number(byteCount), encryptJson({ name, mime }, assetContext(owner, id)));
      return { id, kind: kind as MusicAssetKind, name, mime, byteCount: Number(byteCount), receivedBytes: 0, state: "uploading", duration: null };
    });
  }
  publicDTO(record: MusicAssetRecord): MusicAsset { const { ownerId: _ownerId, ...dto } = record; return dto; }
  async cancelUpload(owner: string, id: string): Promise<void> {
    await this.init(); await this.active(owner);
    if (!UUID.test(id)) fail(400, "invalid_identifier");
    const asset = await this.lookup(owner, id);
    if (!asset) fail(404, "asset_not_found");
    if (asset.state !== "uploading") fail(409, "asset_not_uploading");
    const changed = await this.db.$executeRawUnsafe(`DELETE FROM "MusicAsset" WHERE "id"=? AND "ownerId"=? AND "state"='uploading'`, id, owner);
    if (changed !== 1) fail(409, "asset_not_uploading");
    await this.cleanupDeletedObjects();
  }
  async appendChunk(owner: string, id: string, offset: number, bytes: Buffer): Promise<MusicAsset> {
    await this.init(); await this.active(owner);
    if (!UUID.test(id) || !Number.isSafeInteger(offset) || offset < 0 || !Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > MUSIC_CHUNK_BYTES) fail(400, "invalid_upload_chunk");
    let allocatedKey: string | undefined;
    try {
      return await this.db.$transaction(async (tx) => {
        const asset = await this.lookup(owner, id, tx);
        if (!asset) fail(404, "asset_not_found");
        const prior = await tx.$queryRawUnsafe<ChunkRow[]>(`SELECT * FROM "MusicAssetChunk" WHERE "assetId"=? AND "ownerId"=? AND "offset"=? LIMIT 1`, id, owner, offset);
        if (prior[0]) {
          const meta = decryptJson<ChunkMetadata>(prior[0].metadata, chunkContext(owner, id, offset) + ":metadata");
          const oldHash = Buffer.from(meta.digest, "hex"), newHash = Buffer.from(digest(bytes), "hex");
          if (meta.byteCount !== bytes.length || oldHash.length !== newHash.length || !timingSafeEqual(oldHash, newHash)) fail(409, "upload_chunk_conflict");
          return this.publicDTO(asset);
        }
        if (asset.state !== "uploading" || offset !== asset.receivedBytes || offset % MUSIC_CHUNK_BYTES !== 0 || bytes.length !== Math.min(MUSIC_CHUNK_BYTES, asset.byteCount - offset)) fail(409, "upload_offset_conflict");
        allocatedKey = `artist-music/${randomUUID()}/${randomUUID()}.enc`;
        const protectedBytes = Buffer.from(encryptString(bytes.toString("base64"), chunkContext(owner, id, offset)), "utf8");
        await this.storage!.put(allocatedKey, protectedBytes, "application/octet-stream");
        const meta = encryptJson({ key: allocatedKey, digest: digest(bytes), byteCount: bytes.length }, chunkContext(owner, id, offset) + ":metadata");
        await tx.$executeRawUnsafe(`INSERT INTO "MusicAssetChunk" ("assetId","ownerId","offset","metadata") VALUES (?,?,?,?)`, id, owner, offset, meta);
        await tx.$executeRawUnsafe(`UPDATE "MusicAsset" SET "receivedBytes"=? WHERE "id"=? AND "ownerId"=?`, offset + bytes.length, id, owner);
        return this.publicDTO({ ...asset, receivedBytes: offset + bytes.length });
      }, { timeout: 20_000 });
    } catch (error) {
      if (allocatedKey) await this.storage!.delete(allocatedKey).catch(() => undefined);
      throw error;
    }
  }
  private async readBytes(owner: string, id: string, asset: MusicAssetRecord): Promise<Buffer> {
    const chunks = await this.db.$queryRawUnsafe<ChunkRow[]>(`SELECT * FROM "MusicAssetChunk" WHERE "assetId"=? AND "ownerId"=? ORDER BY "offset"`, id, owner);
    const buffers: Buffer[] = []; let received = 0;
    for (const row of chunks) {
      const offset = Number(row.offset);
      if (offset !== received) fail(409, "asset_incomplete");
      const meta = decryptJson<ChunkMetadata>(row.metadata, chunkContext(owner, id, offset) + ":metadata");
      const object = await this.storage!.read(meta.key);
      if (!object || object.bytes > 2 * MUSIC_CHUNK_BYTES + 1024) fail(503, "asset_storage_unavailable");
      const encoded: Buffer[] = []; let size = 0;
      for await (const chunk of object.stream) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += bytes.length;
        if (size > 2 * MUSIC_CHUNK_BYTES + 1024) { object.stream.destroy(); fail(503, "asset_storage_unavailable"); }
        encoded.push(bytes);
      }
      const bytes = Buffer.from(decryptString(Buffer.concat(encoded).toString("utf8"), chunkContext(owner, id, offset)), "base64");
      if (bytes.length !== meta.byteCount || bytes.length !== Math.min(MUSIC_CHUNK_BYTES, asset.byteCount - received) || digest(bytes) !== meta.digest) fail(503, "asset_storage_unavailable");
      buffers.push(bytes); received += bytes.length;
    }
    if (received !== asset.byteCount) fail(409, "asset_incomplete");
    return Buffer.concat(buffers, received);
  }
  async complete(owner: string, id: string): Promise<MusicAsset> {
    await this.init(); await this.active(owner);
    const asset = await this.lookup(owner, id);
    if (!asset) fail(404, "asset_not_found");
    if (asset.state === "ready") return this.publicDTO(asset);
    if (asset.receivedBytes !== asset.byteCount) fail(409, "asset_incomplete");
    const bytes = await this.readBytes(owner, id, asset);
    const duration = asset.kind === "audio" ? inspectPCM(bytes).duration : null;
    if (asset.kind !== "audio") validateDocument(bytes, asset.mime);
    const changed = await this.db.$executeRawUnsafe(`UPDATE "MusicAsset" SET "state"='ready',"duration"=? WHERE "id"=? AND "ownerId"=? AND "receivedBytes"="byteCount"`, duration, id, owner);
    if (changed !== 1) fail(409, "asset_incomplete");
    return this.publicDTO({ ...asset, state: "ready", duration });
  }
  async readInternal(owner: string, id: string): Promise<{ bytes: Buffer; mime: string; name: string }> {
    await this.init(); await this.active(owner);
    const asset = await this.lookup(owner, id);
    if (!asset) fail(404, "asset_not_found");
    if (asset.state !== "ready") fail(409, "asset_not_ready");
    const bytes = await this.readBytes(owner, id, asset);
    return { bytes, mime: asset.mime, name: asset.name };
  }
  async excerpt(owner: string, id: string, starts: number, duration: number): Promise<Buffer> {
    const content = await this.readInternal(owner, id);
    return excerptPCM(content.bytes, starts, duration);
  }
  async cleanupDeletedObjects(limit = 1000): Promise<void> {
    // Privacy cleanup remains available after a feature rollback. It neither
    // creates feature tables nor admits reads/writes while music is disabled.
    if (!this.housekeepingEnabled()) fail(503, "music_unavailable");
    for (const sql of this.schemaStatements()) if (!await this.verifyStatement(sql)) return;
    // Incomplete uploads cannot be submitted for review. Expire abandoned
    // reservations after a day so failed uploads cannot permanently fill quota.
    await this.db.$executeRawUnsafe(`DELETE FROM "MusicAsset" WHERE "state"='uploading' AND "createdAt" < datetime('now','-1 day')`);
    const rows = await this.db.$queryRawUnsafe<ChunkRow[]>(`SELECT * FROM "MusicAssetGarbage" LIMIT ?`, Math.min(1000, Math.max(1, limit)));
    for (const row of rows) {
      const meta = decryptJson<ChunkMetadata>(row.metadata, chunkContext(row.ownerId, row.assetId, Number(row.offset)) + ":metadata");
      await this.storage!.delete(meta.key);
      await this.db.$executeRawUnsafe(`DELETE FROM "MusicAssetGarbage" WHERE "assetId"=? AND "offset"=?`, row.assetId, Number(row.offset));
    }
  }
}

export type PCMInfo = { duration: number; sampleRate: number; channels: number; bits: number; blockAlign: number; dataOffset: number; dataBytes: number };
export function inspectPCM(bytes: Buffer): PCMInfo {
  if (bytes.length < 44 || bytes.length > AUDIO_LIMIT || bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WAVE" || bytes.readUInt32LE(4) + 8 !== bytes.length) fail(400, "invalid_pcm_wav");
  let offset = 12, fmt: Omit<PCMInfo, "duration" | "dataOffset" | "dataBytes"> | undefined, dataOffset = 0, dataBytes = 0, count = 0;
  while (offset < bytes.length) {
    if (++count > 1024 || offset + 8 > bytes.length) fail(400, "invalid_pcm_wav");
    const kind = bytes.toString("ascii", offset, offset + 4), size = bytes.readUInt32LE(offset + 4), start = offset + 8;
    if (size > bytes.length - start || start + size + (size % 2) > bytes.length) fail(400, "invalid_pcm_wav");
    if (kind === "fmt ") {
      if (fmt || size < 16 || bytes.readUInt16LE(start) !== 1) fail(400, "unsupported_pcm_wav");
      const channels = bytes.readUInt16LE(start + 2), sampleRate = bytes.readUInt32LE(start + 4), byteRate = bytes.readUInt32LE(start + 8), blockAlign = bytes.readUInt16LE(start + 12), bits = bytes.readUInt16LE(start + 14);
      if (![1, 2].includes(channels) || ![8, 16, 24, 32].includes(bits) || sampleRate < 8000 || sampleRate > 192000 || blockAlign !== channels * bits / 8 || byteRate !== sampleRate * blockAlign) fail(400, "unsupported_pcm_wav");
      fmt = { channels, sampleRate, blockAlign, bits };
    } else if (kind === "data") {
      if (dataOffset || !size) fail(400, "invalid_pcm_wav");
      dataOffset = start; dataBytes = size;
    }
    offset = start + size + (size % 2);
  }
  if (!fmt || !dataOffset || !dataBytes || dataBytes % fmt.blockAlign) fail(400, "invalid_pcm_wav");
  return { ...fmt, dataOffset, dataBytes, duration: dataBytes / (fmt.sampleRate * fmt.blockAlign) };
}
export function excerptPCM(bytes: Buffer, starts: number, duration: number): Buffer {
  const info = inspectPCM(bytes);
  if (!Number.isFinite(starts) || !Number.isFinite(duration) || starts < 0 || duration <= 0 || starts + duration > info.duration + 1e-8) fail(400, "invalid_preview_bounds");
  const first = Math.ceil(starts * info.sampleRate), last = Math.floor((starts + duration) * info.sampleRate);
  if (last <= first) fail(400, "invalid_preview_bounds");
  const data = bytes.subarray(info.dataOffset + first * info.blockAlign, info.dataOffset + last * info.blockAlign);
  const result = Buffer.alloc(44 + data.length + data.length % 2);
  result.write("RIFF", 0); result.writeUInt32LE(result.length - 8, 4); result.write("WAVEfmt ", 8); result.writeUInt32LE(16, 16); result.writeUInt16LE(1, 20); result.writeUInt16LE(info.channels, 22); result.writeUInt32LE(info.sampleRate, 24); result.writeUInt32LE(info.sampleRate * info.blockAlign, 28); result.writeUInt16LE(info.blockAlign, 32); result.writeUInt16LE(info.bits, 34); result.write("data", 36); result.writeUInt32LE(data.length, 40); data.copy(result, 44);
  return result;
}
export function validateDocument(bytes: Buffer, mime: string): void {
  if (!bytes.length || bytes.length > DOCUMENT_LIMIT) fail(400, "invalid_asset_signature");
  if (mime === "application/pdf" && bytes.subarray(0, 5).toString("ascii") === "%PDF-" && bytes.subarray(Math.max(0, bytes.length - 1024)).includes(Buffer.from("%%EOF"))) return;
  if (mime === "image/jpeg" && bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 && bytes[bytes.length - 2] === 255 && bytes[bytes.length - 1] === 217) return;
  if (mime === "image/png" && bytes.length >= 45 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) && bytes.toString("ascii", 12, 16) === "IHDR" && bytes.readUInt32BE(16) > 0 && bytes.readUInt32BE(20) > 0 && bytes.toString("ascii", bytes.length - 8, bytes.length - 4) === "IEND") return;
  if (mime === "text/plain") {
    try { const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); if (!/[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(text)) return; } catch { /* rejected below */ }
  }
  fail(400, "invalid_asset_signature");
}
