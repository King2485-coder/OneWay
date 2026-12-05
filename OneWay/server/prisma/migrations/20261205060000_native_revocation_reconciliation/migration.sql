BEGIN IMMEDIATE;
CREATE TABLE "NativeE2EEEnvelopeRevocation" (
    "recipientDeviceId" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "revokedAt" DATETIME NOT NULL,
    PRIMARY KEY ("recipientDeviceId", "messageId"),
    CONSTRAINT "NativeE2EEEnvelopeRevocation_recipientDeviceId_messageId_fkey" FOREIGN KEY ("recipientDeviceId", "messageId") REFERENCES "NativeE2EEEnvelope" ("recipientDeviceId", "messageId") ON DELETE CASCADE ON UPDATE CASCADE
);
COMMIT;
