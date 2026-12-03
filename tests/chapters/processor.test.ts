/**
 * Component: Generate chapters processor (fork)
 * Documentation: documentation/features/chapter-generation.md
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../helpers/prisma';
import type { PlannerDeps } from '@/lib/chapters/planner';

const prismaMock = createPrismaMock();
vi.mock('@/lib/db', () => ({ prisma: prismaMock }));

const writers = vi.hoisted(() => ({
  writeChaptersToFile: vi.fn(),
  pushChaptersToAbs: vi.fn(),
  absItemDuration: vi.fn(),
  canWriteChapters: (f: string) => /\.(m4b|mp3)$/.test(f),
}));
vi.mock('@/lib/chapters/writers', () => writers);
const settings = vi.hoisted(() => ({ value: { mode: 'audible', minConfidence: 0.8, writeFile: true, pushAbs: true } }));
vi.mock('@/lib/chapters/settings', () => ({ getChapterSettings: async () => settings.value }));
vi.mock('@/lib/services/config.service', () => ({
  getConfigService: () => ({ getBackendMode: async () => 'audiobookshelf', getAudibleRegion: async () => 'us', get: async () => null }),
}));
const queue = vi.hoisted(() => ({ addGenerateChaptersJob: vi.fn() }));
vi.mock('@/lib/services/job-queue.service', () => ({ getJobQueueService: () => queue }));
vi.mock('@/lib/chapters/audio', () => ({
  listBookFiles: async () => [{ path: '/media/A/Book/book.m4b', offset: 0, duration: 2300 }],
  detectSilences: vi.fn(), existingChapters: vi.fn(), extractClip: vi.fn(),
}));

const { processGenerateChapters } = await import('@/lib/processors/generate-chapters.processor');

const AUDIBLE = {
  chapters: [{ title: 'Opening Credits', start: 0, length: 30 }, { title: 'Chapter 1', start: 30, length: 2270 }],
  runtime: 2300, brandIntro: 0, accurate: true,
};

function plannerDeps(over: Partial<PlannerDeps> = {}): PlannerDeps {
  return {
    listBookFiles: async () => [{ path: '/media/A/Book/book.m4b', offset: 0, duration: 2300 }],
    existingChapters: async () => ({ chapters: [], generic: false }),
    fetchAudibleChapters: async () => AUDIBLE,
    detectSilences: async () => [],
    transcriber: null,
    ...over,
  };
}

let absItemId: string | null;
const saved = () => prismaMock.request.update.mock.calls.map((c) => (c[0] as { data: { chapterJob: { state: string } } }).data.chapterJob);

beforeEach(() => {
  vi.clearAllMocks();
  settings.value = { mode: 'audible', minConfidence: 0.8, writeFile: true, pushAbs: true };
  absItemId = 'abs-1';
  prismaMock.request.findFirst.mockResolvedValue({
    id: 'r1', audiobookId: 'a1', type: 'audiobook', chapterJob: null,
    audiobook: { filePath: '/media/A/Book', audibleAsin: 'B000000001', title: 'Book' },
  });
  prismaMock.request.update.mockResolvedValue({});
  prismaMock.audiobook.findUnique.mockImplementation(async () => ({ absItemId }));
  writers.writeChaptersToFile.mockResolvedValue(undefined);
  writers.pushChaptersToAbs.mockResolvedValue({ updated: true });
  writers.absItemDuration.mockResolvedValue(2300);
});

describe('generate chapters processor', () => {
  it('on import: writes into the single file (no ABS push needed) and records done', async () => {
    const job = await processGenerateChapters({ requestId: 'r1', phase: 'import' }, plannerDeps());
    expect(job.state).toBe('done');
    expect(job.applied).toEqual(['file']);
    expect(writers.writeChaptersToFile).toHaveBeenCalledWith('/media/A/Book/book.m4b', expect.any(Array));
    expect(writers.pushChaptersToAbs).not.toHaveBeenCalled();
    expect(saved().map((s) => s.state)).toContain('running');
  });

  it('manual regenerate never rewrites the file: pushes to Audiobookshelf only', async () => {
    const job = await processGenerateChapters({ requestId: 'r1', phase: 'manual' }, plannerDeps());
    expect(writers.writeChaptersToFile).not.toHaveBeenCalled();
    expect(writers.pushChaptersToAbs).toHaveBeenCalledWith('abs-1', expect.any(Array));
    expect(job.applied).toEqual(['abs']);
  });

  it('below the confidence threshold: kept for review, nothing applied', async () => {
    settings.value = { ...settings.value, writeFile: false };
    const deps = plannerDeps({ listBookFiles: async () => [{ path: '/media/A/Book/book.m4b', offset: 0, duration: 2350 }] });
    const job = await processGenerateChapters({ requestId: 'r1', phase: 'import' }, deps);
    expect(job.state).toBe('review');
    expect(job.message).toMatch(/below 80%/);
    expect(writers.pushChaptersToAbs).not.toHaveBeenCalled();
    expect(writers.writeChaptersToFile).not.toHaveBeenCalled();
  });

  it('not linked to an ABS item yet: re-queues itself with a delay', async () => {
    settings.value = { ...settings.value, writeFile: false };
    absItemId = null;
    const job = await processGenerateChapters({ requestId: 'r1', phase: 'import' }, plannerDeps());
    expect(job.state).toBe('queued');
    expect(queue.addGenerateChaptersJob).toHaveBeenCalledWith('r1', 'import', 1, expect.any(Number));
  });

  it('refuses to push when the ABS item length differs from the files', async () => {
    writers.absItemDuration.mockResolvedValue(1800);
    const job = await processGenerateChapters({ requestId: 'r1', phase: 'manual' }, plannerDeps());
    expect(writers.pushChaptersToAbs).not.toHaveBeenCalled();
    expect(job.state).toBe('review');
    expect(job.message).toMatch(/differs from the files/);
  });

  it('a failed file write is reported and Audiobookshelf still gets the list', async () => {
    writers.writeChaptersToFile.mockRejectedValue(new Error('written chapter table differs at chapter 2'));
    const job = await processGenerateChapters({ requestId: 'r1', phase: 'import' }, plannerDeps());
    expect(job.applied).toEqual(['abs']);
    expect(job.message).toMatch(/file not changed: written chapter table differs/);
  });

  it('off: import does nothing', async () => {
    settings.value = { ...settings.value, mode: 'off' };
    const job = await processGenerateChapters({ requestId: 'r1', phase: 'import' }, plannerDeps());
    expect(job.state).toBe('skipped');
    expect(prismaMock.request.update).not.toHaveBeenCalled();
  });

  it('mode off: skips on import, unless the request asked for chapters when it was made', async () => {
    settings.value = { ...settings.value, mode: 'off' };
    expect((await processGenerateChapters({ requestId: 'r1', phase: 'import' }, plannerDeps())).state).toBe('skipped');

    prismaMock.request.findFirst.mockResolvedValue({
      id: 'r1', audiobookId: 'a1', type: 'audiobook', chapterJob: { wanted: true, state: 'queued' },
      audiobook: { filePath: '/media/A/Book', audibleAsin: 'B000000001', title: 'Book' },
    });
    const job = await processGenerateChapters({ requestId: 'r1', phase: 'import' }, plannerDeps());
    expect(job.state).toBe('done');
    expect(writers.writeChaptersToFile).toHaveBeenCalled();
  });
});
