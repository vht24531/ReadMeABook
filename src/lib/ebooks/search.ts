/**
 * Component: Ebook downloads, search across sources (fork)
 * Documentation: documentation/features/ebook-downloads.md
 *
 * Every enabled source is searched at the same time. Copies of the same file (same MD5) found on
 * several sources become one result with several sources: downloading tries Library Genesis
 * first (no daily limit), then Z-Library. Results are ranked by how well title/author match the
 * query, then the preferred format and language, then a plausible size.
 */

import type { EbookCandidate, EbookSearchQuery, EbookSource, EbookSourceId, EbookSourceRef } from './types';
import { EbookSourceError } from './types';

export interface EbookResultSource {
  source: EbookSourceId;
  ref: EbookSourceRef;
}

export interface EbookResult extends Omit<EbookCandidate, 'source' | 'ref'> {
  /** Stable id for the UI (md5 or source + ref) */
  key: string;
  /** Where the file can be fetched, in the order a download tries them */
  sources: EbookResultSource[];
  score: number;
}

export interface SourceStatus {
  ok: boolean;
  count: number;
  error?: string;
  /** auth / quota / network / config / … for the UI */
  kind?: string;
}

export interface EbookSearchOutcome {
  results: EbookResult[];
  sources: Partial<Record<EbookSourceId, SourceStatus>>;
}

/** Download order when the same file is on several sources: no-limit sources first */
const DOWNLOAD_ORDER: EbookSourceId[] = ['libgen', 'zlibrary'];

const MIN_BYTES = 10 * 1024;
const MAX_BYTES = 200 * 1024 * 1024;

export function normalizeText(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function words(s: string): string[] {
  return normalizeText(s).split(' ').filter((w) => w.length > 1);
}

function refKey(c: EbookCandidate): string {
  if (c.md5) return `md5:${c.md5}`;
  return 'id' in c.ref ? `${c.source}:${c.ref.id}` : `${c.source}:${c.ref.md5}`;
}

/** 0..100: share of query words found in title + author, with a bonus for a title match */
export function matchScore(query: string, c: Pick<EbookCandidate, 'title' | 'author'>): number {
  const q = words(query);
  if (!q.length) return 0;
  const hay = new Set(words(`${c.title} ${c.author}`));
  const found = q.filter((w) => hay.has(w)).length;
  let score = (found / q.length) * 80;
  const t = normalizeText(c.title);
  const nq = normalizeText(query);
  if (t && (nq.startsWith(t) || nq.includes(t))) score += 20;
  return Math.min(100, Math.round(score));
}

export function rankResults(
  query: string,
  results: EbookResult[],
  prefs: { format?: string; language?: string }
): EbookResult[] {
  const fmt = prefs.format && prefs.format !== 'any' ? prefs.format.toLowerCase() : '';
  const lang = (prefs.language ?? '').toLowerCase();
  for (const r of results) {
    let s = matchScore(query, r);
    if (fmt && r.format === fmt) s += 15;
    if (lang && r.language === lang) s += 10;
    else if (lang && r.language && r.language !== lang) s -= 25;
    if (r.sizeBytes !== undefined && (r.sizeBytes < MIN_BYTES || r.sizeBytes > MAX_BYTES)) s -= 40;
    if (r.sources.length > 1) s += 3;
    r.score = s;
  }
  return results.sort((a, b) => b.score - a.score || (a.sizeBytes ?? 0) - (b.sizeBytes ?? 0));
}

/** Merges candidates from all sources into results (exported for tests) */
export function mergeCandidates(all: EbookCandidate[]): EbookResult[] {
  const byKey = new Map<string, EbookResult>();
  for (const c of all) {
    if (!c.format) continue;
    const key = refKey(c);
    const existing = byKey.get(key);
    if (existing) {
      if (!existing.sources.some((s) => s.source === c.source)) existing.sources.push({ source: c.source, ref: c.ref });
      // Keep the richer metadata: Z-Library lists covers and cleaner titles
      if (!existing.coverUrl && c.coverUrl) existing.coverUrl = c.coverUrl;
      if (c.source === 'zlibrary') {
        existing.title = c.title || existing.title;
        existing.author = c.author || existing.author;
      }
      existing.identifiers = [...new Set([...existing.identifiers, ...c.identifiers])];
      continue;
    }
    const { source, ref, ...meta } = c;
    byKey.set(key, { ...meta, key, sources: [{ source, ref }], score: 0 });
  }
  for (const r of byKey.values()) {
    r.sources.sort((a, b) => DOWNLOAD_ORDER.indexOf(a.source) - DOWNLOAD_ORDER.indexOf(b.source));
  }
  return [...byKey.values()];
}

export async function searchEbooks(
  sources: EbookSource[],
  q: EbookSearchQuery & { preferredFormat?: string },
  signal?: AbortSignal
): Promise<EbookSearchOutcome> {
  const status: EbookSearchOutcome['sources'] = {};
  const settled = await Promise.allSettled(sources.map((s) => s.search(q, signal)));
  const all: EbookCandidate[] = [];
  settled.forEach((r, i) => {
    const id = sources[i].id;
    if (r.status === 'fulfilled') {
      status[id] = { ok: true, count: r.value.length };
      all.push(...r.value);
    } else {
      const e = r.reason;
      status[id] = {
        ok: false,
        count: 0,
        error: e instanceof Error ? e.message : String(e),
        kind: e instanceof EbookSourceError ? e.kind : 'other',
      };
    }
  });
  const merged = mergeCandidates(all);
  return {
    results: rankResults(q.query, merged, { format: q.preferredFormat, language: q.language }).slice(0, q.limit ?? 60),
    sources: status,
  };
}
