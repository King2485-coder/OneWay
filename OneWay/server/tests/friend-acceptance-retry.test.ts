import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import express from "express";

const directory = mkdtempSync(join(tmpdir(), "oneway-friend-acceptance-"));
writeFileSync(join(directory, "fixture.db"), "");
process.env.DATABASE_URL = "file:" + join(directory, "fixture.db");
process.env.JWT_AUTH_REQUIRED = "false";
process.env.NODE_ENV = "test";
process.env.LOG_LEVEL = "silent";

let db: any;
let server: ReturnType<express.Express["listen"]>;
let baseURL: string;
let afterFriendRead: ((args: any, row: any) => Promise<void>) | undefined;
const events: Array<{ userId: string; type: string }> = [];

function instrument(client: any): any {
  return new Proxy(client, {
    get(target, key) {
      if (key === "friendship") {
        return new Proxy(target.friendship, {
          get(delegate, method) {
            if (method === "findUnique") return async (args: any) => {
              const row = await delegate.findUnique(args);
              await afterFriendRead?.(args, row);
              return row;
            };
            const value = delegate[method];
            return typeof value === "function" ? value.bind(delegate) : value;
          },
        });
      }
      if (key === "$transaction") return (action: any, options: any) => typeof action === "function"
        ? target.$transaction((tx: any) => action(instrument(tx)), options)
        : target.$transaction(action, options);
      const value = target[key];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

before(async () => {
  // Match the reused client with its existing schema in this temporary fixture.
  // No generation, build, deployment, or real account data is involved.
  const setup = spawnSync(process.execPath,
    [resolve("node_modules/prisma/build/index.js"), "db", "push", "--skip-generate", "--schema", resolve("node_modules/.prisma/client/schema.prisma")],
    { env: process.env, encoding: "utf8" });
  assert.equal(setup.status, 0, setup.stderr);
  db = (await import("../src/lib/db")).prisma;
  await db.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS "PrivacySetting" ("id" TEXT PRIMARY KEY,"userId" TEXT,"key" TEXT,"value" TEXT,"updatedAt" DATETIME,UNIQUE("userId","key"))');
  const [{ friendsRouter }, { messagesRouter }] = await Promise.all([
    import("../src/routes/friends"), import("../src/routes/messages"),
  ]);
  const app = express();
  app.use(express.json());
  app.use("/friends", friendsRouter({ prisma: instrument(db), notifyRequest: async () => {}, realtime: {
    sendToUser(userId: string, type: string) { events.push({ userId, type }); return 1; },
  } as any }));
  app.use("/messages", messagesRouter());
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>(done => server.once("listening", done));
  baseURL = `http://127.0.0.1:${(server.address() as any).port}`;
});

after(async () => {
  if (server) { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
  await db?.$disconnect();
  rmSync(directory, { recursive: true, force: true });
});

async function call(userId: string, path: string, body?: unknown) {
  const response = await fetch(baseURL + path, { method: body === undefined ? "GET" : "POST",
    headers: { "X-Dev-User-Id": userId, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
  return { status: response.status, data: await response.json() as any };
}

async function pendingPair() {
  const ids = [randomUUID(), randomUUID()];
  for (const id of ids) {
    await db.user.create({ data: { id, email: id + "@test.invalid", displayName: "Synthetic acceptance account" } });
    await db.oneWayIdentity.create({ data: { userId: id, onewayId: "@fixture_" + id,
      emailAlias: id + "@test.invalid", displayName: "Synthetic acceptance account" } });
  }
  const request = await call(ids[0], "/friends/request", { recipientUserId: ids[1] });
  assert.equal(request.status, 201, JSON.stringify(request.data));
  return { sender: ids[0], recipient: ids[1], id: request.data.friendship.id,
    pairKey: [...ids].sort().join(":") };
}

async function accept(pair: Awaited<ReturnType<typeof pendingPair>>) {
  const response = await call(pair.recipient, `/friends/${pair.id}/accept`, {});
  assert.equal(response.status, 200, JSON.stringify(response.data));
}

async function assertConnected(pair: Awaited<ReturnType<typeof pendingPair>>) {
  assert.equal((await db.friendship.findUnique({ where: { id: pair.id } })).status, "accepted");
  const contacts = await db.oneWayContact.findMany({ where: { OR: [
    { userId: pair.sender, contactUserId: pair.recipient }, { userId: pair.recipient, contactUserId: pair.sender },
  ] }, orderBy: { userId: "asc" } });
  assert.deepEqual(contacts.map((row: any) => row.status), ["connected", "connected"]);
  for (const user of [pair.sender, pair.recipient]) {
    const overview = await call(user, "/friends/overview");
    assert.equal(overview.status, 200);
    assert.equal(overview.data.contacts.length, 1);
    assert.equal(overview.data.incomingRequests.length, 0);
    assert.equal(overview.data.outgoingRequests.length, 0);
  }
  const { mayCommunicate } = await import("../src/services/AccountVisibility");
  assert.equal(await mayCommunicate(db, pair.sender, pair.recipient), true);
  assert.equal(await db.message.count({ where: { senderId: { in: [pair.sender, pair.recipient] } } }), 0,
    "accepting a contact must not send an unsent draft");
}

test("a delayed pending-request retry cannot undo recipient acceptance", async () => {
  const pair = await pendingPair();
  let release!: () => void, reached!: () => void;
  const resume = new Promise<void>(done => { release = done; });
  const read = new Promise<void>(done => { reached = done; });
  afterFriendRead = async (args, row) => {
    if (args.where?.pairKey === pair.pairKey && row?.status === "pending") {
      afterFriendRead = undefined; reached(); await resume;
    }
  };
  const retry = call(pair.sender, "/friends/request", { recipientUserId: pair.recipient });
  try {
    await Promise.race([read, new Promise((_, reject) => setTimeout(() => reject(new Error("read barrier timed out")), 3000))]);
    await accept(pair);
  } finally { release(); afterFriendRead = undefined; }
  assert.equal((await retry).status, 200);
  await assertConnected(pair);
});

test("accepted retry repairs missing/pending projections and refreshes both users without sending a draft", async () => {
  const pair = await pendingPair(); await accept(pair);
  const acceptedAt = (await db.friendship.findUnique({ where: { id: pair.id } })).acceptedAt;
  await db.oneWayContact.delete({ where: { userId_contactUserId: { userId: pair.sender, contactUserId: pair.recipient } } });
  await db.oneWayContact.update({ where: { userId_contactUserId: { userId: pair.recipient, contactUserId: pair.sender } },
    data: { status: "pending", direction: "incoming", acceptedAt: null } });
  events.length = 0;
  await accept(pair);
  await assertConnected(pair);
  assert.equal((await db.friendship.findUnique({ where: { id: pair.id } })).acceptedAt.getTime(), acceptedAt.getTime());
  assert.deepEqual(events.filter(event => event.type === "chirp.request.accepted").map(event => event.userId).sort(),
    [pair.sender, pair.recipient].sort());
});

test("a consistent accepted retry is idempotent", async () => {
  const pair = await pendingPair(); await accept(pair);
  const before = await db.oneWayContact.findMany({ where: { userId: { in: [pair.sender, pair.recipient] } }, orderBy: { userId: "asc" } });
  events.length = 0; await accept(pair); await accept(pair);
  const after = await db.oneWayContact.findMany({ where: { userId: { in: [pair.sender, pair.recipient] } }, orderBy: { userId: "asc" } });
  assert.deepEqual(after, before); assert.equal(events.length, 0);
});

for (const status of ["blocked", "removed"]) test(`accepted retry preserves a later ${status} contact choice`, async () => {
  const pair = await pendingPair(); await accept(pair);
  await db.oneWayContact.update({ where: { userId_contactUserId: { userId: pair.sender, contactUserId: pair.recipient } },
    data: { status: "pending", direction: "outgoing", acceptedAt: null } });
  await db.oneWayContact.update({ where: { userId_contactUserId: { userId: pair.recipient, contactUserId: pair.sender } }, data: {
    status, direction: status, ...(status === "blocked" ? { blockedAt: new Date() } : { removedAt: new Date() }),
  } });
  const before = await db.oneWayContact.findMany({ where: { userId: { in: [pair.sender, pair.recipient] } }, orderBy: { userId: "asc" } });
  events.length = 0;
  const retry = await call(pair.recipient, `/friends/${pair.id}/accept`, {});
  assert.equal(retry.status, 409);
  assert.deepEqual(await db.oneWayContact.findMany({ where: { userId: { in: [pair.sender, pair.recipient] } }, orderBy: { userId: "asc" } }), before);
  assert.equal(events.length, 0);
  const { mayCommunicate } = await import("../src/services/AccountVisibility");
  assert.equal(await mayCommunicate(db, pair.sender, pair.recipient), false);
});

test("sender retry heals accepted contacts, but only a later explicit send delivers the synthetic message", async () => {
  const pair = await pendingPair();
  assert.equal((await call(pair.sender, "/messages/conversations/direct", { participantUserId: pair.recipient })).status, 403);
  await accept(pair);
  const acceptedAt = (await db.friendship.findUnique({ where: { id: pair.id } })).acceptedAt;
  await db.oneWayContact.updateMany({ where: { userId: { in: [pair.sender, pair.recipient] } },
    data: { status: "pending", acceptedAt: null } });
  assert.equal((await call(pair.sender, "/messages/conversations/direct", { participantUserId: pair.recipient })).status, 403);
  const retry = await call(pair.sender, "/friends/request", { recipientUserId: pair.recipient });
  assert.equal(retry.status, 200); assert.equal(retry.data.code, "ALREADY_FRIENDS");
  await assertConnected(pair);
  assert.equal((await db.friendship.findUnique({ where: { id: pair.id } })).acceptedAt.getTime(), acceptedAt.getTime());
  const conversation = await call(pair.sender, "/messages/conversations/direct", { participantUserId: pair.recipient });
  assert.equal(conversation.status, 200);
  const path = `/messages/conversations/${conversation.data.conversation.id}/messages`;
  const message = { contentMode: "LEGACY_NOT_E2EE", body: "Synthetic explicit send after contact approval",
    clientMessageId: randomUUID(), disappearing: "keep" };
  assert.equal((await call(pair.sender, path, message)).status, 201);
  const received = await call(pair.recipient, path);
  assert.equal(received.status, 200); assert.equal(received.data.messages.length, 1);
  assert.equal(received.data.messages[0].body, message.body);
});

for (const status of ["blocked", "removed"]) test(`delayed pending retry does not revive a concurrent ${status} contact`, async () => {
  const pair = await pendingPair();
  let release!: () => void, reached!: () => void;
  const resume = new Promise<void>(done => { release = done; });
  const read = new Promise<void>(done => { reached = done; });
  afterFriendRead = async (args, row) => {
    if (args.where?.pairKey === pair.pairKey && row?.status === "pending") {
      afterFriendRead = undefined; reached(); await resume;
    }
  };
  const retry = call(pair.sender, "/friends/request", { recipientUserId: pair.recipient });
  try {
    await read;
    await db.oneWayContact.update({ where: { userId_contactUserId: { userId: pair.recipient, contactUserId: pair.sender } },
      data: { status, direction: status, ...(status === "blocked" ? { blockedAt: new Date() } : { removedAt: new Date() }) } });
  } finally { release(); afterFriendRead = undefined; }
  assert.ok([403, 409].includes((await retry).status));
  assert.equal((await db.oneWayContact.findUnique({ where: { userId_contactUserId: {
    userId: pair.recipient, contactUserId: pair.sender,
  } } })).status, status);
  assert.equal((await db.friendship.findUnique({ where: { id: pair.id } })).status, "pending");
});

test("an accept paused before its transaction cannot overwrite a later friendship block", async () => {
  const pair = await pendingPair();
  let release!: () => void, reached!: () => void;
  const resume = new Promise<void>(done => { release = done; });
  const read = new Promise<void>(done => { reached = done; });
  afterFriendRead = async (args, row) => {
    if (args.where?.id === pair.id && row?.status === "pending") {
      afterFriendRead = undefined; reached(); await resume;
    }
  };
  const accepting = call(pair.recipient, `/friends/${pair.id}/accept`, {});
  try { await read; await db.friendship.update({ where: { id: pair.id }, data: { status: "blocked", blockedAt: new Date() } }); }
  finally { release(); afterFriendRead = undefined; }
  assert.equal((await accepting).status, 409);
  assert.equal((await db.friendship.findUnique({ where: { id: pair.id } })).status, "blocked");
  assert.equal(await db.oneWayContact.count({ where: { userId: { in: [pair.sender, pair.recipient] }, status: "connected" } }), 0);
});

test("only the recipient may repair a previously accepted relationship", async () => {
  const pair = await pendingPair(); await accept(pair);
  await db.oneWayContact.deleteMany({ where: { userId: { in: [pair.sender, pair.recipient] } } });
  for (const actor of [pair.sender, randomUUID()]) {
    assert.equal((await call(actor, `/friends/${pair.id}/accept`, {})).status, 403);
  }
  assert.equal(await db.oneWayContact.count({ where: { userId: { in: [pair.sender, pair.recipient] } } }), 0);
});
