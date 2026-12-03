/**
 * Component: Generate chapters processor (fork)
 * Documentation: documentation/features/chapter-generation.md
 *
 * Job `generate_chapters` (concurrency 1, sized for a 1-vCPU host): plans the chapter list for a
 * request's imported book (planner.ts) and applies it when its confidence reaches the setting:
 *   - single-file book, "write into file" on, phase import → written into the file (stream copy)
 *   - "push to Audiobookshelf" on and the book is linked to an ABS item → ABS chapter list
 *     (no file change: safe for a book someone is listening to). A book not linked yet is
 *     retried later (the library scan links it).
 * Progress and the result are stored on the request (requests.chapter_job) for the request card.
 */

import { prisma } from '@/lib/db';
import { RMABLogger } from '@/lib/utils/logger';
import { getConfigService } from '@/lib/services/config.service';
import { AUDIBLE_REGIONS, type AudibleRegion } from '@/lib/types/audible';
import { planChapters, type PlannerDeps } from '@/lib/chapters/planner';
import { detectSilences, existingChapters, extractClip, listBookFiles } from '@/lib/chapters/audio';
import { fetchAudibleChapters } from '@/lib/chapters/audnexus';
import { ensureWhisperModel, transcribeClip, whisperAvailable } from '@/lib/chapters/whisper';
import { absItemDuration, canWriteChapters, pushChaptersToAbs, writeChaptersToFile } from '@/lib/chapters/writers';
import { getChapterSettings } from '@/lib/chapters/settings';
import type { Chapter, ChapterJobStatus, ChapterPlan } from '@/lib/chapters/types';

export interface GenerateChaptersPayload {
  jobId?: string;
  requestId: string;
  /** import: right after organize; manual: admin action; apply: apply the stored list (review) */
  phase: 'import' | 'manual' | 'apply';
  /** Times this job waited for the ABS item link */
  waits?: number;
}

/** Stored on the request: status + the planned list (kept for review and later apply) */
export interface StoredChapterJob extends ChapterJobStatus {
  /** Asked for on this request when it was made: runs after import even while chapters.mode is off */
  wanted?: boolean;
  chapters?: Chapter[];
  notes?: string[];
  /** Total audio seconds the list was made for */
  duration?: number;
}

const MAX_ABS_WAITS = 15;
export const ABS_WAIT_MS = 2 * 60_000;

export async function saveChapterJob(requestId: string, job: Omit<StoredChapterJob, 'updatedAt'>): Promise<void> {
  await prisma.request.update({
    where: { id: requestId },
    data: { chapterJob: { ...job, updatedAt: new Date().toISOString() } as object },
  }).catch(() => undefined);
}

function defaultDeps(fullMode: boolean, region: string): PlannerDeps {
  let model: string | null = null;
  return {
    listBookFiles,
    existingChapters,
    fetchAudibleChapters: (asin) => fetchAudibleChapters(asin, region),
    detectSilences: (file, duration, onProgress) => detectSilences(file, duration, onProgress),
    transcriber: fullMode
      ? {
          async prepare() {
            if (!(await whisperAvailable())) throw new Error('speech-to-text binary (whisper-cli) is not installed');
            model ??= await ensureWhisperModel();
          },
          clip: extractClip,
          transcribe: (wav) => transcribeClip(model!, wav),
        }
      : null,
  };
}

async function linkedItem(audiobookId: string): Promise<string | null> {
  const book = await prisma.audiobook.findUnique({ where: { id: audiobookId }, select: { absItemId: true } });
  return book?.absItemId ?? null;
}

/** Apply a list; returns where it went and why not elsewhere */
async function applyChapters(
  request: { id: string; audiobookId: string },
  chapters: Chapter[],
  duration: number,
  files: string[],
  phase: GenerateChaptersPayload['phase'],
  settings: { writeFile: boolean; pushAbs: boolean },
  backendMode: string,
  logger: RMABLogger,
): Promise<{ applied: Array<'file' | 'abs'>; waitForAbs: boolean; messages: string[] }> {
  const applied: Array<'file' | 'abs'> = [];
  const messages: string[] = [];
  let waitForAbs = false;
  // Write into the file only on import (a book nobody has started) or on an explicit apply
  if (settings.writeFile && phase !== 'manual' && files.length === 1 && canWriteChapters(files[0])) {
    try {
      await writeChaptersToFile(files[0], chapters);
      applied.push('file');
      logger.info(`Wrote ${chapters.length} chapters into ${files[0]}`);
    } catch (error) {
      messages.push(`file not changed: ${error instanceof Error ? error.message : String(error)}`);
      logger.warn(`Chapters not written into the file: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const absWanted = backendMode === 'audiobookshelf' && settings.pushAbs && (phase !== 'import' || !applied.includes('file') || files.length > 1);
  if (absWanted) {
    const itemId = await linkedItem(request.audiobookId);
    if (!itemId) {
      waitForAbs = true;
    } else {
      const absDuration = await absItemDuration(itemId).catch(() => null);
      if (absDuration !== null && Math.abs(absDuration - duration) > 5) {
        messages.push(`Audiobookshelf item length ${Math.round(absDuration)} s differs from the files (${Math.round(duration)} s); not pushed`);
      } else {
        await pushChaptersToAbs(itemId, chapters);
        applied.push('abs');
        logger.info(`Pushed ${chapters.length} chapters to Audiobookshelf item ${itemId}`);
      }
    }
  }
  return { applied, waitForAbs, messages };
}

export async function processGenerateChapters(payload: GenerateChaptersPayload, deps?: PlannerDeps): Promise<StoredChapterJob> {
  const logger = RMABLogger.forJob(payload.jobId, 'GenerateChapters');
  const result = await generateChapters(payload, deps, logger);
  // Upload delivery (fork): the import run is done (chapters are in the file, or the push waits for
  // the Audiobookshelf item the upload creates), so the book can go up now. Idempotent.
  if (payload.phase === 'import') {
    const { queueUploadDelivery } = await import('@/lib/services/audiobookshelf/delivery-queue');
    await queueUploadDelivery(payload.requestId, logger);
  }
  return result;
}

async function generateChapters(payload: GenerateChaptersPayload, deps: PlannerDeps | undefined, logger: RMABLogger): Promise<StoredChapterJob> {
  const request = await prisma.request.findFirst({
    where: { id: payload.requestId, deletedAt: null },
    select: { id: true, audiobookId: true, type: true, chapterJob: true, audiobook: { select: { filePath: true, audibleAsin: true, title: true, absUpload: true } } },
  });
  // Uploaded to Audiobookshelf and the local copy removed: a stored list can still be pushed there
  // (an admin's apply, or the import run waiting for the item the upload created)
  if (request && request.type !== 'ebook' && !request.audiobook?.filePath && request.audiobook?.absUpload && (payload.phase === 'apply' || payload.waits)) {
    const stored = (request.chapterJob ?? null) as StoredChapterJob | null;
    if (!stored?.chapters?.length || !stored.duration) {
      await saveChapterJob(request.id, { state: 'failed', message: 'no chapter list to apply' });
      return { state: 'failed', message: 'no chapter list to apply', updatedAt: new Date().toISOString() };
    }
    const res = await applyChapters(request, stored.chapters, stored.duration, [], payload.phase === 'apply' ? 'apply' : 'import', { writeFile: false, pushAbs: true }, 'audiobookshelf', logger);
    return finish(request.id, payload, stored, res, logger);
  }
  if (!request || request.type === 'ebook' || !request.audiobook?.filePath) {
    return { state: 'skipped', message: 'no imported audiobook for this request', updatedAt: new Date().toISOString() };
  }
  const settings = await getChapterSettings();
  const configService = getConfigService();
  const backendMode = await configService.getBackendMode();
  const stored = (request.chapterJob ?? null) as StoredChapterJob | null;
  const writeSettings = { writeFile: settings.writeFile, pushAbs: settings.pushAbs };

  // Apply a stored list (after review, or after waiting for the ABS link)
  if (payload.phase === 'apply' || (payload.waits && stored?.chapters?.length)) {
    if (!stored?.chapters?.length || !stored.duration) {
      await saveChapterJob(request.id, { state: 'failed', message: 'no chapter list to apply' });
      return { state: 'failed', message: 'no chapter list to apply', updatedAt: new Date().toISOString() };
    }
    const files = (await listBookFiles(request.audiobook.filePath)).map((f) => f.path);
    // A wait run only pushes to Audiobookshelf: the file may be uploading right now (upload delivery)
    const settingsNow = payload.phase === 'apply' ? writeSettings : { ...writeSettings, writeFile: false };
    const res = await applyChapters(request, stored.chapters, stored.duration, files,
      payload.phase === 'apply' ? 'apply' : 'import', settingsNow, backendMode, logger);
    return finish(request.id, payload, stored, res, logger);
  }

  if (settings.mode === 'off' && payload.phase === 'import' && !stored?.wanted) {
    return { state: 'skipped', message: 'chapter generation is off', updatedAt: new Date().toISOString() };
  }
  const region = AUDIBLE_REGIONS[(await configService.getAudibleRegion()) as AudibleRegion]?.audnexusParam ?? 'us';
  const planner = deps ?? defaultDeps(settings.mode === 'full', region);
  await saveChapterJob(request.id, { state: 'running', step: 'Starting', progress: 0 });
  let lastSave = 0;
  try {
    const result = await planChapters(
      { folder: request.audiobook.filePath, asin: request.audiobook.audibleAsin, force: payload.phase === 'manual' },
      planner,
      (p) => {
        const now = Date.now();
        if (now - lastSave < 3000) return;
        lastSave = now;
        void saveChapterJob(request.id, { state: 'running', step: p.step, progress: Math.round(p.progress) });
      },
    );
    if (!result.plan || result.skipped) {
      const job: StoredChapterJob = { state: 'skipped', message: result.skipped ?? 'no chapter list found', source: result.plan?.source, count: result.plan?.chapters.length, updatedAt: '' };
      await saveChapterJob(request.id, job);
      logger.info(`Chapters skipped for "${request.audiobook.title}": ${job.message}`);
      return job;
    }
    const plan: ChapterPlan = result.plan;
    const base: StoredChapterJob = {
      state: 'review',
      source: plan.source,
      count: plan.chapters.length,
      confidence: Math.round(plan.confidence * 100) / 100,
      chapters: plan.chapters,
      notes: plan.notes,
      duration: result.duration,
      updatedAt: '',
    };
    logger.info(`Chapters for "${request.audiobook.title}": ${plan.chapters.length} from ${plan.source}, confidence ${base.confidence} (${plan.notes.join('; ')})`);
    if (plan.confidence < settings.minConfidence) {
      const job = { ...base, state: 'review' as const, message: `confidence ${Math.round(plan.confidence * 100)}% is below ${Math.round(settings.minConfidence * 100)}%: review before applying` };
      await saveChapterJob(request.id, job);
      return job;
    }
    const res = await applyChapters(request, plan.chapters, result.duration, result.files.map((f) => f.path), payload.phase, writeSettings, backendMode, logger);
    return finish(request.id, payload, base, res, logger);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error(`Chapter generation failed: ${message}`);
    await saveChapterJob(request.id, { state: 'failed', message });
    return { state: 'failed', message, updatedAt: new Date().toISOString() };
  }
}

async function finish(
  requestId: string,
  payload: GenerateChaptersPayload,
  base: StoredChapterJob,
  res: { applied: Array<'file' | 'abs'>; waitForAbs: boolean; messages: string[] },
  logger: RMABLogger,
): Promise<StoredChapterJob> {
  const applied = [...new Set([...(base.applied ?? []), ...res.applied])];
  if (res.waitForAbs && (payload.waits ?? 0) < MAX_ABS_WAITS) {
    const job = { ...base, applied, state: 'queued' as const, step: 'ready, set in Audiobookshelf once the book is there', message: res.messages.join('; ') || undefined };
    await saveChapterJob(requestId, job);
    const { getJobQueueService } = await import('@/lib/services/job-queue.service');
    await getJobQueueService().addGenerateChaptersJob(requestId, 'import', (payload.waits ?? 0) + 1, ABS_WAIT_MS);
    logger.info(`Waiting for the Audiobookshelf item before pushing chapters (try ${(payload.waits ?? 0) + 1}/${MAX_ABS_WAITS})`);
    return { ...job, updatedAt: new Date().toISOString() };
  }
  const messages = [...res.messages];
  if (res.waitForAbs) messages.push('the book was not linked to an Audiobookshelf item in time; not pushed');
  const state = applied.length ? 'done' as const : 'review' as const;
  const job = { ...base, state, applied, step: undefined, progress: undefined, message: messages.join('; ') || undefined };
  await saveChapterJob(requestId, job);
  return { ...job, updatedAt: new Date().toISOString() };
}
