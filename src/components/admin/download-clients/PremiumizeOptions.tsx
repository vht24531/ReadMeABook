/**
 * Component: Premiumize Options (download client modal)
 * Documentation: documentation/integrations/premiumize.md
 */

'use client';

import React from 'react';
import { Input } from '@/components/ui/Input';
import type { PremiumizeSettings } from '@/lib/integrations/premiumize/settings';

interface PremiumizeOptionsProps {
  value: PremiumizeSettings;
  onChange: (next: PremiumizeSettings) => void;
}

const checkboxClass = 'mt-1 h-4 w-4 text-blue-600 focus:ring-blue-500 border-gray-300 rounded';
const hintClass = 'text-xs text-gray-500 dark:text-gray-400 mt-0.5';
const labelClass = 'block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1';

export function PremiumizeOptions({ value, onChange }: PremiumizeOptionsProps) {
  const set = <K extends keyof PremiumizeSettings>(key: K, v: PremiumizeSettings[K]) => onChange({ ...value, [key]: v });

  return (
    <div className="border-t border-gray-200 dark:border-gray-700 pt-4 space-y-4" data-testid="premiumize-options">
      <h4 className="text-sm font-semibold text-gray-900 dark:text-gray-100">Premiumize cache</h4>

      <div className="flex items-start">
        <input
          type="checkbox"
          id="premiumizeCachedOnly"
          checked={value.cachedOnly}
          onChange={(e) => set('cachedOnly', e.target.checked)}
          className={checkboxClass}
        />
        <label htmlFor="premiumizeCachedOnly" className="ml-2 block text-sm text-gray-700 dark:text-gray-300">
          Only grab cached releases
          <p className={hintClass}>
            Automatic searches skip torrents Premiumize doesn&apos;t already have; the request waits and is searched
            again later. Interactive search still lists everything.
          </p>
        </label>
      </div>

      <div>
        <label htmlFor="premiumizeCacheBonus" className={labelClass}>Cached release bonus (%)</label>
        <Input
          id="premiumizeCacheBonus"
          type="number"
          min={0}
          max={100}
          value={String(value.cacheBonus)}
          onChange={(e) => set('cacheBonus', Number(e.target.value))}
        />
        <p className={hintClass}>Added to a cached release&apos;s ranking score (percent of its base score).</p>
      </div>

      <div>
        <label htmlFor="premiumizeLookupLimit" className={labelClass}>Release pages looked up per search</label>
        <Input
          id="premiumizeLookupLimit"
          type="number"
          min={1}
          max={20}
          value={String(value.lookupLimit)}
          onChange={(e) => set('lookupLimit', Number(e.target.value))}
        />
        <p className={hintClass}>
          Torrents whose indexer gives no info hash in search results (e.g. AudioBook Bay) need one release-page fetch
          each; this caps those fetches. Results that include the hash are always all checked.
        </p>
      </div>

      <div className="flex items-start">
        <input
          type="checkbox"
          id="premiumizeCleanupCloud"
          checked={value.cleanupCloud}
          onChange={(e) => set('cleanupCloud', e.target.checked)}
          className={checkboxClass}
        />
        <label htmlFor="premiumizeCleanupCloud" className="ml-2 block text-sm text-gray-700 dark:text-gray-300">
          Remove from Premiumize after import
          <p className={hintClass}>Deletes the cloud transfer and its files once the book is verified in your library.</p>
        </label>
      </div>
    </div>
  );
}
