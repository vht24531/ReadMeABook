/**
 * Upload delivery for one request (fork)
 * Documentation: documentation/features/abs-upload-delivery.md
 *
 * POST admin: { action: 'retry' } queues the upload again (after a failure, or to re-check an upload
 * that was not confirmed). Refused while one is queued or running, or when the book is already in
 * Audiobookshelf.
 */

import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { requireAuth, requireAdmin, AuthenticatedRequest } from '@/lib/middleware/auth';
import { readJsonBody } from '@/lib/utils/request-body';
import { queueUploadDelivery } from '@/lib/services/audiobookshelf/delivery-queue';
import { getDeliveryMode } from '@/lib/services/audiobookshelf/delivery-settings';
import { RMABLogger } from '@/lib/utils/logger';

const logger = RMABLogger.create('API.Admin.Delivery');
type Params = { params: Promise<{ id: string }> };

export async function POST(request: NextRequest, { params }: Params) {
  return requireAuth(request, async (req: AuthenticatedRequest) => {
    return requireAdmin(req, async () => {
      const id = (await params).id;
      const body = await readJsonBody(request);
      if (!body.ok) return body.response;
      if ((body.data as { action?: string } | null)?.action !== 'retry') return NextResponse.json({ error: 'action must be retry' }, { status: 400 });
      const found = await prisma.request.findFirst({
        where: { id, deletedAt: null },
        select: { type: true, status: true, deliveryJob: true, audiobook: { select: { filePath: true, absUpload: true } } },
      });
      if (!found) return NextResponse.json({ error: 'Request not found' }, { status: 404 });
      if (found.type === 'ebook') return NextResponse.json({ error: 'Ebooks are not uploaded' }, { status: 400 });
      if (found.audiobook.absUpload) return NextResponse.json({ error: 'The book is already in Audiobookshelf' }, { status: 409 });
      if (!found.audiobook.filePath || !['downloaded', 'available'].includes(found.status)) {
        return NextResponse.json({ error: 'There is no imported copy of this book to upload' }, { status: 400 });
      }
      if ((await getDeliveryMode()) !== 'upload') return NextResponse.json({ error: 'Upload delivery is off (Settings → Audiobookshelf)' }, { status: 400 });
      const state = (found.deliveryJob as { state?: string } | null)?.state;
      if (state === 'queued' || state === 'uploading' || state === 'verifying') {
        return NextResponse.json({ error: 'The upload is already queued or running' }, { status: 409 });
      }
      const queued = await queueUploadDelivery(id, logger, { force: true });
      if (!queued) return NextResponse.json({ error: 'The upload could not be queued' }, { status: 500 });
      return NextResponse.json({ success: true });
    });
  });
}
