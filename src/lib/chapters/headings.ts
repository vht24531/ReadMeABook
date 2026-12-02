/**
 * Component: Chapter headings from speech (fork, pure)
 * Documentation: documentation/features/chapter-generation.md
 *
 * Turns the first seconds of speech after each long silence into chapter titles. With an
 * expected title list (Audible) the transcript is matched to the next titles in order;
 * without one, only spoken headings ("Chapter twelve", "Prologue", "Part Two") start a
 * chapter. Plain rules and fuzzy matching, no language model.
 */

import { compareTwoStrings } from 'string-similarity';
import { buildChapters } from './align';
import type { Chapter, ChapterPlan } from './types';

export interface Candidate {
  /** Where the chapter would start (seconds) */
  start: number;
  /** Length of the silence before it (seconds); 0 at the very start or at a file boundary */
  gap: number;
  /** Speech-to-text of the first ~14 s after the break */
  text: string;
}

const UNITS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const ORDINALS: Record<string, number> = {
  first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10,
};

/** "twenty three" / "twenty-three" / "one hundred and two" / "23" → number; null when the words are not a number */
export function wordsToNumber(words: string[]): { value: number; used: number } | null {
  if (!words.length) return null;
  if (/^\d+$/.test(words[0])) return { value: Number(words[0]), used: 1 };
  let value = 0;
  let current = 0;
  let used = 0;
  for (const raw of words) {
    const parts = raw.split('-');
    let ok = true;
    for (const w of parts) {
      const u = UNITS.indexOf(w);
      const t = TENS.indexOf(w);
      if (u >= 0) current += u;
      else if (t >= 2) current += t * 10;
      else if (w === 'hundred' && used > 0) current *= 100;
      else if (w === 'and' && used > 0 && current >= 100) continue;
      else { ok = false; break; }
    }
    if (!ok) break;
    used++;
  }
  value += current;
  return used ? { value, used } : null;
}

/** Lowercase words without punctuation */
function words(text: string): string[] {
  return text.toLowerCase().replace(/[^a-z0-9\s'-]/g, ' ').split(/\s+/).filter(Boolean);
}

/** A spoken "Chapter." whose number was lost */
export const UNNUMBERED_CHAPTER = 'Chapter ?';

const SECTION_WORDS: Record<string, string> = {
  prologue: 'Prologue', epilogue: 'Epilogue', introduction: 'Introduction', preface: 'Preface', foreword: 'Foreword',
  afterword: 'Afterword', acknowledgments: 'Acknowledgments', acknowledgements: 'Acknowledgments', interlude: 'Interlude',
  dedication: 'Dedication', appendix: 'Appendix', postscript: 'Postscript', coda: 'Coda',
};

/** A spoken heading at the start of `text` ("Chapter 12.", "Part two", "Prologue"), or null. */
export function spokenHeading(text: string): string | null {
  const w = words(text).slice(0, 8);
  if (!w.length) return null;
  const lower = text.toLowerCase();
  if (/\bthis is audible\b|\bpresents\b.*\b(written|narrated|read|performed) by\b/.test(lower.slice(0, 200))) return 'Opening Credits';
  if (/^(that was|you have been listening|this has been)\b/.test(lower.trim()) || /\bthe end\b.*\b(audible|narrated|production)\b/.test(lower)) return 'End Credits';
  for (const lead of ['chapter', 'part', 'book', 'section']) {
    if (w[0] === lead) {
      const n = wordsToNumber(w.slice(1));
      if (n) return `${lead[0].toUpperCase()}${lead.slice(1)} ${n.value}`;
      if (w[1] && ORDINALS[w[1]]) return `${lead[0].toUpperCase()}${lead.slice(1)} ${ORDINALS[w[1]]}`;
      // "Chapter." with the number lost by speech-to-text: filled in from the sequence later
      if (lead === 'chapter' && /^\W*chapter\s*[.!:,]/i.test(text)) return UNNUMBERED_CHAPTER;
    }
  }
  if (w[0] in ORDINALS && w[1] === 'chapter') return `Chapter ${ORDINALS[w[0]]}`;
  if (SECTION_WORDS[w[0]]) return SECTION_WORDS[w[0]];
  // A number said on its own ("Twelve." then the text): numbered chapters without the word.
  // Spelled-out words only: digits are read numbers ("96.415 degrees"), not headings.
  const head = text.trim().split(/[.!:,]/)[0];
  const bare = wordsToNumber(w);
  if (bare && !/\d/.test(head) && /^[\s"']*[A-Za-z-]+(\s+[A-Za-z-]+){0,2}[.!:]\s+[A-Z"']/.test(text.trim()) && bare.used === words(head).length) {
    return `Chapter ${bare.value}`;
  }
  return null;
}

/** Normalize a title or transcript for fuzzy comparison: lowercase, digits for number words */
function normalize(text: string): string {
  const w = words(text);
  const out: string[] = [];
  for (let i = 0; i < w.length;) {
    const n = wordsToNumber(w.slice(i));
    if (n && !/^\d+$/.test(w[i])) { out.push(String(n.value)); i += n.used; } else { out.push(w[i]); i++; }
  }
  return out.join(' ');
}

/** How well the start of `text` matches `title` (0-1) */
export function titleSimilarity(title: string, text: string): number {
  const t = normalize(title);
  const tw = t.split(' ').length;
  const head = normalize(text).split(' ').slice(0, Math.max(tw + 2, 4)).join(' ');
  if (!t || !head) return 0;
  // Numbers decide: "Log Entry: Sol 10" never matches "log entry sol 7"
  const tNums: string[] = t.match(/\d+/g) ?? [];
  if (tNums.length) {
    const hNums: string[] = head.match(/\d+/g) ?? [];
    if (!tNums.every((n) => hNums.includes(n))) return 0;
  }
  if (head.startsWith(t)) return 1;
  // Compare against the first tw..tw+2 words, keep the best
  let best = 0;
  const hw = head.split(' ');
  for (let k = Math.max(1, tw - 1); k <= Math.min(hw.length, tw + 2); k++) {
    best = Math.max(best, compareTwoStrings(t, hw.slice(0, k).join(' ')));
  }
  return best;
}

const CHAPTER_N = /^Chapter (\d+)$/;

/**
 * Numbered chapters must increase: keep the longest increasing run of "Chapter N", drop the rest
 * (a number read out in the text), fill "Chapter ?" between two known numbers, and merge a title
 * repeated back to back (credits read at 0 s and again after the brand intro).
 */
function cleanSequence(titles: string[], starts: number[]) {
  const nums = titles.map((t) => { const m = CHAPTER_N.exec(t); return m ? Number(m[1]) : null; });
  // Longest strictly increasing subsequence of the numbered ones (O(n^2) is fine: < 200 items)
  const idx = nums.map((n, i) => (n === null ? -1 : i)).filter((i) => i >= 0);
  const len = idx.map(() => 1);
  const prev = idx.map(() => -1);
  idx.forEach((i, a) => {
    for (let b = 0; b < a; b++) {
      if (nums[idx[b]]! < nums[i]! && len[b] + 1 > len[a]) { len[a] = len[b] + 1; prev[a] = b; }
    }
  });
  const keep = new Set<number>();
  // Ties: the run ending on the smaller number (a stray "Ninety-six" loses to "Chapter 3")
  const maxLen = len.length ? Math.max(...len) : 0;
  let at = -1;
  len.forEach((l, a) => { if (l === maxLen && (at < 0 || nums[idx[a]]! < nums[idx[at]]!)) at = a; });
  while (at >= 0) { keep.add(idx[at]); at = prev[at]; }
  let dropped = 0;
  let filled = 0;
  const outT: string[] = [];
  const outS: number[] = [];
  let lastNum: number | null = null;
  titles.forEach((t, i) => {
    let title = t;
    if (nums[i] !== null && !keep.has(i)) { dropped++; return; }
    if (nums[i] !== null) lastNum = nums[i];
    if (title === UNNUMBERED_CHAPTER) {
      const nextNum = nums.slice(i + 1).find((n, k) => n !== null && keep.has(i + 1 + k)) ?? null;
      if (lastNum !== null && (nextNum === null || nextNum === lastNum + 2)) {
        lastNum += 1;
        title = `Chapter ${lastNum}`;
        filled++;
      } else {
        title = 'Chapter';
      }
    }
    if (outT.length && outT[outT.length - 1] === title && !CHAPTER_N.test(title)) return; // repeated heading
    outT.push(title);
    outS.push(starts[i]);
  });
  const finalNums = outT.map((t) => CHAPTER_N.exec(t)).filter(Boolean).map((m) => Number(m![1]));
  const first = finalNums.length ? Math.min(...finalNums) : 0;
  const last = finalNums.length ? Math.max(...finalNums) : 0;
  return { titles: outT, starts: outS, dropped, filled, numbered: finalNums.length, expectedNumbered: Math.max(1, last - first + 1), first, last };
}

/** Above this the transcript is taken as that title */
export const TITLE_MATCH = 0.6;

/**
 * Chapters from transcribed candidates. With `expected` titles, each candidate is matched to the next
 * unmatched titles in order (window of 3, so a missed break doesn't derail the rest); without, only
 * spoken headings become chapters.
 */
export function chaptersFromHeadings(candidates: Candidate[], fileDuration: number, expected?: string[]): ChapterPlan {
  const sorted = [...candidates].sort((a, b) => a.start - b.start);
  const titles: string[] = [];
  const starts: number[] = [];
  let recognized = 0;
  let next = 0;
  for (const [i, c] of sorted.entries()) {
    let title: string | null = null;
    if (expected?.length) {
      let bestK = -1;
      let bestScore = 0;
      for (let k = next; k < Math.min(expected.length, next + 3); k++) {
        const s = titleSimilarity(expected[k], c.text);
        if (s > bestScore) { bestScore = s; bestK = k; }
      }
      if (bestK >= 0 && bestScore >= TITLE_MATCH) { title = expected[bestK]; next = bestK + 1; }
    }
    if (!title) title = spokenHeading(c.text);
    if (title) recognized++;
    if (i === 0 || c.start < 1) {
      starts.push(0);
      titles.push(title ?? 'Opening');
      continue;
    }
    if (!title) continue; // a scene break, not a chapter
    starts.push(c.start);
    titles.push(title);
  }
  if (!starts.length || starts[0] !== 0) { starts.unshift(0); titles.unshift('Opening'); }
  const seq = cleanSequence(titles, starts);
  const chapters: Chapter[] = buildChapters(seq.titles, seq.starts, fileDuration);
  const total = sorted.length;
  const notes = [`${recognized}/${total} breaks had a recognizable heading`];
  if (seq.dropped) notes.push(`${seq.dropped} heading(s) out of sequence ignored`);
  if (seq.filled) notes.push(`${seq.filled} chapter number(s) filled in from the sequence`);
  // Confidence: chapters with a real title; for numbered books, how complete the numbering is
  let confidence = chapters.length > 1 ? chapters.filter((c) => c.title !== 'Opening').length / chapters.length : 0;
  if (seq.numbered >= 3) {
    confidence = Math.min(confidence, (seq.numbered - seq.filled * 0.5) / seq.expectedNumbered);
    notes.push(`chapters ${seq.first}–${seq.last}: ${seq.numbered} of ${seq.expectedNumbered} found`);
  }
  if (expected?.length) {
    confidence = Math.min(confidence, next / expected.length);
    notes.push(`${next}/${expected.length} Audible titles found in order`);
  }
  return { chapters, source: 'transcribed', confidence, notes };
}
