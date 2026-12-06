import type { PrismaClient } from "@prisma/client";
import express, { type Request, type Response } from "express";
import { z } from "zod";

import { authMiddleware, type AuthenticatedRequest } from "../middleware/auth";

const storyIdSchema = z.string().uuid();

interface StoryScreenshotPolicyDependencies {
  prisma: PrismaClient;
}

/**
 * Intercepts screenshot events before the main Stories router. The creator's
 * screenshot-alert preference is authoritative: when disabled, no screenshot
 * event is persisted or exposed through insights.
 */
export function storyScreenshotPolicyRouter({
  prisma,
}: StoryScreenshotPolicyDependencies): express.Router {
  const router = express.Router();

  router.post(
    "/:storyId/screenshot",
    authMiddleware,
    asyncRoute(async (req, res) => {
      const parsedId = storyIdSchema.safeParse(req.params.storyId);
      if (!parsedId.success) {
        res.status(400).json({ error: "invalid_story_id" });
        return;
      }

      const viewerId = (req as AuthenticatedRequest).userId;
      await ensureUser(prisma, viewerId);
      const story = await visibleStory(prisma, parsedId.data, viewerId);
      if (!story) {
        res.status(404).json({ error: "story_not_found" });
        return;
      }
      if (story.authorId === viewerId) {
        res.status(204).end();
        return;
      }

      const creatorPrivacy = await prisma.storyPrivacy.findUnique({
        where: { userId: story.authorId },
      });
      if (creatorPrivacy?.screenshotAlerts === false) {
        res.status(204).end();
        return;
      }

      const viewerPrivacy = await getOrCreatePrivacy(prisma, viewerId);
      const now = new Date();
      await prisma.storyView.upsert({
        where: { storyId_viewerId: { storyId: story.id, viewerId } },
        update: {
          lastViewedAt: now,
          screenshotDetected: true,
          isNamedReceipt: viewerPrivacy.shareNamedViewReceipts,
        },
        create: {
          storyId: story.id,
          viewerId,
          firstViewedAt: now,
          lastViewedAt: now,
          screenshotDetected: true,
          isNamedReceipt: viewerPrivacy.shareNamedViewReceipts,
        },
      });

      res.status(204).end();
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

async function ensureUser(prisma: PrismaClient, userId: string): Promise<void> {
  await prisma.user.upsert({
    where: { id: userId },
    update: {},
    create: { id: userId, displayName: "OneWay User" },
  });
}

async function getOrCreatePrivacy(prisma: PrismaClient, userId: string) {
  return prisma.storyPrivacy.upsert({
    where: { userId },
    update: {},
    create: { userId },
  });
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
