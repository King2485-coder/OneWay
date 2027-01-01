import express, { type RequestHandler } from "express";
import type { PrismaClient } from "@prisma/client";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import type { StandardMutationBridge } from "../services/standard181/policy/mutation-contract";
import { businessProfileByHandle, findBusinessProfiles, ownerProfiles, saveAccountBusinessProfile, updateProfilePreferences } from "../services/AccountProfiles";
const { installStandardMutationRouteGuards } = require("../services/standard181/policy/oneway-mutation-bridge.mjs");

const preferences = z.object({
  mode: z.enum(["personal", "business", "both"]).optional(),
  showBusinessOnPersonal: z.boolean().optional(),
  showPersonalOnBusiness: z.boolean().optional(),
}).strict();
const business = z.object({
  handle: z.string().trim().toLowerCase().regex(/^[a-z][a-z0-9_-]{2,29}$/),
  displayName: z.string().trim().min(1).max(120),
  bio: z.string().trim().max(280).default(""),
  industry: z.string().trim().max(80).default(""),
  discoverable: z.boolean().default(false),
}).strict();
const reserved = new Set(["admin", "support", "oneway", "security", "official", "help", "api", "test"]);

/** Account-owned profile settings; does not change communication or release authority. */
export function accountProfilesRouter(deps: { prisma: PrismaClient; authenticate: RequestHandler; standardMutations?: StandardMutationBridge }) {
  const router = express.Router();
  router.use(deps.authenticate);
  router.use((_req, res, next) => { res.set("Cache-Control", "private, no-store"); next(); });
  if (deps.standardMutations) installStandardMutationRouteGuards(router, deps.standardMutations);
  const uid = (req: express.Request) => (req as express.Request & { userId: string }).userId;
  const wrap = (fn: (req: express.Request, res: express.Response) => Promise<unknown>): RequestHandler => (req, res, next) => {
    return fn(req, res).catch(error => {
      if (error instanceof z.ZodError) return void res.status(400).json({ error: "invalid_request" });
      if (error?.code === "P2002" || (error?.code === "P2010" && /UNIQUE constraint failed: AccountBusinessProfile.handle/.test(error?.meta?.message ?? ""))) return void res.status(409).json({ error: "handle_unavailable" });
      next(error);
    });
  };
  router.use((req, res, next) => {
    deps.prisma.user.findFirst({ where: { id: uid(req), accountStatus: "active", publicProfileHiddenAt: null }, select: { id: true } })
      .then(user => user ? next() : res.status(401).json({ error: "account_not_active" })).catch(next);
  });
  const writes = rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: true, legacyHeaders: false, keyGenerator: req => uid(req), message: { error: "too_many_profile_changes" } });
  router.get("/", wrap(async (req, res) => { res.json(await ownerProfiles(deps.prisma, uid(req))); }));
  router.patch("/", writes, wrap(async (req, res) => {
    await updateProfilePreferences(deps.prisma, uid(req), preferences.parse(req.body));
    res.json(await ownerProfiles(deps.prisma, uid(req)));
  }));
  router.put("/business", writes, wrap(async (req, res) => {
    const data = business.parse(req.body);
    if (reserved.has(data.handle)) return res.status(409).json({ error: "handle_unavailable" });
    res.json({ profile: await saveAccountBusinessProfile(deps.prisma, uid(req), data) });
  }));
  router.get("/business", wrap(async (req, res) => {
    const query = z.object({ q: z.string().trim().max(80).default("") }).strict().parse(req.query);
    res.json({ profiles: await findBusinessProfiles(deps.prisma, query.q, uid(req)) });
  }));
  router.get("/business/:handle", wrap(async (req, res) => {
    const handle = business.shape.handle.parse(req.params.handle);
    const profile = await businessProfileByHandle(deps.prisma, handle, uid(req));
    if (!profile) return res.status(404).json({ error: "profile_not_found" });
    res.json({ profile });
  }));
  return router;
}
