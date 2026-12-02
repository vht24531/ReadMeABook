/**
 * Chapters for one request (fork)
 * Documentation: documentation/features/chapter-generation.md
 *
 * GET   admin: the stored chapter job (state, progress, planned list).
 * POST  admin: { action: 'generate' } plans the list again (writes to Audiobookshelf only, never
 *       into the file of a book that may be in progress); { action: 'apply' } applies the stored
 *       list (also into a single file when "write into file" is on).
 */

import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { requireAuth, requireAdmin, AuthenticatedRequest } from '@/lib/middleware/auth';
import { getJobQueueService } from '@/lib/services/job-queue.service';
import { saveChapterJob, type StoredChapterJob } from '@/lib/processors/generate-chapters.processor';
import { readJsonBody } from '@/lib/utils/request-body';

type Params = { params: Promise<{ id: string }> };

async function loadRequest(id: string) {
  return prisma.request.findFirst({
    where: { id, deletedAt: null },
    select: { id: true, type: true, status: true, chapterJob: true, audiobook: { select: { filePath: true, absUpload: true } } },
  });
}

export async function GET(request: NextRequest, { params }: Params) {
  return requireAuth(request, async (req: AuthenticatedRequest) => {
    return requireAdmin(req, async () => {
      const found = await loadRequest((await params).id);
      if (!found) return NextResponse.json({ error: 'Request not found' }, { status: 404 });
      return NextResponse.json({ chapterJob: found.chapterJob ?? null });
    });
  });
}

export async function POST(request: NextRequest, { params }: Params) {
  return requireAuth(request, async (req: AuthenticatedRequest) => {
    return requireAdmin(req, async () => {
      const found = await loadRequest((await params).id);
      if (!found) return NextResponse.json({ error: 'Request not found' }, { status: 404 });
      const body = await readJsonBody(request);
      if (!body.ok) return body.response;
      const action = (body.data as { action?: string } | null)?.action;
      // Uploaded to Audiobookshelf with no local copy left: only a stored list can be applied (pushed)
      const uploadedOnly = !found.audiobook?.filePath && !!found.audiobook?.absUpload;
      if (found.type === 'ebook' || (!found.audiobook?.filePath && !uploadedOnly) || !['downloaded', 'available'].includes(found.status)) {
        return NextResponse.json({ error: 'Chapters can be generated only for an imported audiobook' }, { status: 400 });
      }
      if (uploadedOnly && action !== 'apply') {
        return NextResponse.json({ error: 'The book was uploaded to Audiobookshelf and RMAB no longer has a copy to analyze' }, { status: 400 });
      }
      const job = found.chapterJob as StoredChapterJob | null;
      if (job?.state === 'running' || job?.state === 'queued') {
        return NextResponse.json({ error: 'Chapter generation is already queued or running' }, { status: 409 });
      }
      if (action === 'apply') {
        if (!job?.chapters?.length) return NextResponse.json({ error: 'No chapter list to apply' }, { status: 400 });
        await saveChapterJob(found.id, { ...job, state: 'queued', step: 'Applying' });
        await getJobQueueService().addGenerateChaptersJob(found.id, 'apply');
        return NextResponse.json({ success: true });
      }
      if (action !== 'generate') return NextResponse.json({ error: 'action must be generate or apply' }, { status: 400 });
      await saveChapterJob(found.id, { state: 'queued', step: 'Waiting to start' });
      await getJobQueueService().addGenerateChaptersJob(found.id, 'manual');
      return NextResponse.json({ success: true });
    });
  });
}
