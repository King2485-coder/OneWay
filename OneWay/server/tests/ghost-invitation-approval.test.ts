import test, {after, before} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {spawnSync} from "node:child_process";
import express from "express";

// This fixture starts after a private invitation has supplied the recipient ID.
// It exercises the actual contact-request/accept handlers, not link parsing or
// a device camera. No provider, live account, messaging gate or key is used.
const directory = mkdtempSync(join(tmpdir(), "oneway-ghost-invitation-"));
writeFileSync(join(directory, "fixture.db"), "");
process.env.DATABASE_URL = "file:" + join(directory, "fixture.db");
process.env.JWT_AUTH_REQUIRED = "false";
process.env.NODE_ENV = "test";
process.env.LOG_LEVEL = "silent";
let db: any, visibility: typeof import("../src/services/AccountVisibility");
let server: ReturnType<express.Express["listen"]>, base: string;
const alerts: Array<{userId: string; requestId: string}> = [];
const events: Array<{userId: string; type: string}> = [];
let chirpSequence = 877000000;
type BlockFamily = "contact" | "friendship" | "social" | "shop";
let failedPrivacyRead: BlockFamily | undefined;
let beforeNextTransaction: (() => Promise<void>) | undefined;
const heldOwners = new Set<string>();
let completedOwnerActions = 0;
const policyNames: Record<BlockFamily, {delegate: string; table: RegExp}> = {
  contact: {delegate: "oneWayContact", table: /OneWayContact/i},
  friendship: {delegate: "friendship", table: /Friendship/i},
  social: {delegate: "socialBlock", table: /SocialBlock/i},
  shop: {delegate: "shopBlockedUser", table: /shop_blocked_users/i},
};
function instrument(client: any): any {
  return new Proxy(client, {get(target, key) {
    if (key === "$transaction") return async (action: any, options: any) => {
      const before = beforeNextTransaction; beforeNextTransaction = undefined; await before?.();
      return typeof action === "function"
        ? target.$transaction((tx: any) => action(instrument(tx)), options) : target.$transaction(action, options);
    };
    if (key === "$queryRawUnsafe") return (query: string, ...args: any[]) => {
      if (failedPrivacyRead && policyNames[failedPrivacyRead].table.test(query)) throw new Error("Synthetic privacy policy read failure");
      return target.$queryRawUnsafe(query, ...args);
    };
    if (Object.values(policyNames).some(policy => policy.delegate === key)) return new Proxy(target[key], {
      get(delegate, method) {
        const value = delegate[method];
        if (typeof value !== "function") return value;
        return (...args: any[]) => {
          if (failedPrivacyRead && policyNames[failedPrivacyRead].delegate === key
            && ["findUnique", "findFirst", "findMany", "count"].includes(String(method))) throw new Error("Synthetic privacy policy read failure");
          return value.apply(delegate, args);
        };
      },
    });
    const value = target[key]; return typeof value === "function" ? value.bind(target) : value;
  }});
}

before(async () => {
  const setup = spawnSync(process.execPath,
    [resolve("node_modules/prisma/build/index.js"), "db", "push", "--skip-generate", "--schema", resolve("node_modules/.prisma/client/schema.prisma")],
    {env: process.env, encoding: "utf8"});
  assert.equal(setup.status, 0, setup.stderr);
  db = (await import("../src/lib/db")).prisma;
  await db.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS "PrivacySetting" ("id" TEXT PRIMARY KEY,"userId" TEXT,"key" TEXT,"value" TEXT,"updatedAt" DATETIME,UNIQUE("userId","key"))');
  visibility = await import("../src/services/AccountVisibility");
  const [{friendsRouter}, {usersRouter}] = await Promise.all([import("../src/routes/friends"), import("../src/routes/users")]);
  const app = express(); app.use(express.json());
  app.use("/friends", friendsRouter({prisma: instrument(db),
    notifyRequest: async input => { alerts.push(input); },
    realtime: {sendToUser(userId: string, type: string) { events.push({userId, type}); return 1; }} as any}));
  // The actual route-registration installer wraps these handlers. Only its
  // owner-lock boundary is a synthetic fixture; no real release is activated.
  const standardMutations = {mode: "configured", wrapAuthenticatedOwnerHandler: (action: express.RequestHandler) =>
    async (req: express.Request, res: express.Response, next: express.NextFunction) => {
      const owner = (req as any).userId as string;
      assert.equal(heldOwners.has(owner), false); heldOwners.add(owner);
      try { return await action(req, res, next); }
      finally { heldOwners.delete(owner); completedOwnerActions++; }
    }} as any;
  app.use("/guarded-friends", friendsRouter({prisma: instrument(db), standardMutations,
    notifyRequest: async input => { alerts.push(input); },
    realtime: {sendToUser(userId: string, type: string) { events.push({userId, type}); return 1; }} as any}));
  app.use("/users", usersRouter({db, authenticate: (req, res, next) => {
    const id = req.header("X-Dev-User-Id"); if (!id) { res.status(401).json({error: "unauthenticated"}); return; }
    (req as any).userId = id; next();
  }}));
  app.use((error: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({error: error.message});
  });
  server = app.listen(0, "127.0.0.1"); await new Promise<void>(done => server.once("listening", done));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});

after(async () => {
  if (server) { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
  await db?.$disconnect(); rmSync(directory, {recursive: true, force: true});
});

async function call(actor: string, path: string, body?: unknown) {
  const r = await fetch(base + path, {method: body === undefined ? "GET" : "POST",
    headers: {"X-Dev-User-Id": actor, "Content-Type": "application/json"},
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000)});
  return {status: r.status, data: await r.json() as any};
}
async function pair() {
  const [sender, recipient, outsider] = [randomUUID(), randomUUID(), randomUUID()];
  for (const id of [sender, recipient, outsider]) {
    const chirpId = "OW" + chirpSequence++;
    await db.user.create({data: {id, email: id + "@example.invalid", displayName: "Synthetic invitation user", chirpId, chirpIdNormalized: chirpId}});
    await db.oneWayIdentity.create({data: {userId: id, onewayId: "@invitation_" + id.replaceAll("-", ""),
      emailAlias: id + "@oneway.app", displayName: "Synthetic invitation user", showOneWayId: false, showEmailAlias: false, showNumbers: false}});
  }
  await visibility.setGhostMode(db, recipient, true);
  return {sender, recipient, outsider};
}
async function request(p: Awaited<ReturnType<typeof pair>>) {
  return call(p.sender, "/friends/request", {recipientUserId: p.recipient});
}
async function mayCommunicateNeitherWay(p: Awaited<ReturnType<typeof pair>>) {
  assert.equal(await visibility.mayCommunicate(db, p.sender, p.recipient), false);
  assert.equal(await visibility.mayCommunicate(db, p.recipient, p.sender), false);
}
async function pairContacts(p: Awaited<ReturnType<typeof pair>>) {
  return db.oneWayContact.findMany({where: {OR: [
    {userId: p.sender, contactUserId: p.recipient}, {userId: p.recipient, contactUserId: p.sender},
  ]}, orderBy: {userId: "asc"}});
}

test("a privately shared Ghost recipient stays hidden and pending until that recipient approves; retries never approve", async () => {
  const p = await pair();
  const lookup = await call(p.sender, "/users/search?q=" + encodeURIComponent(p.recipient));
  assert.equal(lookup.status, 200); assert.deepEqual(lookup.data.users, []);
  const pending = await request(p); assert.equal(pending.status, 201, JSON.stringify(pending.data));
  const id = pending.data.friendship.id;
  assert.equal(pending.data.friendship.status, "pending");
  assert.equal(pending.data.request.displayName, "Private OneWay account");
  assert.equal(pending.data.request.handle, "@private"); assert.equal(pending.data.request.chirpId, null);
  assert.deepEqual((await pairContacts(p)).map((row: any) => row.status), ["pending", "pending"]);
  await mayCommunicateNeitherWay(p);
  const alertsBefore = alerts.length, acceptedEventsBefore = events.filter(e => e.type === "chirp.request.accepted").length;
  for (const [actor, recipientUserId] of [[p.sender, p.recipient], [p.recipient, p.sender]]) {
    const retry = await call(actor, "/friends/request", {recipientUserId});
    assert.equal(retry.status, 200); assert.equal(retry.data.friendship.id, id);
    assert.equal(retry.data.friendship.status, "pending");
  }
  for (const actor of [p.sender, p.outsider]) {
    const wrong = await call(actor, `/friends/${id}/accept`, {});
    assert.equal(wrong.status, 403); assert.equal(wrong.data.code, "ONLY_RECIPIENT_CAN_ACCEPT");
  }
  assert.equal((await db.friendship.findUnique({where: {id}})).status, "pending");
  assert.equal(alerts.length, alertsBefore);
  assert.equal(events.filter(e => e.type === "chirp.request.accepted").length, acceptedEventsBefore);
  await mayCommunicateNeitherWay(p);
  const accepted = await call(p.recipient, `/friends/${id}/accept`, {});
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  assert.equal(accepted.data.friendship.status, "accepted");
  assert.deepEqual((await pairContacts(p)).map((row: any) => row.status), ["connected", "connected"]);
  assert.equal(await visibility.mayCommunicate(db, p.sender, p.recipient), true);
  assert.equal(await visibility.mayCommunicate(db, p.recipient, p.sender), true);
  const acceptedAt = (await db.friendship.findUnique({where: {id}})).acceptedAt;
  const eventsAfter = events.filter(e => e.type === "chirp.request.accepted").length;
  assert.equal((await request(p)).status, 200);
  assert.equal((await call(p.recipient, `/friends/${id}/accept`, {})).status, 200);
  assert.equal((await db.friendship.findUnique({where: {id}})).acceptedAt.getTime(), acceptedAt.getTime());
  assert.equal(events.filter(e => e.type === "chirp.request.accepted").length, eventsAfter);
  assert.equal(await visibility.ghostMode(db, p.recipient), true);
  assert.deepEqual((await call(p.sender, "/users/search?q=" + encodeURIComponent(p.recipient))).data.users, []);
  assert.equal(await db.friendship.count({where: {pairKey: [p.sender, p.recipient].sort().join(":")}}), 1);
  assert.equal(await db.message.count({where: {senderId: {in: [p.sender, p.recipient]}}}), 0,
    "a connection request or approval must not send a message");
});

for (const reverse of [false, true]) test(`a ${reverse ? "recipient" : "sender"} block prevents a privately shared Ghost request in both directions`, async () => {
  const p = await pair();
  const userId = reverse ? p.recipient : p.sender, contactUserId = reverse ? p.sender : p.recipient;
  await db.oneWayContact.create({data: {userId, contactUserId, status: "blocked", direction: "blocked", blockedAt: new Date()}});
  const before = await pairContacts(p);
  for (const [actor, recipientUserId] of [[p.sender, p.recipient], [p.recipient, p.sender]]) {
    const result = await call(actor, "/friends/request", {recipientUserId});
    assert.equal(result.status, 403); assert.equal(result.data.code, "BLOCKED");
  }
  assert.deepEqual(await pairContacts(p), before);
  assert.equal(await db.friendship.count({where: {pairKey: [p.sender, p.recipient].sort().join(":")}}), 0);
  await mayCommunicateNeitherWay(p); assert.equal(await visibility.ghostMode(db, p.recipient), true);
});

for (const reverse of [false, true]) test(`a later ${reverse ? "recipient" : "sender"} block survives Ghost-request retries and acceptance`, async () => {
  const p = await pair(); const pending = await request(p);
  assert.equal(pending.status, 201); const id = pending.data.friendship.id;
  const blocked = await call(reverse ? p.recipient : p.sender, `/friends/${id}/block`, {});
  assert.equal(blocked.status, 200, JSON.stringify(blocked.data));
  const contacts = await pairContacts(p), blockedAt = (await db.friendship.findUnique({where: {id}})).blockedAt;
  const alertsBefore = alerts.length, eventsBefore = events.filter(e => e.type === "chirp.request.accepted").length;
  for (const [actor, recipientUserId] of [[p.sender, p.recipient], [p.recipient, p.sender]]) {
    const retry = await call(actor, "/friends/request", {recipientUserId});
    assert.equal(retry.status, 403); assert.equal(retry.data.code, "BLOCKED");
  }
  assert.equal((await call(p.recipient, `/friends/${id}/accept`, {})).status, 409);
  const final = await db.friendship.findUnique({where: {id}});
  assert.equal(final.status, "blocked"); assert.equal(final.blockedAt.getTime(), blockedAt.getTime());
  assert.deepEqual(await pairContacts(p), contacts);
  assert.equal(alerts.length, alertsBefore);
  assert.equal(events.filter(e => e.type === "chirp.request.accepted").length, eventsBefore);
  await mayCommunicateNeitherWay(p); assert.equal(await visibility.ghostMode(db, p.recipient), true);
});

type Pair = Awaited<ReturnType<typeof pair>>;
type Stage = "new" | "pending" | "accepted-repair";
async function stagePair(stage: Stage) {
  const p = await pair();
  if (stage === "new") return {...p, id: undefined};
  const pending = await request(p); assert.equal(pending.status, 201, JSON.stringify(pending.data));
  const id = pending.data.friendship.id as string;
  if (stage === "accepted-repair") {
    const accepted = await call(p.recipient, `/friends/${id}/accept`, {});
    assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
    // A stale projection would normally be repaired by a retry. A later block,
    // unavailable policy store or inactive peer must prevent that repair.
    await db.oneWayContact.deleteMany({where: {userId: p.recipient, contactUserId: p.sender}});
  }
  await mayCommunicateNeitherWay(p);
  return {...p, id};
}
async function snapshot(p: Pair) {
  return {
    friendship: await db.friendship.findUnique({where: {pairKey: [p.sender, p.recipient].sort().join(":")}}),
    contacts: await pairContacts(p),
    social: await db.socialBlock.findMany({where: {OR: [
      {blockerId: p.sender, blockedId: p.recipient}, {blockerId: p.recipient, blockedId: p.sender},
    ]}, orderBy: {blockerId: "asc"}}),
    shop: await db.shopBlockedUser.findMany({where: {OR: [
      {userId: p.sender, blockedUserId: p.recipient}, {userId: p.recipient, blockedUserId: p.sender},
    ]}, orderBy: {userId: "asc"}}),
    users: await db.user.findMany({where: {id: {in: [p.sender, p.recipient]}}, orderBy: {id: "asc"}}),
    messageCount: await db.message.count({where: {senderId: {in: [p.sender, p.recipient]}}}),
    alertCount: alerts.length, events: events.slice(),
  };
}
async function addIndependentBlock(p: Pair, family: "social" | "shop", reverse: boolean) {
  const left = reverse ? p.recipient : p.sender, right = reverse ? p.sender : p.recipient;
  if (family === "shop") {
    await db.shopBlockedUser.create({data: {userId: left, blockedUserId: right}});
  } else {
    for (const userId of [left, right]) await db.socialProfile.create({data: {
      userId, handle: "block_" + userId.replaceAll("-", ""), displayName: "Synthetic private profile", discoverable: false,
    }});
    await db.socialBlock.create({data: {blockerId: left, blockedId: right}});
  }
}
function assertDenied(status: number, data: any) {
  assert.ok(status >= 400 && status < 600, JSON.stringify({status, data}));
}

for (const family of ["social", "shop"] as const) for (const reverse of [false, true])
  for (const stage of ["new", "pending", "accepted-repair"] as const)
    test(`${family}-only ${reverse ? "recipient" : "sender"} block prevents ${stage} Ghost invitation writes and repair`, async () => {
      const p = await stagePair(stage); await addIndependentBlock(p, family, reverse);
      const before = await snapshot(p);
      assert.equal(before.contacts.some((c: any) => c.status === "blocked"), false, "fixture isolates the other block family");
      assert.notEqual(before.friendship?.status, "blocked", "fixture must not rely on a friendship block");
      for (const [actor, recipientUserId] of [[p.sender, p.recipient], [p.recipient, p.sender]]) {
        const retry = await call(actor, "/friends/request", {recipientUserId});
        assert.equal(retry.status, 403, JSON.stringify(retry.data)); assert.equal(retry.data.code, "BLOCKED");
      }
      if (p.id) {
        const accept = await call(p.recipient, `/friends/${p.id}/accept`, {});
        assertDenied(accept.status, accept.data);
      }
      assert.deepEqual(await snapshot(p), before, "block, request, projection, account and notification state must remain unchanged");
      await mayCommunicateNeitherWay(p); assert.equal(await visibility.ghostMode(db, p.recipient), true);
    });

for (const family of ["contact", "friendship", "social", "shop"] as const)
  for (const stage of ["new", "pending", "accepted-repair"] as const)
    test(`${family} policy-read failure fails closed for ${stage} Ghost invitation without state changes`, async () => {
      const p = await stagePair(stage), before = await snapshot(p);
      failedPrivacyRead = family;
      try {
        for (const [actor, recipientUserId] of [[p.sender, p.recipient], [p.recipient, p.sender]]) {
          const retry = await call(actor, "/friends/request", {recipientUserId});
          assertDenied(retry.status, retry.data);
        }
        if (p.id) {
          const accept = await call(p.recipient, `/friends/${p.id}/accept`, {});
          assertDenied(accept.status, accept.data);
        }
      } finally { failedPrivacyRead = undefined; }
      assert.deepEqual(await snapshot(p), before, "a failed privacy lookup must not mutate, repair, approve or alert");
      await mayCommunicateNeitherWay(p); assert.equal(await visibility.ghostMode(db, p.recipient), true);
    });

for (const family of ["social", "shop"] as const) for (const reverse of [false, true])
  for (const stage of ["pending", "accepted-repair"] as const)
    test(`a ${family}-only ${reverse ? "recipient" : "sender"} block added after preflight stops ${stage} transaction`, async () => {
      const p = await stagePair(stage);
      let release!: () => void, reached!: () => void;
      const resume = new Promise<void>(done => { release = done; });
      const paused = new Promise<void>(done => { reached = done; });
      beforeNextTransaction = async () => { reached(); await resume; };
      const mutation = stage === "pending" ? call(p.recipient, `/friends/${p.id}/accept`, {}) : request(p);
      let before: Awaited<ReturnType<typeof snapshot>>;
      try {
        await Promise.race([paused, new Promise((_, reject) => setTimeout(() => reject(new Error("transaction barrier timed out")), 3000))]);
        await addIndependentBlock(p, family, reverse); before = await snapshot(p);
      } finally { release(); beforeNextTransaction = undefined; }
      const result = await mutation; assertDenied(result.status, result.data);
      assert.deepEqual(await snapshot(p), before!, "a late block must survive transaction reconciliation without notifications or repair");
      await mayCommunicateNeitherWay(p); assert.equal(await visibility.ghostMode(db, p.recipient), true);
    });

for (const [label, data] of [
  ["inactive", {accountStatus: "deleted"}], ["login-disabled", {loginDisabledAt: new Date()}],
  ["hidden", {publicProfileHiddenAt: new Date()}],
] as const) for (const stage of ["new", "pending", "accepted-repair"] as const)
  test(`a ${label} recipient prevents ${stage} Ghost invitation writes and repair`, async () => {
    const p = await stagePair(stage);
    await db.user.update({where: {id: p.recipient}, data});
    const before = await snapshot(p);
    const retry = await request(p); assertDenied(retry.status, retry.data);
    if (p.id) {
      const accept = await call(p.recipient, `/friends/${p.id}/accept`, {});
      assertDenied(accept.status, accept.data);
    }
    assert.deepEqual(await snapshot(p), before, "an ineligible recipient must remain unchanged and cannot be approved or repaired");
    await mayCommunicateNeitherWay(p); assert.equal(await visibility.ghostMode(db, p.recipient), true);
  });

for (const operation of ["request", "accept"] as const) for (const reject of [false, true])
  test(`configured bridge awaits ${operation} ${reject ? "rejection" : "completion"} before releasing its owner lock`, async () => {
    const p = await stagePair(operation === "request" ? "new" : "pending");
    const actor = operation === "request" ? p.sender : p.recipient;
    const before = await snapshot(p), completedBefore = completedOwnerActions;
    let release!: () => void, reached!: () => void;
    const resume = new Promise<void>(done => { release = done; });
    const paused = new Promise<void>(done => { reached = done; });
    beforeNextTransaction = async () => {
      reached(); await resume;
      if (reject) throw new Error("Synthetic deferred policy failure");
    };
    const mutation = operation === "request"
      ? call(actor, "/guarded-friends/request", {recipientUserId: p.recipient})
      : call(actor, `/guarded-friends/${p.id}/accept`, {});
    let heldWhilePaused = false, completedWhilePaused = -1;
    try {
      await Promise.race([paused, new Promise((_, fail) => setTimeout(() => fail(new Error("owner-lock barrier timed out")), 3000))]);
      await new Promise<void>(done => setImmediate(done));
      heldWhilePaused = heldOwners.has(actor); completedWhilePaused = completedOwnerActions;
      assert.deepEqual(await snapshot(p), before, "a paused transaction has not committed or notified");
    } finally { release(); beforeNextTransaction = undefined; }
    const result = await mutation;
    await new Promise<void>(done => setImmediate(done));
    assert.equal(heldWhilePaused, true, "owner authority must span the handler's real asynchronous work");
    assert.equal(completedWhilePaused, completedBefore, "configured wrapper must not finish at the first await");
    assert.equal(heldOwners.has(actor), false); assert.equal(completedOwnerActions, completedBefore + 1);
    if (reject) {
      assert.equal(result.status, 503); assert.equal(result.data.code, "CONTACT_POLICY_UNAVAILABLE");
      assert.deepEqual(await snapshot(p), before, "failed deferred policy work must not mutate or notify");
    } else {
      assert.equal(result.status, operation === "request" ? 201 : 200, JSON.stringify(result.data));
      assert.equal(result.data.friendship.status, operation === "request" ? "pending" : "accepted");
    }
  });
