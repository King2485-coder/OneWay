import path from "node:path";

import type { PrismaClient } from "@prisma/client";
import express, { type Request, type Response } from "express";
import { z } from "zod";

import { issueStoryMediaToken, verifyStoryMediaToken } from "../lib/storyMediaTokens";
import { authMiddleware, type AuthenticatedRequest } from "../middleware/auth";

const storyIdSchema = z.string().uuid();
const signedMediaQuerySchema = z.object({
  viewer: z.string().min(1).max(256),
  expires: z.coerce.number().int().positive(),
  signature: z.string().regex(/^[a-f0-9]{64}$/i),
});

interface StoryMediaRouterDependencies {
  prisma: PrismaClient;
}

export function storyMediaRouter({ prisma }: StoryMediaRouterDependencies): express.Router {
  const router = express.Router();
  const uploadDirectory = path.join(process.cwd(), "uploads", "stories");

  router.get(
    "/:storyId/token",
    authMiddleware,
    asyncRoute(async (req, res) => {
      const parsedId = storyIdSchema.safeParse(req.params.storyId);
      if (!parsedId.success) {
        res.status(400).json({ error: "invalid_story_id" });
        return;
      }

      const viewerId = (req as AuthenticatedRequest).userId;
      const story = await visibleStory(prisma, parsedId.data, viewerId);
      if (!story || !story.mediaUrl) {
        res.status(404).json({ error: "story_media_not_found" });
        return;
      }

      const token = issueStoryMediaToken(story.id, viewerId);
      const configuredBase = process.env.API_BASE_URL?.replace(/\/$/, "");
      const base = configuredBase || `${req.protocol}://${req.get("host")}`;
      const query = new URLSearchParams({
        viewer: token.viewerId,
        expires: String(token.expiresAt),
        signature: token.signature,
      });

      res.json({
        url: `${base}/api/story-media/${story.id}?${query.toString()}`,
        expiresAt: new Date(token.expiresAt).toISOString(),
      });
    })
  );

  router.get(
    "/:storyId",
    asyncRoute(async (req, res) => {
      const parsedId = storyIdSchema.safeParse(req.params.storyId);
      const parsedQuery = signedMediaQuerySchema.safeParse(req.query);
      if (!parsedId.success || !parsedQuery.success) {
        res.status(400).json({ error: "invalid_story_media_request" });
        return;
      }

      const { viewer, expires, signature } = parsedQuery.data;
      if (!verifyStoryMediaToken(parsedId.data, viewer, expires, signature)) {
        res.status(403).json({ error: "invalid_or_expired_story_media_token" });
        return;
      }

      const story = await visibleStory(prisma, parsedId.data, viewer);
      if (!story || !story.mediaUrl) {
        res.status(404).json({ error: "story_media_not_found" });
        return;
      }

      const filename = safeStoryFilename(story.mediaUrl);
      if (!filename) {
        res.status(404).json({ error: "story_media_not_found" });
        return;
      }

      const filePath = path.join(uploadDirectory, filename);
      res.setHeader("Cache-Control", "private, max-age=300, no-transform");
      res.sendFile(filePath, (error) => {
        if (!error || res.headersSent) return;
        res.status(404).json({ error: "story_media_not_found" });
      });
    })
  );

  return router;
}

function asyncRoute(
  handler: (req: Request, res: Response) => Promise<void>
): express.RequestHandler {
  return (req, res, next) => {
    void handler(req, res).catch(next);
  };
}

async function visibleStory(prisma: PrismaClient, storyId: string, userId: string) {
  const story = await prisma.story.findUnique({ where: { id: storyId } });
  if (!story || story.expiresAt <= new Date()) return null;
  if (story.authorId === userId || story.visibility === "everyone") return story;
  if (story.visibility !== "friends") return null;

  const friendship = await prisma.friendship.findFirst({
    where: {
      status: "accepted",
      OR: [
        { requesterId: userId, addresseeId: story.authorId },
        { requesterId: story.authorId, addresseeId: userId },
      ],
    },
    select: { id: true },
  });
  return friendship ? story : null;
}

function safeStoryFilename(mediaUrl: string): string | null {
  try {
    const pathname = new URL(mediaUrl).pathname;
    if (!pathname.startsWith("/uploads/stories/")) return null;
    const filename = decodeURIComponent(pathname.split("/").pop() || "");
    if (!filename || path.basename(filename) !== filename) return null;
    return filename;
  } catch {
    return null;
  }
}
