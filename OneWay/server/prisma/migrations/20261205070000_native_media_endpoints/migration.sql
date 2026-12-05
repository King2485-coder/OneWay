BEGIN IMMEDIATE;
CREATE TABLE "NativeE2EEMediaEndpoint" (
    "purpose" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "expiresAt" DATETIME NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("purpose", "sessionId", "userId"),
    CONSTRAINT "NativeE2EEMediaEndpoint_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "NativeE2EEMediaEndpoint_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "NativeE2EEDevice" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "NativeE2EEMediaEndpoint_purpose_sessionId_deviceId_key" ON "NativeE2EEMediaEndpoint"("purpose", "sessionId", "deviceId");
CREATE INDEX "NativeE2EEMediaEndpoint_userId_expiresAt_idx" ON "NativeE2EEMediaEndpoint"("userId", "expiresAt");
COMMIT;
