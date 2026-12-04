/**
 * BookDate: Get Recommendations
 * Documentation: documentation/features/bookdate-prd.md
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, AuthenticatedRequest } from '@/lib/middleware/auth';
import { prisma } from '@/lib/db';
import {
  buildAIPrompt,
  callAI,
  matchToAudnexus,
  isInLibrary,
  isAlreadyRequested,
  isAlreadySwiped,
} from '@/lib/bookdate/helpers';
import { getHardcoverHistoryForUser, knownBooks } from '@/lib/bookdate/hardcover-history';
import { RMABLogger } from '@/lib/utils/logger';

const logger = RMABLogger.create('API.BookDate.Recommendations');

async function handler(req: AuthenticatedRequest) {
  try {
    const userId = req.user!.id;

    // Check for cached recommendations (exclude any that have been swiped)
    const cached = await prisma.bookDateRecommendation.findMany({
      where: {
        userId,
        // Exclude recommendations that have associated swipes
        swipes: {
          none: {},
        },
      },
      orderBy: { createdAt: 'asc' },
    });

    // If there are any cached unswiped recommendations, return them
    if (cached.length > 0) {
      return NextResponse.json({
        recommendations: cached,
        source: 'cache',
        remaining: cached.length,
      });
    }

    // Need to generate new recommendations - fetch global config
    const config = await prisma.bookDateConfig.findFirst();

    if (!config || !config.isVerified || !config.isEnabled) {
      return NextResponse.json(
        {
          error: 'BookDate is not configured or has been disabled. Please contact your administrator.',
        },
        { status: 400 }
      );
    }

    // Get user's preferences
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        bookDateLibraryScope: true,
        bookDateCustomPrompt: true,
      },
    });

    if (!user) {
      return NextResponse.json(
        { error: 'User not found' },
        { status: 404 }
      );
    }

    // Build user preferences object
    const userPreferences = {
      libraryScope: user.bookDateLibraryScope || 'full',
      customPrompt: user.bookDateCustomPrompt || null,
    };

    // Build prompt and call AI
    logger.info('Generating new recommendations for user', { userId });
    // Fork: the user's Hardcover history (opt-in) feeds the prompt and the "already known" filter
    const hardcover = await getHardcoverHistoryForUser(userId);
    const knownOnHardcover = knownBooks(hardcover);
    const prompt = await buildAIPrompt(userId, userPreferences, hardcover);
    const aiResponse = await callAI(config.provider, config.model, config.apiKey, prompt, config.baseUrl);

    if (!aiResponse.recommendations || !Array.isArray(aiResponse.recommendations)) {
      throw new Error('Invalid AI response format: missing recommendations array');
    }

    logger.debug('AI returned recommendations', { count: aiResponse.recommendations.length });

    // Match to Audnexus and filter
    const batchId = `batch_${Date.now()}`;
    const matched: any[] = [];

    for (const rec of aiResponse.recommendations) {
      if (!rec.title || !rec.author) {
        logger.warn('Skipping recommendation with missing title or author');
        continue;
      }

      // Fork: already in the user's Hardcover library (read, reading, DNF or want to read)
      if (knownOnHardcover.has(rec.title, rec.author)) {
        logger.debug('Skipping book from the Hardcover history', { title: rec.title });
        continue;
      }

      // Check if already swiped
      if (await isAlreadySwiped(userId, rec.title, rec.author)) {
        logger.debug('Skipping already swiped', { title: rec.title });
        continue;
      }

      // Check if in library
      if (await isInLibrary(userId, rec.title, rec.author)) {
        logger.debug('Skipping already in library', { title: rec.title });
        continue;
      }

      // Match to Audnexus
      try {
        const audnexusMatch = await matchToAudnexus(rec.title, rec.author);

        if (!audnexusMatch) {
          logger.warn('No Audnexus match', { title: rec.title, author: rec.author });
          continue;
        }

        // Fork: the matched Audible title may differ from the AI's (subtitle, series name)
        if (knownOnHardcover.has(audnexusMatch.title, audnexusMatch.author)) {
          continue;
        }

        // Check again if in library with ASIN for exact matching
        // This catches books that might have different titles (e.g., "The Tenant" vs "The Tenant (Unabridged)")
        if (await isInLibrary(userId, audnexusMatch.title, audnexusMatch.author, audnexusMatch.asin)) {
          logger.debug('Book is in library, skipping', { title: audnexusMatch.title, asin: audnexusMatch.asin });
          continue;
        }

        // Check if already requested
        if (await isAlreadyRequested(userId, audnexusMatch.asin)) {
          logger.debug('Skipping already requested', { title: rec.title });
          continue;
        }

        matched.push({
          userId,
          batchId,
          title: audnexusMatch.title,
          author: audnexusMatch.author,
          narrator: audnexusMatch.narrator,
          rating: audnexusMatch.rating,
          description: audnexusMatch.description,
          coverUrl: audnexusMatch.coverUrl,
          audnexusAsin: audnexusMatch.asin,
          aiReason: rec.reason || 'Recommended based on your preferences',
        });

        if (matched.length >= 10) {
          break;
        }

      } catch (error) {
        logger.warn('Match error', { title: rec.title, error: error instanceof Error ? error.message : String(error) });
        continue;
      }
    }

    logger.info('Matched recommendations', { count: matched.length });

    // Save to database
    if (matched.length > 0) {
      await prisma.bookDateRecommendation.createMany({
        data: matched,
      });
    }

    // Combine with existing cache (exclude swiped recommendations)
    const allRecommendations = await prisma.bookDateRecommendation.findMany({
      where: {
        userId,
        swipes: {
          none: {},
        },
      },
      orderBy: { createdAt: 'asc' },
      take: 10,
    });

    return NextResponse.json({
      recommendations: allRecommendations,
      source: 'generated',
      generatedCount: matched.length,
    });

  } catch (error: any) {
    logger.error('Recommendations error', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json(
      {
        error: error.message || 'Failed to generate recommendations',
        details: process.env.NODE_ENV === 'development' ? error.stack : undefined,
      },
      { status: 500 }
    );
  }
}

export async function GET(req: NextRequest) {
  return requireAuth(req, handler);
}
