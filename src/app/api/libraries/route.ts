/**
 * Target libraries for requests (multi-library, fork)
 * Documentation: documentation/features/multi-library.md
 *
 * GET  any signed-in user: the libraries a request may go to (id + name only; folders stay admin-only).
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/middleware/auth';
import { getTargetLibraries } from '@/lib/services/library/target-libraries';
import { RMABLogger } from '@/lib/utils/logger';

const logger = RMABLogger.create('API.Libraries');

export async function GET(request: NextRequest) {
  return requireAuth(request, async () => {
    try {
      const libraries = (await getTargetLibraries())
        .filter((lib) => lib.primary || lib.id)
        .map((lib) => ({ id: lib.primary ? '' : lib.id, name: lib.name, primary: lib.primary }));
      return NextResponse.json({ libraries });
    } catch (error) {
      logger.error('Failed to list target libraries', { error: error instanceof Error ? error.message : String(error) });
      return NextResponse.json({ libraries: [] });
    }
  });
}
