-- Multi-library (fork): the Audiobookshelf library a request goes to. NULL = the primary library
-- (audiobookshelf.library_id + media_dir), so every existing row keeps its behavior.
-- The startup schema sync (prisma db push) applies it; this file documents the change.
ALTER TABLE "requests" ADD COLUMN "target_library_id" TEXT;
