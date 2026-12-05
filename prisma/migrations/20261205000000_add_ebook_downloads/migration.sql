-- Ebook downloads (fork): standalone ebooks from Z-Library / LibGen kept in RMAB for a set number of days.
-- The startup schema sync (prisma db push) applies it; this file documents the change.
CREATE TABLE "ebook_downloads" (
  "id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "author" TEXT NOT NULL DEFAULT '',
  "source" TEXT NOT NULL,
  "source_ref" JSONB NOT NULL,
  "alternatives" JSONB NOT NULL DEFAULT '[]',
  "format" TEXT NOT NULL,
  "size_bytes" INTEGER,
  "language" TEXT,
  "year" INTEGER,
  "cover_url" TEXT,
  "status" TEXT NOT NULL DEFAULT 'queued',
  "progress" INTEGER NOT NULL DEFAULT 0,
  "error_message" TEXT,
  "file_name" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  "completed_at" TIMESTAMP(3),
  CONSTRAINT "ebook_downloads_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ebook_downloads_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "ebook_downloads_user_id_idx" ON "ebook_downloads"("user_id");
CREATE INDEX "ebook_downloads_status_idx" ON "ebook_downloads"("status");
