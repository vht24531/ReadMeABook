/**
 * Component: Premiumize Cache Badge (interactive search rows)
 * Documentation: documentation/integrations/premiumize.md
 */

'use client';

import React from 'react';

interface PremiumizeCacheBadgeProps {
  state?: 'cached' | 'uncached' | 'unknown';
}

/** ⚡ Cached / Not cached; nothing for unknown (not checked, or Premiumize not in use) */
export function PremiumizeCacheBadge({ state }: PremiumizeCacheBadgeProps) {
  if (state !== 'cached' && state !== 'uncached') return null;
  const cached = state === 'cached';
  return (
    <>
      <span className="text-gray-300 dark:text-gray-600 select-none">&middot;</span>
      <span
        data-testid="premiumize-cache-badge"
        className={cached ? 'font-medium text-amber-600 dark:text-amber-400' : 'text-gray-400 dark:text-gray-500'}
        title={cached ? 'Premiumize already has this release: instant download' : 'Not cached on Premiumize: it downloads in the cloud first'}
      >
        {cached ? '⚡ Cached' : 'Not cached'}
      </span>
    </>
  );
}
