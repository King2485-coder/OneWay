-- Irreversible public-key retirement evidence; contains no private keys.
CREATE TABLE "NativeE2EEPrekeyRetirement" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "deviceId" TEXT NOT NULL,
    "publicKey" BLOB NOT NULL,
    "retiredAt" DATETIME NOT NULL,
    CONSTRAINT "NativeE2EEPrekeyRetirement_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "NativeE2EEDevice" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "NativeE2EEPrekeyRetirement_deviceId_idx" ON "NativeE2EEPrekeyRetirement"("deviceId");
