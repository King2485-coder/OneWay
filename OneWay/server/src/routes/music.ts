import express, { type RequestHandler } from "express";
import rateLimit from "express-rate-limit";
import path from "node:path";
import type { PrismaClient } from "@prisma/client";
import type { ObjectStorage } from "../lib/storage/ObjectStorage";
import { LocalObjectStorage } from "../lib/storage/LocalObjectStorage";
import { S3ObjectStorage } from "../lib/storage/S3ObjectStorage";
import { authMiddleware, type AuthenticatedRequest } from "../middleware/auth";
import { isFieldEncryptionEnabled } from "../services/privacy/EncryptionService";
import { MusicAssets, MusicAssetError, MUSIC_CHUNK_BYTES } from "../services/music/MusicAssets";
import { MusicWorkspace } from "../services/music/MusicWorkspace";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Reconstructing one bounded WAV can require several buffers. Fail fast rather
// than queue unbounded media work across accounts or router instances. Upload
// parsing also acquires this slot before allocating its raw chunk buffer.
let heavyReadActive = false;
type RouterOptions = { db: PrismaClient; authenticate?: RequestHandler; storage?: ObjectStorage; privateStorageConfigured?: boolean; enabled?: boolean; workspace?: MusicWorkspace; assets?: MusicAssets; cleanupIntervalMs?: number };

function privateStorage(): ObjectStorage | null {
  if (process.env.ONEWAY_MUSIC_PRIVATE_STORAGE_CONFIRMED !== "true" || !isFieldEncryptionEnabled()) return null;
  const directory = process.env.ONEWAY_MUSIC_PRIVATE_STORAGE_DIR?.trim();
  if (directory) {
    if (!path.isAbsolute(directory)) return null;
    const resolved = path.resolve(directory);
    const forbidden = [path.resolve(process.cwd(), "uploads"), path.resolve(process.cwd(), "public"), ...(process.env.UPLOADS_DIR ? [path.resolve(process.env.UPLOADS_DIR)] : [])];
    if (forbidden.some((root) => resolved === root || resolved.startsWith(root + path.sep))) return null;
    return new LocalObjectStorage({ root: resolved });
  }
  return S3ObjectStorage.fromEnv();
}

/** Private music API. This feature has no purchase, payout or transfer endpoint. */
export function musicRouter(options: RouterOptions): express.Router {
  const router = express.Router();
  const storage = options.storage ?? privateStorage();
  const assets = options.assets ?? new MusicAssets(options.db, storage, { privateStorageConfigured: options.privateStorageConfigured, enabled: options.enabled });
  const service = options.workspace ?? new MusicWorkspace(options.db, assets, { enabled: assets.enabled() });
  const user = (req: express.Request) => (req as AuthenticatedRequest).userId;
  const id = (value: unknown) => { if (typeof value !== "string" || !UUID.test(value)) throw new MusicAssetError(400, "invalid_identifier"); return value; };
  const signedReviewer = (req: express.Request) => { if ((req as AuthenticatedRequest).authMode !== "jwt") throw new MusicAssetError(403, "reviewer_session_required"); };
  const asyncRoute = (handler: (req: express.Request, res: express.Response) => Promise<void>): RequestHandler => (req, res, next) => { void handler(req, res).catch(next); };
  const heavyRoute = (handler: (req: express.Request, res: express.Response) => Promise<void>): RequestHandler => (req, res, next) => {
    if (heavyReadActive) { res.status(503).json({ error: "music_busy" }); return; }
    heavyReadActive = true;
    let workDone = false, responseEnded = false, released = false;
    const release = () => { if (workDone && responseEnded && !released) { released = true; heavyReadActive = false; } };
    const ended = () => { responseEnded = true; release(); };
    res.once("finish", ended); res.once("close", ended);
    void Promise.resolve().then(() => handler(req, res)).catch(next).finally(() => {
      workDone = true;
      if (res.destroyed || res.writableFinished) responseEnded = true;
      release();
    });
  };
  const body = (req: express.Request): Record<string, unknown> => {
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body) || Buffer.isBuffer(req.body) || Buffer.byteLength(JSON.stringify(req.body)) > 128 * 1024) throw new MusicAssetError(400, "invalid_request");
    return req.body;
  };
  const noBody = (req: express.Request) => { if (Object.keys(body(req)).length) throw new MusicAssetError(400, "invalid_request"); };
  const sendBytes = (res: express.Response, content: { bytes: Buffer; mime: string; name: string }, attachment: boolean) => {
    res.set({ "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox", "Content-Type": content.mime, "Content-Disposition": `${attachment ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(content.name)}`, "Accept-Ranges": "none", "Content-Length": String(content.bytes.length) });
    res.status(200).send(content.bytes);
  };

  router.use(options.authenticate ?? authMiddleware);
  router.use((_req, res, next) => { res.set("Cache-Control", "private, no-store"); next(); });
  router.use(rateLimit({ windowMs: 60_000, limit: 240, standardHeaders: "draft-7", legacyHeaders: false, keyGenerator: (req) => user(req), skip: (req) => ["GET", "HEAD"].includes(req.method), handler: (_req, res) => { res.status(429).json({ error: "music_rate_limited" }); } }));
  router.use(express.json({ limit: "128kb", strict: true }));
  router.get("/workspace", asyncRoute(async (req, res) => { res.json(await service.workspace(user(req))); }));
  router.use((req, _res, next) => { void service.requireParticipant(user(req)).then(() => next(), next); });
  router.put("/artist", asyncRoute(async (req, res) => { res.json(await service.saveArtist(user(req), body(req))); }));
  router.post("/releases", asyncRoute(async (req, res) => { res.status(201).json(await service.createRelease(user(req), body(req))); }));
  router.put("/releases/:id", asyncRoute(async (req, res) => { res.json(await service.saveRelease(user(req), id(req.params.id), body(req))); }));
  router.post("/releases/:id/submit", asyncRoute(async (req, res) => { res.json(await service.submit(user(req), id(req.params.id), body(req))); }));
  router.post("/releases/:id/publish", asyncRoute(async (req, res) => { res.json(await service.publish(user(req), id(req.params.id), body(req))); }));
  router.get("/reviews", asyncRoute(async (req, res) => { signedReviewer(req); res.json(await service.reviews(user(req))); }));
  router.post("/reviews/:id/decision", asyncRoute(async (req, res) => { signedReviewer(req); res.json(await service.decide(user(req), id(req.params.id), body(req))); }));
  router.get("/catalog", asyncRoute(async (req, res) => { res.json(await service.catalog(user(req))); }));
  router.get("/library", asyncRoute(async (req, res) => { res.json(await service.library(user(req))); }));

  router.post("/assets", asyncRoute(async (req, res) => { res.status(201).json(await assets.create(user(req), body(req))); }));
  const rawChunk = express.raw({ type: "application/octet-stream", limit: MUSIC_CHUNK_BYTES, inflate: false });
  router.put("/assets/:id/chunk", heavyRoute(async (req, res) => {
    await new Promise<void>((resolve, reject) => rawChunk(req, res, (error) => error ? reject(error) : resolve()));
    const offset = req.headers["x-oneway-upload-offset"];
    if (typeof offset !== "string" || !/^(0|[1-9][0-9]*)$/.test(offset) || !Number.isSafeInteger(Number(offset)) || !Buffer.isBuffer(req.body)) throw new MusicAssetError(400, "invalid_upload_chunk");
    res.json(await assets.appendChunk(user(req), id(req.params.id), Number(offset), req.body));
  }));
  router.post("/assets/:id/complete", heavyRoute(async (req, res) => { noBody(req); res.json(await assets.complete(user(req), id(req.params.id))); }));
  router.delete("/assets/:id", asyncRoute(async (req, res) => { await assets.cancelUpload(user(req), id(req.params.id)); res.status(204).end(); }));
  const assetOwner = async (req: express.Request, assetId: string) => {
    if (await assets.lookup(user(req), assetId)) return user(req);
    signedReviewer(req);
    let owner: string | null;
    try { owner = await service.reviewerAssetOwner(user(req), assetId); }
    catch (error) {
      if ((error as { status?: number }).status === 403) throw new MusicAssetError(404, "asset_not_found");
      throw error;
    }
    if (!owner) throw new MusicAssetError(404, "asset_not_found");
    return owner;
  };
  router.get("/assets/:id", asyncRoute(async (req, res) => {
    const assetId = id(req.params.id), owner = await assetOwner(req, assetId), asset = await assets.lookup(owner, assetId);
    if (!asset) throw new MusicAssetError(404, "asset_not_found");
    res.json(assets.publicDTO(asset));
  }));
  router.get("/assets/:id/content", heavyRoute(async (req, res) => {
    const assetId = id(req.params.id), owner = await assetOwner(req, assetId), content = await assets.readInternal(owner, assetId);
    // Storage can outlive account revocation/deletion. Recheck the caller for
    // owner reads as well as reviewer reads before any private bytes are sent.
    await service.requireParticipant(user(req));
    // Recheck review scope immediately before delivery, after storage I/O.
    if (owner !== user(req) && await service.reviewerAssetOwner(user(req), assetId) !== owner) throw new MusicAssetError(404, "asset_not_found");
    sendBytes(res, content, !content.mime.startsWith("image/") && !content.mime.startsWith("audio/"));
  }));
  router.get("/catalog/:releaseId/tracks/:trackId/preview", heavyRoute(async (req, res) => {
    const releaseId = id(req.params.releaseId), trackId = id(req.params.trackId);
    const grant = await service.resolvePreview(user(req), releaseId, trackId);
    const bytes = await assets.excerpt(grant.ownerId, grant.audioAssetId, grant.previewStart, grant.previewDuration);
    const current = await service.resolvePreview(user(req), releaseId, trackId);
    if (JSON.stringify(grant) !== JSON.stringify(current)) throw new MusicAssetError(409, "music_permissions_changed");
    sendBytes(res, { bytes, mime: "audio/wav", name: "licensed-preview.wav" }, false);
  }));
  router.get("/library/:releaseId/tracks/:trackId/audio", heavyRoute(async (req, res) => {
    if (Object.keys(req.query).some((key) => key !== "download") || ![undefined, "true", "false"].includes(req.query.download as string | undefined)) throw new MusicAssetError(400, "invalid_request");
    const releaseId = id(req.params.releaseId), trackId = id(req.params.trackId), download = req.query.download === "true";
    const grant = await service.resolveLibraryAudio(user(req), releaseId, trackId, download), content = await assets.readInternal(grant.ownerId, grant.audioAssetId);
    const current = await service.resolveLibraryAudio(user(req), releaseId, trackId, download);
    if (JSON.stringify(grant) !== JSON.stringify(current)) throw new MusicAssetError(409, "music_permissions_changed");
    sendBytes(res, content, download);
  }));
  for (const scope of ["catalog", "library"] as const) router.get(`/${scope}/:releaseId/artwork`, heavyRoute(async (req, res) => {
    const resolve = scope === "catalog" ? service.resolveCatalogArtwork.bind(service) : service.resolveLibraryArtwork.bind(service);
    const releaseId = id(req.params.releaseId), grant = await resolve(user(req), releaseId), content = await assets.readInternal(grant.ownerId, grant.artworkAssetId);
    const current = await resolve(user(req), releaseId);
    if (JSON.stringify(grant) !== JSON.stringify(current) || !["image/jpeg", "image/png"].includes(content.mime)) throw new MusicAssetError(409, "music_permissions_changed");
    sendBytes(res, content, false);
  }));
  router.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const candidate = error as { status?: unknown; code?: unknown; type?: string };
    if (candidate.type === "entity.too.large") { res.status(413).json({ error: "music_request_too_large" }); return; }
    if (candidate.type === "entity.parse.failed" || candidate.type === "encoding.unsupported") { res.status(400).json({ error: "invalid_request" }); return; }
    if (typeof candidate.status === "number" && candidate.status >= 400 && candidate.status < 600 && typeof candidate.code === "string" && /^[a-z0-9_]+$/.test(candidate.code)) { res.status(candidate.status).json({ error: candidate.code }); return; }
    res.status(503).json({ error: "music_temporarily_unavailable" });
  });
  if (assets.housekeepingEnabled()) {
    void assets.cleanupDeletedObjects().catch(() => undefined);
    const timer = setInterval(() => { void assets.cleanupDeletedObjects().catch(() => undefined); }, Math.max(1000, options.cleanupIntervalMs ?? 30_000));
    timer.unref();
  }
  return router;
}
