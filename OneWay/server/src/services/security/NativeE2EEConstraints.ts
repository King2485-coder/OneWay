// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import type {PrismaClient} from '@prisma/client';

export const nativeE2EEConstraints=[
  `CREATE TRIGGER IF NOT EXISTS "NativeE2EENoDowngrade" BEFORE UPDATE OF "nativeE2EERequired" ON "Conversation"
   WHEN OLD."nativeE2EERequired"=1 AND NEW."nativeE2EERequired"=0
   BEGIN SELECT RAISE(ABORT,'native_e2ee_downgrade_forbidden'); END`,
  `CREATE TRIGGER IF NOT EXISTS "NativeE2EENoLegacyInsert" BEFORE INSERT ON "Message"
   WHEN (SELECT "nativeE2EERequired" FROM "Conversation" WHERE "id"=NEW."conversationId")=1
   BEGIN SELECT RAISE(ABORT,'native_e2ee_required'); END`,
  `CREATE TRIGGER IF NOT EXISTS "NativeE2EENoLegacyEdit" BEFORE UPDATE OF "ciphertext" ON "Message"
   WHEN NEW."deletedAt" IS NULL AND NEW."ciphertext"<>OLD."ciphertext"
     AND (SELECT "nativeE2EERequired" FROM "Conversation" WHERE "id"=NEW."conversationId")=1
   BEGIN SELECT RAISE(ABORT,'native_e2ee_required'); END`,
];

/** Explicit staging/schema setup only; no import-time or live automatic DDL. */
export async function installNativeE2EEConstraints(db:Pick<PrismaClient,'$executeRawUnsafe'>):Promise<void>{
  for(const sql of nativeE2EEConstraints)await db.$executeRawUnsafe(sql);
}
