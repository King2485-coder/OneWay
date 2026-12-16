import type { PrismaClient } from "@prisma/client";
import express from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { AuthenticatedRequest } from "../middleware/auth";
import { financialAccountAuth } from "../middleware/financialAccountAuth";

const key = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const kind = z.enum(["task", "project", "note", "announcement", "event", "whiteboard", "deal"]);
const status = z.enum(["open", "in_progress", "done", "archived"]);
const timestamp = z.string().datetime({ offset: true });
const event = z.object({
  startsAt: timestamp, endsAt: timestamp,
  timeZone: z.string().min(1).max(100).refine(value => { try { new Intl.DateTimeFormat("en", { timeZone: value }); return true; } catch { return false; } }),
  allDay: z.boolean(),
}).strict().refine(value => Date.parse(value.endsAt) > Date.parse(value.startsAt), "End must be after start").refine(value => {
  if (!value.allDay) return true;
  try {
    const clock = new Intl.DateTimeFormat("en-GB", { timeZone: value.timeZone, hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    return [value.startsAt, value.endsAt].every(date => clock.format(new Date(date)) === "00:00:00");
  } catch { return false; }
}, "All-day boundaries must be midnight in the event time zone");
const stroke = z.object({
  color: z.enum(["purple", "black", "blue", "green", "red"]),
  width: z.number().finite().min(1).max(20),
  points: z.array(z.object({ x: z.number().finite().min(0).max(1), y: z.number().finite().min(0).max(1) }).strict()).min(1).max(512),
}).strict();
const metadata = z.object({
  details: z.string().max(8000).default(""),
  dueAt: timestamp.nullable().optional(),
  projectId: z.string().uuid().nullable().optional(),
  event: event.nullable().optional(),
  stage: z.enum(["lead", "qualified", "proposal", "won", "lost"]).optional(),
  strokes: z.array(stroke).max(128).default([]),
}).strict().refine(value => value.strokes.reduce((sum, item) => sum + item.points.length, 0) <= 8192, "Whiteboard is too large");
const itemBody = z.object({
  id: z.string().uuid().optional(), accountId: z.string().max(64).optional(), workspaceId: key.default("personal"), type: kind, title: z.string().trim().min(1).max(180),
  status: status.default("open"), metadata: metadata.default({ details: "", strokes: [] }),
}).strict().superRefine((value, context) => {
  if (value.type === "event" && !value.metadata.event) context.addIssue({ code: "custom", path: ["metadata", "event"], message: "Calendar dates are required" });
  if (value.type !== "event" && value.metadata.event) context.addIssue({ code: "custom", path: ["metadata", "event"], message: "Only calendar events have event dates" });
  if (value.type !== "whiteboard" && value.metadata.strokes.length) context.addIssue({ code: "custom", path: ["metadata", "strokes"], message: "Only whiteboards have strokes" });
  if (value.type !== "deal" && value.metadata.stage) context.addIssue({ code: "custom", path: ["metadata", "stage"], message: "Only pipeline items have stages" });
});
const updateBody = z.object({
  accountId: z.string().max(64).optional(), expectedRevision: z.number().int().min(1), title: z.string().trim().min(1).max(180), status,
  metadata,
}).strict();
type Row = { id: string; workspaceId: string; type: string; title: string; status: string; metadataJson: string | null; createdAt: Date | string; updatedAt: Date | string };
function stored(row: Row) {
  let value: Record<string, unknown> = {};
  try { const parsed = JSON.parse(row.metadataJson || "{}"); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) value = parsed; } catch { /* Legacy empty metadata stays readable. */ }
  const revision = Number.isSafeInteger(value.revision) && Number(value.revision) > 0 ? Number(value.revision) : 1;
  const parsed = metadata.safeParse({ details: value.details ?? "", dueAt: value.dueAt, projectId: value.projectId, event: value.event, stage: value.stage, strokes: value.strokes ?? [] });
  return { revision, metadata: parsed.success ? parsed.data : metadata.parse({}) };
}
function dto(row: Row) {
  const value = stored(row);
  return { id: row.id, workspaceId: row.workspaceId, type: row.type, title: row.title, status: row.status, metadataJson: row.metadataJson, revision: value.revision, metadata: value.metadata,
    createdAt: new Date(row.createdAt).toISOString(), updatedAt: new Date(row.updatedAt).toISOString() };
}

/** Account-private legacy records and explicitly shared workspaces with viewer/editor roles. */
export function workspaceRouter({ prisma, authenticate = financialAccountAuth }: { prisma: PrismaClient; authenticate?: express.RequestHandler }): express.Router {
  const router = express.Router();
  router.use(authenticate);
  let schemaReady: Promise<unknown> | undefined;
  router.use(async (_req, res, next) => {
    try {
      schemaReady ??= (async () => {
        await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "WorkspaceSpaceV1" ("id" TEXT PRIMARY KEY, "ownerId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE, "title" TEXT NOT NULL, "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
        await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "WorkspaceMemberV1" ("workspaceId" TEXT NOT NULL REFERENCES "WorkspaceSpaceV1"("id") ON DELETE CASCADE, "userId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE, "role" TEXT NOT NULL CHECK("role" IN ('viewer','editor')), PRIMARY KEY("workspaceId", "userId"))`);
      })();
      await schemaReady; next();
    } catch { schemaReady = undefined; res.status(503).json({ error: "workspace_unavailable" }); }
  });
  router.use((_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });
  type Access = { namespace: string; role: "owner" | "editor" | "viewer"; id: string; title: string };
  const access = async (owner: string, workspaceId: string): Promise<Access | undefined> => {
    if (!key.safeParse(workspaceId).success) return undefined;
    if (!z.string().uuid().safeParse(workspaceId).success) return { namespace: `${owner}:${workspaceId}`, role: "owner", id: workspaceId, title: workspaceId === "personal" ? "Personal" : workspaceId };
    const row = (await prisma.$queryRawUnsafe<any[]>(`SELECT w.*, m."role" FROM "WorkspaceSpaceV1" w JOIN "User" u ON u."id" = w."ownerId" AND u."accountStatus" = 'active' LEFT JOIN "WorkspaceMemberV1" m ON m."workspaceId" = w."id" AND m."userId" = ? WHERE w."id" = ? LIMIT 1`, owner, workspaceId))[0];
    if (!row || row.ownerId !== owner && !["editor", "viewer"].includes(row.role)) return undefined;
    return { namespace: `team/${row.id}`, role: row.ownerId === owner ? "owner" : row.role, id: row.id, title: row.title };
  };
  const owned = async (id: string, owner: string): Promise<(Row & { access: Access }) | undefined> => {
    const row = (await prisma.$queryRawUnsafe<Row[]>(`SELECT * FROM "WorkspaceItem" WHERE "id" = ? LIMIT 1`, id))[0];
    if (!row) return undefined;
    const workspaceKey = row.workspaceId.startsWith("team/") ? row.workspaceId.slice(5) : row.workspaceId.startsWith(`${owner}:`) ? row.workspaceId.slice(owner.length + 1) : "";
    const permission = workspaceKey ? await access(owner, workspaceKey) : undefined;
    return permission && permission.namespace === row.workspaceId ? { ...row, access: permission } : undefined;
  };
  const guardWrite = (permission: Access, actor: string) => permission.namespace.startsWith("team/") ? {
    sql: `EXISTS (SELECT 1 FROM "WorkspaceSpaceV1" ws JOIN "User" u ON u."id"=ws."ownerId" AND u."accountStatus"='active' LEFT JOIN "WorkspaceMemberV1" m ON m."workspaceId"=ws."id" AND m."userId"=? WHERE ws."id"=? AND (ws."ownerId"=? OR m."role"='editor'))`, params: [actor,permission.id,actor],
  } : { sql: "1=1", params: [] };
  const validProject = async (owner: string, workspaceId: string, projectId?: string | null) => {
    if (!projectId) return true;
    const row = await owned(projectId, owner);
    return row?.type === "project" && row.workspaceId === workspaceId;
  };
  router.get("/spaces", async (req, res) => {
    try {
      const owner = (req as unknown as AuthenticatedRequest).userId;
      const rows = await prisma.$queryRawUnsafe<any[]>(`SELECT w.*, m."role" FROM "WorkspaceSpaceV1" w JOIN "User" u ON u."id" = w."ownerId" AND u."accountStatus" = 'active' LEFT JOIN "WorkspaceMemberV1" m ON m."workspaceId" = w."id" AND m."userId" = ? WHERE w."ownerId" = ? OR m."userId" = ? ORDER BY w."createdAt" DESC LIMIT 100`, owner, owner, owner);
      return res.json({ spaces: [{ id: "personal", title: "Personal", role: "owner" }, ...rows.map(row => ({ id: row.id, title: row.title, role: row.ownerId === owner ? "owner" : row.role }))] });
    } catch { return res.status(503).json({ error: "workspace_unavailable" }); }
  });
  router.post("/spaces", async (req, res) => {
    try {
      const parsed = z.object({ accountId: z.string().max(64).optional(), id: z.string().uuid(), title: z.string().trim().min(1).max(100) }).strict().safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "invalid_workspace" });
      const owner = (req as unknown as AuthenticatedRequest).userId, input = parsed.data;
      if (input.accountId && input.accountId !== owner) return res.status(403).json({ error: "workspace_account_changed" });
      const previous = (await prisma.$queryRawUnsafe<any[]>(`SELECT * FROM "WorkspaceSpaceV1" WHERE "id" = ?`, input.id))[0];
      if (previous && (previous.ownerId !== owner || previous.title !== input.title)) return res.status(409).json({ error: "workspace_id_conflict" });
      if (!previous) await prisma.$executeRawUnsafe(`INSERT INTO "WorkspaceSpaceV1" ("id", "ownerId", "title") VALUES (?, ?, ?)`, input.id, owner, input.title);
      return res.status(previous ? 200 : 201).json({ space: { ...input, role: "owner" } });
    } catch { return res.status(503).json({ error: "workspace_unavailable" }); }
  });
  router.get("/spaces/:id/members", async (req, res) => {
    try {
      const owner = (req as unknown as AuthenticatedRequest).userId, permission = await access(owner, String(req.params.id));
      if (!permission || permission.id === "personal") return res.status(404).json({ error: "workspace_not_found" });
      const rows = await prisma.$queryRawUnsafe<any[]>(`SELECT m."userId", m."role", u."displayName", i."onewayId" FROM "WorkspaceMemberV1" m JOIN "User" u ON u."id"=m."userId" AND u."accountStatus"='active' LEFT JOIN "OneWayIdentity" i ON i."userId"=u."id" WHERE m."workspaceId" = ? ORDER BY u."displayName"`, permission.id);
      return res.json({ members: rows });
    } catch { return res.status(503).json({ error: "workspace_unavailable" }); }
  });
  router.post("/spaces/:id/members", async (req, res) => {
    try {
      const owner = (req as unknown as AuthenticatedRequest).userId, permission = await access(owner, String(req.params.id));
      if (!permission || permission.id === "personal") return res.status(404).json({ error: "workspace_not_found" });
      if (permission.role !== "owner") return res.status(403).json({ error: "workspace_owner_required" });
      const parsed = z.object({ accountId: z.string().max(64).optional(), oneWayId: z.string().trim().min(1).max(100), role: z.enum(["viewer", "editor"]) }).strict().safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "invalid_workspace_member" });
      if (parsed.data.accountId && parsed.data.accountId !== owner) return res.status(403).json({ error: "workspace_account_changed" });
      const target = (await prisma.$queryRawUnsafe<any[]>(`SELECT u."id", u."displayName", i."onewayId" FROM "OneWayIdentity" i JOIN "User" u ON u."id"=i."userId" AND u."accountStatus"='active' WHERE i."onewayId" = ? LIMIT 1`, parsed.data.oneWayId))[0];
      if (!target || target.id === owner) return res.status(404).json({ error: "workspace_member_not_available" });
      await prisma.$executeRawUnsafe(`INSERT INTO "WorkspaceMemberV1" ("workspaceId", "userId", "role") VALUES (?, ?, ?) ON CONFLICT("workspaceId", "userId") DO UPDATE SET "role"=excluded."role"`, permission.id, target.id, parsed.data.role);
      return res.json({ member: { userId: target.id, displayName: target.displayName, onewayId: target.onewayId, role: parsed.data.role } });
    } catch { return res.status(503).json({ error: "workspace_unavailable" }); }
  });
  router.delete("/spaces/:id/members/:userId", async (req, res) => {
    try {
      const owner = (req as unknown as AuthenticatedRequest).userId, permission = await access(owner, String(req.params.id));
      if (!permission || permission.id === "personal") return res.status(404).json({ error: "workspace_not_found" });
      if (permission.role !== "owner") return res.status(403).json({ error: "workspace_owner_required" });
      await prisma.$executeRawUnsafe(`DELETE FROM "WorkspaceMemberV1" WHERE "workspaceId" = ? AND "userId" = ?`, permission.id, String(req.params.userId));
      return res.json({ ok: true });
    } catch { return res.status(503).json({ error: "workspace_unavailable" }); }
  });
  router.get("/items", async (req, res) => {
    try {
      const query = z.object({ workspaceId: key.default("personal"), type: kind.optional(), from: timestamp.optional(), to: timestamp.optional() }).strict().safeParse(req.query);
      if (!query.success || (query.data.from && query.data.to && Date.parse(query.data.to) <= Date.parse(query.data.from))) return res.status(400).json({ error: "invalid_workspace_filter" });
      const owner = (req as unknown as AuthenticatedRequest).userId;
      const permission = await access(owner, query.data.workspaceId);
      if (!permission) return res.status(404).json({ error: "workspace_not_found" });
      const clauses = ['"workspaceId" = ?'], params: unknown[] = [permission.namespace];
      if (query.data.type) { clauses.push('"type" = ?'); params.push(query.data.type); }
      if (query.data.from || query.data.to) {
        clauses.push('"type" = \'event\'', 'json_valid("metadataJson")');
        if (query.data.to) { clauses.push('julianday(json_extract(CASE WHEN json_valid("metadataJson") THEN "metadataJson" ELSE \'{}\' END, \'$.event.startsAt\')) < julianday(?)'); params.push(query.data.to); }
        if (query.data.from) { clauses.push('julianday(json_extract(CASE WHEN json_valid("metadataJson") THEN "metadataJson" ELSE \'{}\' END, \'$.event.endsAt\')) > julianday(?)'); params.push(query.data.from); }
      }
      const rows = await prisma.$queryRawUnsafe<Row[]>(`SELECT * FROM "WorkspaceItem" WHERE ${clauses.join(" AND ")} ORDER BY "updatedAt" DESC, "id" ASC LIMIT 501`, ...params);
      return res.json({ items: rows.slice(0,500).map(dto), role: permission.role, workspaceId: permission.id, limit: 500, truncated: rows.length > 500 });
    } catch { return res.status(503).json({ error: "workspace_unavailable" }); }
  });
  router.get("/items/:id", async (req, res) => {
    try {
      const row = await owned(String(req.params.id), (req as unknown as AuthenticatedRequest).userId);
      return row ? res.json({ item: dto(row) }) : res.status(404).json({ error: "workspace_item_not_found" });
    } catch { return res.status(503).json({ error: "workspace_unavailable" }); }
  });
  router.post("/items", async (req, res) => {
    try {
      const parsed = itemBody.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "invalid_workspace_item" });
      const owner = (req as unknown as AuthenticatedRequest).userId, input = parsed.data, id = input.id || randomUUID();
      if (input.accountId && input.accountId !== owner) return res.status(403).json({ error: "workspace_account_changed" });
      const permission = await access(owner, input.workspaceId);
      if (!permission) return res.status(404).json({ error: "workspace_not_found" });
      if (permission.role === "viewer") return res.status(403).json({ error: "workspace_read_only" });
      const workspaceId = permission.namespace;
      if (!await validProject(owner, workspaceId, input.metadata.projectId)) return res.status(404).json({ error: "workspace_project_not_found" });
      const metadataJson = JSON.stringify({ ...input.metadata, version: 1, revision: 1 });
      const previous = await owned(id, owner);
      if (previous) {
        if (previous.workspaceId !== workspaceId || previous.type !== input.type || previous.title !== input.title || previous.status !== input.status || previous.metadataJson !== metadataJson) return res.status(409).json({ error: "workspace_id_conflict" });
        return res.json({ item: dto(previous) });
      }
      const guard = guardWrite(permission, owner);
      const inserted = await prisma.$executeRawUnsafe(`INSERT INTO "WorkspaceItem" ("id", "workspaceId", "type", "title", "status", "metadataJson", "createdAt", "updatedAt") SELECT ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP WHERE ${guard.sql}`, id, workspaceId, input.type, input.title, input.status, metadataJson, ...guard.params);
      if (!inserted) return res.status(403).json({ error: "workspace_access_changed" });
      return res.status(201).json({ item: dto((await owned(id, owner))!) });
    } catch { return res.status(503).json({ error: "workspace_unavailable" }); }
  });
  router.patch("/items/:id", async (req, res) => {
    try {
      const parsed = updateBody.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "invalid_workspace_update" });
      const owner = (req as unknown as AuthenticatedRequest).userId, row = await owned(String(req.params.id), owner);
      if (!row) return res.status(404).json({ error: "workspace_item_not_found" });
      if (row.access.role === "viewer") return res.status(403).json({ error: "workspace_read_only" });
      const input = parsed.data, revision = stored(row).revision;
      if (input.accountId && input.accountId !== owner) return res.status(403).json({ error: "workspace_account_changed" });
      if (revision !== input.expectedRevision) return res.status(409).json({ error: "workspace_revision_conflict" });
      const complete = itemBody.safeParse({ workspaceId: row.access.id, type: row.type, title: input.title, status: input.status, metadata: input.metadata });
      if (!complete.success) return res.status(400).json({ error: "invalid_workspace_update" });
      if (!await validProject(owner, row.workspaceId, input.metadata.projectId) || input.metadata.projectId === row.id) return res.status(404).json({ error: "workspace_project_not_found" });
      const next = JSON.stringify({ ...input.metadata, version: 1, revision: revision + 1 });
      const guard = guardWrite(row.access, owner);
      const changes = await prisma.$executeRawUnsafe(`UPDATE "WorkspaceItem" SET "title" = ?, "status" = ?, "metadataJson" = ?, "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = ? AND "workspaceId" = ? AND COALESCE("metadataJson", '') = ? AND ${guard.sql}`, input.title, input.status, next, row.id, row.workspaceId, row.metadataJson || "", ...guard.params);
      if (!changes) return res.status(409).json({ error: "workspace_revision_conflict" });
      return res.json({ item: dto((await owned(row.id, owner))!) });
    } catch { return res.status(503).json({ error: "workspace_unavailable" }); }
  });
  router.delete("/items/:id", async (req, res) => {
    try {
      const parsed = z.object({ accountId: z.string().max(64).optional(), expectedRevision: z.coerce.number().int().min(1) }).strict().safeParse(Object.keys(req.body || {}).length ? req.body : req.query);
      if (!parsed.success) return res.status(400).json({ error: "invalid_workspace_revision" });
      const owner = (req as unknown as AuthenticatedRequest).userId, row = await owned(String(req.params.id), owner);
      if (!row) return res.status(404).json({ error: "workspace_item_not_found" });
      if (parsed.data.accountId && parsed.data.accountId !== owner) return res.status(403).json({ error: "workspace_account_changed" });
      if (row.access.role === "viewer") return res.status(403).json({ error: "workspace_read_only" });
      if (stored(row).revision !== parsed.data.expectedRevision) return res.status(409).json({ error: "workspace_revision_conflict" });
      const guard = guardWrite(row.access, owner);
      const changes = await prisma.$executeRawUnsafe(`DELETE FROM "WorkspaceItem" WHERE "id" = ? AND "workspaceId" = ? AND COALESCE("metadataJson", '') = ? AND ${guard.sql}`, row.id, row.workspaceId, row.metadataJson || "", ...guard.params);
      if (!changes) return res.status(409).json({ error: "workspace_revision_conflict" });
      return res.json({ ok: true, id: row.id });
    } catch { return res.status(503).json({ error: "workspace_unavailable" }); }
  });
  return router;
}

/** Called by account erasure inside its existing transaction/retry boundary. */
export async function purgeWorkspaceOwner(prisma: Pick<PrismaClient, "$queryRawUnsafe" | "$executeRawUnsafe">, owner: string): Promise<void> {
  const tables = await prisma.$queryRawUnsafe<Array<{ name: string }>>(`SELECT "name" FROM sqlite_master WHERE "type"='table' AND "name" IN ('WorkspaceItem','WorkspaceSpaceV1','WorkspaceMemberV1')`);
  const available = new Set(tables.map(row => row.name));
  if (available.has("WorkspaceItem")) {
    const prefix = `${owner}:`;
    // No LIKE pattern and no nested-owner prefix match, even for dev identities.
    const rows = await prisma.$queryRawUnsafe<Array<{ id: string; workspaceId: string }>>(`SELECT "id", "workspaceId" FROM "WorkspaceItem" WHERE substr("workspaceId",1,?)=?`, prefix.length, prefix);
    for (const row of rows) if (key.safeParse(row.workspaceId.slice(prefix.length)).success) {
      await prisma.$executeRawUnsafe(`DELETE FROM "WorkspaceItem" WHERE "id"=? AND "workspaceId"=?`, row.id, row.workspaceId);
    }
  }
  if (available.has("WorkspaceSpaceV1")) {
    const spaces = await prisma.$queryRawUnsafe<Array<{ id: string }>>(`SELECT "id" FROM "WorkspaceSpaceV1" WHERE "ownerId"=?`, owner);
    for (const space of spaces) {
      if (available.has("WorkspaceItem")) await prisma.$executeRawUnsafe(`DELETE FROM "WorkspaceItem" WHERE "workspaceId"=?`, `team/${space.id}`);
      if (available.has("WorkspaceMemberV1")) await prisma.$executeRawUnsafe(`DELETE FROM "WorkspaceMemberV1" WHERE "workspaceId"=?`, space.id);
    }
    await prisma.$executeRawUnsafe(`DELETE FROM "WorkspaceSpaceV1" WHERE "ownerId"=?`, owner);
  }
  if (available.has("WorkspaceMemberV1")) await prisma.$executeRawUnsafe(`DELETE FROM "WorkspaceMemberV1" WHERE "userId"=?`, owner);
}

/** Account export includes owned content and the caller's membership metadata. */
export async function exportWorkspaceOwner(prisma: Pick<PrismaClient, "$queryRawUnsafe" | "$executeRawUnsafe">, owner: string): Promise<Record<string, unknown>> {
  const tables = await prisma.$queryRawUnsafe<Array<{ name: string }>>(`SELECT "name" FROM sqlite_master WHERE "type"='table' AND "name" IN ('WorkspaceItem','WorkspaceSpaceV1','WorkspaceMemberV1')`);
  const available = new Set(tables.map(row => row.name));
  const prefix = `${owner}:`;
  const privateRows = available.has("WorkspaceItem") ? await prisma.$queryRawUnsafe<Row[]>(`SELECT * FROM "WorkspaceItem" WHERE substr("workspaceId",1,?)=?`, prefix.length, prefix) : [];
  const spaces = available.has("WorkspaceSpaceV1") ? await prisma.$queryRawUnsafe<Array<{ id: string; ownerId: string; title: string; createdAt: string }>>(`SELECT * FROM "WorkspaceSpaceV1" WHERE "ownerId"=?`, owner) : [];
  const ownedSpaces: unknown[] = [];
  for (const space of spaces) {
    const items = available.has("WorkspaceItem") ? await prisma.$queryRawUnsafe<Row[]>(`SELECT * FROM "WorkspaceItem" WHERE "workspaceId"=?`, `team/${space.id}`) : [];
    const members = available.has("WorkspaceMemberV1") ? await prisma.$queryRawUnsafe<Array<{ userId: string; role: string }>>(`SELECT "userId","role" FROM "WorkspaceMemberV1" WHERE "workspaceId"=?`, space.id) : [];
    ownedSpaces.push({ ...space, items: items.map(dto), members });
  }
  const memberships = available.has("WorkspaceMemberV1") ? await prisma.$queryRawUnsafe<Array<{ workspaceId: string; role: string }>>(`SELECT "workspaceId","role" FROM "WorkspaceMemberV1" WHERE "userId"=?`, owner) : [];
  return { personalItems: privateRows.filter(row => key.safeParse(row.workspaceId.slice(prefix.length)).success).map(dto), ownedSpaces, memberships };
}
