/**
 * Component: Chapter planner decisions (fork)
 * Documentation: documentation/features/chapter-generation.md
 */

import { describe, expect, it, vi } from 'vitest';
import { planChapters, type PlannerDeps } from '@/lib/chapters/planner';
import type { AudibleChapters } from '@/lib/chapters/types';

const AUDIBLE: AudibleChapters = {
  chapters: [
    { title: 'Opening Credits', start: 0, length: 30 },
    { title: 'Chapter 1', start: 30, length: 1000 },
    { title: 'Chapter 2', start: 1030, length: 1200 },
    { title: 'End Credits', start: 2230, length: 70 },
  ],
  runtime: 2300,
  brandIntro: 0,
  accurate: true,
};

function deps(over: Partial<PlannerDeps> & { duration?: number; files?: number } = {}): PlannerDeps {
  const duration = over.duration ?? 2300;
  const n = over.files ?? 1;
  return {
    listBookFiles: vi.fn(async () => Array.from({ length: n }, (_, i) => ({ path: `/book/${i}.mp3`, offset: (duration / n) * i, duration: duration / n }))),
    existingChapters: vi.fn(async () => ({ chapters: [], generic: false })),
    fetchAudibleChapters: vi.fn(async () => AUDIBLE),
    detectSilences: vi.fn(async () => []),
    transcriber: null,
    ...over,
  };
}

describe('planChapters', () => {
  it('keeps named chapters already in the file and does no work', async () => {
    const d = deps({ existingChapters: vi.fn(async () => ({ chapters: [{ title: 'Intro', start: 0, end: 5 }, { title: 'One', start: 5, end: 9 }], generic: false })) });
    const res = await planChapters({ folder: '/book', asin: 'B000000001' }, d);
    expect(res.skipped).toMatch(/already has named chapters/);
    expect(d.fetchAudibleChapters).not.toHaveBeenCalled();
    expect(d.detectSilences).not.toHaveBeenCalled();
  });

  it("uses Audible's list as is when the runtime matches (no audio decode)", async () => {
    const d = deps({ duration: 2300.8 });
    const res = await planChapters({ folder: '/book', asin: 'B000000001' }, d);
    expect(res.plan!.source).toBe('audible-exact');
    expect(res.plan!.chapters.map((c) => c.title)).toEqual(['Opening Credits', 'Chapter 1', 'Chapter 2', 'End Credits']);
    expect(res.plan!.chapters.at(-1)!.end).toBe(2300.8);
    expect(d.detectSilences).not.toHaveBeenCalled();
  });

  it("generic file chapters with Audible's count: the file's times, Audible's titles", async () => {
    const generic = [0, 31, 1029, 2231].map((start, i, a) => ({ title: `Chapter ${i + 1}`, start, end: a[i + 1] ?? 2350 }));
    const d = deps({ duration: 2350, existingChapters: vi.fn(async () => ({ chapters: generic, generic: true })) });
    const res = await planChapters({ folder: '/book', asin: 'B000000001' }, d);
    expect(res.plan!.source).toBe('audible-titles');
    expect(res.plan!.chapters.map((c) => [c.title, c.start])).toEqual([['Opening Credits', 0], ['Chapter 1', 31], ['Chapter 2', 1029], ['End Credits', 2231]]);
  });

  it('fits onto the silences when the length differs a little, using every file', async () => {
    const d = deps({
      duration: 2310,
      files: 2,
      detectSilences: vi.fn(async (file: string) => (file.endsWith('0.mp3')
        ? [{ start: 36, end: 39.5, duration: 3.5 }]
        : [{ start: 2240 - 1155 - 3, end: 2240 - 1155, duration: 3 }])),
    });
    const res = await planChapters({ folder: '/book', asin: 'B000000001' }, d);
    expect(d.detectSilences).toHaveBeenCalledTimes(2);
    expect(res.plan!.source).toBe('audible-fit');
    expect(res.plan!.confidence).toBeGreaterThan(0.6);
  });

  it('gives up without speech-to-text when there is no Audible list', async () => {
    const res = await planChapters({ folder: '/book', asin: null }, deps());
    expect(res.plan).toBeNull();
    expect(res.skipped).toMatch(/no Audible chapter list and speech-to-text is off/);
  });

  it('transcribes the breaks when the fit is weak and speech-to-text is on', async () => {
    const texts: Record<string, string> = { '0': 'This is Audible. Audible presents Book, written by A, narrated by B.', '1': 'Chapter 1. Go.', '2': 'Chapter 2. Again.' };
    let clip = 0;
    const d = deps({
      fetchAudibleChapters: vi.fn(async () => null),
      detectSilences: vi.fn(async () => [{ start: 500, end: 503, duration: 3 }, { start: 1400, end: 1403.5, duration: 3.5 }]),
      transcriber: {
        prepare: vi.fn(async () => undefined),
        clip: vi.fn(async () => undefined),
        transcribe: vi.fn(async () => texts[String(clip++)] ?? ''),
      },
    });
    const res = await planChapters({ folder: '/book', asin: 'B000000001' }, d);
    expect(res.plan!.source).toBe('transcribed');
    expect(res.plan!.chapters.map((c) => c.title)).toEqual(['Opening Credits', 'Chapter 1', 'Chapter 2']);
    expect(res.plan!.chapters[1].start).toBeCloseTo(502.5);
  });
});
