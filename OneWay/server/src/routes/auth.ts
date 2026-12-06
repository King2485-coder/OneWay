import express from "express";
import bcrypt from "bcryptjs";
import { sign } from "jsonwebtoken";
import { z } from "zod";

import { prisma } from "../lib/db";
import { authRateLimit } from "../lib/rateLimit";
import { authMiddleware, type AuthenticatedRequest } from "../middleware/auth";

const JWT_ISSUER = "oneway-api";
const JWT_AUDIENCE = "oneway-client";
const DEFAULT_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;
const DUMMY_PASSWORD_HASH = "$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy";

const emailSchema = z
  .string()
  .trim()
  .email()
  .max(254)
  .transform((value) => value.toLowerCase());

const passwordSchema = z
  .string()
  .min(12, "Password must be at least 12 characters.")
  .max(128, "Password is too long.");

const registerSchema = z.object({
  email: emailSchema,
  password: passwordSchema,
  displayName: z.string().trim().min(1).max(64),
});

const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1).max(128),
});

export function authRouter(): express.Router {
  const router = express.Router();

  router.post("/register", authRateLimit(), async (req, res) => {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", issues: parsed.error.issues });
      return;
    }

    const { email, password, displayName } = parsed.data;
    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) {
      res.status(409).json({ error: "email_in_use" });
      return;
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const user = await prisma.user.create({
      data: { email, displayName, passwordHash },
      select: {
        id: true,
        email: true,
        displayName: true,
        handle: true,
        updatedAt: true,
      },
    });

    const access = issueAccessToken(user.id, user.updatedAt);
    res.status(201).json({
      token: access.token,
      expiresIn: access.expiresIn,
      user: publicUser(user),
    });
  });

  router.post("/login", authRateLimit(), async (req, res) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body" });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { email: parsed.data.email },
      select: {
        id: true,
        email: true,
        displayName: true,
        handle: true,
        passwordHash: true,
        updatedAt: true,
      },
    });

    const candidateHash = user?.passwordHash ?? DUMMY_PASSWORD_HASH;
    const passwordMatches = await bcrypt.compare(parsed.data.password, candidateHash);
    if (!user || !user.passwordHash || !passwordMatches) {
      res.status(401).json({ error: "invalid_credentials" });
      return;
    }

    const access = issueAccessToken(user.id, user.updatedAt);
    res.json({
      token: access.token,
      expiresIn: access.expiresIn,
      user: publicUser(user),
    });
  });

  router.get("/me", authMiddleware, async (req, res) => {
    const userId = (req as AuthenticatedRequest).userId;
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        displayName: true,
        handle: true,
      },
    });

    if (!user) {
      res.status(404).json({ error: "user_not_found" });
      return;
    }
    res.json({ user: publicUser(user) });
  });

  router.post("/logout", authMiddleware, async (req, res) => {
    const userId = (req as AuthenticatedRequest).userId;
    const current = await prisma.user.findUnique({
      where: { id: userId },
      select: { displayName: true },
    });

    if (current) {
      // Prisma advances `updatedAt` on every update. Tokens carry the previous
      // timestamp as their session version, so this invalidates them at once.
      await prisma.user.update({
        where: { id: userId },
        data: { displayName: current.displayName },
      });
    }

    res.status(204).end();
  });

  return router;
}

function issueAccessToken(userId: string, updatedAt: Date): {
  token: string;
  expiresIn: number;
} {
  const secret = requireJwtSecret();
  const expiresIn = tokenTTLSeconds();
  const token = sign(
    {
      typ: "access",
      sv: updatedAt.getTime(),
    },
    secret,
    {
      algorithm: "HS256",
      subject: userId,
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
      expiresIn,
    }
  );
  return { token, expiresIn };
}

function requireJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("JWT_SECRET must be configured with at least 32 characters");
  }
  return secret;
}

function tokenTTLSeconds(): number {
  const parsed = Number(process.env.JWT_TTL_SECONDS);
  if (!Number.isSafeInteger(parsed) || parsed < 300 || parsed > 30 * 24 * 60 * 60) {
    return DEFAULT_TOKEN_TTL_SECONDS;
  }
  return parsed;
}

function publicUser(user: {
  id: string;
  email: string | null;
  displayName: string;
  handle: string | null;
}) {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    handle: user.handle,
  };
}
