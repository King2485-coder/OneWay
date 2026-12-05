-- Additive only: preserve Conversation, message history and all foreign keys.
BEGIN IMMEDIATE;

-- CreateTable
CREATE TABLE "NativeE2EEDirectory" (
    "userId" TEXT NOT NULL PRIMARY KEY,
    "rootKey" BLOB NOT NULL,
    "revision" INTEGER NOT NULL,
    "digest" BLOB NOT NULL,
    "payload" BLOB NOT NULL,
    "signature" BLOB NOT NULL,
    CONSTRAINT "NativeE2EEDirectory_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "NativeE2EEDevice" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "curveKey" BLOB NOT NULL,
    "signingKey" BLOB NOT NULL,
    "revoked" BOOLEAN NOT NULL DEFAULT false,
    "revision" INTEGER NOT NULL,
    CONSTRAINT "NativeE2EEDevice_userId_fkey" FOREIGN KEY ("userId") REFERENCES "NativeE2EEDirectory" ("userId") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "NativeE2EEPrekey" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "deviceId" TEXT NOT NULL,
    "publicKey" BLOB NOT NULL,
    "signature" BLOB NOT NULL,
    "bindingSignature" BLOB NOT NULL,
    "directoryRevision" INTEGER NOT NULL,
    "suite" TEXT NOT NULL,
    "expiresAt" DATETIME NOT NULL,
    CONSTRAINT "NativeE2EEPrekey_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "NativeE2EEDevice" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "NativeE2EEPrekeyClaim" (
    "conversationId" TEXT NOT NULL,
    "senderDeviceId" TEXT NOT NULL,
    "recipientDeviceId" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "prekeyId" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,

    PRIMARY KEY ("senderDeviceId", "recipientDeviceId", "messageId"),
    CONSTRAINT "NativeE2EEPrekeyClaim_senderDeviceId_fkey" FOREIGN KEY ("senderDeviceId") REFERENCES "NativeE2EEDevice" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "NativeE2EEPrekeyClaim_recipientDeviceId_fkey" FOREIGN KEY ("recipientDeviceId") REFERENCES "NativeE2EEDevice" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "NativeE2EEPrekeyClaim_prekeyId_fkey" FOREIGN KEY ("prekeyId") REFERENCES "NativeE2EEPrekey" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "NativeE2EEPrekeyClaim_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "NativeE2EERequestNonce" (
    "deviceId" TEXT NOT NULL,
    "nonce" TEXT NOT NULL,
    "expiresAt" DATETIME NOT NULL,

    PRIMARY KEY ("deviceId", "nonce"),
    CONSTRAINT "NativeE2EERequestNonce_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "NativeE2EEDevice" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "NativeE2EEEnvelope" (
    "recipientDeviceId" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "senderDeviceId" TEXT NOT NULL,
    "replayId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "senderRevision" INTEGER NOT NULL,
    "recipientRevision" INTEGER NOT NULL,
    "wire" BLOB NOT NULL,
    "wireDigest" BLOB NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "acknowledgedAt" DATETIME,

    PRIMARY KEY ("recipientDeviceId", "messageId"),
    CONSTRAINT "NativeE2EEEnvelope_senderDeviceId_fkey" FOREIGN KEY ("senderDeviceId") REFERENCES "NativeE2EEDevice" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "NativeE2EEEnvelope_recipientDeviceId_fkey" FOREIGN KEY ("recipientDeviceId") REFERENCES "NativeE2EEDevice" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "NativeE2EEEnvelope_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

ALTER TABLE "Conversation" ADD COLUMN "nativeE2EERequired" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE UNIQUE INDEX "NativeE2EEDevice_curveKey_key" ON "NativeE2EEDevice"("curveKey");

-- CreateIndex
CREATE UNIQUE INDEX "NativeE2EEDevice_signingKey_key" ON "NativeE2EEDevice"("signingKey");

-- CreateIndex
CREATE INDEX "NativeE2EEDevice_userId_revoked_idx" ON "NativeE2EEDevice"("userId", "revoked");

-- CreateIndex
CREATE INDEX "NativeE2EEPrekey_deviceId_expiresAt_idx" ON "NativeE2EEPrekey"("deviceId", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "NativeE2EEPrekey_deviceId_publicKey_key" ON "NativeE2EEPrekey"("deviceId", "publicKey");

-- CreateIndex
CREATE UNIQUE INDEX "NativeE2EEPrekeyClaim_prekeyId_key" ON "NativeE2EEPrekeyClaim"("prekeyId");

-- CreateIndex
CREATE INDEX "NativeE2EERequestNonce_expiresAt_idx" ON "NativeE2EERequestNonce"("expiresAt");

-- CreateIndex
CREATE INDEX "NativeE2EEEnvelope_recipientDeviceId_acknowledgedAt_createdAt_idx" ON "NativeE2EEEnvelope"("recipientDeviceId", "acknowledgedAt", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "NativeE2EEEnvelope_senderDeviceId_recipientDeviceId_replayId_key" ON "NativeE2EEEnvelope"("senderDeviceId", "recipientDeviceId", "replayId");

CREATE TRIGGER IF NOT EXISTS "NativeE2EENoDowngrade" BEFORE UPDATE OF "nativeE2EERequired" ON "Conversation"
   WHEN OLD."nativeE2EERequired"=1 AND NEW."nativeE2EERequired"=0
   BEGIN SELECT RAISE(ABORT,'native_e2ee_downgrade_forbidden'); END;
CREATE TRIGGER IF NOT EXISTS "NativeE2EENoLegacyInsert" BEFORE INSERT ON "Message"
   WHEN (SELECT "nativeE2EERequired" FROM "Conversation" WHERE "id"=NEW."conversationId")=1
   BEGIN SELECT RAISE(ABORT,'native_e2ee_required'); END;
CREATE TRIGGER IF NOT EXISTS "NativeE2EENoLegacyEdit" BEFORE UPDATE OF "ciphertext" ON "Message"
   WHEN NEW."deletedAt" IS NULL AND NEW."ciphertext"<>OLD."ciphertext"
     AND (SELECT "nativeE2EERequired" FROM "Conversation" WHERE "id"=NEW."conversationId")=1
   BEGIN SELECT RAISE(ABORT,'native_e2ee_required'); END;

CREATE TABLE "NativeE2EEMediaEpoch" (
    "purpose" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "attemptId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "context" BLOB NOT NULL,
    "rotationRequested" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("purpose", "sessionId", "generation"),
    CONSTRAINT "NativeE2EEMediaEpoch_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "NativeE2EEMediaEpoch_purpose_sessionId_attemptId_key" ON "NativeE2EEMediaEpoch"("purpose", "sessionId", "attemptId");

CREATE TABLE "NativeE2EEControlChannel" (
    "pairKey" TEXT NOT NULL PRIMARY KEY,
    "conversationId" TEXT NOT NULL,
    CONSTRAINT "NativeE2EEControlChannel_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "NativeE2EEControlChannel_conversationId_key" ON "NativeE2EEControlChannel"("conversationId");

COMMIT;
