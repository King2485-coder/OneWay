import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import express from "express";
import { PrismaClient } from "@prisma/client";
import { accountProfilesRouter } from "../src/routes/accountProfiles";
import { socialRouter } from "../src/routes/social";
import { setGhostMode } from "../src/services/AccountVisibility";
import { profilePreferences, profilePreferencesKey, updateProfilePreferences } from "../src/services/AccountProfiles";

const directory = mkdtempSync(join(tmpdir(), "oneway-account-profiles-test-"));
const database = `file:${join(directory, "profiles.db")}`;
const prisma = new PrismaClient({ datasources: { db: { url: database } } });
let server: ReturnType<express.Express["listen"]>, base: string;
let held = false, enterDeferred: (() => void) | null = null, releaseDeferred: Promise<void> | null = null;
const db = new Proxy(prisma, { get(target, property) {
  if (property === "$transaction") return async (...args: unknown[]) => {
    if (enterDeferred) { const entered = enterDeferred; enterDeferred = null; entered(); await releaseDeferred; }
    return (target.$transaction as any)(...args);
  };
  const value = Reflect.get(target, property);
  return typeof value === "function" ? value.bind(target) : value;
} });
const authenticate: express.RequestHandler = (req, res, next) => {
  const userId = req.header("x-test-user");
  if (!userId) { res.status(401).end(); return; }
  (req as any).userId = userId; next();
};

before(async () => {
  writeFileSync(join(directory, "profiles.db"), "");
  const setup = spawnSync(process.execPath, [resolve("node_modules/prisma/build/index.js"), "db", "push", "--skip-generate", "--schema", "prisma/schema.prisma"], { cwd: resolve("."), env: { ...process.env, DATABASE_URL: database }, encoding: "utf8" });
  assert.equal(setup.status, 0, setup.stderr);
  await prisma.$executeRawUnsafe('CREATE TABLE "PrivacySetting" ("id" TEXT PRIMARY KEY, "userId" TEXT, "key" TEXT, "value" TEXT, "updatedAt" DATETIME NOT NULL, UNIQUE("userId","key"))');
  const app = express(); app.use(express.json());
  const standardMutations = { mode: "configured", wrapAuthenticatedOwnerHandler: (action: express.RequestHandler) => async (req: express.Request, res: express.Response, next: express.NextFunction) => { held = true; try { return await action(req, res, next); } finally { held = false; } } } as any;
  app.use("/api/account/profiles", accountProfilesRouter({ prisma: db, authenticate, standardMutations }));
  app.use("/api/social", socialRouter({ prisma, authenticate, storage: null, enabled: () => true }));
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(500).json({ error: "test_server_error" }); });
  server = app.listen(0, "127.0.0.1"); await new Promise<void>(done => server.once("listening", done));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});
after(async () => { if (server) await new Promise<void>(done => server.close(() => done())); await prisma.$disconnect(); rmSync(directory, { recursive: true, force: true }); });

async function call(userId: string | null, path = "/api/account/profiles", method = "GET", body?: unknown) {
  const response = await fetch(base + path, { method, headers: { ...(userId ? { "x-test-user": userId } : {}), "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text(); return { status: response.status, cache: response.headers.get("cache-control"), data: text ? JSON.parse(text) : null };
}
const prefs = (id: string, body: unknown) => call(id, "/api/account/profiles", "PATCH", body);
async function user(label: string) {
  const id = "profiles-test-" + label;
  await prisma.user.create({ data: { id, displayName: "PRIVATE ACCOUNT NAME", email: id + "@private.test", passwordHash: "SECRET-HASH" } });
  return id;
}
async function personal(id: string, handle: string, discoverable = true) {
  await prisma.socialProfile.create({ data: { userId: id, handle, displayName: "Personal " + handle, discoverable } });
}
async function business(id: string, handle: string, discoverable = true) {
  return call(id, "/api/account/profiles/business", "PUT", { handle, displayName: "Business " + handle, bio: "Public description", industry: "Testing", discoverable });
}

test("profile management requires an active authenticated account and never trusts client ownership", async () => {
  const owner = await user("auth");
  assert.equal((await call(null)).status, 401);
  assert.equal((await call("unknown")).status, 401);
  assert.equal((await prefs(owner, { mode: "both", userId: "another-account" })).status, 400);
  assert.equal((await call(owner, "/api/account/profiles/business", "PUT", { handle: "auth_biz", displayName: "Business", userId: "another-account" })).status, 400);
  await prisma.user.update({ where: { id: owner }, data: { accountStatus: "suspended" } });
  assert.equal((await call(owner)).status, 401);
});

test("legacy defaults distinguish empty automatic business setup from meaningful identity without writing preferences", async () => {
  const empty = await user("empty"), both = await user("legacyboth"), onlyBusiness = await user("legacybusiness");
  await prisma.businessPresence.create({ data: { userId: empty } });
  await prisma.businessPresence.create({ data: { userId: both, businessName: "Existing shop" } });
  await prisma.businessPresence.create({ data: { userId: onlyBusiness, businessName: "Existing business" } });
  await personal(both, "legacy_personal");
  const before = await prisma.$queryRawUnsafe<any[]>('SELECT * FROM "PrivacySetting"');
  for (const [owner, mode] of [[empty, "personal"], [both, "both"], [onlyBusiness, "business"]]) {
    const result = await call(owner);
    assert.equal(result.status, 200); assert.equal(result.data.mode, mode); assert.equal(result.cache, "private, no-store");
    assert.equal(result.data.showBusinessOnPersonal, false); assert.equal(result.data.showPersonalOnBusiness, false);
    assert.equal(result.data.businessProfile, null);
  }
  assert.deepEqual(await prisma.$queryRawUnsafe('SELECT * FROM "PrivacySetting"'), before);
});

test("all three modes persist; patches preserve omitted independent switches and reject malformed values", async () => {
  const owner = await user("modes");
  for (const mode of ["personal", "business", "both"]) {
    assert.equal((await prefs(owner, { mode })).status, 200);
    assert.equal((await call(owner)).data.mode, mode);
  }
  await prefs(owner, { showBusinessOnPersonal: true });
  const result = await prefs(owner, { showPersonalOnBusiness: true });
  assert.equal(result.data.mode, "both"); assert.equal(result.data.showBusinessOnPersonal, true); assert.equal(result.data.showPersonalOnBusiness, true);
  assert.equal((await prefs(owner, { mode: "all" })).status, 400);
  assert.equal((await prefs(owner, { showBusinessOnPersonal: "true" })).status, 400);
  assert.equal((await prefs(owner, { unrelated: true })).status, 400);
  assert.equal((await call(owner)).data.showBusinessOnPersonal, true);
});

test("business identity creation is free, private by default, unique and independent of enrollment or paid setup", async () => {
  const owner = await user("business"), other = await user("otherbusiness");
  const created = await call(owner, "/api/account/profiles/business", "PUT", { handle: "Free-Biz", displayName: "Free Business" });
  assert.equal(created.status, 200); assert.equal(created.data.profile.handle, "free-biz"); assert.equal(created.data.profile.discoverable, false);
  assert.equal((await call(owner)).data.mode, "personal");
  assert.equal((await business(other, "free-biz")).status, 409);
  assert.equal((await business(other, "other-unique")).status, 200);
  assert.equal((await business(other, "free-biz")).status, 409);
  assert.equal((await call(other)).data.businessProfile.handle, "other-unique");
  assert.equal((await business(other, "admin")).status, 409);
  assert.equal((await business(other, "x")).status, 400);
  assert.equal((await business(other, "bad handle")).status, 400);
  assert.equal(await prisma.businessPresence.count({ where: { userId: owner } }), 0);
  assert.equal(await prisma.storefront.count({ where: { ownerId: owner } }), 0);
  assert.doesNotMatch(JSON.stringify(created.data), /SECRET-HASH|private.test|PRIVATE ACCOUNT NAME|planId|aiReceptionist/);
});

test("four cross-profile visibility combinations are independent, server filtered and stable after re-fetch", async () => {
  const owner = await user("links"), viewer = await user("viewer");
  await personal(owner, "links_personal"); assert.equal((await business(owner, "links-business")).status, 200);
  for (const showBusinessOnPersonal of [false, true]) for (const showPersonalOnBusiness of [false, true]) {
    await prefs(owner, { mode: "both", showBusinessOnPersonal, showPersonalOnBusiness });
    const social = await call(viewer, "/api/social/profiles/links_personal");
    const publicBusiness = await call(viewer, "/api/account/profiles/business/links-business");
    assert.equal(social.status, 200); assert.equal(publicBusiness.status, 200);
    assert.equal(Boolean(social.data.profile.linkedBusinessProfile), showBusinessOnPersonal);
    assert.equal(Boolean(publicBusiness.data.profile.linkedPersonalProfile), showPersonalOnBusiness);
    assert.equal((await call(owner)).data.showBusinessOnPersonal, showBusinessOnPersonal);
    assert.equal((await call(owner)).data.showPersonalOnBusiness, showPersonalOnBusiness);
  }
  await prefs(owner, { showBusinessOnPersonal: false, showPersonalOnBusiness: false });
  assert.equal((await call(viewer, "/api/social/profiles/links_personal")).data.profile.linkedBusinessProfile, null);
  assert.equal((await call(viewer, "/api/account/profiles/business/links-business")).data.profile.linkedPersonalProfile, null);
});

test("business-only hides personal profile, posts, direct account/contact resolution, discovery and later writes; owner data remains", async () => {
  const owner = await user("hiddenpersonal"), viewer = await user("hiddenviewer");
  await personal(owner, "hidden_personal"); await personal(viewer, "hidden_viewer"); await business(owner, "visible-business");
  const post = await prisma.socialPost.create({ data: { authorId: owner, body: "Existing public post", audience: "public" } });
  const otherPost = await prisma.socialPost.create({ data: { authorId: viewer, body: "Another public post", audience: "public" } });
  const comment = await prisma.socialComment.create({ data: { postId: otherPost.id, authorId: owner, body: "Previously public comment", kind: "text" } });
  await prefs(owner, { mode: "business" });
  for (const path of ["/profiles/hidden_personal", "/profiles/by-user/" + owner, "/profiles/by-contact/" + owner, "/posts/" + post.id, "/profiles/hidden_personal/media/avatar?v=old"]) assert.equal((await call(viewer, "/api/social" + path)).status, 404, path);
  assert.equal((await call(viewer, "/api/social/people?q=hidden_personal")).data.profiles.length, 0);
  assert.equal((await call(viewer, "/api/social/feed?mode=discover")).data.posts.some((p: any) => p.id === post.id), false);
  assert.equal((await call(owner, "/api/social/me")).data.profile.handle, "hidden_personal");
  assert.equal((await call(owner, "/api/social/posts", "POST", { body: "New post", audience: "public" })).status, 409);
  assert.equal((await call(owner, "/api/social/posts/" + post.id, "PATCH", { body: "Changed", expectedBody: post.body, expectedAudience: "public" })).status, 409);
  assert.equal((await call(viewer, "/api/social/posts/" + otherPost.id + "/comments")).data.comments.some((c: any) => c.id === comment.id), false);
  assert.equal((await call(owner, "/api/social/posts/" + otherPost.id + "/comments", "POST", { body: "Should not publish personal comment", clientId: randomUUID() })).status, 409);
  await prefs(owner, { mode: "both" });
  assert.equal((await call(viewer, "/api/social/profiles/hidden_personal")).status, 200);
  assert.equal((await prisma.socialPost.findUnique({ where: { id: post.id } }))?.body, post.body);
});

test("personal-only hides existing business without deleting it; omitted legacy social saves preserve settings", async () => {
  const owner = await user("hidebusiness"), viewer = await user("hidebusinessviewer");
  await personal(owner, "hide_business_personal"); await business(owner, "hidden-business");
  await prefs(owner, { mode: "both", showBusinessOnPersonal: true, showPersonalOnBusiness: true });
  await prefs(owner, { mode: "personal" });
  assert.equal((await call(viewer, "/api/account/profiles/business/hidden-business")).status, 404);
  assert.equal((await call(viewer, "/api/social/profiles/hide_business_personal")).data.profile.linkedBusinessProfile, null);
  assert.equal((await call(owner)).data.businessProfile.handle, "hidden-business");
  assert.equal((await call(owner, "/api/social/me", "PUT", { handle: "hide_business_personal", displayName: "Edited personal", discoverable: true })).status, 200);
  const result = await call(owner); assert.equal(result.data.mode, "personal"); assert.equal(result.data.showBusinessOnPersonal, true); assert.equal(result.data.showPersonalOnBusiness, true);
});

test("discovery requires two literal query characters, business enrollment and independent explicit discoverability", async () => {
  const owner = await user("directory"), viewer = await user("directoryviewer");
  await business(owner, "directory-biz"); await prefs(owner, { mode: "business" });
  assert.equal((await call(viewer, "/api/account/profiles/business?q=d")).data.profiles.length, 0);
  assert.equal((await call(viewer, "/api/account/profiles/business?q=%25%25")).data.profiles.length, 0);
  assert.equal((await call(viewer, "/api/account/profiles/business?q=directory")).data.profiles[0].handle, "directory-biz");
  assert.equal((await call(viewer, "/api/account/profiles/business?q=directory")).data.profiles[0].linkedPersonalProfile, null);
  await prefs(owner, { mode: "personal" });
  assert.equal((await call(viewer, "/api/account/profiles/business?q=directory")).data.profiles.length, 0);
  await prefs(owner, { mode: "business" }); await business(owner, "directory-biz", false);
  assert.equal((await call(viewer, "/api/account/profiles/business?q=directory")).data.profiles.length, 0);
});

test("enabled links do not expose undiscoverable destinations, ghost accounts or inactive accounts", async () => {
  const owner = await user("privacy"), viewer = await user("privacyviewer");
  await personal(owner, "privacy_personal", false); await business(owner, "privacy-business", false);
  await prefs(owner, { mode: "both", showBusinessOnPersonal: true, showPersonalOnBusiness: true });
  assert.equal((await call(viewer, "/api/account/profiles/business/privacy-business")).status, 404);
  await business(owner, "privacy-business", true);
  assert.equal((await call(viewer, "/api/account/profiles/business/privacy-business")).data.profile.linkedPersonalProfile, null);
  await prisma.socialProfile.update({ where: { userId: owner }, data: { discoverable: true } }); await business(owner, "privacy-business", false);
  assert.equal((await call(viewer, "/api/social/profiles/privacy_personal")).data.profile.linkedBusinessProfile, null);
  await business(owner, "privacy-business", true); await setGhostMode(prisma, owner, true);
  assert.equal((await call(viewer, "/api/account/profiles/business/privacy-business")).status, 404);
  assert.equal((await call(viewer, "/api/account/profiles/business?q=privacy")).data.profiles.length, 0);
  await prisma.oneWayContact.create({ data: { userId: owner, contactUserId: viewer, status: "connected" } });
  await prisma.oneWayContact.create({ data: { userId: viewer, contactUserId: owner, status: "connected" } });
  const approved = await call(viewer, "/api/account/profiles/business/privacy-business");
  assert.equal(approved.status, 200); assert.equal(approved.data.profile.linkedPersonalProfile.handle, "privacy_personal");
  assert.equal((await call(viewer, "/api/account/profiles/business?q=privacy")).data.profiles.length, 0);
  await prisma.user.update({ where: { id: owner }, data: { accountStatus: "suspended" } });
  assert.equal((await call(viewer, "/api/account/profiles/business/privacy-business")).status, 404);
});

test("social, contact and friendship blocks each suppress direct business views and personal-to-business links", async () => {
  for (const kind of ["social", "contact", "friendship"]) {
    const owner = await user("block-" + kind), viewer = await user("blockviewer-" + kind);
    await personal(owner, "block_" + kind); await personal(viewer, "block_viewer_" + kind); await business(owner, "block-" + kind);
    await prefs(owner, { mode: "both", showBusinessOnPersonal: true, showPersonalOnBusiness: true });
    if (kind === "social") await prisma.socialBlock.create({ data: { blockerId: owner, blockedId: viewer } });
    if (kind === "contact") await prisma.oneWayContact.create({ data: { userId: viewer, contactUserId: owner, status: "blocked" } });
    if (kind === "friendship") await prisma.friendship.create({ data: { requesterUserId: owner, recipientUserId: viewer, status: "blocked", pairKey: [owner, viewer].sort().join(":") } });
    assert.equal((await call(viewer, "/api/account/profiles/business/block-" + kind)).status, 404);
    const social = await call(viewer, "/api/social/profiles/block_" + kind);
    if (social.status === 200) assert.equal(social.data.profile.linkedBusinessProfile, null);
    else assert.equal(social.status, 404);
    assert.equal((await call(viewer, "/api/account/profiles/business?q=block-" + kind)).data.profiles.length, 0);
  }
});

test("corrupt saved preferences fail closed instead of revealing a previously disabled personal identity", async () => {
  const owner = await user("corrupt"), viewer = await user("corruptviewer");
  await personal(owner, "corrupt_personal"); await business(owner, "corrupt-business");
  await prefs(owner, { mode: "business" });
  await prisma.$executeRawUnsafe('UPDATE "PrivacySetting" SET "value"=? WHERE "userId"=? AND "key"=?', "{broken", owner, profilePreferencesKey);
  assert.equal((await call(viewer, "/api/social/profiles/corrupt_personal")).status, 404);
  assert.equal((await call(viewer, "/api/account/profiles/business/corrupt-business")).status, 500);
  assert.equal((await call(owner)).status, 500);
});

test("the registered final mutation action remains awaited through the complete deferred transaction", async () => {
  const owner = await user("awaited");
  let entered!: () => void, release!: () => void;
  const ready = new Promise<void>(done => { entered = done; });
  releaseDeferred = new Promise<void>(done => { release = done; }); enterDeferred = entered;
  const request = prefs(owner, { mode: "both" }); await ready;
  assert.equal(held, true);
  release(); assert.equal((await request).status, 200);
  assert.equal(held, false); assert.equal((await call(owner)).data.mode, "both");
});

test("concurrent partial preferences preserve sibling settings or fail without losing an accepted setting", async () => {
  const owner = await user("concurrent"); await prefs(owner, { mode: "both" });
  const changes = await Promise.allSettled([updateProfilePreferences(prisma, owner, { showBusinessOnPersonal: true }), updateProfilePreferences(prisma, owner, { showPersonalOnBusiness: true })]);
  const final = (await call(owner)).data;
  if (changes[0].status === "fulfilled") assert.equal(final.showBusinessOnPersonal, true);
  if (changes[1].status === "fulfilled") assert.equal(final.showPersonalOnBusiness, true);
  assert.equal(final.mode, "both");
});

test("deleting a fixture account cascades its business profile and releases its handle", async () => {
  const owner = await user("deletefixture"), replacement = await user("replacementfixture");
  assert.equal((await business(owner, "released-handle")).status, 200);
  await prisma.user.delete({ where: { id: owner } });
  assert.equal((await prisma.$queryRawUnsafe<any[]>('SELECT * FROM "AccountBusinessProfile" WHERE "userId"=?', owner)).length, 0);
  assert.equal((await business(replacement, "released-handle")).status, 200);
});

test("the actual additive SQL migration applies without replacing data and enforces account-delete cascade", async () => {
  const file = join(directory, "migration-only.db"); writeFileSync(file, "");
  const db = new PrismaClient({ datasources: { db: { url: `file:${file}` } } });
  try {
    await db.$executeRawUnsafe('CREATE TABLE "User" ("id" TEXT NOT NULL PRIMARY KEY)');
    await db.$executeRawUnsafe('INSERT INTO "User" ("id") VALUES (?)', "fixture-migration-owner");
    const sql = readFileSync(resolve("prisma/migrations/20270101010000_account_business_profiles/migration.sql"), "utf8");
    const statements = sql.replace(/^--.*$/gm, "").split(";").map(x => x.trim()).filter(Boolean);
    for (let run = 0; run < 2; run++) for (const statement of statements) await db.$executeRawUnsafe(statement);
    await db.$executeRawUnsafe('INSERT INTO "AccountBusinessProfile" ("userId","handle","displayName","updatedAt") VALUES (?,?,?,CURRENT_TIMESTAMP)', "fixture-migration-owner", "migration-business", "Fixture business");
    const profile = (await db.$queryRawUnsafe<any[]>('SELECT * FROM "AccountBusinessProfile"'))[0];
    assert.equal(Boolean(profile.discoverable), false); assert.equal(profile.bio, ""); assert.equal(profile.industry, "");
    const foreignKeys = await db.$queryRawUnsafe<any[]>('PRAGMA foreign_key_list("AccountBusinessProfile")');
    assert.ok(foreignKeys.some(fk => fk.table === "User" && fk.on_delete === "CASCADE"));
    await db.$executeRawUnsafe('DELETE FROM "User" WHERE "id"=?', "fixture-migration-owner");
    assert.equal((await db.$queryRawUnsafe<any[]>('SELECT * FROM "AccountBusinessProfile"')).length, 0);
  } finally { await db.$disconnect(); }
});

test("legacy social accounts work when optional old business setup has never initialized its table", async () => {
  const owner = await user("oldsqlite"), viewer = await user("oldsqliteviewer");
  await personal(owner, "old_sqlite_personal");
  await prisma.$executeRawUnsafe('DROP TABLE "BusinessPresence"');
  assert.equal((await call(owner)).data.mode, "personal");
  assert.equal((await call(viewer, "/api/social/profiles/old_sqlite_personal")).status, 200);
  assert.equal((await prisma.$queryRawUnsafe<any[]>(`SELECT "name" FROM sqlite_master WHERE "type"='table' AND "name"='BusinessPresence'`)).length, 0);
  await prefs(owner, { mode: "both", showBusinessOnPersonal: false });
  assert.equal((await call(owner)).data.mode, "both");
  assert.equal((await call(viewer, "/api/social/profiles/old_sqlite_personal")).status, 200);
  assert.equal((await prisma.$queryRawUnsafe<any[]>(`SELECT "name" FROM sqlite_master WHERE "type"='table' AND "name"='BusinessPresence'`)).length, 0);
  await assert.rejects(profilePreferences({ $queryRawUnsafe: async () => { throw new Error("policy-store-unavailable"); } } as any, owner), /policy-store-unavailable/);
});
