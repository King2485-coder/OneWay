import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { Prisma, PrismaClient } from "@prisma/client";
import express, { type NextFunction, type Request, type Response } from "express";
import multer from "multer";
import { z } from "zod";

import { logger } from "../lib/logger";
import { authMiddleware, type AuthenticatedRequest } from "../middleware/auth";

const STORY_LIFETIME_MS = 24 * 60 * 60 * 1000;
const DEFAULT_VIEWER_HISTORY_HOURS = 48;
const MAX_VIEWER_HISTORY_HOURS = 168;
const STORY_UPLOAD_LIMIT_BYTES = 100 * 1024 * 1024;
const acceptedStoryMimeTypes = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "image/heif",
  "video/mp4",
  "video/quicktime",
]);

const storyVisibilitySchema = z.enum(["onlyMe", "friends", "everyone"]);
const storyMediaTypeSchema = z.enum(["photo", "video"]);
const storyReactionSchema = z.enum(["❤️", "🔥", "😂", "👏", "😮"]);

const createStorySchema = z
  .object({
    caption: z.string().trim().max(500).default(""),
    visibility: storyVisibilitySchema.default("friends"),
    mediaType: storyMediaTypeSchema.nullish(),
    mediaUrl: z.string().url().max(2048).nullish(),
    mediaFileName: z.string().max(255).nullish(),
    mediaByteCount: z.number().int().min(0).max(STORY_UPLOAD_LIMIT_BYTES).nullish(),
  })
  .superRefine((value, context) => {
    const hasMedia = Boolean(value.mediaUrl || value.mediaType || value.mediaFileName || value.mediaByteCount);
    if (hasMedia && (!value.mediaUrl || !value.mediaType)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "mediaUrl and mediaType must be provided together",
      });
    }
    if (!value.caption && !value.mediaUrl) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "A story needs text or media",
      });
    }
  });

const viewSchema = z.object({
  completionFraction: z.number().finite().min(0).max(1).default(1),
});

const reactionSchema = z.object({
  reaction: storyReactionSchema.nullable(),
});

const privacySchema = z.object({
  shareNamedViewReceipts: z.boolean(),
  allowViewersWithoutReceipts: z.boolean(),
  allowReplies: z.boolean(),
  allowSharing: z.boolean(),
  screenshotAlerts: z.boolean(),
  namedViewerHistoryHours: z.number().int().min(24).max(MAX_VIEWER_HISTORY_HOURS),
});

const storyIdSchema = z.string().uuid();

type StoryWithAuthor = Prisma.StoryGetPayload<{
  include: {
    author: {
      select: {
        id: true;
        displayName: true;
        handle: true;
      };
    };
  };
}>;

interface StoryRouterDependencies {
  prisma: PrismaClient;
}

export function storiesRouter({ prisma }: StoryRouterDependencies): express.Router {
  const router = express.Router();
  const uploadDirectory = path.join(process.cwd(), "uploads", "stories");
  fs.mkdirSync(uploadDirectory, { recursive: true });

  const upload = multer({
    storage: multer.diskStorage({
      destination: uploadDirectory,
      filename: (_req, file, callback) => {
        callback(null, `${Date.now()}-${crypto.randomUUID()}${extensionFor(file.mimetype)}`);
      },
    }),
    limits: { fileSize: STORY_UPLOAD_LIMIT_BYTES, files: 1 },
    fileFilter: (_req, file, callback) => {
      if (acceptedStoryMimeTypes.has(file.mimetype)) {
        callback(null, true);
        return;
      }
      callback(new Error("unsupported_story_media_type"));
    },
  });

  router.use(authMiddleware);

  router.get(
    "/feed",
    asyncRoute(async (req, res) => {
      const userId = currentUserId(req);
      await ensureUser(prisma, userId);
      const friendIds = await acceptedFriendIds(prisma, userId);
      const now = new Date();

      const stories = await prisma.story.findMany({
        where: {
          expiresAt: { gt: now },
          authorId: { not: userId },
          OR: [
            { visibility: "everyone" },
            ...(friendIds.length > 0
              ? [{ visibility: "friends", authorId: { in: friendIds } }]
              : []),
          ],
        },
        include: {
          author: { select: { id: true, displayName: true, handle: true } },
        },
        orderBy: { createdAt: "desc" },
        take: 100,
      });

      res.json({ stories: stories.map((story) => toStoryDTO(story, userId)) });
    })
  );

  router.get(
    "/mine",
    asyncRoute(async (req, res) => {
      const userId = currentUserId(req);
      await ensureUser(prisma, userId);
      const story = await prisma.story.findFirst({
        where: { authorId: userId, expiresAt: { gt: new Date() } },
        include: {
          author: { select: { id: true, displayName: true, handle: true } },
        },
        orderBy: { createdAt: "desc" },
      });

      res.json({ story: story ? toStoryDTO(story, userId) : null });
    })
  );

  router.post(
    "/media",
    (req, res) => {
      upload.single("media")(req, res, (error) => {
        if (error) {
          const status = error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE" ? 413 : 400;
          res.status(status).json({
            error: error instanceof multer.MulterError ? error.code : error.message,
          });
          return;
        }

        if (!req.file) {
          res.status(400).json({ error: "media_required" });
          return;
        }

        const mediaType = req.file.mimetype.startsWith("video/") ? "video" : "photo";
        res.status(201).json({
          mediaType,
          mediaUrl: publicStoryMediaURL(req, req.file.filename),
          mediaFileName: req.file.originalname,
          mediaByteCount: req.file.size,
        });
      });
    }
  );

  router.get(
    "/privacy",
    asyncRoute(async (req, res) => {
      const userId = currentUserId(req);
      await ensureUser(prisma, userId);
      const privacy = await getOrCreatePrivacy(prisma, userId);
      res.json(toPrivacyDTO(privacy));
    })
  );

  router.patch(
    "/privacy",
    asyncRoute(async (req, res) => {
      const parsed = privacySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: "invalid_body", issues: parsed.error.issues });
        return;
      }

      const userId = currentUserId(req);
      await ensureUser(prisma, userId);
      const privacy = await prisma.storyPrivacy.upsert({
        where: { userId },
        update: parsed.data,
        create: { userId, ...parsed.data },
      });

      await prisma.story.updateMany({
        where: { authorId: userId, expiresAt: { gt: new Date() } },
        data: {
          allowsReplies: privacy.allowReplies,
          allowsSharing: privacy.allowSharing,
          allowsAnonymousViewers: privacy.allowViewersWithoutReceipts,
        },
      });

      res.json(toPrivacyDTO(privacy));
    })
  );

  router.post(
    "/",
    asyncRoute(async (req, res) => {
      const parsed = createStorySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: "invalid_body", issues: parsed.error.issues });
        return;
      }

      const userId = currentUserId(req);
      await ensureUser(prisma, userId);
      const privacy = await getOrCreatePrivacy(prisma, userId);
      const now = new Date();
      const expiresAt = new Date(now.getTime() + STORY_LIFETIME_MS);

      const story = await prisma.$transaction(async (transaction) => {
        await transaction.story.updateMany({
          where: { authorId: userId, expiresAt: { gt: now } },
          data: { expiresAt: now },
        });

        return transaction.story.create({
          data: {
            authorId: userId,
            caption: parsed.data.caption,
            visibility: parsed.data.visibility,
            mediaType: parsed.data.mediaType ?? null,
            mediaUrl: parsed.data.mediaUrl ?? null,
            mediaFileName: parsed.data.mediaFileName ?? null,
            mediaByteCount: parsed.data.mediaByteCount ?? null,
            allowsReplies: privacy.allowReplies,
            allowsSharing: privacy.allowSharing,
            allowsAnonymousViewers: privacy.allowViewersWithoutReceipts,
            expiresAt,
          },
          include: {
            author: { select: { id: true, displayName: true, handle: true } },
          },
        });
      });

      res.status(201).json(toStoryDTO(story, userId));
    })
  );

  router.delete(
    "/mine",
    asyncRoute(async (req, res) => {
      const userId = currentUserId(req);
      const now = new Date();
      await prisma.story.updateMany({
        where: { authorId: userId, expiresAt: { gt: now } },
        data: { expiresAt: now },
      });
      res.status(204).end();
    })
  );

  router.post(
    "/:storyId/views",
    asyncRoute(async (req, res) => {
      const parsedId = storyIdSchema.safeParse(req.params.storyId);
      const parsedBody = viewSchema.safeParse(req.body);
      if (!parsedId.success || !parsedBody.success) {
        res.status(400).json({ error: "invalid_request" });
        return;
      }

      const userId = currentUserId(req);
      await ensureUser(prisma, userId);
      const story = await visibleStory(prisma, parsedId.data, userId);
      if (!story) {
        res.status(404).json({ error: "story_not_found" });
        return;
      }
      if (story.authorId === userId) {
        res.status(204).end();
        return;
      }

      const viewerPrivacy = await getOrCreatePrivacy(prisma, userId);
      if (!viewerPrivacy.shareNamedViewReceipts && !story.allowsAnonymousViewers) {
        res.status(403).json({ error: "named_receipts_required" });
        return;
      }

      const existing = await prisma.storyView.findUnique({
        where: { storyId_viewerId: { storyId: story.id, viewerId: userId } },
      });
      const completionFraction = Math.max(
        existing?.completionFraction ?? 0,
        parsedBody.data.completionFraction
      );

      await prisma.storyView.upsert({
        where: { storyId_viewerId: { storyId: story.id, viewerId: userId } },
        update: {
          lastViewedAt: new Date(),
          replayCount: { increment: 1 },
          completionFraction,
          isNamedReceipt: viewerPrivacy.shareNamedViewReceipts,
        },
        create: {
          storyId: story.id,
          viewerId: userId,
          completionFraction,
          isNamedReceipt: viewerPrivacy.shareNamedViewReceipts,
        },
      });

      res.status(204).end();
    })
  );

  router.patch(
    "/:storyId/reaction",
    asyncRoute(async (req, res) => {
      const parsedId = storyIdSchema.safeParse(req.params.storyId);
      const parsedBody = reactionSchema.safeParse(req.body);
      if (!parsedId.success || !parsedBody.success) {
        res.status(400).json({ error: "invalid_request" });
        return;
      }

      const userId = currentUserId(req);
      await ensureUser(prisma, userId);
      const story = await visibleStory(prisma, parsedId.data, userId);
      if (!story) {
        res.status(404).json({ error: "story_not_found" });
        return;
      }
      if (story.authorId === userId) {
        res.status(400).json({ error: "cannot_react_to_own_story" });
        return;
      }
      if (!story.allowsReplies) {
        res.status(403).json({ error: "story_reactions_disabled" });
        return;
      }

      const now = new Date();
      await prisma.storyView.upsert({
        where: { storyId_viewerId: { storyId: story.id, viewerId: userId } },
        update: {
          lastViewedAt: now,
          reaction: parsedBody.data.reaction,
          // A reaction is an intentional identity-bearing interaction.
          isNamedReceipt: parsedBody.data.reaction == null ? undefined : true,
        },
        create: {
          storyId: story.id,
          viewerId: userId,
          firstViewedAt: now,
          lastViewedAt: now,
          reaction: parsedBody.data.reaction,
          isNamedReceipt: true,
        },
      });

      res.status(204).end();
    })
  );

  router.post(
    "/:storyId/screenshot",
    asyncRoute(async (req, res) => {
      const parsedId = storyIdSchema.safeParse(req.params.storyId);
      if (!parsedId.success) {
        res.status(400).json({ error: "invalid_story_id" });
        return;
      }

      const userId = currentUserId(req);
      await ensureUser(prisma, userId);
      const story = await visibleStory(prisma, parsedId.data, userId);
      if (!story) {
        res.status(404).json({ error: "story_not_found" });
        return;
      }
      if (story.authorId === userId) {
        res.status(204).end();
        return;
      }

      const viewerPrivacy = await getOrCreatePrivacy(prisma, userId);
      const now = new Date();
      await prisma.storyView.upsert({
        where: { storyId_viewerId: { storyId: story.id, viewerId: userId } },
        update: { lastViewedAt: now, screenshotDetected: true },
        create: {
          storyId: story.id,
          viewerId: userId,
          firstViewedAt: now,
          lastViewedAt: now,
          screenshotDetected: true,
          isNamedReceipt: viewerPrivacy.shareNamedViewReceipts,
        },
      });

      res.status(204).end();
    })
  );

  router.get(
    "/:storyId/viewers",
    asyncRoute(async (req, res) => {
      const parsedId = storyIdSchema.safeParse(req.params.storyId);
      if (!parsedId.success) {
        res.status(400).json({ error: "invalid_story_id" });
        return;
      }

      const userId = currentUserId(req);
      const story = await ownedStory(prisma, parsedId.data, userId);
      if (!story) {
        res.status(404).json({ error: "story_not_found" });
        return;
      }

      const privacy = await getOrCreatePrivacy(prisma, userId);
      const cutoff = new Date(Date.now() - privacy.namedViewerHistoryHours * 60 * 60 * 1000);
      const views = await prisma.storyView.findMany({
        where: {
          storyId: story.id,
          isNamedReceipt: true,
          lastViewedAt: { gte: cutoff },
        },
        include: {
          viewer: { select: { id: true, displayName: true, handle: true } },
        },
        orderBy: { lastViewedAt: "desc" },
      });
      const friendIds = new Set(await acceptedFriendIds(prisma, userId));

      res.json({
        viewers: views.map((view) => ({
          id: view.viewerId,
          displayName: view.viewer.displayName,
          handle: normalizedHandle(view.viewer.handle),
          relationship: friendIds.has(view.viewerId) ? "friend" : "nonFollower",
          firstViewedAt: view.firstViewedAt.toISOString(),
          lastViewedAt: view.lastViewedAt.toISOString(),
          replayCount: view.replayCount,
          completionFraction: view.completionFraction,
          reaction: view.reaction,
          replyThreadId: view.replyThreadId,
          screenshotDetected: view.screenshotDetected,
          isNamedReceipt: view.isNamedReceipt,
        })),
      });
    })
  );

  router.get(
    "/:storyId/insights",
    asyncRoute(async (req, res) => {
      const parsedId = storyIdSchema.safeParse(req.params.storyId);
      if (!parsedId.success) {
        res.status(400).json({ error: "invalid_story_id" });
        return;
      }

      const userId = currentUserId(req);
      const story = await ownedStory(prisma, parsedId.data, userId);
      if (!story) {
        res.status(404).json({ error: "story_not_found" });
        return;
      }

      const views = await prisma.storyView.findMany({ where: { storyId: story.id } });
      const uniqueViewers = views.length;
      const totalViews = views.reduce((total, view) => total + view.replayCount + 1, 0);
      const completionRate = uniqueViewers
        ? views.reduce((total, view) => total + view.completionFraction, 0) / uniqueViewers
        : 0;

      res.json({
        uniqueViewers,
        totalViews,
        replays: views.reduce((total, view) => total + view.replayCount, 0),
        completionRate,
        exits: views.filter((view) => view.completionFraction < 0.9).length,
        reactions: views.filter((view) => view.reaction != null).length,
        replies: views.filter((view) => view.replyThreadId != null).length,
        screenshots: views.filter((view) => view.screenshotDetected).length,
        profileVisits: 0,
        actionTaps: 0,
      });
    })
  );

  router.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    logger.error({ err: error }, "[stories] request failed");
    if (res.headersSent) return;
    res.status(500).json({ error: "story_request_failed" });
  });

  return router;
}

function asyncRoute(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<void>
): express.RequestHandler {
  return (req, res, next) => {
    void handler(req, res, next).catch(next);
  };
}

function currentUserId(req: Request): string {
  return (req as AuthenticatedRequest).userId;
}

async function ensureUser(prisma: PrismaClient, userId: string): Promise<void> {
  await prisma.user.upsert({
    where: { id: userId },
    update: {},
    create: {
      id: userId,
      displayName: "OneWay User",
      handle: null,
    },
  });
}

async function getOrCreatePrivacy(prisma: PrismaClient, userId: string) {
  return prisma.storyPrivacy.upsert({
    where: { userId },
    update: {},
    create: {
      userId,
      shareNamedViewReceipts: true,
      allowViewersWithoutReceipts: true,
      allowReplies: true,
      allowSharing: false,
      screenshotAlerts: true,
      namedViewerHistoryHours: DEFAULT_VIEWER_HISTORY_HOURS,
    },
  });
}

async function acceptedFriendIds(prisma: PrismaClient, userId: string): Promise<string[]> {
  const friendships = await prisma.friendship.findMany({
    where: {
      status: "accepted",
      OR: [{ requesterId: userId }, { addresseeId: userId }],
    },
    select: { requesterId: true, addresseeId: true },
  });

  return friendships.map((friendship) =>
    friendship.requesterId === userId ? friendship.addresseeId : friendship.requesterId
  );
}

async function visibleStory(prisma: PrismaClient, storyId: string, userId: string) {
  const story = await prisma.story.findUnique({ where: { id: storyId } });
  if (!story || story.expiresAt <= new Date()) return null;
  if (story.authorId === userId) return story;
  if (story.visibility === "everyone") return story;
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

async function ownedStory(prisma: PrismaClient, storyId: string, userId: string) {
  return prisma.story.findFirst({ where: { id: storyId, authorId: userId } });
}

function toStoryDTO(story: StoryWithAuthor, currentUserId: string) {
  return {
    id: story.id,
    authorId: story.authorId,
    authorDisplayName: story.author.displayName,
    authorHandle: normalizedHandle(story.author.handle),
    caption: story.caption,
    visibility: story.visibility,
    createdAt: story.createdAt.toISOString(),
    expiresAt: story.expiresAt.toISOString(),
    media:
      story.mediaType && story.mediaUrl
        ? {
            mediaType: story.mediaType,
            fileName: story.mediaFileName ?? "story-media",
            byteCount: story.mediaByteCount ?? 0,
            remoteUrl: story.mediaUrl,
          }
        : null,
    isOwnedByCurrentUser: story.authorId === currentUserId,
    allowsReplies: story.allowsReplies,
    allowsSharing: story.allowsSharing,
    allowsAnonymousViewers: story.allowsAnonymousViewers,
  };
}

function toPrivacyDTO(privacy: {
  shareNamedViewReceipts: boolean;
  allowViewersWithoutReceipts: boolean;
  allowReplies: boolean;
  allowSharing: boolean;
  screenshotAlerts: boolean;
  namedViewerHistoryHours: number;
}) {
  return {
    shareNamedViewReceipts: privacy.shareNamedViewReceipts,
    allowViewersWithoutReceipts: privacy.allowViewersWithoutReceipts,
    allowReplies: privacy.allowReplies,
    allowSharing: privacy.allowSharing,
    screenshotAlerts: privacy.screenshotAlerts,
    namedViewerHistoryHours: Math.min(
      Math.max(privacy.namedViewerHistoryHours, 24),
      MAX_VIEWER_HISTORY_HOURS
    ),
  };
}

function normalizedHandle(handle: string | null): string | null {
  if (!handle) return null;
  return handle.startsWith("@") ? handle : `@${handle}`;
}

function publicStoryMediaURL(req: Request, filename: string): string {
  const configuredBase = process.env.UPLOADS_PUBLIC_BASE_URL?.replace(/\/$/, "");
  const base = configuredBase || `${req.protocol}://${req.get("host")}`;
  return `${base}/uploads/stories/${encodeURIComponent(filename)}`;
}

function extensionFor(mimeType: string): string {
  switch (mimeType) {
    case "image/png":
      return ".png";
    case "image/webp":
      return ".webp";
    case "image/heic":
      return ".heic";
    case "image/heif":
      return ".heif";
    case "video/mp4":
      return ".mp4";
    case "video/quicktime":
      return ".mov";
    default:
      return ".jpg";
  }
}
