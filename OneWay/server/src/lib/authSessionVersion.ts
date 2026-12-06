import type { PrismaClient } from "@prisma/client";

interface SessionVersionRow {
  version: bigint | number;
}

/**
 * Durable account-wide session revocation without coupling authentication to
 * ordinary profile edits. SQLite's INSERT OR IGNORE keeps first use atomic.
 */
export async function getAuthSessionVersion(
  prisma: PrismaClient,
  userId: string
): Promise<number> {
  await prisma.$executeRaw`
    INSERT OR IGNORE INTO "AuthSessionVersion" ("userId", "version", "updatedAt")
    VALUES (${userId}, 0, CURRENT_TIMESTAMP)
  `;

  const rows = await prisma.$queryRaw<SessionVersionRow[]>`
    SELECT "version"
    FROM "AuthSessionVersion"
    WHERE "userId" = ${userId}
    LIMIT 1
  `;
  const value = Number(rows[0]?.version ?? 0);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("invalid_auth_session_version");
  }
  return value;
}

export async function bumpAuthSessionVersion(
  prisma: PrismaClient,
  userId: string
): Promise<number> {
  await prisma.$executeRaw`
    INSERT INTO "AuthSessionVersion" ("userId", "version", "updatedAt")
    VALUES (${userId}, 1, CURRENT_TIMESTAMP)
    ON CONFLICT("userId") DO UPDATE SET
      "version" = "AuthSessionVersion"."version" + 1,
      "updatedAt" = CURRENT_TIMESTAMP
  `;
  return getAuthSessionVersion(prisma, userId);
}
