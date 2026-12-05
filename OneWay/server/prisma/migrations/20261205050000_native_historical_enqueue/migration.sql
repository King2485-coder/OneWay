BEGIN IMMEDIATE;
CREATE TABLE "NativeE2EEHistoryCapability" (
    "deviceId" TEXT NOT NULL PRIMARY KEY,
    "version" INTEGER NOT NULL,
    CONSTRAINT "NativeE2EEHistoryCapability_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "NativeE2EEDevice" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
COMMIT;
