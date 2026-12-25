import { admitMultipart, trackMultipartWork } from "../lib/multipartAdmission";
import { boundedMultipartLimits } from "../lib/multipartLimits";
import express, { type RequestHandler, type Response } from "express";
import multer from "multer";
import { z } from "zod";
import type { PrismaClient } from "@prisma/client";
import type { ObjectStorage } from "../lib/storage/ObjectStorage";
import type { AuthenticatedRequest } from "../middleware/auth";
import { financialAccountAuth } from "../middleware/financialAccountAuth";
import { CloudDriveError, CloudDriveService, CLOUD_DRIVE_MAX_FILE } from "../services/CloudDriveService";

const name = z.string().trim().min(1).max(180);
const uuid = z.string().uuid();
const folderInput = z.object({ name, parentId: uuid.optional() }).strict();
const grantInput = z.object({ resourceType: z.enum(["file", "folder"]), resourceId: uuid, recipientId: uuid, expiresAt: z.string().datetime() }).strict();

/** Mount at /api/cloud-drive. Link tokens are POST bodies, never query strings,
 * JWTs in URLs or direct object-storage links. Every download is authenticated. */
export function cloudDriveRouter(deps: { prisma: PrismaClient; storage?: ObjectStorage | null; authenticate?: RequestHandler; clock?: () => number }) {
  const router = express.Router(), service = new CloudDriveService(deps.prisma, { storage: deps.storage, clock: deps.clock });
  router.use(deps.authenticate ?? financialAccountAuth);
  router.use((_req, res, next) => { res.set({ "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" }); next(); });
  const owner = (req: express.Request) => (req as AuthenticatedRequest).userId;
  const wrap = (fn: (req: express.Request, res: Response) => Promise<void>): RequestHandler => (req, res) => { fn(req, res).catch(error => {
    if (error instanceof CloudDriveError) res.status(error.status).json({ error: error.code });
    else if (error instanceof z.ZodError) res.status(400).json({ error: "invalid_cloud_request" });
    else res.status(503).json({ error: "cloud_temporarily_unavailable" });
  }); };
  const content = (res: Response, item: Awaited<ReturnType<CloudDriveService["download"]>>) => {
    // Download only. Do not execute untrusted HTML/SVG or expose bucket URLs.
    res.set({ "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(item.file.name)}`, "X-OneWay-File-Id": item.file.id }).send(item.data);
  };
  router.get("/items", wrap(async (req, res) => { const query = z.object({ folderId: uuid.optional() }).strict().parse(req.query); res.json(await service.list(owner(req), query.folderId)); }));
  router.post("/folders", wrap(async (req, res) => { const body = folderInput.parse(req.body); res.status(201).json({ folder: await service.createFolder(owner(req), body.name, body.parentId) }); }));
  router.delete("/folders/:id", wrap(async (req, res) => { await service.deleteFolder(owner(req), uuid.parse(req.params.id)); res.status(204).end(); }));
  router.get("/shared", wrap(async (req, res) => { res.json({ folders: await service.shared(owner(req)) }); }));
  router.get("/grants", wrap(async (req, res) => { res.json({ grants: await service.grants(owner(req)) }); }));
  router.post("/grants", wrap(async (req, res) => { const b = grantInput.parse(req.body); res.status(201).json(await service.grant(owner(req), b.resourceType, b.resourceId, b.recipientId, Date.parse(b.expiresAt))); }));
  router.delete("/grants/:id", wrap(async (req, res) => { await service.revoke(owner(req), uuid.parse(req.params.id)); res.status(204).end(); }));
  router.get("/files/:id/content", wrap(async (req, res) => { res.vary("Authorization"); content(res, await service.download(owner(req), uuid.parse(req.params.id))); }));
  router.post("/links/open", wrap(async (req, res) => { const b = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict().parse(req.body); res.vary("Authorization"); content(res, await service.openLink(owner(req), b.token)); }));
  router.delete("/files/:id", wrap(async (req, res) => { await service.deleteFile(owner(req), uuid.parse(req.params.id)); res.status(204).end(); }));
  const pending = new Set<string>();
  // Busboy emits partsLimit when it reaches this count. Permit the native
  // folderId + file pair; files/fields limits and the strict schema reject extras.
  const upload = multer({ storage: multer.memoryStorage(), limits: boundedMultipartLimits({ fileSize: CLOUD_DRIVE_MAX_FILE, files: 1, fields: 1, fieldSize: 80, parts: 3 }) });
  router.post("/files", (req, res, next) => {
    const actor = owner(req); if (pending.has(actor) || pending.size >= 2) { res.status(429).json({ error: "cloud_busy" }); return; }
    pending.add(actor); const release = () => pending.delete(actor); res.once("finish", release); res.once("close", release);
    admitMultipart(upload.single("file"))(req, res, error => { if (error) { res.status(error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ error: "invalid_cloud_upload" }); return; } next(); });
  }, wrap(trackMultipartWork(async (req, res) => {
    const b = z.object({ folderId: uuid.optional() }).strict().parse(req.body); if (!req.file) throw new CloudDriveError(400, "cloud_file_required");
    res.status(201).json({ file: await service.upload(owner(req), req.file.originalname, req.file.mimetype, req.file.buffer, b.folderId) });
  })));
  return router;
}
