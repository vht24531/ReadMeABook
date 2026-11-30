/**
 * Component: Premiumize Cache-Aware Ranking
 * Documentation: documentation/integrations/premiumize.md
 *
 * After normal ranking, when Premiumize is the active torrent client: resolve the info hash
 * of the top N torrent results (indexer hash, magnet, or by following the download link),
 * ask Premiumize which are cached in one batched call, add a cache bonus to cached results,
 * and re-sort. Cached-only mode drops uncached torrent results from automatic grabs.
 *
 * A lookup failure never fails the search: the result is just left "unknown".
 */

import { RMABLogger } from '@/lib/utils/logger';
import type { SourceAuth } from '../download-source';
import type { PremiumizeApi } from './api';
import { resolveTorrentSource } from './source';
import { magnetHashes, validTorrentId, normalizeTorrentId } from '../torrent-ids';
import { isMagnetUri } from '@/lib/utils/prowlarr-url';
import type { PremiumizeSettings } from './settings';

const logger = RMABLogger.create('PremiumizeCache');

/** Per-lookup deadline: a link that hangs must not hold up the search */
const LOOKUP_TIMEOUT_MS = 15_000;
const LOOKUP_CONCURRENCY = 2;
const HASH_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const HASH_CACHE_MAX = 2000;

export type CacheState = 'cached' | 'uncached' | 'unknown';

/** Minimal shape both ranked audiobook and ebook results satisfy */
export interface CacheRankable {
  title: string;
  downloadUrl: string;
  guid: string;
  infoHash?: string;
  protocol?: string;
  score: number;
  bonusPoints: number;
  finalScore: number;
  publishDate: Date;
  bonusModifiers: Array<{ type: string; value: number; points: number; reason: string }>;
  rank?: number;
  premiumizeCache?: CacheState;
}

// download URL/guid -> info hash, so the same release isn't fetched again for a day
const hashCache = new Map<string, { hash: string; at: number }>();

function cachedHash(key: string): string | undefined {
  const hit = hashCache.get(key);
  if (!hit) return undefined;
  if (Date.now() - hit.at > HASH_CACHE_TTL_MS) {
    hashCache.delete(key);
    return undefined;
  }
  return hit.hash;
}

function rememberHash(key: string, hash: string): void {
  if (hashCache.size >= HASH_CACHE_MAX) {
    const oldest = hashCache.keys().next().value;
    if (oldest !== undefined) hashCache.delete(oldest);
  }
  hashCache.set(key, { hash, at: Date.now() });
}

/** Tests only */
export function resetHashCache(): void {
  hashCache.clear();
}

const isTorrent = (r: CacheRankable) => (r.protocol ?? 'torrent').toLowerCase() === 'torrent';

/** The hash without any network call (indexer infohash, magnet download URL or guid), or null */
export function knownInfoHash(r: CacheRankable): string | null {
  if (r.infoHash) {
    const hex = validTorrentId(normalizeTorrentId(r.infoHash));
    if (hex) return hex;
  }
  for (const candidate of [r.downloadUrl, r.guid]) {
    if (candidate && isMagnetUri(candidate)) {
      const v1 = magnetHashes(candidate)?.v1;
      if (v1) return v1;
    }
  }
  return null;
}

async function resolveHash(r: CacheRankable, sourceAuth?: SourceAuth): Promise<string | null> {
  const known = knownInfoHash(r);
  if (known) return known;
  const key = r.guid || r.downloadUrl;
  const remembered = cachedHash(key);
  if (remembered) return remembered;
  try {
    const source = await resolveTorrentSource(r.downloadUrl, { sourceAuth, timeoutMs: LOOKUP_TIMEOUT_MS });
    rememberHash(key, source.infoHash);
    return source.infoHash;
  } catch (error) {
    logger.debug(`Could not resolve the info hash of "${r.title}": ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/** Map with at most `limit` promises in flight */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

export interface CacheRankOptions {
  settings: PremiumizeSettings;
  sourceAuth?: SourceAuth;
  /** Automatic search: honour cachedOnly. Interactive search lists everything, just marked. */
  automatic: boolean;
}

export interface CacheRankSummary {
  checked: number;
  cached: number;
  dropped: number;
}

/**
 * Mark, bonus and re-sort ranked results in place order. Returns the new list (cached-only
 * may drop entries) plus a summary for the job log. Never throws.
 */
export async function applyPremiumizeCache<T extends CacheRankable>(
  ranked: T[],
  api: PremiumizeApi,
  options: CacheRankOptions
): Promise<{ results: T[]; summary: CacheRankSummary }> {
  const { settings, sourceAuth, automatic } = options;
  const summary: CacheRankSummary = { checked: 0, cached: 0, dropped: 0 };
  const torrents = ranked.filter(isTorrent);
  // The lookup limit caps page fetches only: results whose hash is already known (indexer
  // infohash, magnet) or remembered are all checked in the same single API call, so one
  // torrent listed by two indexers (Knaben mirrors The Pirate Bay) never shows two states
  const free = torrents.map((r) => knownInfoHash(r) ?? cachedHash(r.guid || r.downloadUrl));
  const targets = torrents.filter((r, i) => !free[i]).slice(0, settings.lookupLimit);
  for (const r of ranked) if (isTorrent(r)) r.premiumizeCache = 'unknown';
  if (targets.length === 0 && free.every((h) => !h)) return { results: ranked, summary };

  try {
    const fetched = await mapLimit(targets, LOOKUP_CONCURRENCY, (r) => resolveHash(r, sourceAuth));
    const byResult = new Map<T, string>();
    torrents.forEach((r, i) => { if (free[i]) byResult.set(r, free[i]!); });
    targets.forEach((r, i) => { if (fetched[i]) byResult.set(r, fetched[i]!); });
    const withHash = [...byResult].map(([r, hash]) => ({ r, hash }));
    if (withHash.length > 0) {
      const unique = [...new Set(withHash.map((x) => x.hash))];
      const answers = await api.checkCache(unique);
      const cachedByHash = new Map(unique.map((h, i) => [h, !!answers[i]?.cached]));
      const statuses = withHash.map((x) => ({ cached: cachedByHash.get(x.hash) }));
      withHash.forEach(({ r, hash }, i) => {
        summary.checked++;
        r.infoHash ??= hash;
        r.premiumizeCache = statuses[i]?.cached ? 'cached' : 'uncached';
        if (r.premiumizeCache === 'cached') {
          summary.cached++;
          const points = r.score * (settings.cacheBonus / 100);
          if (points !== 0) {
            r.bonusModifiers.push({
              type: 'custom',
              value: settings.cacheBonus / 100,
              points,
              reason: `Cached on Premiumize (+${settings.cacheBonus}%)`,
            });
            r.bonusPoints += points;
            r.finalScore += points;
          }
        }
      });
    }
  } catch (error) {
    logger.warn(`Premiumize cache check failed, ranking without it: ${error instanceof Error ? error.message : String(error)}`);
    return { results: ranked, summary };
  }

  let results = [...ranked].sort((a, b) =>
    b.finalScore !== a.finalScore ? b.finalScore - a.finalScore : b.publishDate.getTime() - a.publishDate.getTime()
  );
  if (automatic && settings.cachedOnly) {
    const before = results.length;
    results = results.filter((r) => !isTorrent(r) || r.premiumizeCache === 'cached');
    summary.dropped = before - results.length;
  }
  results.forEach((r, i) => { r.rank = i + 1; });
  return { results, summary };
}
