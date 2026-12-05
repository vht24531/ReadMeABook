/**
 * Component: Ebook file to device (fork)
 * Documentation: documentation/features/ebook-downloads.md
 *
 * POST /api/ebooks/downloads/[id]/file          signed-in owner/admin with download access:
 *      returns a short-lived link { url } (the same signed download token audiobook downloads use,
 *      bound to this download's id), so the browser can save the file without a session header.
 * GET  /api/ebooks/downloads/[id]/file?token=…  streams the file as an attachment.
 */

import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import { requireAuth } from '@/lib/middleware/auth';
import { prisma } from '@/lib/db';
import { generateDownloadToken, verifyDownloadToken } from '@/lib/utils/jwt';
import { getSessionRefusal } from '@/lib/services/auth/local-account-status';
import { resolveDownloadAccess } from '@/lib/utils/permissions';
import { readyFilePath } from '@/lib/ebooks/download';
import { ownerFilter, userHasDownloadAccess } from '@/lib/ebooks/api-helpers';
import { RMABLogger } from '@/lib/utils/logger';

const logger = RMABLogger.create('API.Ebooks.File');

type Ctx = { params: Promise<{ id: string }> };

/** Token subject for ebook files: never equal to a request id, so audiobook links can't be reused */
const tokenScope = (id: string) => `ebook:${id}`;

const CONTENT_TYPES: Record<string, string> = {
  epub: 'application/epub+zip',
  pdf: 'application/pdf',
  mobi: 'application/x-mobipocket-ebook',
  azw3: 'application/vnd.amazon.ebook',
  fb2: 'application/x-fictionbook+xml',
};

export async function POST(request: NextRequest, { params }: Ctx) {
  return requireAuth(request, async (req) => {
    const { id } = await params;
    if (!/^[0-9a-f-]{36}$/i.test(id)) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    if (!(await userHasDownloadAccess(req.user!.id))) {
      return NextResponse.json({ error: 'You do not have download access' }, { status: 403 });
    }
    const dl = await prisma.ebookDownload.findFirst({ where: ownerFilter(req.user!, id) });
    if (!dl || dl.status !== 'ready' || !(await readyFilePath(dl))) {
      return NextResponse.json({ error: 'The file is not available' }, { status: 404 });
    }
    const token = generateDownloadToken(req.user!.id, tokenScope(id));
    return NextResponse.json({ url: `/api/ebooks/downloads/${id}/file?token=${encodeURIComponent(token)}` });
  });
}

export async function GET(request: NextRequest, { params }: Ctx) {
  const { id } = await params;
  const token = request.nextUrl.searchParams.get('token');
  const payload = token ? verifyDownloadToken(token) : null;
  if (!payload || payload.requestId !== tokenScope(id)) {
    return NextResponse.json({ error: 'Invalid or expired download link' }, { status: 401 });
  }
  const account = await prisma.user.findUnique({
    where: { id: payload.sub },
    select: { id: true, role: true, downloadAccess: true, deletedAt: true, registrationStatus: true, sessionsInvalidatedAt: true },
  });
  if (!account || getSessionRefusal(account, payload.iat)) {
    return NextResponse.json({ error: 'Invalid or expired download link' }, { status: 401 });
  }
  if (!(await resolveDownloadAccess(account.role, account.downloadAccess))) {
    return NextResponse.json({ error: 'You do not have download access' }, { status: 403 });
  }
  const dl = await prisma.ebookDownload.findFirst({ where: ownerFilter({ id: account.id, role: account.role }, id) });
  const filePath = dl && dl.status === 'ready' ? await readyFilePath(dl) : null;
  if (!dl || !filePath) return NextResponse.json({ error: 'The file is not available' }, { status: 404 });

  const stat = fs.statSync(filePath);
  const name = path.basename(filePath);
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '');
  const stream = fs.createReadStream(filePath);
  stream.on('error', (e) => logger.error('Ebook file stream failed', { id, error: e.message }));
  return new NextResponse(Readable.toWeb(stream) as ReadableStream<Uint8Array>, {
    headers: {
      'Content-Type': CONTENT_TYPES[dl.format] ?? 'application/octet-stream',
      'Content-Length': String(stat.size),
      'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      'Cache-Control': 'private, no-store',
    },
  });
}
