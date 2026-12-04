-- BookDate + Hardcover reading history (fork): per-user opt-in, optional own token (encrypted),
-- the cached history and when it was fetched. The startup schema sync (prisma db push) applies it;
-- this file documents the change.
ALTER TABLE "users" ADD COLUMN "bookdate_hardcover_enabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "users" ADD COLUMN "bookdate_hardcover_token" TEXT;
ALTER TABLE "users" ADD COLUMN "bookdate_hardcover_history" JSONB;
ALTER TABLE "users" ADD COLUMN "bookdate_hardcover_synced_at" TIMESTAMP(3);
