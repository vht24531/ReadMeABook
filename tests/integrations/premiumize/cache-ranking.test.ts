/**
 * Component: Premiumize Cache-Aware Ranking Tests
 * Documentation: documentation/integrations/premiumize.md
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const sourceMock = vi.hoisted(() => ({ resolveTorrentSource: vi.fn() }));
vi.mock('@/lib/integrations/premiumize/source', () => sourceMock);

import { applyPremiumizeCache, knownInfoHash, resetHashCache, type CacheRankable } from '@/lib/integrations/premiumize/cache-ranking';
import { DEFAULT_PREMIUMIZE_SETTINGS } from '@/lib/integrations/premiumize/settings';

const H = (n: number) => n.toString(16).padStart(40, '0');

function result(n: number, score: number, over: Partial<CacheRankable> = {}): CacheRankable {
  return {
    title: `Release ${n}`,
    downloadUrl: `http://prowlarr/${n}/download`,
    guid: `https://abb/${n}`,
    score,
    bonusPoints: 0,
    finalScore: score,
    publishDate: new Date(2020, 0, n),
    bonusModifiers: [],
    protocol: 'torrent',
    ...over,
  };
}

const api = { checkCache: vi.fn() };

beforeEach(() => {
  resetHashCache();
  sourceMock.resolveTorrentSource.mockImplementation(async (url: string) => ({
    kind: 'magnet', infoHash: H(Number(url.split('/')[3])), magnetUrl: 'magnet:',
  }));
});

describe('knownInfoHash', () => {
  it('uses the indexer hash, a magnet download URL, or a magnet guid', () => {
    expect(knownInfoHash(result(1, 50, { infoHash: H(7).toUpperCase() }))).toBe(H(7));
    expect(knownInfoHash(result(1, 50, { downloadUrl: `magnet:?xt=urn:btih:${H(8)}` }))).toBe(H(8));
    expect(knownInfoHash(result(1, 50, { guid: `magnet:?xt=urn:btih:${H(9)}` }))).toBe(H(9));
    expect(knownInfoHash(result(1, 50))).toBeNull();
  });
});

describe('applyPremiumizeCache', () => {
  it('boosts cached releases, marks the rest and re-sorts', async () => {
    api.checkCache.mockResolvedValue([{ cached: false }, { cached: true }]);
    const ranked = [result(1, 80), result(2, 70)];
    const { results, summary } = await applyPremiumizeCache(ranked, api as never, { settings: DEFAULT_PREMIUMIZE_SETTINGS, automatic: true });
    expect(results.map((r) => r.title)).toEqual(['Release 2', 'Release 1']);
    expect(results[0]).toMatchObject({ premiumizeCache: 'cached', finalScore: 105, bonusPoints: 35, rank: 1 });
    expect(results[0].bonusModifiers[0].reason).toBe('Cached on Premiumize (+50%)');
    expect(results[1]).toMatchObject({ premiumizeCache: 'uncached', finalScore: 80, rank: 2 });
    expect(summary).toEqual({ checked: 2, cached: 1, dropped: 0 });
    expect(results[0].infoHash).toBe(H(2));
  });

  it('checks every result whose hash is already known in one call, each hash once (found in the UI)', async () => {
    // Knaben mirrors The Pirate Bay: the same torrent arrives twice with the indexer's infohash
    api.checkCache.mockResolvedValue([{ cached: true }, { cached: false }]);
    const ranked = [
      result(1, 90, { infoHash: H(1) }),
      result(2, 89, { infoHash: H(1) }),
      ...Array.from({ length: 8 }, (_, i) => result(10 + i, 80 - i, { infoHash: H(2) })),
    ];
    const settings = { ...DEFAULT_PREMIUMIZE_SETTINGS, lookupLimit: 1 };
    await applyPremiumizeCache(ranked, api as never, { settings, automatic: false });
    expect(api.checkCache).toHaveBeenCalledTimes(1);
    expect(api.checkCache).toHaveBeenCalledWith([H(1), H(2)]);
    expect(sourceMock.resolveTorrentSource).not.toHaveBeenCalled();
    expect(ranked.filter((r) => r.premiumizeCache === 'cached')).toHaveLength(2);
    expect(ranked.filter((r) => r.premiumizeCache === 'uncached')).toHaveLength(8);
  });

  it('only fetches release pages for the top N torrents without a known hash; the rest stay unknown', async () => {
    api.checkCache.mockResolvedValue([{ cached: true }, { cached: true }]);
    const ranked = [result(1, 90), result(2, 80), result(3, 70)];
    await applyPremiumizeCache(ranked, api as never, { settings: { ...DEFAULT_PREMIUMIZE_SETTINGS, lookupLimit: 2 }, automatic: false });
    expect(sourceMock.resolveTorrentSource).toHaveBeenCalledTimes(2);
    expect(ranked[2].premiumizeCache).toBe('unknown');
  });

  it('cached-only drops uncached and unknown torrents from automatic search, keeps usenet', async () => {
    api.checkCache.mockResolvedValue([{ cached: false }, { cached: true }]);
    const usenet = result(9, 60, { protocol: 'usenet' });
    const ranked = [result(1, 90), result(2, 80), result(3, 70), usenet];
    const settings = { ...DEFAULT_PREMIUMIZE_SETTINGS, cachedOnly: true, lookupLimit: 2 };
    const { results, summary } = await applyPremiumizeCache(ranked, api as never, { settings, automatic: true });
    expect(results.map((r) => r.title)).toEqual(['Release 2', 'Release 9']);
    expect(summary.dropped).toBe(2);
    expect(usenet.premiumizeCache).toBeUndefined();
  });

  it('cached-only does not filter interactive search', async () => {
    api.checkCache.mockResolvedValue([{ cached: false }]);
    const settings = { ...DEFAULT_PREMIUMIZE_SETTINGS, cachedOnly: true };
    const { results } = await applyPremiumizeCache([result(1, 90)], api as never, { settings, automatic: false });
    expect(results).toHaveLength(1);
  });

  it('skips the network for known hashes and remembers resolved ones', async () => {
    api.checkCache.mockResolvedValue([{ cached: true }, { cached: true }]);
    const withHash = result(1, 90, { infoHash: H(1) });
    await applyPremiumizeCache([withHash, result(2, 80)], api as never, { settings: DEFAULT_PREMIUMIZE_SETTINGS, automatic: true });
    expect(sourceMock.resolveTorrentSource).toHaveBeenCalledTimes(1);
    await applyPremiumizeCache([result(2, 80)], api as never, { settings: DEFAULT_PREMIUMIZE_SETTINGS, automatic: true });
    expect(sourceMock.resolveTorrentSource).toHaveBeenCalledTimes(1);
  });

  it('a release whose hash cannot be resolved stays unknown, others still checked', async () => {
    sourceMock.resolveTorrentSource.mockRejectedValueOnce(new Error('404'));
    api.checkCache.mockResolvedValue([{ cached: true }]);
    const ranked = [result(1, 90), result(2, 80)];
    const { summary } = await applyPremiumizeCache(ranked, api as never, { settings: DEFAULT_PREMIUMIZE_SETTINGS, automatic: true });
    expect(api.checkCache).toHaveBeenCalledWith([H(2)]);
    expect(summary.checked).toBe(1);
    expect(ranked.find((r) => r.title === 'Release 1')?.premiumizeCache).toBe('unknown');
  });

  it('a failed cache call leaves the ranking untouched and never throws', async () => {
    api.checkCache.mockRejectedValue(new Error('premiumize down'));
    const ranked = [result(1, 90), result(2, 80)];
    const { results } = await applyPremiumizeCache(ranked, api as never, { settings: { ...DEFAULT_PREMIUMIZE_SETTINGS, cachedOnly: true }, automatic: true });
    expect(results).toBe(ranked);
    expect(results.map((r) => r.finalScore)).toEqual([90, 80]);
  });

  it('no torrent results means no API call', async () => {
    await applyPremiumizeCache([result(1, 90, { protocol: 'usenet' })], api as never, { settings: DEFAULT_PREMIUMIZE_SETTINGS, automatic: true });
    expect(api.checkCache).not.toHaveBeenCalled();
  });
});
