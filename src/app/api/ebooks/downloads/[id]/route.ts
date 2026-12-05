/**
 * Component: Ebook download, single item API (fork)
 * Documentation: documentation/features/ebook-downloads.md
 *
 * DELETE /api/ebooks/downloads/[id]   owner or admin: removes the file and the entry
 * POST   /api/ebooks/downloads/[id]   owner or admin, { action: 'retry' }: tries a failed download again
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, AuthenticatedRequest } from '@/lib/middleware/auth';
import { prisma } from '@/lib/db';
import { readJsonBody } from '@/lib/utils/request-body';
import { removeEbookFiles } from '@/lib/ebooks/download';
import { ownerFilter } from '@/lib/ebooks/api-helpers';
import { getJobQueueService } from '@/lib/services/job-queue.service';
import { RMABLogger } from '@/lib/utils/logger';

const logger = RMABLogger.create('API.Ebooks.Download');

type Ctx = { params: Promise<{ id: string }> };

async function find(req: AuthenticatedRequest, id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  return prisma.ebookDownload.findFirst({ where: ownerFilter(req.user!, id) });
}

export async function DELETE(request: NextRequest, { params }: Ctx) {
  return requireAuth(request, async (req) => {
    const { id } = await params;
    const dl = await find(req, id);
    if (!dl) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    await prisma.ebookDownload.delete({ where: { id: dl.id } });
    await removeEbookFiles(dl.id).catch((e) => logger.warn('Could not remove ebook files', { id: dl.id, error: String(e) }));
    logger.info('Ebook download deleted', { id: dl.id, by: req.user!.id });
    return NextResponse.json({ success: true });
  });
}

export async function POST(request: NextRequest, { params }: Ctx) {
  return requireAuth(request, async (req) => {
    const { id } = await params;
    const read = await readJsonBody<{ action?: string }>(req, { fallback: {} });
    if (!read.ok) return read.response;
    if (read.data?.action !== 'retry') return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
    const dl = await find(req, id);
    if (!dl) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    if (dl.status !== 'failed') return NextResponse.json({ error: 'Only a failed download can be retried' }, { status: 409 });
    await prisma.ebookDownload.update({ where: { id: dl.id }, data: { status: 'queued', progress: 0, errorMessage: null } });
    await getJobQueueService().addEbookDownloadJob(dl.id);
    return NextResponse.json({ success: true });
  });
}
