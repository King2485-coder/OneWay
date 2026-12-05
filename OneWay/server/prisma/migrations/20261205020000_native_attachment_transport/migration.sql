-- Additive opaque ciphertext storage; no plaintext history or permissions change.
BEGIN IMMEDIATE;
CREATE TABLE "NativeE2EEBlob" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "senderDeviceId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "byteCount" INTEGER NOT NULL,
    "wireDigest" BLOB NOT NULL,
    "ciphertext" BLOB NOT NULL,
    "storedBytes" INTEGER NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "clearedAt" DATETIME,
    CONSTRAINT "NativeE2EEBlob_senderDeviceId_fkey" FOREIGN KEY ("senderDeviceId") REFERENCES "NativeE2EEDevice" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "NativeE2EEBlob_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "NativeE2EEBlob_senderDeviceId_messageId_key" ON "NativeE2EEBlob"("senderDeviceId", "messageId");
CREATE INDEX "NativeE2EEBlob_senderDeviceId_createdAt_idx" ON "NativeE2EEBlob"("senderDeviceId", "createdAt");
CREATE INDEX "NativeE2EEEnvelope_senderDeviceId_messageId_acknowledgedAt_idx" ON "NativeE2EEEnvelope"("senderDeviceId", "messageId", "acknowledgedAt");
COMMIT;
