/**
 * Component: Premiumize Client Settings
 * Documentation: documentation/integrations/premiumize.md
 *
 * Per-client options stored on the `premiumize` field of a DownloadClientConfig.
 * Client-safe (no server imports): used by the settings modal and the server.
 */

export interface PremiumizeSettings {
  /** Automatic search only grabs releases Premiumize already has cached */
  cachedOnly: boolean;
  /** Ranking bonus for a cached release, percent of its base score (0-100) */
  cacheBonus: number;
  /** Delete the cloud transfer and its files after RMAB verified the import */
  cleanupCloud: boolean;
  /** How many top-ranked releases get their info hash resolved and cache-checked per search (1-20) */
  lookupLimit: number;
}

export const DEFAULT_PREMIUMIZE_SETTINGS: PremiumizeSettings = Object.freeze({
  cachedOnly: false,
  cacheBonus: 50,
  cleanupCloud: true,
  lookupLimit: 6,
});

const clamp = (value: unknown, min: number, max: number, fallback: number): number => {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
};

/** Settings from untrusted input (request body, stored JSON), every field validated or defaulted */
export function normalizePremiumizeSettings(input: unknown): PremiumizeSettings {
  const raw = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const d = DEFAULT_PREMIUMIZE_SETTINGS;
  return {
    cachedOnly: typeof raw.cachedOnly === 'boolean' ? raw.cachedOnly : d.cachedOnly,
    cacheBonus: clamp(raw.cacheBonus, 0, 100, d.cacheBonus),
    cleanupCloud: typeof raw.cleanupCloud === 'boolean' ? raw.cleanupCloud : d.cleanupCloud,
    lookupLimit: clamp(raw.lookupLimit, 1, 20, d.lookupLimit),
  };
}
