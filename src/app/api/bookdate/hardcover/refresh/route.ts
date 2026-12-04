/**
 * BookDate: refresh the Hardcover reading history now (fork)
 * Documentation: documentation/features/bookdate-hardcover.md
 *
 * POST signed-in user: fetches their Hardcover library again (own token, else their shelf token)
 * and returns the counts. Cached unswiped recommendations are dropped, so the next batch uses it.
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, AuthenticatedRequest } from '@/lib/middleware/auth';
import { prisma } from '@/lib/db';
import { HardcoverHistoryError, refreshHardcoverHistory } from '@/lib/bookdate/hardcover-history';
import { RMABLogger } from '@/lib/utils/logger';

const logger = RMABLogger.create('API.BookDate.Hardcover');

async function handler(req: AuthenticatedRequest) {
  const userId = req.user!.id;
  try {
    const history = await refreshHardcoverHistory(userId);
    await prisma.bookDateRecommendation.deleteMany({ where: { userId, swipes: { none: {} } } }).catch(() => undefined);
    return NextResponse.json({ success: true, counts: history.counts, syncedAt: new Date().toISOString() });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn('Hardcover refresh failed', { userId, error: message });
    const status = error instanceof HardcoverHistoryError && error.kind === 'rate' ? 429 : 400;
    return NextResponse.json({ error: message }, { status });
  }
}

export async function POST(req: NextRequest) {
  return requireAuth(req, handler);
}
