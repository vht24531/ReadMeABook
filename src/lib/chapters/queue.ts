/**
 * Component: Queue chapter generation after import (fork)
 * Documentation: documentation/features/chapter-generation.md
 */

import type { RMABLogger } from '@/lib/utils/logger';
import { getChapterSettings } from './settings';

/** Queue chapter generation for a freshly imported audiobook when the feature is on. Never throws. */
export async function queueChapterGeneration(requestId: string, logger: RMABLogger): Promise<void> {
  try {
    const settings = await getChapterSettings();
    if (settings.mode === 'off') return;
    const { getJobQueueService } = await import('@/lib/services/job-queue.service');
    const { saveChapterJob } = await import('@/lib/processors/generate-chapters.processor');
    await saveChapterJob(requestId, { state: 'queued', step: 'Waiting to start' });
    await getJobQueueService().addGenerateChaptersJob(requestId, 'import');
    logger.info('Chapter generation queued');
  } catch (error) {
    logger.warn(`Chapter generation not queued: ${error instanceof Error ? error.message : String(error)}`);
  }
}
