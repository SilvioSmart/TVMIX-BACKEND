CREATE TABLE "ArchiveEntry" (
 "id" TEXT PRIMARY KEY, "key" TEXT NOT NULL, "canonical" TEXT,
 "folder" TEXT NOT NULL, "name" TEXT NOT NULL,
 "directory" BOOLEAN NOT NULL DEFAULT false, "trash" BOOLEAN NOT NULL DEFAULT false,
 "etag" TEXT, "bytes" BIGINT NOT NULL DEFAULT 0, "modified" TIMESTAMP(3)
);
CREATE UNIQUE INDEX "ArchiveEntry_canonical_key" ON "ArchiveEntry"("canonical");
CREATE INDEX "ArchiveEntry_key_idx" ON "ArchiveEntry"("key");
