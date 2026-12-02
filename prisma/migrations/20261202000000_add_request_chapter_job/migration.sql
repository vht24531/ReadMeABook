-- Chapter generation (fork): the request's chapter job state and planned list. NULL = never run.
-- The startup schema sync (prisma db push) applies it; this file documents the change.
ALTER TABLE "requests" ADD COLUMN "chapter_job" JSONB;
