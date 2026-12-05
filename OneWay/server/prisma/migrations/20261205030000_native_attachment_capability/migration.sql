BEGIN IMMEDIATE;
CREATE TABLE "NativeE2EEDeviceCapability" (
    "deviceId" TEXT NOT NULL PRIMARY KEY,
    "attachmentVersion" INTEGER NOT NULL,
    CONSTRAINT "NativeE2EEDeviceCapability_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "NativeE2EEDevice" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
COMMIT;
