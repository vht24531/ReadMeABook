/**
 * Component: Ebook downloads availability (fork)
 * Documentation: documentation/features/ebook-downloads.md
 *
 * GET /api/ebooks/status   signed-in: { enabled, canDownload, retentionDays, format }
 * Drives the "Ebooks" link in the header and the page's empty state.
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, AuthenticatedRequest } from '@/lib/middleware/auth';
import { getEbookSettings } from '@/lib/ebooks/settings';
import { userHasDownloadAccess } from '@/lib/ebooks/api-helpers';

async function handler(req: AuthenticatedRequest) {
  const s = await getEbookSettings();
  const canDownload = s.enabled ? await userHasDownloadAccess(req.user!.id) : false;
  return NextResponse.json({ enabled: s.enabled, canDownload, retentionDays: s.retentionDays, format: s.format });
}

export async function GET(req: NextRequest) {
  return requireAuth(req, handler);
}
