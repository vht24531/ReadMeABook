/**
 * Component: Chapter alignment and headings (fork)
 * Documentation: documentation/features/chapter-generation.md
 */

import { describe, expect, it } from 'vitest';
import { audibleToChapters, buildChapters, fitAudibleChapters } from '@/lib/chapters/align';
import { chaptersFromHeadings, spokenHeading, titleSimilarity, wordsToNumber } from '@/lib/chapters/headings';
import type { AudibleChapters, Silence } from '@/lib/chapters/types';

function audible(lengths: number[], titles?: string[]): AudibleChapters {
  let t = 0;
  const chapters = lengths.map((length, i) => {
    const c = { title: titles?.[i] ?? `Chapter ${i + 1}`, start: t, length };
    t += length;
    return c;
  });
  return { chapters, runtime: t, brandIntro: 0, accurate: true };
}

/** Silences ending at each given time, plus some noise silences */
function silencesAt(ends: number[], noise: number[] = []): Silence[] {
  return [...ends.map((end) => ({ start: end - 3.5, end, duration: 3.5 })), ...noise.map((end) => ({ start: end - 1.6, end, duration: 1.6 }))];
}

describe('audibleToChapters', () => {
  it('merges a chapter too short for its own pause into the next one', () => {
    const list = audibleToChapters(audible([30, 1, 800, 600], ['Opening Credits', 'Chapter 1', 'Log Entry: Sol 6', 'Chapter 2']), true);
    expect(list.map((c) => c.title)).toEqual(['Opening Credits', 'Chapter 1 – Log Entry: Sol 6', 'Chapter 2']);
    expect(list[1].start).toBe(30);
  });
});

describe('fitAudibleChapters', () => {
  const lengths = [40, 900, 1200, 1500, 800, 1100, 950, 60];
  const a = audible(lengths);
  const starts = a.chapters.map((c) => c.start).slice(1);

  it('finds an offset and a slight speed change and snaps each break to its pause', () => {
    // File: 12 s cut from the start and played 0.5% faster
    const map = (t: number) => (t - 12) * 0.995;
    const plan = fitAudibleChapters(a, silencesAt(starts.map(map), [500, 2222, 4000]), map(a.runtime))!;
    expect(plan.confidence).toBe(1);
    plan.chapters.slice(1).forEach((c, i) => expect(Math.abs(c.start - (map(starts[i]) - 0.5))).toBeLessThan(0.05));
    expect(plan.notes.join(' ')).toMatch(/offset -1[12]\.\d s/);
  });

  it("scores low when the audio has no pauses at Audible's breaks (another recording)", () => {
    const plan = fitAudibleChapters(a, silencesAt([333, 1777, 2900, 5100]), a.runtime)!;
    expect(plan.confidence).toBeLessThan(0.5);
  });

  it('chapters cover the file with no gaps, the last ending at the file end', () => {
    const plan = fitAudibleChapters(a, silencesAt(starts), a.runtime)!;
    plan.chapters.forEach((c, i) => {
      expect(c.end).toBeGreaterThan(c.start);
      if (i > 0) expect(c.start).toBe(plan.chapters[i - 1].end);
    });
    expect(plan.chapters.at(-1)!.end).toBe(a.runtime);
  });
});

describe('buildChapters', () => {
  it('merges starts that collide and keeps times increasing', () => {
    expect(buildChapters(['A', 'B', 'C'], [0, 100, 100.4], 200)).toEqual([
      { title: 'A', start: 0, end: 100 },
      { title: 'B – C', start: 100, end: 200 },
    ]);
  });
});

describe('spoken headings', () => {
  it.each([
    ['Chapter 2. Okay, take a breath.', 'Chapter 2'],
    ['Chapter twenty-three. The rover', 'Chapter 23'],
    ['chapter one hundred and two it was', 'Chapter 102'],
    ['Part two. The return', 'Part 2'],
    ['Prologue. It was night.', 'Prologue'],
    ['This is Audible. Audible Studios presents Project Hail Mary, written by Andy Weir, performed by Ray Porter.', 'Opening Credits'],
    ['Twelve. The ship was quiet.', 'Chapter 12'],
    ['Okay, I think it is time I took a look at these screens.', null],
    ['Twelve people came to the party.', null],
  ])('%s → %s', (text, want) => {
    expect(spokenHeading(text)).toBe(want);
  });

  it('a number read out in the text is not a heading; "Chapter." with a lost number is', () => {
    expect(spokenHeading('96.415 degrees Celsius read the display. Huh, I said')).toBeNull();
    expect(spokenHeading('Chapter. I finish off the last bite of my burger')).toBe('Chapter ?');
  });

  it('reads number words', () => {
    expect(wordsToNumber(['forty', 'two'])).toEqual({ value: 42, used: 2 });
    expect(wordsToNumber(['17'])).toEqual({ value: 17, used: 1 });
    expect(wordsToNumber(['hello'])).toBeNull();
  });

  it('matches a mangled transcript to the expected title', () => {
    expect(titleSimilarity('Log Entry: Sol 6', 'Log entry, Sol six. I am pretty much')).toBe(1);
    expect(titleSimilarity('A Fruiting Body', 'A fruiting bodie. The forest was')).toBeGreaterThan(0.6);
    expect(titleSimilarity('Jubilee Juncture', 'The rover had stopped near the')).toBeLessThan(0.4);
    expect(titleSimilarity('Log Entry: Sol 10', 'Log entry. Sol seven. Okay')).toBe(0);
  });
});

describe('chaptersFromHeadings', () => {
  const candidates = [
    { start: 0, gap: 0, text: 'This is Audible. Audible Studios presents The Book, written by A, narrated by B.' },
    { start: 40, gap: 3.6, text: 'Chapter 1. It began on a Tuesday.' },
    { start: 700, gap: 2.4, text: 'She looked away and said nothing more about it.' },
    { start: 1500, gap: 3.7, text: 'Chapter two. The next morning' },
    { start: 2600, gap: 3.5, text: 'Chapter 3. Nobody came.' },
  ];

  it('without Audible: only spoken headings start chapters; scene breaks are skipped', () => {
    const plan = chaptersFromHeadings(candidates, 3600);
    expect(plan.chapters.map((c) => [c.title, c.start])).toEqual([
      ['Opening Credits', 0], ['Chapter 1', 40], ['Chapter 2', 1500], ['Chapter 3', 2600],
    ]);
    expect(plan.confidence).toBe(1);
  });

  it('numbered run: drops an out-of-sequence number, fills a lost one, merges repeated credits', () => {
    const plan = chaptersFromHeadings([
      { start: 0, gap: 0, text: 'This is Audible. Audible Studios presents X, written by Y, narrated by Z.' },
      { start: 4, gap: 0, text: 'Audible Studios presents X, written by Y, narrated by Z.' },
      { start: 20, gap: 3, text: 'Chapter 1. Go.' },
      { start: 900, gap: 3, text: 'Chapter 2. On.' },
      { start: 1300, gap: 2.5, text: 'Ninety-six. That was the reading on the dial.' },
      { start: 1800, gap: 3, text: 'Chapter 3. Then.' },
      { start: 2700, gap: 3, text: 'Chapter. The last one.' },
    ], 3600);
    expect(plan.chapters.map((c) => c.title)).toEqual(['Opening Credits', 'Chapter 1', 'Chapter 2', 'Chapter 3', 'Chapter 4']);
    expect(plan.notes.join(' ')).toMatch(/1 heading\(s\) out of sequence ignored.*1 chapter number\(s\) filled in/);
    expect(plan.confidence).toBeCloseTo(0.875);
  });

  it('with Audible titles: matches in order and reports how many were found', () => {
    const plan = chaptersFromHeadings(candidates, 3600, ['Opening Credits', 'Chapter 1', 'Chapter 2', 'Chapter 3', 'Chapter 4']);
    expect(plan.chapters.map((c) => c.title)).toEqual(['Opening Credits', 'Chapter 1', 'Chapter 2', 'Chapter 3']);
    expect(plan.confidence).toBeCloseTo(0.8);
  });
});
