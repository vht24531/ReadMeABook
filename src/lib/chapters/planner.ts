/**
 * Component: Chapter planner (fork)
 * Documentation: documentation/features/chapter-generation.md
 *
 * Picks the chapter list for a book, cheapest evidence first:
 *   1. the file already has named chapters                       → keep (nothing to do)
 *   2. Audible's list, runtime within 1.5 s of the file          → use as is
 *   3. generic chapters ("Chapter 1..N") with Audible's count    → file's times, Audible's titles
 *   4. Audible's list fitted onto the silences (runtime ±3%)      → scored by breaks on silence
 *   5. speech-to-text after the long silences (whisper.cpp)       → headings / Audible titles in order
 * The confidence decides whether the list is applied or kept for review. No language model.
 */

import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { EXACT_RUNTIME_S, MAX_FIT_DIFFERENCE, audibleToChapters, buildChapters, fitAudibleChapters } from './align';
import { chaptersFromHeadings, type Candidate } from './headings';
import type { BookFile } from './audio';
import type { AudibleChapters, Chapter, ChapterPlan, Silence } from './types';

/** Silences at least this long are transcribed as possible chapter breaks */
export const CANDIDATE_MIN_GAP_S = 2.0;
/** At most this many clips per book (~1 s each on one core) */
export const MAX_CLIPS = 160;
/** Seconds of speech transcribed after each break */
export const CLIP_SECONDS = 14;

export interface PlannerDeps {
  listBookFiles(folder: string): Promise<BookFile[]>;
  existingChapters(file: string): Promise<{ chapters: Chapter[]; generic: boolean }>;
  fetchAudibleChapters(asin: string): Promise<AudibleChapters | null>;
  detectSilences(file: string, duration: number, onProgress?: (f: number) => void): Promise<Silence[]>;
  /** null when speech-to-text is off or unavailable */
  transcriber: null | {
    prepare(): Promise<void>;
    clip(file: string, start: number, length: number, out: string): Promise<void>;
    transcribe(wav: string): Promise<string>;
  };
}

export interface PlanInput {
  folder: string;
  asin?: string | null;
  /** Re-plan even when the file already has named chapters */
  force?: boolean;
}

export interface PlanProgress { step: string; progress: number }

export interface PlanResult {
  plan: ChapterPlan | null;
  files: BookFile[];
  duration: number;
  /** Set when there is nothing to do */
  skipped?: string;
}

/** Book-timeline silences of all files, plus each file boundary as a break (its silence spans the join) */
async function bookSilences(deps: PlannerDeps, files: BookFile[], onProgress: (p: PlanProgress) => void, from: number, to: number): Promise<Silence[]> {
  const total = files.reduce((s, f) => s + f.duration, 0);
  const out: Silence[] = [];
  let done = 0;
  for (const file of files) {
    const local = await deps.detectSilences(file.path, file.duration, (f) => {
      onProgress({ step: 'Finding silences', progress: from + (to - from) * ((done + f * file.duration) / total) });
    });
    for (const s of local) out.push({ start: s.start + file.offset, end: s.end + file.offset, duration: s.duration });
    if (file.offset > 0 && !out.some((s) => Math.abs(s.end - file.offset) < 1)) {
      out.push({ start: file.offset, end: file.offset, duration: 0 });
    }
    done += file.duration;
  }
  return out.sort((a, b) => a.end - b.end);
}

function fileAt(files: BookFile[], t: number): BookFile {
  return files.findLast((f) => f.offset <= t + 1e-6) ?? files[0];
}

/** Transcribe the first seconds after the strongest breaks */
async function transcribeBreaks(deps: PlannerDeps, files: BookFile[], silences: Silence[], onProgress: (p: PlanProgress) => void, from: number, to: number): Promise<Candidate[]> {
  const t = deps.transcriber!;
  await t.prepare();
  const boundaries = new Set(files.slice(1).map((f) => Math.round(f.offset * 10)));
  const strong = silences.filter((s) => s.duration >= CANDIDATE_MIN_GAP_S || boundaries.has(Math.round(s.end * 10)));
  const chosen = [...strong]
    .sort((a, b) => (boundaries.has(Math.round(b.end * 10)) ? 99 : b.duration) - (boundaries.has(Math.round(a.end * 10)) ? 99 : a.duration))
    .slice(0, MAX_CLIPS)
    .sort((a, b) => a.end - b.end);
  const points = [{ start: 0, end: 0, duration: 0 }, ...chosen.filter((s) => s.end > 1)];
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rmab-chapters-'));
  const out: Candidate[] = [];
  try {
    for (const [i, s] of points.entries()) {
      onProgress({ step: `Transcribing breaks ${i + 1}/${points.length}`, progress: from + (to - from) * (i / points.length) });
      const file = fileAt(files, s.end);
      const wav = path.join(dir, `${i}.wav`);
      const local = Math.max(0, s.end - file.offset - 0.3);
      await t.clip(file.path, local, CLIP_SECONDS, wav);
      const text = await t.transcribe(wav).catch(() => '');
      await fs.rm(wav, { force: true });
      // Chapter starts just before the speech; never inside the previous chapter's last word
      const start = s.end <= 1 ? 0 : Math.max(s.start, s.end - Math.min(0.5, s.duration / 2));
      out.push({ start, gap: s.duration, text });
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
  return out;
}

export async function planChapters(input: PlanInput, deps: PlannerDeps, onProgress: (p: PlanProgress) => void = () => {}): Promise<PlanResult> {
  onProgress({ step: 'Reading files', progress: 2 });
  const files = await deps.listBookFiles(input.folder);
  if (!files.length) throw new Error('no audio files found');
  const duration = files.reduce((s, f) => s + f.duration, 0);

  // 1. Named chapters already in a single file
  let generic: Chapter[] = [];
  if (files.length === 1) {
    const existing = await deps.existingChapters(files[0].path);
    if (existing.chapters.length && !existing.generic && !input.force) {
      return { plan: { chapters: existing.chapters, source: 'existing', confidence: 1, notes: ['the file already has named chapters'] }, files, duration, skipped: 'the file already has named chapters' };
    }
    if (existing.generic) generic = existing.chapters;
  }

  onProgress({ step: 'Looking up Audible chapters', progress: 5 });
  const audible = input.asin ? await deps.fetchAudibleChapters(input.asin).catch(() => null) : null;
  const notes: string[] = [];
  let best: ChapterPlan | null = null;

  if (audible) {
    const diff = duration - audible.runtime;
    notes.push(`Audible runtime ${Math.round(audible.runtime)} s, file ${Math.round(duration)} s`);
    // 2. Same edition
    if (Math.abs(diff) <= EXACT_RUNTIME_S && audible.accurate) {
      const list = audibleToChapters(audible, false);
      const chapters = buildChapters(list.map((c) => c.title), list.map((c) => c.start), duration);
      return { plan: { chapters, source: 'audible-exact', confidence: 1, notes: [...notes, 'runtime matches Audible'] }, files, duration };
    }
    // 3. Generic chapters with Audible's count: keep the file's times
    if (generic.length && generic.length === audible.chapters.length) {
      const chapters = buildChapters(audible.chapters.map((c) => c.title), generic.map((c) => c.start), duration);
      return { plan: { chapters, source: 'audible-titles', confidence: 0.95, notes: [...notes, `the file's ${generic.length} chapter times, Audible's titles`] }, files, duration };
    }
  }

  const fitPossible = !!audible && Math.abs(duration - audible.runtime) / audible.runtime <= MAX_FIT_DIFFERENCE;
  if (!fitPossible && !deps.transcriber) {
    return { plan: null, files, duration, skipped: audible ? 'Audible\'s edition differs in length and speech-to-text is off' : 'no Audible chapter list and speech-to-text is off' };
  }

  // 4. Fit Audible's list onto the silences
  const silences = await bookSilences(deps, files, onProgress, 8, deps.transcriber ? 55 : 95);
  if (fitPossible) {
    const fit = fitAudibleChapters(audible!, silences, duration);
    if (fit) {
      fit.notes.unshift(...notes);
      best = fit;
      if (fit.confidence >= 0.9 || !deps.transcriber) return { plan: fit, files, duration };
    }
  }

  // 5. Speech-to-text after the long silences
  if (deps.transcriber) {
    const candidates = await transcribeBreaks(deps, files, silences, onProgress, 55, 98);
    const expected = audible ? audibleToChapters(audible, true).map((c) => c.title) : undefined;
    // Audible's titles help only when they are this edition's; spoken headings alone are the fallback
    const withTitles = expected ? chaptersFromHeadings(candidates, duration, expected) : null;
    const spoken = chaptersFromHeadings(candidates, duration);
    const heard = withTitles && withTitles.confidence >= spoken.confidence ? withTitles : spoken;
    if (withTitles && heard === spoken) heard.notes.push("Audible's titles did not match this recording; spoken headings used");
    heard.notes.unshift(...notes);
    if (!best || heard.confidence > best.confidence) best = heard;
  }
  return { plan: best, files, duration };
}
