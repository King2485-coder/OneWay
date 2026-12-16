import type { PrismaClient, Prisma } from "@prisma/client";

type DB = PrismaClient | Prisma.TransactionClient;
export const PRIVATE_CLOUD_QUOTA = 250 * 1024 * 1024;

/** Both private-media and Drive reserve the same budget transactionally before
 * storing an object. Concurrent clients cannot spend the same remaining bytes. */
export async function reserveCloudStorageBytes(db: DB, owner: string, bytes: number): Promise<boolean> {
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > PRIVATE_CLOUD_QUOTA) return false;
  await db.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "CloudDriveQuotaV1" ("ownerId" TEXT PRIMARY KEY,"bytes" BIGINT NOT NULL DEFAULT 0)`);
  await db.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "CloudStorageBudgetV1" ("ownerId" TEXT PRIMARY KEY,"bytes" BIGINT NOT NULL DEFAULT 0)`);
  await db.$executeRawUnsafe(`INSERT INTO "CloudStorageBudgetV1" ("ownerId","bytes") SELECT ?,COALESCE(SUM("byteCount"),0)+COALESCE((SELECT "bytes" FROM "CloudDriveQuotaV1" WHERE "ownerId"=?),0) FROM "CloudFile" WHERE "ownerId"=? AND "storageKey" LIKE 'private-media/%' ON CONFLICT("ownerId") DO NOTHING`, owner, owner, owner);
  return await db.$executeRawUnsafe(`UPDATE "CloudStorageBudgetV1" SET "bytes"="bytes"+? WHERE "ownerId"=? AND "bytes"<=?`, bytes, owner, PRIVATE_CLOUD_QUOTA - bytes) === 1;
}

export async function releaseCloudStorageBytes(db: DB, owner: string, bytes: number): Promise<void> {
  await db.$executeRawUnsafe(`UPDATE "CloudStorageBudgetV1" SET "bytes"=CASE WHEN "bytes">=? THEN "bytes"-? ELSE 0 END WHERE "ownerId"=?`, bytes, bytes, owner);
}
