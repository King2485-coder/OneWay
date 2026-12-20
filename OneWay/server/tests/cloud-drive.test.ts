import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { PrismaClient } from "@prisma/client";
import { cloudDriveRouter } from "../src/routes/cloudDrive";
import { cloudMediaRouter } from "../src/routes/cloudMedia";
import { CloudDriveService, CLOUD_DRIVE_QUOTA, cloudDriveMime, exportCloudDriveOwner } from "../src/services/CloudDriveService";

process.env.FIELD_ENCRYPTION_ENABLED = "true";
process.env.FIELD_ENCRYPTION_MASTER_KEY_BASE64 = randomBytes(32).toString("base64");
const alice = "11111111-1111-4111-8111-111111111111", bob = "22222222-2222-4222-8222-222222222222", carol = "33333333-3333-4333-8333-333333333333";
async function fixture(t: any) {
  const dir = await mkdtemp(join(tmpdir(), "oneway-drive-")), prisma = new PrismaClient({ datasources: { db: { url: `file:${join(dir, "test.db")}` } } });
  await prisma.$executeRawUnsafe(`CREATE TABLE "User" ("id" TEXT PRIMARY KEY,"accountStatus" TEXT NOT NULL)`);
  await prisma.$executeRawUnsafe(`CREATE TABLE "CloudFile" ("id" TEXT PRIMARY KEY,"ownerId" TEXT,"name" TEXT,"mimeType" TEXT,"byteCount" INTEGER,"storageKey" TEXT,"encrypted" BOOLEAN,"createdAt" DATETIME,"updatedAt" DATETIME)`);
  for (const owner of [alice, bob, carol]) await prisma.$executeRawUnsafe(`INSERT INTO "User" VALUES (?,'active')`, owner);
  const objects = new Map<string, Buffer>(); let now = Date.parse("2026-12-16T12:00:00Z"), reads = 0;
  const hooks: { read?: () => Promise<void>; put?: () => Promise<void> } = {};
  const storage = {
    put: async (key: string, bytes: Buffer) => { await hooks.put?.(); objects.set(key, bytes); return { key, bytes: bytes.length }; },
    read: async (key: string) => { reads++; await hooks.read?.(); const bytes = objects.get(key); return bytes ? { stream: Readable.from(bytes), bytes: bytes.length, contentType: "application/octet-stream" } : null; },
    delete: async (key: string) => { objects.delete(key); },
    presignedUploadUrl: async () => assert.fail("No direct storage link is allowed"), presignedDownloadUrl: async () => assert.fail("No direct storage link is allowed")
  };
  const service = new CloudDriveService(prisma, { storage, clock: () => now }); await service.initialize();
  const app = express(); app.use(express.json({ limit: "32kb" }));
  app.use("/drive", cloudDriveRouter({ prisma, storage, clock: () => now, authenticate: (req, res, next) => { const actor = req.header("x-test-owner"); if (!actor) { res.status(401).end(); return; } (req as any).userId = actor; next(); } }));
  app.use("/legacy", cloudMediaRouter({ prisma, storage, authenticate: (req, res, next) => { const actor = req.header("x-test-owner"); if (!actor) { res.status(401).end(); return; } (req as any).userId = actor; next(); } }));
  const server = app.listen(0, "127.0.0.1"); await new Promise<void>(r => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as any).port}/drive`;
  const request = (path: string, owner = alice, method = "GET", body?: unknown) => fetch(base + path, { method, headers: { "x-test-owner": owner, ...(body === undefined ? {} : { "Content-Type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); await prisma.$disconnect(); await rm(dir, { recursive: true, force: true }); });
  return { prisma, objects, hooks, service, request, base, clock: () => now, advance: (ms: number) => { now += ms; }, reads: () => reads };
}

// Match the native client's CRLF multipart body, including its optional
// folderId field before the single file part. Service-only upload tests do not
// exercise the HTTP multipart parser.
type NativeUploadPart = { name: string; value: string | Buffer; filename?: string; mimeType?: string };
function nativeUploadBody(parts: NativeUploadPart[]) {
  const boundary = "OneWayNativeCloudUploadRegression";
  const chunks: Buffer[] = [];
  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"${part.filename ? `; filename="${part.filename}"` : ""}\r\n${part.mimeType ? `Content-Type: ${part.mimeType}\r\n` : ""}\r\n`));
    chunks.push(Buffer.isBuffer(part.value) ? part.value : Buffer.from(part.value));
    chunks.push(Buffer.from("\r\n"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}
const nativeFixtureBytes = Buffer.from("Private OneWay QA147 fixture.\nNo customer data.\nSaved text must match after upload and download.\n");
const nativeFixturePart: NativeUploadPart = { name: "file", value: nativeFixtureBytes, filename: "QA147-20261216-CLOUD.txt", mimeType: "text/plain" };

test("HTTP Cloud multipart accepts native root and in-folder uploads and preserves bytes", async t => {
  const f = await fixture(t), folder = await f.service.createFolder(alice, "Native folder upload");
  assert.equal(nativeFixtureBytes.length, 97);
  const uploads: [string, string | undefined, NativeUploadPart[]][] = [
    ["root", undefined, [nativeFixturePart]],
    ["native folder-first", folder.id, [{ name: "folderId", value: folder.id }, nativeFixturePart]],
    ["file-first", folder.id, [nativeFixturePart, { name: "folderId", value: folder.id }]]
  ];
  for (const [label, folderId, parts] of uploads) {
    const upload = nativeUploadBody(parts);
    const response = await fetch(f.base + "/files", { method: "POST", headers: { "x-test-owner": alice, "Content-Type": upload.contentType }, body: upload.body });
    const result = await response.json() as any;
    assert.equal(response.status, 201, `${label} upload: ${JSON.stringify(result)}`);
    assert.equal(result.file.folderId, folderId ?? null);
    assert.equal(result.file.name, nativeFixturePart.filename);
    assert.equal(result.file.mimeType, "text/plain");
    assert.equal(result.file.byteCount, nativeFixtureBytes.length);
    const saved = await f.request(`/files/${result.file.id}/content`);
    assert.equal(saved.status, 200); assert.deepEqual(Buffer.from(await saved.arrayBuffer()), nativeFixtureBytes);
  }
  assert.equal((await f.service.list(alice)).files.length, 1);
  assert.equal((await f.service.list(alice, folder.id)).files.length, 2);
  assert.equal(f.objects.size, 3);
});

test("HTTP Cloud multipart rejects extra, duplicate, unexpected and missing parts before storing files", async t => {
  const f = await fixture(t), folder = await f.service.createFolder(alice, "Rejected multipart");
  const folderPart: NativeUploadPart = { name: "folderId", value: folder.id };
  const cases: [string, NativeUploadPart[]][] = [
    ["unexpected field", [{ name: "ownerId", value: alice }, nativeFixturePart]],
    ["extra field", [folderPart, nativeFixturePart, { name: "extra", value: "no" }]],
    ["duplicate folderId", [folderPart, folderPart, nativeFixturePart]],
    ["duplicate file", [nativeFixturePart, nativeFixturePart]],
    ["unexpected file field", [{ ...nativeFixturePart, name: "other" }]],
    ["malformed folderId", [{ name: "folderId", value: "not-a-uuid" }, nativeFixturePart]],
    ["missing file", [folderPart]]
  ];
  for (const [label, parts] of cases) {
    const upload = nativeUploadBody(parts);
    const response = await fetch(f.base + "/files", { method: "POST", headers: { "x-test-owner": alice, "Content-Type": upload.contentType }, body: upload.body });
    assert.equal(response.status, 400, label);
    assert.equal(f.objects.size, 0, label);
    assert.equal((await f.service.list(alice, folder.id)).files.length, 0, label);
  }
  // A non-form part is normally skipped by Busboy; it must still count
  // toward the retained multipart bound rather than permitting extra payloads.
  const skipped = nativeUploadBody([folderPart, nativeFixturePart]);
  const boundary = skipped.contentType.split("boundary=")[1], closing = Buffer.from(`--${boundary}--\r\n`);
  const thirdPart = Buffer.from(`--${boundary}\r\nContent-Disposition: attachment\r\n\r\nunexpected\r\n`);
  const extraPartResponse = await fetch(f.base + "/files", { method: "POST", headers: { "x-test-owner": alice, "Content-Type": skipped.contentType }, body: Buffer.concat([skipped.body.subarray(0, -closing.length), thirdPart, closing]) });
  assert.equal(extraPartResponse.status, 400);
  assert.equal(f.objects.size, 0);
  assert.equal((await f.service.list(alice, folder.id)).files.length, 0);
  const valid = nativeUploadBody([folderPart, nativeFixturePart]);
  const recovered = await fetch(f.base + "/files", { method: "POST", headers: { "x-test-owner": alice, "Content-Type": valid.contentType }, body: valid.body });
  assert.equal(recovered.status, 201, "rejected requests must release the per-owner pending gate");
  assert.equal((await f.service.list(alice, folder.id)).files.length, 1);
  assert.equal(f.objects.size, 1);
});

test("HTTP Cloud native folder uploads keep authentication, owner, MIME, size and quota gates", async t => {
  const f = await fixture(t), folder = await f.service.createFolder(alice, "Guarded native upload");
  const folderPart: NativeUploadPart = { name: "folderId", value: folder.id };
  const post = async (owner: string | undefined, file = nativeFixturePart) => {
    const upload = nativeUploadBody([folderPart, file]);
    return fetch(f.base + "/files", { method: "POST", headers: { ...(owner ? { "x-test-owner": owner } : {}), "Content-Type": upload.contentType }, body: upload.body });
  };
  assert.equal((await post(undefined)).status, 401);
  assert.equal((await post(bob)).status, 404);
  assert.equal((await post(alice, { ...nativeFixturePart, value: Buffer.from([255, 0, 255]) })).status, 400);
  assert.equal((await post(alice, { ...nativeFixturePart, value: Buffer.alloc(20 * 1024 * 1024 + 1, 97) })).status, 413);
  await f.prisma.$executeRawUnsafe(`INSERT INTO "CloudStorageBudgetV1" ("ownerId","bytes") VALUES (?,?) ON CONFLICT("ownerId") DO UPDATE SET "bytes"=?`, alice, CLOUD_DRIVE_QUOTA, CLOUD_DRIVE_QUOTA);
  assert.equal((await post(alice)).status, 413);
  assert.equal(f.objects.size, 0);
  assert.equal((await f.service.list(alice, folder.id)).files.length, 0);
});

test("Drive persists real encrypted documents, names no storage URL, and denies cross-owner downloads", async t => {
  const f = await fixture(t), bytes = Buffer.from("%PDF-1.7\nprivate test document\n%%EOF");
  const form = new FormData(); form.set("file", new Blob([bytes], { type: "application/pdf" }), "private.pdf");
  const response = await fetch(f.base + "/files", { method: "POST", headers: { "x-test-owner": alice }, body: form }); assert.equal(response.status, 201);
  const { file } = await response.json() as any; assert.equal(file.byteCount, bytes.length); assert.equal(file.storageKey, undefined);
  assert.equal(f.objects.size, 1); const encrypted = [...f.objects.values()][0]; assert.equal(encrypted.includes(bytes), false); assert.equal(encrypted.includes(Buffer.from(bytes.toString("base64"))), false);
  const own = await f.request(`/files/${file.id}/content`); assert.equal(own.status, 200); assert.deepEqual(Buffer.from(await own.arrayBuffer()), bytes);
  assert.match(own.headers.get("content-disposition") ?? "", /^attachment;/); assert.equal(own.headers.get("content-type"), "application/octet-stream"); assert.match(own.headers.get("cache-control") ?? "", /no-store/);
  assert.equal((await f.request(`/files/${file.id}/content`, bob)).status, 404);
  assert.equal((await fetch(f.base + `/files/${file.id}/content`)).status, 401);
  const recreated = new CloudDriveService(f.prisma, { storage: f.service.storage, clock: f.clock }); assert.equal((await recreated.list(alice)).files[0].id, file.id);
});

test("shared folders explicitly grant read access to descendants, never writes, and revoke immediately", async t => {
  const f = await fixture(t), folder = await f.service.createFolder(alice, "Shared docs"), child = await f.service.createFolder(alice, "Child", folder.id);
  const file = await f.service.upload(alice, "notes.txt", "text/plain", Buffer.from("only for Bob"), child.id);
  assert.equal((await f.request(`/items?folderId=${folder.id}`, bob)).status, 404);
  const shared = await f.service.grant(alice, "folder", folder.id, bob, f.clock() + 3600000); assert.equal(shared.link, undefined);
  assert.equal((await f.service.shared(bob))[0].id, folder.id); assert.equal((await f.service.list(bob, child.id)).writable, false);
  assert.equal((await f.service.download(bob, file.id)).data.toString(), "only for Bob");
  await assert.rejects(f.service.createFolder(bob, "Stolen child", folder.id), (e: any) => e.status === 404);
  await assert.rejects(f.service.upload(bob, "bad.txt", "text/plain", Buffer.from("x"), folder.id), (e: any) => e.status === 404);
  await assert.rejects(f.service.grant(bob, "folder", folder.id, carol, f.clock() + 10000), (e: any) => e.status === 404);
  await f.service.revoke(alice, shared.grant.id);
  assert.equal((await f.request(`/files/${file.id}/content`, bob)).status, 404); assert.equal((await f.service.shared(bob)).length, 0);
  assert.equal((await f.request(`/grants/${shared.grant.id}`, bob, "DELETE")).status, 404);
});

test("expiring links are hashed, recipient-bound, revocable and never anonymous bearer access", async t => {
  const f = await fixture(t), file = await f.service.upload(alice, "report.md", "text/markdown", Buffer.from("# confidential"));
  const g = await f.service.grant(alice, "file", file.id, bob, f.clock() + 10000), token = g.link!.split("/").pop()!;
  assert.equal(token.length, 43);
  const stored = await f.prisma.$queryRawUnsafe<any[]>(`SELECT * FROM "CloudDriveGrantV1" WHERE "id"=?`, g.grant.id); assert.notEqual(stored[0].tokenHash, token); assert.equal(JSON.stringify(stored, (_key, value) => typeof value === "bigint" ? value.toString() : value).includes(token), false);
  assert.equal((await f.request("/links/open", bob, "POST", { token })).status, 200);
  assert.equal((await f.request("/links/open", carol, "POST", { token })).status, 404);
  assert.equal((await f.request("/links/open", alice, "POST", { token })).status, 404);
  assert.equal((await f.request(`/files/${file.id}/content`, bob)).status, 404);
  assert.equal((await fetch(f.base + "/links/open", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }) })).status, 401);
  f.advance(10000); assert.equal((await f.request("/links/open", bob, "POST", { token })).status, 404);
  const other = await f.service.grant(alice, "file", file.id, bob, f.clock() + 10000); await f.service.revoke(alice, other.grant.id);
  assert.equal((await f.request("/links/open", bob, "POST", { token: other.link!.split("/").pop() })).status, 404);
});

test("account disabling, deleted folders and revoke during storage I/O stop fresh bytes", async t => {
  const f = await fixture(t), folder = await f.service.createFolder(alice, "Private"), file = await f.service.upload(alice, "a.txt", "text/plain", Buffer.from("secret"), folder.id);
  const g = await f.service.grant(alice, "folder", folder.id, bob, f.clock() + 10000);
  f.hooks.read = async () => { await f.service.revoke(alice, g.grant.id); f.hooks.read = undefined; };
  assert.equal((await f.request(`/files/${file.id}/content`, bob)).status, 404);
  await f.service.grant(alice, "folder", folder.id, bob, f.clock() + 10000);
  await f.prisma.$executeRawUnsafe(`UPDATE "User" SET "accountStatus"='disabled' WHERE "id"=?`, alice);
  assert.equal((await f.request(`/files/${file.id}/content`, bob)).status, 403);
  await f.prisma.$executeRawUnsafe(`UPDATE "User" SET "accountStatus"='active' WHERE "id"=?`, alice);
  await f.prisma.$executeRawUnsafe(`UPDATE "CloudDriveFolderV1" SET "deletedAt"=? WHERE "id"=?`, f.clock(), folder.id);
  assert.equal((await f.request(`/files/${file.id}/content`, bob)).status, 404);
});

test("file integrity, resource paths, metadata shape, format limits and quota fail closed", async t => {
  const f = await fixture(t);
  assert.equal((await f.request("/folders", alice, "POST", { name: "../escape" })).status, 400);
  assert.equal((await f.request("/folders", alice, "POST", { name: "valid", ownerId: bob })).status, 400);
  assert.equal((await f.request("/grants", alice, "POST", { resourceType: "file", resourceId: alice, recipientId: bob, expiresAt: new Date(f.clock() + 8 * 86400000).toISOString() })).status, 400);
  assert.throws(() => cloudDriveMime(Buffer.from("not PDF"), "application/pdf")); assert.throws(() => cloudDriveMime(Buffer.from("fake image"), "image/png")); assert.throws(() => cloudDriveMime(Buffer.from([255, 0, 255]), "text/plain"));
  assert.equal(cloudDriveMime(Buffer.from("<script>untrusted</script>"), "text/html"), "application/octet-stream");
  const file = await f.service.upload(alice, "file.txt", "text/plain", Buffer.from("okay")), storedKey = [...f.objects.keys()][0];
  f.objects.set(storedKey, Buffer.from("altered")); assert.equal((await f.request(`/files/${file.id}/content`)).status, 503);
  await f.prisma.$executeRawUnsafe(`UPDATE "CloudDriveFileV1" SET "storageKey"='../secret' WHERE "id"=?`, file.id); const reads = f.reads();
  assert.equal((await f.request(`/files/${file.id}/content`)).status, 404); assert.equal(f.reads(), reads);
  await f.prisma.$executeRawUnsafe(`UPDATE "CloudStorageBudgetV1" SET "bytes"=? WHERE "ownerId"=?`, CLOUD_DRIVE_QUOTA - 1, alice);
  await assert.rejects(f.service.upload(alice, "overflow.txt", "text/plain", Buffer.from("xx")), (e: any) => e.status === 413);
});

test("legacy media and Drive share atomic reservations and storage failures return their quota", async t => {
  const f = await fixture(t), png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+yY7sAAAAASUVORK5CYII=", "base64");
  const legacy = async () => {
    const form = new FormData(); form.set("file", new Blob([png], { type: "image/png" }), "photo.png");
    return fetch(f.base.replace("/drive", "/legacy") + "/files/upload", { method: "POST", headers: { "x-test-owner": alice }, body: form });
  };
  f.hooks.put = async () => { throw new Error("Fictional object storage failure"); };
  await assert.rejects(f.service.upload(alice, "failed.txt", "text/plain", Buffer.from("failed")));
  assert.equal((await legacy()).status, 503);
  let budget = await f.prisma.$queryRawUnsafe<any[]>(`SELECT * FROM "CloudStorageBudgetV1" WHERE "ownerId"=?`, alice); assert.equal(Number(budget[0].bytes), 0);
  f.hooks.put = undefined;
  await f.prisma.$executeRawUnsafe(`UPDATE "CloudStorageBudgetV1" SET "bytes"=? WHERE "ownerId"=?`, CLOUD_DRIVE_QUOTA - png.length, alice);
  const results = await Promise.all([legacy(), f.request("/files", alice, "POST", {})]);
  assert.equal(results[0].status, 201); assert.equal(results[1].status, 400);
  await assert.rejects(f.service.upload(alice, "full.txt", "text/plain", Buffer.from("x")), (e: any) => e.status === 413);
  await f.prisma.$executeRawUnsafe(`UPDATE "CloudStorageBudgetV1" SET "bytes"=? WHERE "ownerId"=?`, CLOUD_DRIVE_QUOTA - png.length, alice);
  const drive = async () => { const form = new FormData(); form.set("file", new Blob([Buffer.alloc(png.length, 97)], { type: "text/plain" }), "race.txt"); return fetch(f.base + "/files", { method: "POST", headers: { "x-test-owner": alice }, body: form }); };
  const race = await Promise.all([legacy(), drive()]); assert.deepEqual(race.map(r => r.status).sort(), [201, 413]);
  budget = await f.prisma.$queryRawUnsafe<any[]>(`SELECT * FROM "CloudStorageBudgetV1" WHERE "ownerId"=?`, alice); assert.equal(Number(budget[0].bytes), CLOUD_DRIVE_QUOTA);
});

test("delete and owner purge revoke access and remove only that owner's encrypted objects", async t => {
  const f = await fixture(t), a = await f.service.upload(alice, "a.txt", "text/plain", Buffer.from("alice")), b = await f.service.upload(bob, "b.txt", "text/plain", Buffer.from("bob"));
  const g = await f.service.grant(alice, "file", a.id, bob, f.clock() + 10000);
  await f.service.deleteFile(alice, a.id); assert.equal(f.objects.size, 1); assert.equal((await f.request("/links/open", bob, "POST", { token: g.link!.split("/").pop() })).status, 404);
  const next = await f.service.upload(alice, "next.txt", "text/plain", Buffer.from("next"));
  await f.prisma.$executeRawUnsafe(`UPDATE "User" SET "accountStatus"='disabled' WHERE "id"=?`, alice);
  await f.service.purgeOwner(alice); assert.equal(f.objects.size, 1); assert.equal((await f.service.download(bob, b.id)).data.toString(), "bob");
  assert.equal((await f.request(`/files/${next.id}/content`)).status, 404);
});


test("account export omits storage secrets and purge retains the exact deletion binding after storage failure",async t=>{
  const f=await fixture(t), file=await f.service.upload(alice,"private.txt","text/plain",Buffer.from("private bytes"));
  const grant=await f.service.grant(alice,"file",file.id,bob,f.clock()+10000);
  const exported=JSON.stringify(await exportCloudDriveOwner(f.prisma,alice));
  assert.ok(exported.includes("private.txt"));
  for(const secret of ["storageKey","tokenHash","digest",grant.link!.split("/").pop()!,[...f.objects.keys()][0]])assert.equal(exported.includes(secret),false);
  const remove=f.service.storage!.delete; let failed=true;
  f.service.storage!.delete=async key=>{if(failed)throw Error("fictional deletion outage");await remove(key)};
  await assert.rejects(f.service.purgeOwner(alice),/fictional deletion outage/);
  const rows=await f.prisma.$queryRawUnsafe<any[]>(`SELECT * FROM "CloudDriveFileV1" WHERE "ownerId"=?`,alice);
  assert.equal(rows.length,1);assert.equal(rows[0].status,"deleted");assert.ok(rows[0].storageKey);assert.equal(f.objects.size,1);
  assert.equal((await f.request("/links/open",bob,"POST",{token:grant.link!.split("/").pop()})).status,404);
  failed=false;await f.service.purgeOwner(alice);await f.service.purgeOwner(alice);assert.equal(f.objects.size,0);
  assert.equal((await f.prisma.$queryRawUnsafe<any[]>(`SELECT * FROM "CloudDriveFileV1" WHERE "ownerId"=?`,alice)).length,0);
});
