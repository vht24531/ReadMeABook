/**
 * Component: BookDate Hardcover reading history section (fork)
 * Documentation: documentation/features/bookdate-hardcover.md
 *
 * In BookDate preferences: turn the history on/off, add or replace a Hardcover API token (or use
 * the one from a Hardcover shelf), see what was read (counts, last fetch) and refresh it.
 * Saving the toggle/token goes through the parent's Save (values reported via onChange);
 * Refresh acts at once.
 */

'use client';

import { useState } from 'react';
import { fetchWithAuth } from '@/lib/utils/api';

export interface HardcoverState {
  enabled: boolean;
  tokenSource: 'own' | 'shelf' | null;
  counts: { total: number; read: number; rated: number; wantToRead: number; didNotFinish: number; reading?: number } | null;
  syncedAt: string | null;
  error?: string;
}

interface Props {
  state: HardcoverState;
  enabled: boolean;
  onEnabledChange: (on: boolean) => void;
  token: string;
  onTokenChange: (token: string) => void;
  onRefreshed: (next: Partial<HardcoverState>) => void;
}

function ago(iso: string | null): string {
  if (!iso) return 'never';
  const min = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}

export function HardcoverSection({ state, enabled, onEnabledChange, token, onTokenChange, onRefreshed }: Props) {
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [showToken, setShowToken] = useState(!state.tokenSource);

  const refresh = async () => {
    setRefreshing(true);
    setRefreshError(null);
    try {
      const res = await fetchWithAuth('/api/bookdate/hardcover/refresh', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Refresh failed');
      onRefreshed({ counts: data.counts, syncedAt: data.syncedAt, error: undefined });
    } catch (e) {
      setRefreshError(e instanceof Error ? e.message : 'Refresh failed');
    } finally {
      setRefreshing(false);
    }
  };

  const c = state.counts;
  return (
    <div className="mb-6" data-testid="bookdate-hardcover">
      <label className="flex items-start gap-3 cursor-pointer">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => onEnabledChange(e.target.checked)}
          className="mt-1 h-4 w-4 rounded text-blue-600 focus:ring-blue-500"
        />
        <span>
          <span className="block text-sm font-medium text-gray-700 dark:text-gray-300">Use my Hardcover reading history</span>
          <span className="block text-sm text-gray-500 dark:text-gray-400 mt-0.5">
            Recommendations learn from everything you have read and rated on Hardcover, not only this library.
            Books already in your Hardcover library (read, reading, did not finish, want to read) are never recommended.
          </span>
        </span>
      </label>

      {enabled && (
        <div className="mt-3 ml-7 space-y-3 text-sm">
          {state.tokenSource && !showToken ? (
            <div className="text-gray-600 dark:text-gray-400">
              {state.tokenSource === 'shelf' ? 'Uses the API token of your Hardcover shelf.' : 'Uses your saved Hardcover API token.'}{' '}
              <button type="button" className="text-blue-600 dark:text-blue-400 hover:underline" onClick={() => setShowToken(true)}>
                {state.tokenSource === 'shelf' ? 'Use a different token' : 'Replace token'}
              </button>
            </div>
          ) : (
            <div>
              <label htmlFor="hardcover-token" className="block text-gray-700 dark:text-gray-300 mb-1">Hardcover API token</label>
              <input
                id="hardcover-token"
                type="password"
                autoComplete="off"
                value={token}
                onChange={(e) => onTokenChange(e.target.value)}
                placeholder="Paste the token from hardcover.app/account/api"
                className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
              />
              <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                Hardcover → Settings → Hardcover API. It needs the <code>read:library</code> permission. Checked when you save; stored encrypted.
              </p>
            </div>
          )}

          {c && (
            <div className="rounded-lg bg-gray-50 dark:bg-gray-700/50 p-3 text-gray-700 dark:text-gray-300" data-testid="bookdate-hardcover-counts">
              <div>
                <strong>{c.total}</strong> books: {c.read} read ({c.rated} rated)
                {c.reading ? `, ${c.reading} reading` : ''}, {c.wantToRead} want to read
                {c.didNotFinish ? `, ${c.didNotFinish} not finished` : ''}
              </div>
              <div className="mt-1 flex items-center gap-3 text-xs text-gray-500 dark:text-gray-400">
                <span>Fetched {ago(state.syncedAt)} · refreshed daily</span>
                <button
                  type="button"
                  disabled={refreshing}
                  onClick={() => void refresh()}
                  className="text-blue-600 dark:text-blue-400 hover:underline disabled:opacity-50"
                >
                  {refreshing ? 'Refreshing…' : 'Refresh now'}
                </button>
              </div>
            </div>
          )}

          {(refreshError || state.error) && (
            <div role="alert" className="text-red-600 dark:text-red-400">{refreshError || state.error}</div>
          )}
        </div>
      )}
    </div>
  );
}
