/**
 * Component: Queue an upload delivery (fork, upload delivery)
 * Documentation: documentation/features/abs-upload-delivery.md
 *
 * Called after an import (directly, or after chapter generation's import run so chapters are
 * written into the file before it leaves). Idempotent: a request whose upload is queued, running
 * or done is not queued again unless `force` (admin Retry). Never throws.
 */

import { prisma } from '@/lib/db';
import type { RMABLogger } from '@/lib/utils/logger';
import { getDeliveryMode } from './delivery-settings';

const ACTIVE = ['queued', 'uploading', 'verifying'];

/** A fresh import starts a fresh delivery (an earlier failed one on the same request no longer applies). Never throws. */
export async function resetDeliveryForImport(requestId: string): Promise<void> {
  if ((await getDeliveryMode().catch(() => 'folder')) !== 'upload') return;
  const { Prisma } = await import('@/generated/prisma/client');
  await prisma.request.update({ where: { id: requestId }, data: { deliveryJob: Prisma.DbNull } }).catch(() => undefined);
}

export async function queueUploadDelivery(requestId: string, logger: Pick<RMABLogger, 'info' | 'warn'>, opts: { force?: boolean } = {}): Promise<boolean> {
  try {
    if ((await getDeliveryMode()) !== 'upload') return false;
    const request = await prisma.request.findFirst({
      where: { id: requestId, deletedAt: null },
      select: { type: true, deliveryJob: true, audiobook: { select: { absUpload: true, filePath: true } } },
    });
    if (!request || request.type === 'ebook' || request.audiobook.absUpload || !request.audiobook.filePath) return false;
    const previous = request.deliveryJob as { state?: string; absPath?: string } | null;
    const state = previous?.state;
    // Automatic queueing happens once per import; an admin's Retry (force) may queue again unless one is active
    if (state && (ACTIVE.includes(state) || !opts.force)) return false;
    const { saveDeliveryJob } = await import('@/lib/processors/deliver-to-abs.processor');
    const { getJobQueueService } = await import('@/lib/services/job-queue.service');
    // absPath kept: a retry recognizes its own earlier, unconfirmed upload in Audiobookshelf
    await saveDeliveryJob(requestId, { state: 'queued', step: 'Waiting to upload', ...(previous?.absPath ? { absPath: previous.absPath } : {}) });
    await getJobQueueService().addDeliverToAbsJob(requestId);
    logger.info('Upload to Audiobookshelf queued');
    return true;
  } catch (error) {
    logger.warn(`Upload to Audiobookshelf not queued: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}
