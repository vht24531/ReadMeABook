/**
 * Component: Queue chapter generation after import (fork)
 * Documentation: documentation/features/chapter-generation.md
 */

import type { RMABLogger } from '@/lib/utils/logger';
import { prisma } from '@/lib/db';
import { getChapterSettings } from './settings';

/** Stored on a new request when it was made with "Generate chapters" ticked */
export const WANTED_CHAPTER_JOB = { wanted: true, state: 'queued', step: 'After the download' } as const;

async function wantedOnRequest(requestId: string): Promise<boolean> {
  const row = await prisma.request.findUnique({ where: { id: requestId }, select: { chapterJob: true } });
  return (row?.chapterJob as { wanted?: unknown } | null)?.wanted === true;
}

/**
 * Queue chapter generation for a freshly imported audiobook when the feature is on. Never throws.
 * True when it was queued (the upload delivery then follows the chapter job).
 */
export async function queueChapterGeneration(requestId: string, logger: RMABLogger): Promise<boolean> {
  try {
    const settings = await getChapterSettings();
    // Mode off: only requests made with "Generate chapters" ticked
    const wanted = settings.mode === 'off' ? await wantedOnRequest(requestId) : false;
    if (settings.mode === 'off' && !wanted) return false;
    const { getJobQueueService } = await import('@/lib/services/job-queue.service');
    const { saveChapterJob } = await import('@/lib/processors/generate-chapters.processor');
    await saveChapterJob(requestId, { state: 'queued', step: 'Waiting to start', ...(wanted ? { wanted: true } : {}) });
    await getJobQueueService().addGenerateChaptersJob(requestId, 'import');
    logger.info('Chapter generation queued');
    return true;
  } catch (error) {
    logger.warn(`Chapter generation not queued: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}
