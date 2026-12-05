/**
 * Component: Ebook downloads API (fork)
 * Documentation: documentation/features/ebook-downloads.md
 *
 * GET  /api/ebooks/downloads           the user's downloads (admins: everyone's), newest first
 * POST /api/ebooks/downloads           { result: EbookResult, alternatives?: EbookResult[] }
 *      queues a download of that file; alternatives are other files of the same book tried in
 *      order when every source of the chosen one fails.
 */

import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { boundedArray } from '@/lib/utils/zod-validation';
import { requireAuth, AuthenticatedRequest } from '@/lib/middleware/auth';
import { prisma } from '@/lib/db';
import { readJsonBody } from '@/lib/utils/request-body';
import { getEbookSettings } from '@/lib/ebooks/settings';
import { ownerFilter, toView, userHasDownloadAccess } from '@/lib/ebooks/api-helpers';
import { getJobQueueService } from '@/lib/services/job-queue.service';
import { RMABLogger } from '@/lib/utils/logger';

const logger = RMABLogger.create('API.Ebooks.Downloads');

const ref = z.union([
  z.object({ id: z.number().int().positive(), hash: z.string().regex(/^[A-Za-z0-9]{1,64}$/) }).strict(),
  z.object({ md5: z.string().regex(/^[a-f0-9]{32}$/) }).strict(),
]);
const sourceEntry = z.object({ source: z.enum(['zlibrary', 'libgen']), ref });
const result = z.object({
  title: z.string().trim().min(1).max(500),
  author: z.string().trim().max(500).default(''),
  format: z.string().trim().toLowerCase().regex(/^[a-z0-9]{2,6}$/),
  sizeBytes: z.number().int().nonnegative().optional(),
  language: z.string().max(60).optional(),
  year: z.number().int().optional(),
  coverUrl: z.string().url().startsWith('https://').max(1000).optional(),
  sources: boundedArray(sourceEntry, 4, { min: 1 }),
});
const body = z.object({ result, alternatives: boundedArray(result, 5).optional() });

/** Matching source kinds: a zlibrary entry needs an {id, hash} ref, a libgen entry an {md5} ref */
function refsMatch(entries: z.infer<typeof sourceEntry>[]): boolean {
  return entries.every((e) => (e.source === 'zlibrary' ? 'id' in e.ref : 'md5' in e.ref));
}

async function list(req: AuthenticatedRequest) {
  const settings = await getEbookSettings();
  const rows = await prisma.ebookDownload.findMany({
    where: ownerFilter(req.user!),
    orderBy: { createdAt: 'desc' },
    take: 200,
    include: { user: { select: { id: true, plexUsername: true } } },
  });
  return NextResponse.json({
    downloads: rows.map((r) => toView(r, settings.retentionDays)),
    retentionDays: settings.retentionDays,
  });
}

async function create(req: AuthenticatedRequest) {
  const settings = await getEbookSettings();
  if (!settings.enabled) return NextResponse.json({ error: 'Ebook downloads are turned off' }, { status: 404 });
  if (!(await userHasDownloadAccess(req.user!.id))) {
    return NextResponse.json({ error: 'You do not have download access' }, { status: 403 });
  }
  const read = await readJsonBody(req);
  if (!read.ok) return read.response;
  const parsed = body.safeParse(read.data);
  if (!parsed.success) return NextResponse.json({ error: 'Invalid ebook selection' }, { status: 400 });
  const { result: r, alternatives = [] } = parsed.data;
  if (!refsMatch(r.sources) || !alternatives.every((a) => refsMatch(a.sources))) {
    return NextResponse.json({ error: 'Invalid ebook selection' }, { status: 400 });
  }

  // Every source of the chosen file first, then each alternative's sources
  const [first, ...more] = r.sources;
  const tries = [
    ...more.map((s) => ({ ...s, format: r.format, sizeBytes: r.sizeBytes })),
    ...alternatives.flatMap((a) => a.sources.map((s) => ({ ...s, format: a.format, sizeBytes: a.sizeBytes }))),
  ];

  const active = await prisma.ebookDownload.count({ where: { userId: req.user!.id, status: { in: ['queued', 'downloading'] } } });
  if (active >= 10) return NextResponse.json({ error: 'You already have 10 ebooks downloading; wait for them to finish' }, { status: 429 });

  const dl = await prisma.ebookDownload.create({
    data: {
      userId: req.user!.id,
      title: r.title,
      author: r.author,
      source: first.source,
      sourceRef: first.ref,
      alternatives: tries,
      format: r.format,
      sizeBytes: r.sizeBytes ?? null,
      language: r.language ?? null,
      year: r.year ?? null,
      coverUrl: r.coverUrl ?? null,
      status: 'queued',
    },
  });
  try {
    await getJobQueueService().addEbookDownloadJob(dl.id);
  } catch (error) {
    logger.error('Could not queue the ebook download', { id: dl.id, error: error instanceof Error ? error.message : String(error) });
    await prisma.ebookDownload.update({ where: { id: dl.id }, data: { status: 'failed', errorMessage: 'Could not start the download' } });
    return NextResponse.json({ error: 'Could not start the download' }, { status: 500 });
  }
  logger.info('Ebook download queued', { id: dl.id, userId: req.user!.id, source: first.source, format: r.format });
  return NextResponse.json({ download: toView(dl, settings.retentionDays) }, { status: 201 });
}

export async function GET(req: NextRequest) {
  return requireAuth(req, list);
}

export async function POST(req: NextRequest) {
  return requireAuth(req, create);
}
