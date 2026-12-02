/**
 * Component: Deliver to Audiobookshelf by upload (fork, upload delivery)
 * Documentation: documentation/features/abs-upload-delivery.md
 *
 * Job `deliver_to_abs` (concurrency 1). For a request whose book RMAB organized into its own local
 * folder (delivery mode `upload`):
 *   1. pick the target library's first folder in Audiobookshelf; the book goes to
 *      <folder>/<author>/[<series>/]<title>, the same layout as RMAB's local path template
 *   2. refuse when that folder already exists in Audiobookshelf (never overwrite a book), unless it
 *      is this request's own earlier, interrupted upload
 *   3. upload all files of the local folder (progress saved on the request every few seconds)
 *   4. wait until Audiobookshelf has the item at that path with every file at the same size
 *   5. complete the request (available, item linked, requester tags), then remove the local copy
 * Any failure keeps the local copy and leaves the request `downloaded` with the reason on its card;
 * an admin can retry. Connection problems are retried automatically a few times.
 */

import path from 'path';
import { promises as fs } from 'fs';
import { prisma } from '@/lib/db';
import { RMABLogger } from '@/lib/utils/logger';
import { getAbsLibrary, localBookFiles, uploadBookToAbs, absPathExists, AbsUploadError, type UploadFile } from '@/lib/services/audiobookshelf/upload';
import { compareFiles, findItemAtPath } from '@/lib/services/audiobookshelf/upload-verify';
import { getKeepLocalCopy } from '@/lib/services/audiobookshelf/delivery-settings';
import { resolveTargetLibrary } from '@/lib/services/library/target-libraries';
import { completeUploadedRequest, removeLocalCopy } from './deliver-to-abs-finish';

export interface DeliverToAbsPayload {
  jobId?: string;
  requestId: string;
  /** Automatic retries so far after a connection problem */
  retries?: number;
}

export interface DeliveryJob {
  state: 'queued' | 'uploading' | 'verifying' | 'done' | 'failed';
  step?: string;
  progress?: number;
  bytesDone?: number;
  bytesTotal?: number;
  /** Audiobookshelf path of the book folder */
  absPath?: string;
  itemId?: string;
  message?: string;
  updatedAt: string;
}

export const MAX_AUTO_RETRIES = 3;
export const RETRY_DELAY_MS = 2 * 60_000;
/** How long to wait for Audiobookshelf to add the uploaded folder as an item */
export const VERIFY_TIMEOUT_MS = 10 * 60_000;
const VERIFY_POLL_MS = 5_000;
/** Ask for a library scan when the watcher has not added the item after this long */
const SCAN_AFTER_MS = 60_000;

export async function saveDeliveryJob(requestId: string, job: Omit<DeliveryJob, 'updatedAt'>): Promise<void> {
  await prisma.request.update({
    where: { id: requestId },
    data: { deliveryJob: { ...job, updatedAt: new Date().toISOString() } as object },
  }).catch(() => undefined);
}

/** Author / series / title for Audiobookshelf from RMAB's own folder layout below the library root */
export function uploadNames(localFolder: string, root: string, fallback: { title: string; author: string }) {
  const rel = path.relative(root, localFolder);
  const parts = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).filter(Boolean) : [];
  if (parts.length >= 3) return { author: parts[0], series: parts.slice(1, -1).join(' - '), title: parts[parts.length - 1] };
  if (parts.length === 2) return { author: parts[0], series: null, title: parts[1] };
  if (parts.length === 1) return { author: null, series: null, title: parts[0] };
  return { author: fallback.author, series: null, title: fallback.title };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function processDeliverToAbs(payload: DeliverToAbsPayload, deps: { sleep?: (ms: number) => Promise<void>; now?: () => number } = {}): Promise<DeliveryJob> {
  const wait = deps.sleep ?? sleep;
  const now = deps.now ?? Date.now;
  const logger = RMABLogger.forJob(payload.jobId, 'DeliverToAbs');
  const request = await prisma.request.findFirst({
    where: { id: payload.requestId, deletedAt: null },
    select: {
      id: true, status: true, type: true, targetLibraryId: true, deliveryJob: true, userId: true,
      audiobook: { select: { id: true, title: true, author: true, filePath: true, absUpload: true } },
    },
  });
  const fail = async (message: string, extra: Partial<DeliveryJob> = {}): Promise<DeliveryJob> => {
    logger.warn(`Upload to Audiobookshelf not done: ${message}`);
    const job: DeliveryJob = { state: 'failed', message, ...extra, updatedAt: new Date().toISOString() };
    if (request) await saveDeliveryJob(request.id, job);
    return job;
  };
  if (!request || request.type === 'ebook') return { state: 'failed', message: 'no audiobook request', updatedAt: new Date().toISOString() };
  if (request.audiobook.absUpload) {
    const job: DeliveryJob = { state: 'done', message: 'already in Audiobookshelf', updatedAt: new Date().toISOString() };
    await saveDeliveryJob(request.id, job);
    return job;
  }
  if (!['downloaded', 'available'].includes(request.status)) return fail(`the request is ${request.status}, not imported`);
  const folder = request.audiobook.filePath;
  if (!folder) return fail('RMAB has no local copy of this book to upload');

  const previous = (request.deliveryJob ?? null) as DeliveryJob | null;
  let absPath = '';
  try {
    const target = await resolveTargetLibrary(request.targetLibraryId);
    if (!target.id) return fail('no Audiobookshelf library is selected for this request');
    const library = await getAbsLibrary(target.id);
    const absFolder = library.folders[0];
    if (!absFolder) return fail(`the Audiobookshelf library "${library.name}" has no folder`);

    const files: UploadFile[] = await localBookFiles(folder).catch(() => []);
    if (files.length === 0) return fail(`the local copy (${folder}) is empty or gone`);
    const names = uploadNames(folder, target.mediaDir, { title: request.audiobook.title, author: request.audiobook.author });
    const { uploadRelativeFolder } = await import('@/lib/services/audiobookshelf/upload');
    const rel = uploadRelativeFolder(names);
    absPath = `${absFolder.fullPath.replace(/\/+$/, '')}/${rel}`;
    const total = files.reduce((n, f) => n + f.size, 0);

    // Never overwrite: a folder already there is someone's book, unless it is this request's own
    // earlier upload (same path, interrupted before it was verified)
    const ours = previous?.absPath === absPath && previous.state !== 'done';
    if (await absPathExists(absFolder.fullPath, rel)) {
      // Only this request's own earlier upload is trusted, even when the files look the same:
      // the record decides what a later request delete removes from Audiobookshelf
      const existing = ours ? await findItemAtPath(library.id, absPath).catch(() => null) : null;
      if (existing && compareFiles(files, existing).ok) {
        logger.info(`"${request.audiobook.title}" is already in Audiobookshelf at ${absPath} with the same files`);
        return finishVerified(request, existing, files, absPath, library.id, folder, logger);
      }
      if (!ours) return fail(`Audiobookshelf already has a folder at ${absPath}; not overwritten (remove or rename it there, then retry)`, { absPath });
      logger.info(`Re-uploading over this request's own interrupted upload at ${absPath}`);
    }

    logger.info(`Uploading "${request.audiobook.title}" (${files.length} files, ${Math.round(total / 1_048_576)} MB) to Audiobookshelf ${absPath}`);
    await saveDeliveryJob(request.id, { state: 'uploading', step: 'Uploading to Audiobookshelf', progress: 0, bytesDone: 0, bytesTotal: total, absPath });
    let lastSave = 0;
    const started = now();
    await uploadBookToAbs(
      { libraryId: library.id, folderId: absFolder.id, title: names.title, author: names.author, series: names.series },
      files,
      (sent) => {
        if (now() - lastSave < 3000 && sent < total) return;
        lastSave = now();
        void saveDeliveryJob(request.id, { state: 'uploading', step: 'Uploading to Audiobookshelf', progress: Math.floor((sent / total) * 100), bytesDone: sent, bytesTotal: total, absPath });
      },
    );
    const secs = Math.max(1, (now() - started) / 1000);
    logger.info(`Uploaded ${Math.round(total / 1_048_576)} MB in ${Math.round(secs)} s (${(total / 1_048_576 / secs).toFixed(1)} MB/s)`);

    // Audiobookshelf answers 200 even if a file was not saved: the item must show every file
    await saveDeliveryJob(request.id, { state: 'verifying', step: 'Waiting for Audiobookshelf to add it', progress: 100, bytesDone: total, bytesTotal: total, absPath });
    const deadline = now() + VERIFY_TIMEOUT_MS;
    let scanned = false;
    let lastReason = 'Audiobookshelf has not added the book yet';
    while (now() < deadline) {
      await wait(VERIFY_POLL_MS);
      const item = await findItemAtPath(library.id, absPath).catch(() => null);
      if (item) {
        const check = compareFiles(files, item);
        if (check.ok) return finishVerified(request, item, files, absPath, library.id, folder, logger);
        lastReason = check.reason;
      }
      if (!scanned && now() - (deadline - VERIFY_TIMEOUT_MS) > SCAN_AFTER_MS) {
        scanned = true;
        const { triggerABSScan } = await import('@/lib/services/audiobookshelf/api');
        await triggerABSScan(library.id).then(
          () => logger.info(`Audiobookshelf has not added the upload yet; asked it to scan library ${library.name}`),
          (e) => logger.warn(`Library scan not started: ${e instanceof Error ? e.message : String(e)}`),
        );
      }
    }
    return fail(`uploaded, but not confirmed: ${lastReason}. The local copy is kept; Retry checks again.`, { absPath });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const transient = error instanceof AbsUploadError ? error.status === 0 || error.status >= 500 : !(error as { status?: number }).status;
    const retries = payload.retries ?? 0;
    if (transient && retries < MAX_AUTO_RETRIES) {
      const { getJobQueueService } = await import('@/lib/services/job-queue.service');
      await getJobQueueService().addDeliverToAbsJob(request.id, retries + 1, RETRY_DELAY_MS);
      logger.warn(`Upload to Audiobookshelf failed (${message}); retrying in ${RETRY_DELAY_MS / 60_000} min (${retries + 1}/${MAX_AUTO_RETRIES})`);
      const job: DeliveryJob = { state: 'queued', step: `Retrying in ${RETRY_DELAY_MS / 60_000} min`, message, absPath: absPath || undefined, updatedAt: new Date().toISOString() };
      await saveDeliveryJob(request.id, job);
      return job;
    }
    return fail(message, absPath ? { absPath } : {});
  }
}

async function finishVerified(
  request: { id: string; userId: string; audiobook: { id: string; title: string; author: string } },
  item: { id: string; path: string; files: Array<{ name: string; size: number }> },
  files: UploadFile[],
  absPath: string,
  libraryId: string,
  localFolder: string,
  logger: RMABLogger,
): Promise<DeliveryJob> {
  const keep = await getKeepLocalCopy();
  await completeUploadedRequest(request, { itemId: item.id, libraryId, path: absPath, files: files.map((f) => ({ name: path.basename(f.name), size: f.size })) }, keep ? localFolder : null, logger);
  let message = `in Audiobookshelf at ${absPath}`;
  if (!keep) {
    const removed = await removeLocalCopy(localFolder, files, logger);
    if (removed) message += '; local copy removed';
    else message += '; the local copy could not be fully removed (see logs)';
  }
  const job: DeliveryJob = { state: 'done', progress: 100, absPath, itemId: item.id, message, updatedAt: new Date().toISOString() };
  await saveDeliveryJob(request.id, job);
  logger.info(`Delivered "${request.audiobook.title}" to Audiobookshelf item ${item.id} (${absPath})`);
  return job;
}

/** For tests: is a folder empty */
export async function isEmptyDir(dir: string): Promise<boolean> {
  return (await fs.readdir(dir).catch(() => ['x'])).length === 0;
}
