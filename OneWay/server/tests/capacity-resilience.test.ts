import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import { guardAsyncRoutes } from "../src/lib/guardAsyncRoutes";
import { sqliteConnectionUrl } from "../src/lib/sqliteConnection";

test("SQLite pool serializes transactions without discarding existing URL options", () => {
  const url = sqliteConnectionUrl("file:/data/main.db?socket_timeout=5&connection_limit=9");
  assert.equal(url, "file:/data/main.db?socket_timeout=5&connection_limit=1");
  assert.equal(sqliteConnectionUrl("file:/data/main.db"), "file:/data/main.db?connection_limit=1");
  assert.equal(sqliteConnectionUrl("postgresql://example.invalid/db"), "postgresql://example.invalid/db");
});

test("failed async writes respond safely without retries, process exit, or a stuck request", async () => {
  const app = express(), router = guardAsyncRoutes(express.Router());
  let attempts = 0;
  router.post("/busy", [async (_req, _res) => {
    attempts++;
    await Promise.resolve();
    throw Object.assign(new Error("private sentinel must never reach response"), { code: "P1008" });
  }]);
  router.get("/failure", async () => { throw new Error("private database details"); });
  router.get("/healthy", (_req, res) => { res.json({ ok: true }); });
  app.use(router);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    const response = await fetch(base + "/busy", { method: "POST" });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("retry-after"), "2");
    assert.deepEqual(await response.json(), { error: "database_busy" });
    assert.equal(attempts, 1);
    const failure = await fetch(base + "/failure");
    assert.equal(failure.status, 500);
    assert.deepEqual(await failure.json(), { error: "message_request_failed" });
    assert.equal((await fetch(base + "/healthy")).status, 200);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});
