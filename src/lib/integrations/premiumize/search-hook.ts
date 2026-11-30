/**
 * Component: Premiumize Cache Hook (search pipeline)
 * Documentation: documentation/integrations/premiumize.md
 *
 * One call for the search paths: when the active torrent client is Premiumize, apply the
 * cache-aware ranking; otherwise return the results unchanged. Never throws.
 */

import { getConfigService } from '@/lib/services/config.service';
import { getDownloadClientManager } from '@/lib/services/download-client-manager.service';
import { getProwlarrConnection } from '../prowlarr-connection';
import type { RMABLogger } from '@/lib/utils/logger';
import { PremiumizeApi } from './api';
import { applyPremiumizeCache, type CacheRankable } from './cache-ranking';
import { normalizePremiumizeSettings, type PremiumizeSettings } from './settings';

export interface ActivePremiumize {
  api: PremiumizeApi;
  settings: PremiumizeSettings;
}

/** The enabled torrent client when it is Premiumize, else null */
export async function activePremiumize(): Promise<ActivePremiumize | null> {
  const config = await getDownloadClientManager(getConfigService()).getClientForProtocol('torrent');
  if (!config || config.type !== 'premiumize' || !config.password) return null;
  return {
    api: new PremiumizeApi(config.password, config.url || undefined),
    settings: normalizePremiumizeSettings(config.premiumize),
  };
}

export async function withPremiumizeCache<T extends CacheRankable>(
  ranked: T[],
  options: { automatic: boolean; logger?: RMABLogger }
): Promise<{ results: T[]; cachedOnly: boolean; active: boolean }> {
  try {
    const active = await activePremiumize();
    if (!active || ranked.length === 0) return { results: ranked, cachedOnly: false, active: !!active };
    const prowlarr = await getProwlarrConnection();
    const sourceAuth = prowlarr.apiKey ? { prowlarrBaseUrl: prowlarr.baseUrl, apiKey: prowlarr.apiKey } : undefined;
    const { results, summary } = await applyPremiumizeCache(ranked, active.api, {
      settings: active.settings,
      sourceAuth,
      automatic: options.automatic,
    });
    options.logger?.info(
      `Premiumize cache: ${summary.cached}/${summary.checked} checked releases cached` +
        (summary.dropped > 0 ? `, ${summary.dropped} uncached dropped (cached-only)` : '')
    );
    return { results, cachedOnly: options.automatic && active.settings.cachedOnly, active: true };
  } catch (error) {
    options.logger?.warn(`Premiumize cache step skipped: ${error instanceof Error ? error.message : String(error)}`);
    return { results: ranked, cachedOnly: false, active: false };
  }
}
