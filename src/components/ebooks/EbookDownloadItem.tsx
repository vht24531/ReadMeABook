/**
 * Component: "My ebooks" list item (fork)
 * Documentation: documentation/features/ebook-downloads.md
 */

'use client';

import React from 'react';
import { cn } from '@/lib/utils/cn';
import { formatBytes, type EbookDownload } from '@/lib/hooks/useEbooks';
import { BookCover } from './EbookResultCard';

function daysLeft(iso: string | null): string | null {
  if (!iso) return null;
  const ms = new Date(iso).getTime() - Date.now();
  if (ms <= 0) return 'Expires soon';
  const d = Math.ceil(ms / 86_400_000);
  return d === 1 ? 'Expires tomorrow' : `Expires in ${d} days`;
}

interface Props {
  item: EbookDownload;
  showOwner: boolean;
  onSave: () => void;
  onDelete: () => void;
  onRetry: () => void;
  busy: boolean;
}

export function EbookDownloadItem({ item: d, showOwner, onSave, onDelete, onRetry, busy }: Props) {
  const active = d.status === 'queued' || d.status === 'downloading';
  const expiry = d.status === 'ready' ? daysLeft(d.expiresAt) : null;
  return (
    <li className="flex gap-3 p-3 bg-white dark:bg-gray-800/60 rounded-xl border border-gray-100 dark:border-white/[0.06]" data-testid="ebook-download" data-status={d.status}>
      <BookCover url={d.coverUrl} title={d.title} className="w-11 h-16 flex-shrink-0" />
      <div className="flex-1 min-w-0">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100 truncate">{d.title}</h3>
            <p className="text-xs text-gray-600 dark:text-gray-400 truncate">
              {d.author}
              {showOwner && d.user ? <span className="text-gray-400 dark:text-gray-500"> · for {d.user.name}</span> : null}
            </p>
          </div>
          <span
            className={cn(
              'flex-shrink-0 px-2 py-0.5 rounded-full text-[11px] font-semibold',
              d.status === 'ready' && 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300',
              active && 'bg-blue-50 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300',
              d.status === 'failed' && 'bg-red-50 text-red-700 dark:bg-red-500/15 dark:text-red-300'
            )}
          >
            {d.status === 'ready' ? 'Ready' : d.status === 'failed' ? 'Failed' : d.status === 'queued' ? 'Waiting' : `Downloading ${d.progress}%`}
          </span>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-gray-600 dark:text-gray-400">
          <span className="px-1.5 py-0.5 rounded font-semibold uppercase bg-blue-50 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300">{d.format}</span>
          <span>{[formatBytes(d.sizeBytes), d.language ? d.language[0].toUpperCase() + d.language.slice(1) : '', d.status === 'ready' ? d.sourceLabel : ''].filter(Boolean).join(' · ')}</span>
        </div>
        {expiry && <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">{expiry}</p>}
        {active && (
          <div className="mt-2 h-1 rounded-full bg-gray-100 dark:bg-white/[0.06] overflow-hidden" aria-hidden>
            <div className={cn('h-full bg-blue-500 transition-all', d.status === 'queued' && 'animate-pulse w-1/4')} style={d.status === 'downloading' ? { width: `${Math.max(4, d.progress)}%` } : undefined} />
          </div>
        )}
        {d.status === 'failed' && d.errorMessage && <p className="mt-1 text-xs text-red-600 dark:text-red-400 line-clamp-2" title={d.errorMessage}>{d.errorMessage}</p>}
        <div className="mt-2 flex flex-wrap gap-2">
          {d.status === 'ready' && (
            <button type="button" onClick={onSave} disabled={busy} className="inline-flex items-center gap-1 px-3 py-1 rounded-lg text-xs font-medium bg-blue-600 hover:bg-blue-700 text-white disabled:opacity-60">
              <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden>
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
              </svg>
              Save to device
            </button>
          )}
          {d.status === 'failed' && (
            <button type="button" onClick={onRetry} disabled={busy} className="px-3 py-1 rounded-lg text-xs font-medium border border-gray-200 dark:border-white/[0.1] text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-white/[0.05]">
              Retry
            </button>
          )}
          <button type="button" onClick={onDelete} disabled={busy} className="px-3 py-1 rounded-lg text-xs font-medium text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-500/10" aria-label={`Delete ${d.title}`}>
            Delete
          </button>
        </div>
      </div>
    </li>
  );
}
