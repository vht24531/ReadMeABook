/**
 * Component: Queue chapter generation after import (fork)
 * Documentation: documentation/features/chapter-generation.md
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../helpers/prisma';

const prismaMock = createPrismaMock();
vi.mock('@/lib/db', () => ({ prisma: prismaMock }));
const settings = vi.hoisted(() => ({ mode: 'off' }));
vi.mock('@/lib/chapters/settings', () => ({ getChapterSettings: async () => ({ mode: settings.mode }) }));
const jobs = vi.hoisted(() => ({ addGenerateChaptersJob: vi.fn() }));
vi.mock('@/lib/services/job-queue.service', () => ({ getJobQueueService: () => jobs }));
const saves = vi.hoisted(() => ({ saveChapterJob: vi.fn() }));
vi.mock('@/lib/processors/generate-chapters.processor', () => saves);

const { queueChapterGeneration } = await import('@/lib/chapters/queue');
const logger = { info: vi.fn(), warn: vi.fn() } as never;

beforeEach(() => {
  vi.clearAllMocks();
  settings.mode = 'off';
});

describe('queueChapterGeneration', () => {
  it('mode off, not asked for: nothing queued (the upload follows at once)', async () => {
    prismaMock.request.findUnique.mockResolvedValue({ chapterJob: null });
    expect(await queueChapterGeneration('r1', logger)).toBe(false);
    expect(jobs.addGenerateChaptersJob).not.toHaveBeenCalled();
  });

  it('mode off, asked for on the request: queued, and the mark is kept', async () => {
    prismaMock.request.findUnique.mockResolvedValue({ chapterJob: { wanted: true, state: 'queued' } });
    expect(await queueChapterGeneration('r1', logger)).toBe(true);
    expect(saves.saveChapterJob).toHaveBeenCalledWith('r1', expect.objectContaining({ wanted: true, state: 'queued' }));
    expect(jobs.addGenerateChaptersJob).toHaveBeenCalledWith('r1', 'import');
  });

  it('mode on: queued for every book', async () => {
    settings.mode = 'audible';
    expect(await queueChapterGeneration('r1', logger)).toBe(true);
    expect(prismaMock.request.findUnique).not.toHaveBeenCalled();
  });
});
