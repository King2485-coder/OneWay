import type { Request, Response, NextFunction } from "express";
import { verify, type JwtPayload } from "jsonwebtoken";

import { getAuthSessionVersion } from "../lib/authSessionVersion";
import { prisma } from "../lib/db";
import { logger } from "../lib/logger";

/**
 * Production authentication middleware.
 *
 * Access tokens are signed by the OneWay API with HS256, an explicit issuer,
 * audience, token type, subject, and durable session-version claim. Logout
 * advances that version and immediately invalidates every older token without
 * coupling authentication to ordinary profile edits.
 *
 * Development identities are accepted only when JWT_AUTH_REQUIRED is not
 * `true`. Production deployment sets the flag to `true`.
 */

export interface AuthenticatedRequest extends Request {
  userId: string;
  authMode: "jwt" | "dev";
}

const ID_PATTERN = /^[A-Za-z0-9_\-:.]{1,64}$/;
const JWT_ISSUER = "oneway-api";
const JWT_AUDIENCE = "oneway-client";

interface OneWayAccessClaims extends JwtPayload {
  sub: string;
  sv: number;
  typ: "access";
}

export function authMiddleware(req: Request, res: Response, next: NextFunction): void {
  void resolveIdentity(req)
    .then((result) => {
      if (!result || !ID_PATTERN.test(result.userId)) {
        res.status(401).json({ error: "unauthenticated" });
        return;
      }

      const authenticated = req as AuthenticatedRequest;
      authenticated.userId = result.userId;
      authenticated.authMode = result.mode;
      next();
    })
    .catch((error) => {
      logger.error({ err: error }, "[auth] identity resolution failed");
      res.status(401).json({ error: "unauthenticated" });
    });
}

/** Same verification path for the WebSocket authentication handshake. */
export async function parseAuthToken(token: string | undefined): Promise<string | null> {
  if (!token) return null;
  const trimmed = token.trim();

  const fromJwt = await verifyAccessToken(trimmed);
  if (fromJwt) return fromJwt;

  if (!devAllowed()) return null;
  if (trimmed.startsWith("dev:")) {
    const id = trimmed.slice(4);
    return ID_PATTERN.test(id) ? id : null;
  }
  return ID_PATTERN.test(trimmed) ? trimmed : null;
}

async function resolveIdentity(
  req: Request
): Promise<{ userId: string; mode: "jwt" | "dev" } | null> {
  const authorization = req.headers.authorization;
  if (typeof authorization === "string" && authorization.startsWith("Bearer ")) {
    const token = authorization.slice("Bearer ".length).trim();
    const fromJwt = await verifyAccessToken(token);
    if (fromJwt) return { userId: fromJwt, mode: "jwt" };

    if (devAllowed()) {
      if (token.startsWith("dev:")) {
        const id = token.slice(4);
        if (ID_PATTERN.test(id)) return { userId: id, mode: "dev" };
      } else if (ID_PATTERN.test(token)) {
        return { userId: token, mode: "dev" };
      }
    }
  }

  if (devAllowed()) {
    const raw = req.headers["x-dev-user-id"];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value === "string" && ID_PATTERN.test(value)) {
      return { userId: value, mode: "dev" };
    }
  }

  return null;
}

async function verifyAccessToken(token: string): Promise<string | null> {
  if (!token.includes(".")) return null;

  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < 32) {
    logger.error({}, "[auth] JWT_SECRET is missing or shorter than 32 characters");
    return null;
  }

  try {
    const decoded = verify(token, secret, {
      algorithms: ["HS256"],
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
    }) as OneWayAccessClaims | string;

    if (typeof decoded === "string") return null;
    if (decoded.typ !== "access") return null;
    if (typeof decoded.sub !== "string" || !ID_PATTERN.test(decoded.sub)) return null;
    if (!Number.isSafeInteger(decoded.sv) || decoded.sv < 0) return null;

    const user = await prisma.user.findUnique({
      where: { id: decoded.sub },
      select: { id: true },
    });
    if (!user) return null;

    const currentVersion = await getAuthSessionVersion(prisma, user.id);
    if (currentVersion !== decoded.sv) return null;

    return user.id;
  } catch (error) {
    logger.debug({ err: error }, "[auth] JWT verification failed");
    return null;
  }
}

function devAllowed(): boolean {
  return process.env.JWT_AUTH_REQUIRED !== "true";
}
