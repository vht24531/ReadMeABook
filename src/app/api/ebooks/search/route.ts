/**
 * Component: Ebook search API (fork)
 * Documentation: documentation/features/ebook-downloads.md
 *
 * GET /api/ebooks/search?q=<text>&format=<epub|pdf|…|any>
 * Signed-in users with download access. Searches every enabled source at once and returns one
 * merged, ranked list plus each source's status (so the page can say "Z-Library: sign-in failed").
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, AuthenticatedRequest } from '@/lib/middleware/auth';
import { getEbookSettings, getEnabledSources } from '@/lib/ebooks/settings';
import { searchEbooks } from '@/lib/ebooks/search';
import { userHasDownloadAccess } from '@/lib/ebooks/api-helpers';
import { EBOOK_FORMATS } from '@/lib/ebooks/types';
import { RMABLogger } from '@/lib/utils/logger';

const logger = RMABLogger.create('API.Ebooks.Search');

async function handler(req: AuthenticatedRequest) {
  const settings = await getEbookSettings();
  if (!settings.enabled) {
    return NextResponse.json({ error: 'Ebook downloads are turned off' }, { status: 404 });
  }
  if (!(await userHasDownloadAccess(req.user!.id))) {
    return NextResponse.json({ error: 'You do not have download access' }, { status: 403 });
  }
  const url = new URL(req.url);
  const q = (url.searchParams.get('q') ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (q.length < 2) return NextResponse.json({ error: 'Type at least 2 characters' }, { status: 400 });
  const fmtParam = (url.searchParams.get('format') ?? settings.format).toLowerCase();
  const format = fmtParam === 'any' || (EBOOK_FORMATS as readonly string[]).includes(fmtParam) ? fmtParam : settings.format;

  const sources = await getEnabledSources(settings);
  const outcome = await searchEbooks(
    sources,
    {
      query: q,
      formats: format === 'any' ? [] : [format],
      preferredFormat: format,
      language: settings.language || undefined,
      limit: 40,
    },
    req.signal
  );
  if (Object.values(outcome.sources).some((s) => s && !s.ok)) {
    logger.warn('Some ebook sources failed', { q, sources: outcome.sources });
  }
  return NextResponse.json({ query: q, format, ...outcome });
}

export async function GET(req: NextRequest) {
  return requireAuth(req, handler);
}
