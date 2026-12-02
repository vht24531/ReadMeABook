/**
 * Component: Finish an upload delivery (fork, upload delivery)
 * Documentation: documentation/features/abs-upload-delivery.md
 *
 * After Audiobookshelf has the uploaded item (verified): link it to the book, complete the request
 * (`downloaded` → `available`, one notification, compare-and-set like the library scan), write the
 * requester tag / Explicit flag, then remove RMAB's local copy, file by file (only the files that
 * were uploaded), and the emptied folders up to the library root.
 */

import path from 'path';
import { promises as fs } from 'fs';
import { prisma } from '@/lib/db';
import type { RMABLogger } from '@/lib/utils/logger';
import type { UploadFile } from '@/lib/services/audiobookshelf/upload';

export interface AbsUploadRecord {
  itemId: string;
  libraryId: string;
  /** Book folder as Audiobookshelf sees it */
  path: string;
  files: Array<{ name: string; size: number }>;
}

export function readAbsUpload(value: unknown): AbsUploadRecord | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Partial<AbsUploadRecord>;
  if (typeof v.itemId !== 'string' || typeof v.path !== 'string' || !Array.isArray(v.files)) return null;
  return { itemId: v.itemId, libraryId: typeof v.libraryId === 'string' ? v.libraryId : '', path: v.path, files: v.files };
}

export async function completeUploadedRequest(
  request: { id: string; userId: string; audiobook: { id: string; title: string; author: string } },
  record: AbsUploadRecord,
  keptLocalFolder: string | null,
  logger: RMABLogger,
): Promise<void> {
  await prisma.audiobook.update({
    where: { id: request.audiobook.id },
    data: {
      absItemId: record.itemId,
      absUpload: record as unknown as object,
      // The local copy is RMAB's working copy only; with it gone the book has no local folder
      filePath: keptLocalFolder,
      updatedAt: new Date(),
    },
  });
  const { count } = await prisma.request.updateMany({
    where: { id: request.id, status: 'downloaded' },
    data: { status: 'available', completedAt: new Date(), errorMessage: null, updatedAt: new Date() },
  });
  if (count === 1) {
    const user = await prisma.user.findUnique({ where: { id: request.userId }, select: { plexUsername: true } }).catch(() => null);
    const { getJobQueueService } = await import('@/lib/services/job-queue.service');
    await getJobQueueService().addNotificationJob(
      'request_available', request.id, request.audiobook.title, request.audiobook.author, user?.plexUsername || 'Unknown User', undefined, 'audiobook',
    ).catch((error) => logger.error(`Notification not queued: ${error instanceof Error ? error.message : String(error)}`));
  }
  // Requester tag and Explicit flag, as the library scan does for a delivered book
  try {
    const { runItemMarkStep } = await import('@/lib/services/audiobookshelf/requester-tags');
    await runItemMarkStep({ deliveredBookIds: [request.audiobook.id], listedItems: [], logger });
  } catch (error) {
    logger.warn(`Requester tag / Explicit flag not written: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Remove the uploaded files from the local folder, then the folder and its empty parents up to the
 * library root (never the root itself). Files RMAB did not upload stay. True when the folder is gone.
 */
export async function removeLocalCopy(folder: string, uploaded: UploadFile[], logger: RMABLogger): Promise<boolean> {
  let ok = true;
  for (const file of uploaded) {
    if (!path.resolve(file.path).startsWith(path.resolve(folder) + path.sep)) continue;
    await fs.unlink(file.path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return;
      ok = false;
      logger.warn(`Local copy: ${path.basename(file.path)} not removed (${error.code ?? error.message})`);
    });
  }
  // Empty subfolders (disc folders), deepest first
  const dirs = [...new Set(uploaded.map((f) => path.dirname(f.path)))]
    .filter((d) => d !== folder && d.startsWith(folder + path.sep))
    .sort((a, b) => b.length - a.length);
  for (const d of dirs) await fs.rmdir(d).catch(() => undefined);
  const gone = await fs.rmdir(folder).then(() => true, (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
  if (!gone) {
    logger.warn(`Local folder ${folder} kept: it still holds files RMAB did not upload`);
    return false;
  }
  // Empty author / series folders above it, up to (not including) a library root
  const { allMediaDirs } = await import('@/lib/services/library/target-libraries');
  const roots = (await allMediaDirs().catch(() => [] as string[])).map((r) => path.resolve(r));
  let parent = path.dirname(folder);
  while (roots.some((r) => parent.startsWith(r + path.sep))) {
    const removed = await fs.rmdir(parent).then(() => true, () => false);
    if (!removed) break;
    parent = path.dirname(parent);
  }
  logger.info(`Removed the local copy ${folder}`);
  return ok;
}
