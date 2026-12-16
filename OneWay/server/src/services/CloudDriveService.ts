import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { PrismaClient, Prisma } from "@prisma/client";
import type { ObjectStorage } from "../lib/storage/ObjectStorage";
import { LocalObjectStorage } from "../lib/storage/LocalObjectStorage";
import { S3ObjectStorage } from "../lib/storage/S3ObjectStorage";
import { decryptString, encryptString, isFieldEncryptionEnabled } from "./privacy/EncryptionService";
import { validCloudMedia } from "../routes/cloudMedia";
import { PRIVATE_CLOUD_QUOTA, reserveCloudStorageBytes, releaseCloudStorageBytes } from "./CloudStorageBudget";

type DB = PrismaClient | Prisma.TransactionClient;
type Folder = { id: string; ownerId: string; parentId: string | null; name: string; deletedAt: number | null; createdAt: number };
type File = { id: string; ownerId: string; folderId: string | null; name: string; mimeType: string; byteCount: number; storageKey: string; digest: string; status: string; createdAt: number };
type Grant = { id: string; ownerId: string; recipientId: string; resourceId: string; resourceType: string; tokenHash: string | null; expiresAt: number; revokedAt: number | null; createdAt: number };
export class CloudDriveError extends Error { constructor(public status: number, public code: string) { super(code); } }
const fail = (status: number, code: string): never => { throw new CloudDriveError(status, code); };
export const CLOUD_DRIVE_MAX_FILE = 20 * 1024 * 1024;
export const CLOUD_DRIVE_QUOTA = PRIVATE_CLOUD_QUOTA;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const prefix = (owner: string) => `private-drive/${digest(owner)}/`;
const safeName = (value: unknown) => typeof value === "string" && value.trim().length > 0 && value.trim().length <= 180 && !/[\x00-\x1f\x7f/\\]/.test(value) && ![".", ".."].includes(value.trim());
const identifier = (value: string) => uuidPattern.test(value) ? value.toLowerCase() : fail(400, "invalid_cloud_id");
const fileView = (f: File) => ({ id: f.id, ownerId: f.ownerId, folderId: f.folderId, name: f.name, mimeType: f.mimeType, byteCount: Number(f.byteCount), createdAt: new Date(Number(f.createdAt)).toISOString() });
const folderView = (f: Folder, writable: boolean) => ({ id: f.id, ownerId: f.ownerId, parentId: f.parentId, name: f.name, writable, createdAt: new Date(Number(f.createdAt)).toISOString() });
const grantView = (g: Grant) => ({ id: g.id, recipientId: g.recipientId, resourceId: g.resourceId, resourceType: g.resourceType, expiresAt: new Date(Number(g.expiresAt)).toISOString(), revoked: g.revokedAt !== null });

/** Bytes never execute or receive a public storage URL. Unknown file types are
 * opaque downloads; advertised text/media formats must match their bytes. */
export function cloudDriveMime(bytes: Buffer, claimed: string): string {
  if (!bytes.length || bytes.length > CLOUD_DRIVE_MAX_FILE) return fail(413, "cloud_file_size");
  const type = claimed.toLowerCase().trim();
  if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(type) || type.length > 120) return fail(400, "cloud_file_type");
  if (type.startsWith("image/") || type.startsWith("video/")) {
    if (!validCloudMedia(bytes, type)) return fail(400, "cloud_file_type");
    return type;
  }
  if (type === "application/pdf") { if (bytes.toString("ascii", 0, 5) !== "%PDF-") return fail(400, "cloud_file_type"); return type; }
  if (["text/plain", "text/markdown", "text/csv", "application/json"].includes(type)) {
    try { const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); if (text.includes("\0")) return fail(400, "cloud_file_type"); }
    catch { return fail(400, "cloud_file_type"); }
    return type;
  }
  // Office files, audio, archives and other documents remain opaque. No
  // HTML/SVG/script preview or archive extraction takes place on the server.
  return "application/octet-stream";
}

export class CloudDriveService {
  private ready?: Promise<void>;
  readonly storage: ObjectStorage | null;
  constructor(private db: PrismaClient, options: { storage?: ObjectStorage | null; clock?: () => number } = {}) {
    this.storage = options.storage === undefined ? (process.env.ONEWAY_PRIVATE_CLOUD_DIR ? new LocalObjectStorage({ root: process.env.ONEWAY_PRIVATE_CLOUD_DIR }) : S3ObjectStorage.fromEnv()) : options.storage;
    this.clock = options.clock ?? Date.now;
  }
  private clock: () => number;
  async initialize() {
    if (!this.ready) this.ready = this.schema().catch(error => { this.ready = undefined; throw error; });
    await this.ready;
  }
  private async schema() {
    for (const sql of [
      `CREATE TABLE IF NOT EXISTS "CloudDriveFolderV1" ("id" TEXT PRIMARY KEY,"ownerId" TEXT NOT NULL,"parentId" TEXT,"name" TEXT NOT NULL,"deletedAt" BIGINT,"createdAt" BIGINT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS "CloudDriveFolderV1_owner" ON "CloudDriveFolderV1"("ownerId","parentId")`,
      `CREATE TABLE IF NOT EXISTS "CloudDriveFileV1" ("id" TEXT PRIMARY KEY,"ownerId" TEXT NOT NULL,"folderId" TEXT,"name" TEXT NOT NULL,"mimeType" TEXT NOT NULL,"byteCount" INTEGER NOT NULL,"storageKey" TEXT NOT NULL,"digest" TEXT NOT NULL,"status" TEXT NOT NULL,"createdAt" BIGINT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS "CloudDriveFileV1_owner" ON "CloudDriveFileV1"("ownerId","folderId","status")`,
      `CREATE TABLE IF NOT EXISTS "CloudDriveGrantV1" ("id" TEXT PRIMARY KEY,"ownerId" TEXT NOT NULL,"recipientId" TEXT NOT NULL,"resourceId" TEXT NOT NULL,"resourceType" TEXT NOT NULL,"tokenHash" TEXT UNIQUE,"expiresAt" BIGINT NOT NULL,"revokedAt" BIGINT,"createdAt" BIGINT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS "CloudDriveGrantV1_recipient" ON "CloudDriveGrantV1"("recipientId","expiresAt")`,
      `CREATE TABLE IF NOT EXISTS "CloudDriveQuotaV1" ("ownerId" TEXT PRIMARY KEY,"bytes" BIGINT NOT NULL DEFAULT 0)`,
      `CREATE TABLE IF NOT EXISTS "CloudStorageBudgetV1" ("ownerId" TEXT PRIMARY KEY,"bytes" BIGINT NOT NULL DEFAULT 0)`
    ]) await this.db.$executeRawUnsafe(sql);
  }
  private async active(owner: string, db: DB = this.db) {
    const user = await db.user.findUnique({ where: { id: owner }, select: { accountStatus: true } });
    if (!user || user.accountStatus !== "active") fail(403, "cloud_account_unavailable");
  }
  private async folder(id: string, db: DB = this.db): Promise<Folder> {
    const rows = await db.$queryRawUnsafe<Folder[]>(`SELECT * FROM "CloudDriveFolderV1" WHERE "id"=? AND "deletedAt" IS NULL`, identifier(id));
    return rows[0] ?? fail(404, "cloud_folder_unavailable");
  }
  private async file(id: string, db: DB = this.db): Promise<File> {
    const rows = await db.$queryRawUnsafe<File[]>(`SELECT * FROM "CloudDriveFileV1" WHERE "id"=? AND "status"='ready'`, identifier(id));
    return rows[0] ?? fail(404, "cloud_file_unavailable");
  }
  private async ancestors(id: string, owner: string, db: DB = this.db): Promise<Folder[]> {
    const result: Folder[] = [], seen = new Set<string>(); let next: string | null = id;
    while (next) {
      if (seen.has(next) || result.length >= 16) fail(409, "cloud_folder_depth");
      seen.add(next); const item = await this.folder(next, db);
      if (item.ownerId !== owner) fail(404, "cloud_folder_unavailable");
      result.push(item); next = item.parentId;
    }
    return result;
  }
  private async folderAccess(actor: string, folder: Folder) {
    await this.active(actor); await this.active(folder.ownerId);
    const chain = await this.ancestors(folder.id, folder.ownerId);
    if (actor === folder.ownerId) return;
    const grants = await this.db.$queryRawUnsafe<Grant[]>(`SELECT * FROM "CloudDriveGrantV1" WHERE "ownerId"=? AND "recipientId"=? AND "resourceType"='folder' AND "revokedAt" IS NULL AND "expiresAt">?`, folder.ownerId, actor, this.clock());
    if (!grants.some(grant => chain.some(item => item.id === grant.resourceId))) fail(404, "cloud_folder_unavailable");
  }
  private async fileAccess(actor: string, file: File, token?: string) {
    await this.active(actor); await this.active(file.ownerId);
    if (!file.storageKey.startsWith(prefix(file.ownerId)) || file.storageKey !== prefix(file.ownerId) + file.id) fail(404, "cloud_file_unavailable");
    if (file.folderId) await this.ancestors(file.folderId, file.ownerId);
    if (actor === file.ownerId && !token) return;
    if (token) {
      if (!tokenPattern.test(token)) fail(404, "cloud_link_unavailable");
      const grants = await this.db.$queryRawUnsafe<Grant[]>(`SELECT * FROM "CloudDriveGrantV1" WHERE "tokenHash"=? AND "resourceId"=? AND "ownerId"=? AND "recipientId"=? AND "resourceType"='file' AND "revokedAt" IS NULL AND "expiresAt">?`, digest(token), file.id, file.ownerId, actor, this.clock());
      if (grants.length !== 1) fail(404, "cloud_link_unavailable");
      return;
    }
    if (!file.folderId) fail(404, "cloud_file_unavailable");
    await this.folderAccess(actor, await this.folder(file.folderId!));
  }
  async list(actor: string, folderId?: string) {
    await this.initialize(); await this.active(actor);
    await this.cleanupTombstones(actor);
    const folder = folderId ? await this.folder(folderId) : null;
    if (folder) await this.folderAccess(actor, folder);
    const owner = folder?.ownerId ?? actor;
    const folders = folder ? await this.db.$queryRawUnsafe<Folder[]>(`SELECT * FROM "CloudDriveFolderV1" WHERE "ownerId"=? AND "parentId"=? AND "deletedAt" IS NULL ORDER BY "name" LIMIT 200`, owner, folder.id) : await this.db.$queryRawUnsafe<Folder[]>(`SELECT * FROM "CloudDriveFolderV1" WHERE "ownerId"=? AND "parentId" IS NULL AND "deletedAt" IS NULL ORDER BY "name" LIMIT 200`, owner);
    const files = folder ? await this.db.$queryRawUnsafe<File[]>(`SELECT * FROM "CloudDriveFileV1" WHERE "ownerId"=? AND "folderId"=? AND "status"='ready' ORDER BY "createdAt" DESC LIMIT 200`, owner, folder.id) : await this.db.$queryRawUnsafe<File[]>(`SELECT * FROM "CloudDriveFileV1" WHERE "ownerId"=? AND "folderId" IS NULL AND "status"='ready' ORDER BY "createdAt" DESC LIMIT 200`, owner);
    const totals = await this.db.$queryRawUnsafe<{ bytes: bigint | number }[]>(`SELECT COALESCE((SELECT "bytes" FROM "CloudDriveQuotaV1" WHERE "ownerId"=?),0)+(SELECT COALESCE(SUM("byteCount"),0) FROM "CloudFile" WHERE "ownerId"=? AND "storageKey" LIKE 'private-media/%') AS "bytes"`, actor, actor);
    await this.active(actor); await this.active(owner);
    if (folder) await this.folderAccess(actor, folder);
    return { folder: folder ? folderView(folder, owner === actor) : null, folders: folders.map(f => folderView(f, owner === actor)), files: files.map(fileView), usedBytes: Number(totals[0]?.bytes ?? 0), quotaBytes: CLOUD_DRIVE_QUOTA, maxFileBytes: CLOUD_DRIVE_MAX_FILE, writable: owner === actor };
  }
  async createFolder(actor: string, name: string, parentId?: string) {
    await this.initialize(); await this.active(actor); if (!safeName(name)) fail(400, "invalid_cloud_name");
    const item: Folder = { id: randomUUID(), ownerId: actor, parentId: parentId ? identifier(parentId) : null, name: name.trim(), deletedAt: null, createdAt: this.clock() };
    await this.db.$transaction(async tx => {
      if (item.parentId) { const parent = await this.folder(item.parentId, tx); if (parent.ownerId !== actor) fail(404, "cloud_folder_unavailable"); if ((await this.ancestors(parent.id, actor, tx)).length >= 16) fail(409, "cloud_folder_depth"); }
      await this.active(actor, tx);
      await tx.$executeRawUnsafe(`INSERT INTO "CloudDriveFolderV1" ("id","ownerId","parentId","name","createdAt") VALUES (?,?,?,?,?)`, item.id, actor, item.parentId, item.name, item.createdAt);
    });
    return folderView(item, true);
  }
  async upload(actor: string, name: string, claimedMime: string, bytes: Buffer, folderId?: string) {
    await this.initialize(); await this.active(actor);
    if (!this.storage || !isFieldEncryptionEnabled()) fail(503, "private_cloud_not_configured");
    if (!safeName(name)) fail(400, "invalid_cloud_name");
    const mimeType = cloudDriveMime(bytes, claimedMime);
    const f: File = { id: randomUUID(), ownerId: actor, folderId: folderId ? identifier(folderId) : null, name: name.trim(), mimeType, byteCount: bytes.length, storageKey: "", digest: digest(bytes), status: "pending", createdAt: this.clock() };
    f.storageKey = prefix(actor) + f.id;
    await this.db.$transaction(async tx => {
      if (f.folderId) { const folder = await this.folder(f.folderId, tx); if (folder.ownerId !== actor) fail(404, "cloud_folder_unavailable"); await this.ancestors(folder.id, actor, tx); }
      await tx.$executeRawUnsafe(`INSERT INTO "CloudDriveQuotaV1" ("ownerId","bytes") VALUES (?,0) ON CONFLICT("ownerId") DO NOTHING`, actor);
      if (!await reserveCloudStorageBytes(tx, actor, bytes.length)) fail(413, "cloud_quota_exceeded");
      await tx.$executeRawUnsafe(`UPDATE "CloudDriveQuotaV1" SET "bytes"="bytes"+? WHERE "ownerId"=?`, bytes.length, actor);
      await tx.$executeRawUnsafe(`INSERT INTO "CloudDriveFileV1" ("id","ownerId","folderId","name","mimeType","byteCount","storageKey","digest","status","createdAt") VALUES (?,?,?,?,?,?,?,?,?,?)`, f.id, actor, f.folderId, f.name, mimeType, bytes.length, f.storageKey, f.digest, f.status, f.createdAt);
    });
    try {
      await this.storage!.put(f.storageKey, Buffer.from(encryptString(bytes.toString("base64"), { purpose: "cloud-drive", owner: actor, id: f.id })), "application/octet-stream");
      await this.db.$transaction(async tx => {
        await this.active(actor, tx); if (f.folderId) await this.ancestors(f.folderId, actor, tx);
        const changed = await tx.$executeRawUnsafe(`UPDATE "CloudDriveFileV1" SET "status"='ready' WHERE "id"=? AND "ownerId"=? AND "status"='pending'`, f.id, actor);
        if (changed !== 1) fail(409, "cloud_upload_revoked");
      });
      return fileView(f);
    } catch (error) {
      await this.db.$transaction(async tx => {
        const changed = await tx.$executeRawUnsafe(`UPDATE "CloudDriveFileV1" SET "status"='deleted' WHERE "id"=? AND "ownerId"=? AND "status" IN ('pending','ready')`, f.id, actor);
        if (changed) {
          await tx.$executeRawUnsafe(`UPDATE "CloudDriveQuotaV1" SET "bytes"=CASE WHEN "bytes">=? THEN "bytes"-? ELSE 0 END WHERE "ownerId"=?`, f.byteCount, f.byteCount, actor);
          await releaseCloudStorageBytes(tx, actor, f.byteCount);
        }
      });
      await this.storage!.delete(f.storageKey).catch(() => undefined); throw error;
    }
  }
  async grant(actor: string, resourceType: "file" | "folder", resourceId: string, recipientId: string, expiresAt: number) {
    await this.initialize(); await this.active(actor); recipientId = identifier(recipientId); await this.active(recipientId);
    const now = this.clock(); if (recipientId === actor || !Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > now + 7 * 86400000) fail(400, "invalid_cloud_share");
    const resource = resourceType === "folder" ? await this.folder(resourceId) : await this.file(resourceId);
    if (resource.ownerId !== actor) fail(404, "cloud_resource_unavailable");
    if (resourceType === "folder") await this.ancestors(resource.id, actor);
    const token = resourceType === "file" ? randomBytes(32).toString("base64url") : null;
    const item: Grant = { id: randomUUID(), ownerId: actor, recipientId, resourceId: resource.id, resourceType, tokenHash: token ? digest(token) : null, expiresAt, revokedAt: null, createdAt: now };
    await this.db.$executeRawUnsafe(`INSERT INTO "CloudDriveGrantV1" ("id","ownerId","recipientId","resourceId","resourceType","tokenHash","expiresAt","createdAt") VALUES (?,?,?,?,?,?,?,?)`, item.id, actor, recipientId, item.resourceId, resourceType, item.tokenHash, expiresAt, now);
    return { grant: grantView(item), ...(token ? { link: `oneway://cloud-share/${token}` } : {}) };
  }
  async grants(actor: string) {
    await this.initialize(); await this.active(actor);
    const rows = await this.db.$queryRawUnsafe<Grant[]>(`SELECT * FROM "CloudDriveGrantV1" WHERE "ownerId"=? ORDER BY "createdAt" DESC LIMIT 200`, actor);
    return rows.map(grantView);
  }
  async revoke(actor: string, id: string) {
    await this.initialize(); await this.active(actor);
    const changed = await this.db.$executeRawUnsafe(`UPDATE "CloudDriveGrantV1" SET "revokedAt"=? WHERE "id"=? AND "ownerId"=?`, this.clock(), identifier(id), actor);
    if (changed !== 1) fail(404, "cloud_share_unavailable");
  }
  async shared(actor: string) {
    await this.initialize(); await this.active(actor);
    const rows = await this.db.$queryRawUnsafe<Grant[]>(`SELECT * FROM "CloudDriveGrantV1" WHERE "recipientId"=? AND "resourceType"='folder' AND "revokedAt" IS NULL AND "expiresAt">? ORDER BY "createdAt" DESC LIMIT 200`, actor, this.clock());
    const items = [];
    for (const g of rows) { try { const folder = await this.folder(g.resourceId); await this.folderAccess(actor, folder); items.push(folderView(folder, false)); } catch (e) { if (!(e instanceof CloudDriveError)) throw e; } }
    return [...new Map(items.map(item => [item.id, item])).values()];
  }
  async download(actor: string, id: string, token?: string) {
    await this.initialize(); const file = await this.file(id); await this.fileAccess(actor, file, token);
    if (!this.storage || !isFieldEncryptionEnabled()) fail(503, "private_cloud_not_configured");
    const object = await this.storage!.read(file.storageKey); if (!object) fail(404, "cloud_file_unavailable");
    const chunks: Buffer[] = []; let total = 0;
    for await (const chunk of object!.stream) { const data = Buffer.from(chunk); total += data.length; if (total > CLOUD_DRIVE_MAX_FILE * 2) { object!.stream.destroy(); fail(503, "cloud_content_unavailable"); } chunks.push(data); }
    let data: Buffer;
    try { data = Buffer.from(decryptString(Buffer.concat(chunks).toString(), { purpose: "cloud-drive", owner: file.ownerId, id: file.id }), "base64"); }
    catch { return fail(503, "cloud_content_unavailable"); }
    if (data.length !== Number(file.byteCount) || digest(data) !== file.digest) fail(503, "cloud_content_unavailable");
    // Re-read after storage I/O: revoke, expiry, deletion and account disabling
    // while bytes were loading must prevent a response.
    const current = await this.file(file.id); await this.fileAccess(actor, current, token);
    return { file: fileView(current), data };
  }
  async openLink(actor: string, token: string) {
    await this.initialize(); await this.active(actor); if (!tokenPattern.test(token)) fail(404, "cloud_link_unavailable");
    const rows = await this.db.$queryRawUnsafe<Grant[]>(`SELECT * FROM "CloudDriveGrantV1" WHERE "tokenHash"=? AND "recipientId"=? AND "resourceType"='file' AND "revokedAt" IS NULL AND "expiresAt">?`, digest(token), actor, this.clock());
    if (rows.length !== 1) fail(404, "cloud_link_unavailable");
    return this.download(actor, rows[0].resourceId, token);
  }
  async deleteFile(actor: string, id: string) {
    await this.initialize(); await this.active(actor);
    const rows = await this.db.$queryRawUnsafe<File[]>(`SELECT * FROM "CloudDriveFileV1" WHERE "id"=? AND "ownerId"=? AND "status" IN ('ready','deleted')`, identifier(id), actor);
    const f = rows[0]; if (!f || f.storageKey !== prefix(actor) + f.id) fail(404, "cloud_file_unavailable");
    await this.db.$transaction(async tx => {
      const changed = await tx.$executeRawUnsafe(`UPDATE "CloudDriveFileV1" SET "status"='deleted' WHERE "id"=? AND "ownerId"=? AND "status"='ready'`, f.id, actor);
      if (changed) {
        await tx.$executeRawUnsafe(`UPDATE "CloudDriveQuotaV1" SET "bytes"=CASE WHEN "bytes">=? THEN "bytes"-? ELSE 0 END WHERE "ownerId"=?`, f.byteCount, f.byteCount, actor);
        await releaseCloudStorageBytes(tx, actor, f.byteCount);
      }
      await tx.$executeRawUnsafe(`UPDATE "CloudDriveGrantV1" SET "revokedAt"=? WHERE "ownerId"=? AND "resourceType"='file' AND "resourceId"=?`, this.clock(), actor, f.id);
    });
    if (!this.storage) fail(503, "cloud_deletion_pending");
    try { await this.storage!.delete(f.storageKey); }
    catch { return fail(503, "cloud_deletion_pending"); }
  }
  async deleteFolder(actor: string, id: string) {
    await this.initialize(); await this.active(actor); const folder = await this.folder(id); if (folder.ownerId !== actor) fail(404, "cloud_folder_unavailable");
    const contents = await this.list(actor, folder.id);
    if (contents.folders.length || contents.files.length) fail(409, "cloud_folder_not_empty");
    await this.db.$executeRawUnsafe(`UPDATE "CloudDriveFolderV1" SET "deletedAt"=? WHERE "id"=? AND "ownerId"=?`, this.clock(), folder.id, actor);
    await this.db.$executeRawUnsafe(`UPDATE "CloudDriveGrantV1" SET "revokedAt"=? WHERE "ownerId"=? AND "resourceId"=? AND "resourceType"='folder'`, this.clock(), actor, folder.id);
  }
  async purgeOwner(owner: string) {
    await this.initialize();
    // Include tombstones: if physical deletion failed during an earlier purge,
    // retry still needs its exact owner-bound storage key.
    const files = await this.db.$queryRawUnsafe<File[]>(`SELECT * FROM "CloudDriveFileV1" WHERE "ownerId"=?`, owner);
    if (files.length && !this.storage) fail(503, "cloud_deletion_pending");
    await this.db.$transaction(async tx => {
      await tx.$executeRawUnsafe(`UPDATE "CloudDriveFileV1" SET "status"='deleted' WHERE "ownerId"=?`, owner);
      await tx.$executeRawUnsafe(`UPDATE "CloudDriveFolderV1" SET "deletedAt"=? WHERE "ownerId"=?`, this.clock(), owner);
      await tx.$executeRawUnsafe(`UPDATE "CloudDriveGrantV1" SET "revokedAt"=? WHERE "ownerId"=? OR "recipientId"=?`, this.clock(), owner, owner);
      await tx.$executeRawUnsafe(`DELETE FROM "CloudDriveQuotaV1" WHERE "ownerId"=?`, owner);
      await tx.$executeRawUnsafe(`DELETE FROM "CloudStorageBudgetV1" WHERE "ownerId"=?`, owner);
    });
    for (const f of files) {
      if (f.storageKey !== prefix(owner) + f.id) fail(503, "cloud_deletion_pending");
      await this.storage!.delete(f.storageKey);
    }
    await this.db.$transaction(async tx => {
      await tx.$executeRawUnsafe(`DELETE FROM "CloudDriveFileV1" WHERE "ownerId"=?`, owner);
      await tx.$executeRawUnsafe(`DELETE FROM "CloudDriveFolderV1" WHERE "ownerId"=?`, owner);
      await tx.$executeRawUnsafe(`DELETE FROM "CloudDriveGrantV1" WHERE "ownerId"=? OR "recipientId"=?`, owner, owner);
    });
  }
  private async cleanupTombstones(owner: string) {
    if (!this.storage) return;
    const rows = await this.db.$queryRawUnsafe<File[]>(`SELECT * FROM "CloudDriveFileV1" WHERE "ownerId"=? AND "status"='deleted' LIMIT 20`, owner);
    for (const f of rows) {
      if (f.storageKey !== prefix(owner) + f.id) continue;
      try { await this.storage.delete(f.storageKey); await this.db.$executeRawUnsafe(`DELETE FROM "CloudDriveFileV1" WHERE "id"=? AND "ownerId"=? AND "status"='deleted'`, f.id, owner); }
      catch { /* Keep the tombstone and exact object binding for a later retry. */ }
    }
  }
}

export async function purgeCloudDriveOwner(db: PrismaClient, owner: string, storage?: ObjectStorage | null) {
  await new CloudDriveService(db, { storage }).purgeOwner(owner);
}

/** Account exports contain account-owned metadata and permissions only. Object
 * keys, encryption digests and raw/hashed link tokens are never exported. */
export async function exportCloudDriveOwner(db: PrismaClient, owner: string) {
  const service = new CloudDriveService(db, { storage: null }); await service.initialize();
  const [folders, files, grants] = await Promise.all([
    db.$queryRawUnsafe<Folder[]>(`SELECT * FROM "CloudDriveFolderV1" WHERE "ownerId"=? ORDER BY "createdAt" LIMIT 2001`, owner),
    db.$queryRawUnsafe<File[]>(`SELECT * FROM "CloudDriveFileV1" WHERE "ownerId"=? AND "status"='ready' ORDER BY "createdAt" LIMIT 2001`, owner),
    db.$queryRawUnsafe<Grant[]>(`SELECT * FROM "CloudDriveGrantV1" WHERE "ownerId"=? OR "recipientId"=? ORDER BY "createdAt" LIMIT 2001`, owner, owner),
  ]);
  return { folders: folders.slice(0, 2000).filter(f => f.deletedAt === null).map(f => folderView(f, true)), files: files.slice(0, 2000).map(fileView), grants: grants.slice(0, 2000).map(grantView), truncated: [folders, files, grants].some(rows => rows.length > 2000) };
}
