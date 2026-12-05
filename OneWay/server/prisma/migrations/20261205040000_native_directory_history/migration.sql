BEGIN IMMEDIATE;
CREATE TABLE "NativeE2EEDirectoryRevision" (
    "userId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "payload" BLOB NOT NULL,
    "signature" BLOB NOT NULL,
    PRIMARY KEY ("userId", "revision"),
    CONSTRAINT "NativeE2EEDirectoryRevision_userId_fkey" FOREIGN KEY ("userId") REFERENCES "NativeE2EEDirectory" ("userId") ON DELETE CASCADE ON UPDATE CASCADE
);
COMMIT;
