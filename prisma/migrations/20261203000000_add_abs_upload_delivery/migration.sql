-- Upload delivery (fork): what RMAB uploaded to Audiobookshelf for a book, and the request's upload state.
-- The startup schema sync (prisma db push) applies it; this file documents the change.
ALTER TABLE "audiobooks" ADD COLUMN "abs_upload" JSONB;
ALTER TABLE "requests" ADD COLUMN "delivery_job" JSONB;
