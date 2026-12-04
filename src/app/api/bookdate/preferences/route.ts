/**
 * Component: BookDate User Preferences API
 * Documentation: documentation/features/bookdate.md
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, AuthenticatedRequest } from '@/lib/middleware/auth';
import { prisma } from '@/lib/db';
import { getConfigService } from '@/lib/services/config.service';
import { RMABLogger } from '@/lib/utils/logger';
import { readJsonBody } from '@/lib/utils/request-body';
import { getEncryptionService } from '@/lib/services/encryption.service';
import {
  cleanToken,
  fetchHardcoverHistory,
  refreshHardcoverHistory,
  resolveHardcoverToken,
  type HardcoverCounts,
} from '@/lib/bookdate/hardcover-history';

const logger = RMABLogger.create('API.BookDate.Preferences');

/**
 * GET /api/bookdate/preferences
 * Get current user's BookDate preferences (library scope and custom prompt)
 */
async function getPreferences(req: AuthenticatedRequest) {
  try {
    const userId = req.user!.id;

    // Get user preferences
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        bookDateLibraryScope: true,
        bookDateFavoriteBookIds: true,
        bookDateCustomPrompt: true,
        bookDateOnboardingComplete: true,
        bookDateHardcoverEnabled: true,
        bookDateHardcoverToken: true,
        bookDateHardcoverHistory: true,
        bookDateHardcoverSyncedAt: true,
      },
    });

    if (!user) {
      return NextResponse.json(
        { error: 'User not found' },
        { status: 404 }
      );
    }

    // Add backend capability detection
    const configService = getConfigService();
    const backendMode = await configService.getBackendMode();
    const supportsRatings = backendMode === 'plex';

    // Override 'rated' scope if backend doesn't support it
    let effectiveScope = user.bookDateLibraryScope || 'full';
    if (!supportsRatings && effectiveScope === 'rated') {
      effectiveScope = 'full';
    }

    return NextResponse.json({
      libraryScope: effectiveScope,
      favoriteBookIds: user.bookDateFavoriteBookIds ? JSON.parse(user.bookDateFavoriteBookIds) : [],
      customPrompt: user.bookDateCustomPrompt || '', // Always return empty string for UI
      onboardingComplete: user.bookDateOnboardingComplete || false,
      backendCapabilities: {
        supportsRatings,
      },
      hardcover: await hardcoverView(userId, user),
    });

  } catch (error: any) {
    logger.error('Get BookDate preferences error', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json(
      { error: error.message || 'Failed to get preferences' },
      { status: 500 }
    );
  }
}

/**
 * PUT /api/bookdate/preferences
 * Update current user's BookDate preferences
 */
async function updatePreferences(req: AuthenticatedRequest) {
  try {
    const userId = req.user!.id;

    // Parse request body
    const bodyResult = await readJsonBody(req);
    if (!bodyResult.ok) return bodyResult.response;
    const body = bodyResult.data;
    const { libraryScope, favoriteBookIds, customPrompt, onboardingComplete, hardcoverEnabled, hardcoverToken } = body;

    // Fork: Hardcover reading history
    if (hardcoverEnabled !== undefined && typeof hardcoverEnabled !== 'boolean') {
      return NextResponse.json({ error: 'hardcoverEnabled must be true or false' }, { status: 400 });
    }
    if (hardcoverToken !== undefined && hardcoverToken !== null && (typeof hardcoverToken !== 'string' || hardcoverToken.length > 4000)) {
      return NextResponse.json({ error: 'Invalid Hardcover API token' }, { status: 400 });
    }

    // Validate library scope
    if (libraryScope && !['full', 'rated', 'favorites'].includes(libraryScope)) {
      return NextResponse.json(
        { error: 'Invalid library scope. Must be "full", "rated", or "favorites"' },
        { status: 400 }
      );
    }

    // Validate favorites scope requirements
    if (libraryScope === 'favorites' && (!favoriteBookIds || favoriteBookIds.length === 0)) {
      return NextResponse.json(
        { error: 'Favorites scope requires at least 1 favorite book selected' },
        { status: 400 }
      );
    }

    // Validate favorite books limit
    if (favoriteBookIds && favoriteBookIds.length > 25) {
      return NextResponse.json(
        { error: 'Maximum 25 favorite books allowed' },
        { status: 400 }
      );
    }

    // Add validation for rating support
    const configService = getConfigService();
    const backendMode = await configService.getBackendMode();
    const supportsRatings = backendMode === 'plex';

    if (libraryScope === 'rated' && !supportsRatings) {
      return NextResponse.json(
        { error: 'Your backend does not support ratings. Please select "Full Library".' },
        { status: 400 }
      );
    }

    // Validate custom prompt length (only if provided and not empty)
    if (customPrompt && typeof customPrompt === 'string' && customPrompt.trim() && customPrompt.length > 1000) {
      return NextResponse.json(
        { error: 'Custom prompt must be 1000 characters or less' },
        { status: 400 }
      );
    }

    // Build update data object
    const updateData: any = {};
    if (libraryScope !== undefined) {
      updateData.bookDateLibraryScope = libraryScope || 'full';
    }
    if (favoriteBookIds !== undefined) {
      // Store as JSON string
      updateData.bookDateFavoriteBookIds = favoriteBookIds && favoriteBookIds.length > 0
        ? JSON.stringify(favoriteBookIds)
        : null;
    }
    if (customPrompt !== undefined) {
      // Normalize empty strings to null for consistency
      const normalizedPrompt = (typeof customPrompt === 'string' && customPrompt.trim()) ? customPrompt.trim() : null;
      updateData.bookDateCustomPrompt = normalizedPrompt;
    }
    if (onboardingComplete !== undefined) {
      updateData.bookDateOnboardingComplete = onboardingComplete;
    }
    // Hardcover (fork): a new token is checked against Hardcover before it is stored; '' / null removes it
    let hardcoverChanged = false;
    if (hardcoverToken !== undefined) {
      const cleaned = typeof hardcoverToken === 'string' ? cleanToken(hardcoverToken) : '';
      if (cleaned) {
        try {
          const history = await fetchHardcoverHistory(cleaned);
          updateData.bookDateHardcoverToken = getEncryptionService().encrypt(cleaned);
          updateData.bookDateHardcoverHistory = history as unknown as object;
          updateData.bookDateHardcoverSyncedAt = new Date();
        } catch (error) {
          return NextResponse.json({ error: error instanceof Error ? error.message : 'Hardcover check failed' }, { status: 400 });
        }
      } else {
        updateData.bookDateHardcoverToken = null;
      }
      hardcoverChanged = true;
    }
    if (hardcoverEnabled !== undefined) {
      updateData.bookDateHardcoverEnabled = hardcoverEnabled;
      if (hardcoverEnabled && !hardcoverChanged && !(await resolveHardcoverToken(userId))) {
        return NextResponse.json({ error: 'Add a Hardcover API token first' }, { status: 400 });
      }
      hardcoverChanged = true;
    }

    // Update user preferences
    const updatedUser = await prisma.user.update({
      where: { id: userId },
      data: updateData,
      select: {
        bookDateLibraryScope: true,
        bookDateFavoriteBookIds: true,
        bookDateCustomPrompt: true,
        bookDateOnboardingComplete: true,
        bookDateHardcoverEnabled: true,
        bookDateHardcoverToken: true,
        bookDateHardcoverHistory: true,
        bookDateHardcoverSyncedAt: true,
      },
    });

    // Turned on without a fresh token: fetch now, so the next batch already uses it (a failure
    // is shown but keeps the setting; generation falls back to the cache or to no history)
    let hardcoverError: string | undefined;
    if (hardcoverEnabled === true && hardcoverToken === undefined && !updatedUser.bookDateHardcoverHistory) {
      try {
        await refreshHardcoverHistory(userId);
      } catch (error) {
        hardcoverError = error instanceof Error ? error.message : String(error);
      }
    }
    // New history = new taste: unswiped cached cards were made without it
    if (hardcoverChanged) {
      try { await prisma.bookDateRecommendation.deleteMany({ where: { userId, swipes: { none: {} } } }); } catch { /* next batch replaces them */ }
    }

    return NextResponse.json({
      success: true,
      hardcover: { ...(await hardcoverView(userId, (await readHardcoverFields(userId)) ?? updatedUser)), ...(hardcoverError ? { error: hardcoverError } : {}) },
      libraryScope: updatedUser.bookDateLibraryScope || 'full',
      favoriteBookIds: updatedUser.bookDateFavoriteBookIds ? JSON.parse(updatedUser.bookDateFavoriteBookIds) : [],
      customPrompt: updatedUser.bookDateCustomPrompt || '', // Always return empty string for UI
      onboardingComplete: updatedUser.bookDateOnboardingComplete || false,
    });

  } catch (error: any) {
    logger.error('Update BookDate preferences error', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json(
      { error: error.message || 'Failed to update preferences' },
      { status: 500 }
    );
  }
}

function readHardcoverFields(userId: string) {
  return prisma.user.findUnique({
    where: { id: userId },
    select: { bookDateHardcoverEnabled: true, bookDateHardcoverToken: true, bookDateHardcoverHistory: true, bookDateHardcoverSyncedAt: true },
  });
}

/** What the settings show about Hardcover (never the token itself) */
async function hardcoverView(
  userId: string,
  user: { bookDateHardcoverEnabled: boolean; bookDateHardcoverToken: string | null; bookDateHardcoverHistory: unknown; bookDateHardcoverSyncedAt: Date | null },
) {
  let shelfToken = false;
  if (!user.bookDateHardcoverToken) {
    try { shelfToken = ((await prisma.hardcoverShelf.count({ where: { userId } })) ?? 0) > 0; } catch { /* none */ }
  }
  const history = user.bookDateHardcoverHistory as { counts?: HardcoverCounts } | null;
  return {
    enabled: user.bookDateHardcoverEnabled === true,
    tokenSource: user.bookDateHardcoverToken ? 'own' : shelfToken ? 'shelf' : null,
    counts: history?.counts ?? null,
    syncedAt: user.bookDateHardcoverSyncedAt?.toISOString() ?? null,
  };
}

export async function GET(req: NextRequest) {
  return requireAuth(req, getPreferences);
}

export async function PUT(req: NextRequest) {
  return requireAuth(req, updatePreferences);
}
