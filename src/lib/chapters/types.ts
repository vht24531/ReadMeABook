/**
 * Component: Chapter generation types (fork)
 * Documentation: documentation/features/chapter-generation.md
 */

/** One chapter, times in seconds from the start of the book. */
export interface Chapter {
  title: string;
  start: number;
  end: number;
}

/** A silence found by ffmpeg silencedetect, seconds on the book timeline. */
export interface Silence {
  start: number;
  end: number;
  duration: number;
}

/** Audible's chapter list for an ASIN (Audnexus). */
export interface AudibleChapters {
  chapters: Array<{ title: string; start: number; length: number }>;
  runtime: number;
  brandIntro: number;
  accurate: boolean;
}

/** Where the final list came from. */
export type ChapterSource =
  | 'existing' // the file already has named chapters
  | 'audible-exact' // Audible's list, runtime matches the file
  | 'audible-fit' // Audible's list fitted onto the silences
  | 'audible-titles' // the file's own timestamps with Audible's titles
  | 'transcribed'; // silences + speech-to-text headings

export interface ChapterPlan {
  chapters: Chapter[];
  source: ChapterSource;
  /** 0-1: how well the evidence supports the list */
  confidence: number;
  /** Short human notes (shown on the request) */
  notes: string[];
}

export type ChapterJobState = 'queued' | 'running' | 'done' | 'review' | 'skipped' | 'failed';

/** Stored on the request (requests.chapter_job) and shown on its card. */
export interface ChapterJobStatus {
  state: ChapterJobState;
  step?: string;
  progress?: number;
  source?: ChapterSource;
  count?: number;
  confidence?: number;
  /** Where the list went: written into the file, pushed to Audiobookshelf, or both */
  applied?: Array<'file' | 'abs'>;
  message?: string;
  updatedAt: string;
}
