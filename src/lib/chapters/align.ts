/**
 * Component: Chapter alignment (fork, pure)
 * Documentation: documentation/features/chapter-generation.md
 *
 * Fits Audible's chapter list onto the silences of a file whose length differs a little
 * (another rip, brand intro cut, slight speed change): file time = a * audible time + b.
 * The fit picks (a, b) from pairs of an early and a late boundary that put the most chapter
 * boundaries on a real silence, refines it by least squares, then snaps each boundary to its
 * silence. No AI: the score is how many boundaries land on silence.
 */

import type { AudibleChapters, Chapter, ChapterPlan, Silence } from './types';

/** A boundary counts as matched when a silence ends within this many seconds of the prediction */
export const MATCH_TOLERANCE_S = 2.5;
/** Speed difference allowed between the file and Audible's edition */
const MAX_DRIFT = 0.03;
/** Offset allowed between the file and Audible's timeline (brand intro, trimmed credits) */
const MAX_OFFSET_S = 90;
/** Chapters shorter than this cannot have their own silence (e.g. "Chapter 1" + "Log Entry: Sol 6") */
const MIN_CHAPTER_S = 4;
/** Start a chapter this far before the speech so the first word is never clipped */
const LEAD_IN_S = 0.5;
/** |file - Audible runtime| up to this is the same edition: Audible's times are used as they are */
export const EXACT_RUNTIME_S = 1.5;
/** Larger runtime differences are another edition; fitting is not tried */
export const MAX_FIT_DIFFERENCE = 0.03;

/** Audible chapters as a plain list, short ones merged into the next ("Chapter 1 – Log Entry: Sol 6"). */
export function audibleToChapters(audible: AudibleChapters, mergeShort: boolean): Chapter[] {
  const out: Chapter[] = [];
  let pendingTitle: string | null = null;
  let pendingStart = 0;
  audible.chapters.forEach((c, i) => {
    const isLast = i === audible.chapters.length - 1;
    const title = pendingTitle ? `${pendingTitle} – ${c.title}` : c.title;
    const start = pendingTitle ? pendingStart : c.start;
    if (mergeShort && c.length < MIN_CHAPTER_S && !isLast) {
      pendingTitle = title;
      pendingStart = start;
      return;
    }
    pendingTitle = null;
    out.push({ title, start, end: c.start + c.length });
  });
  return out;
}

function nearestEnd(ends: number[], t: number): number {
  // ends is sorted: binary search for the closest value
  let lo = 0;
  let hi = ends.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ends[mid] < t) lo = mid + 1;
    else hi = mid;
  }
  let best = lo;
  if (lo > 0 && Math.abs(ends[lo - 1] - t) < Math.abs(ends[lo] - t)) best = lo - 1;
  return best;
}

function score(boundaries: number[], ends: number[], a: number, b: number): number {
  let hits = 0;
  for (const t of boundaries) {
    const p = a * t + b;
    const j = nearestEnd(ends, p);
    if (ends.length && Math.abs(ends[j] - p) <= MATCH_TOLERANCE_S) hits++;
  }
  return hits;
}

/** Fit Audible's list onto the silences. null when Audible's list is unusable. */
export function fitAudibleChapters(audible: AudibleChapters, silences: Silence[], fileDuration: number): ChapterPlan | null {
  const base = audibleToChapters(audible, true);
  if (base.length < 2) return null;
  const boundaries = base.slice(1).map((c) => c.start);
  const sorted = [...silences].sort((x, y) => x.end - y.end);
  const ends = sorted.map((s) => s.end);

  // Candidate (a, b) from an early and a late boundary, each against the silences near it
  const firstIdx = [0, 1, 2].filter((i) => i < boundaries.length);
  const lastIdx = [...new Set([boundaries.length - 1, boundaries.length - 2, boundaries.length - 3])].filter((i) => i >= 0);
  const near = (t: number) => ends.filter((e) => Math.abs(e - t) <= MAX_OFFSET_S + MAX_DRIFT * t);
  let best = { a: 1, b: 0, hits: score(boundaries, ends, 1, 0) };
  for (const i of firstIdx) {
    for (const j of lastIdx) {
      if (j <= i) continue;
      for (const e1 of near(boundaries[i])) {
        for (const e2 of near(boundaries[j])) {
          const a = (e2 - e1) / (boundaries[j] - boundaries[i]);
          if (!Number.isFinite(a) || Math.abs(a - 1) > MAX_DRIFT) continue;
          const b = e1 - a * boundaries[i];
          if (Math.abs(b) > MAX_OFFSET_S) continue;
          const hits = score(boundaries, ends, a, b);
          if (hits > best.hits) best = { a, b, hits };
        }
      }
    }
  }

  // Least-squares refinement on the matched pairs
  const pairs: Array<[number, number]> = [];
  for (const t of boundaries) {
    const p = best.a * t + best.b;
    const j = nearestEnd(ends, p);
    if (ends.length && Math.abs(ends[j] - p) <= MATCH_TOLERANCE_S) pairs.push([t, ends[j]]);
  }
  let { a, b } = best;
  if (pairs.length >= 2) {
    const n = pairs.length;
    const mx = pairs.reduce((s, p) => s + p[0], 0) / n;
    const my = pairs.reduce((s, p) => s + p[1], 0) / n;
    const sxx = pairs.reduce((s, p) => s + (p[0] - mx) ** 2, 0);
    if (sxx > 0) {
      const fitA = pairs.reduce((s, p) => s + (p[0] - mx) * (p[1] - my), 0) / sxx;
      if (Math.abs(fitA - 1) <= MAX_DRIFT) {
        a = fitA;
        b = my - a * mx;
      }
    }
  }

  // Snap each boundary to its silence; unmatched ones keep the predicted time
  let matched = 0;
  const starts = [0];
  for (const t of boundaries) {
    const p = a * t + b;
    const j = nearestEnd(ends, p);
    let start = p;
    if (ends.length && Math.abs(ends[j] - p) <= MATCH_TOLERANCE_S) {
      const s = sorted[j];
      start = Math.max(s.start, s.end - Math.min(LEAD_IN_S, s.duration / 2));
      matched++;
    }
    starts.push(Math.min(Math.max(start, 0), fileDuration));
  }
  const chapters = buildChapters(base.map((c) => c.title), starts, fileDuration);
  const confidence = boundaries.length ? matched / boundaries.length : 0;
  const notes = [`${matched}/${boundaries.length} chapter breaks matched a silence`];
  if (Math.abs(b) >= 1) notes.push(`offset ${b.toFixed(1)} s from Audible's timeline`);
  if (Math.abs(a - 1) >= 0.0005) notes.push(`speed ${(a * 100).toFixed(2)}% of Audible's`);
  return { chapters, source: 'audible-fit', confidence, notes };
}

/** Titles + starts → chapters; drops starts that are not increasing (merging their titles), last ends at the file's end. */
export function buildChapters(titles: string[], starts: number[], fileDuration: number): Chapter[] {
  const out: Chapter[] = [];
  starts.forEach((start, i) => {
    const prev = out.at(-1);
    if (prev && start - prev.start < 1) {
      prev.title = `${prev.title} – ${titles[i]}`;
      return;
    }
    out.push({ title: titles[i], start: round(start), end: 0 });
  });
  out.forEach((c, i) => { c.end = round(i + 1 < out.length ? out[i + 1].start : fileDuration); });
  return out;
}

function round(t: number): number {
  return Math.round(t * 1000) / 1000;
}
