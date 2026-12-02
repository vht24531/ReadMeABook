/**
 * Component: Audible chapter list (Audnexus) (fork)
 * Documentation: documentation/features/chapter-generation.md
 *
 * GET https://api.audnex.us/books/{asin}/chapters?region=xx — the chapter list Audiobookshelf's
 * own "Lookup" uses. Times come in ms; returned in seconds.
 */

import { RMAB_USER_AGENT } from '@/lib/utils/user-agent';
import type { AudibleChapters } from './types';

interface AudnexusChapters {
  brandIntroDurationMs?: number;
  isAccurate?: boolean;
  runtimeLengthMs?: number;
  chapters?: Array<{ title?: string; startOffsetMs?: number; lengthMs?: number }>;
}

/** Audible's chapters for an ASIN, or null when Audnexus has none (404, empty, malformed). */
export async function fetchAudibleChapters(asin: string, region = 'us', fetchImpl: typeof fetch = fetch): Promise<AudibleChapters | null> {
  if (!/^[A-Z0-9]{10}$/i.test(asin)) return null;
  const url = `https://api.audnex.us/books/${encodeURIComponent(asin)}/chapters?region=${encodeURIComponent(region)}`;
  const res = await fetchImpl(url, { headers: { 'User-Agent': RMAB_USER_AGENT }, signal: AbortSignal.timeout(20_000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Audnexus chapters: HTTP ${res.status}`);
  const data = (await res.json()) as AudnexusChapters;
  const chapters = (data.chapters ?? [])
    .filter((c) => typeof c.startOffsetMs === 'number' && typeof c.lengthMs === 'number')
    .map((c) => ({ title: String(c.title ?? '').trim() || 'Chapter', start: c.startOffsetMs! / 1000, length: c.lengthMs! / 1000 }));
  if (chapters.length < 2 || !data.runtimeLengthMs) return null;
  return {
    chapters,
    runtime: data.runtimeLengthMs / 1000,
    brandIntro: (data.brandIntroDurationMs ?? 0) / 1000,
    accurate: data.isAccurate !== false,
  };
}
