/**
 * Component: Ebook search result card (fork)
 * Documentation: documentation/features/ebook-downloads.md
 */

'use client';

import React from 'react';
import { cn } from '@/lib/utils/cn';
import { formatBytes, type EbookResult } from '@/lib/hooks/useEbooks';

const SOURCE_LABEL: Record<string, string> = { zlibrary: 'Z-Library', libgen: 'Library Genesis' };

export function BookCover({ url, title, className }: { url?: string | null; title: string; className?: string }) {
  const [failed, setFailed] = React.useState(false);
  if (!url || failed) {
    return (
      <div className={cn('flex items-center justify-center rounded-md bg-gradient-to-br from-slate-200 to-slate-300 dark:from-slate-700 dark:to-slate-800 text-slate-500 dark:text-slate-400', className)} aria-hidden>
        <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.747 0 3.332.477 4.5 1.253v13C19.832 18.477 18.247 18 16.5 18c-1.746 0-3.332.477-4.5 1.253" />
        </svg>
      </div>
    );
  }
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={url} alt={`Cover of ${title}`} loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)} className={cn('rounded-md object-cover bg-gray-100 dark:bg-gray-800', className)} />;
}

interface Props {
  result: EbookResult;
  busy: boolean;
  queued: boolean;
  onDownload: () => void;
}

export function EbookResultCard({ result: r, busy, queued, onDownload }: Props) {
  const meta = [r.year, r.language && r.language[0].toUpperCase() + r.language.slice(1), formatBytes(r.sizeBytes)].filter(Boolean).join(' · ');
  return (
    <li className="flex gap-3 sm:gap-4 p-3 sm:p-4 bg-white dark:bg-gray-800/60 rounded-xl border border-gray-100 dark:border-white/[0.06]" data-testid="ebook-result">
      <BookCover url={r.coverUrl} title={r.title} className="w-14 h-20 sm:w-16 sm:h-24 flex-shrink-0" />
      <div className="flex-1 min-w-0 flex flex-col">
        <h3 className="text-sm sm:text-base font-semibold text-gray-900 dark:text-gray-100 line-clamp-2">{r.title}</h3>
        {r.author && <p className="text-sm text-gray-600 dark:text-gray-400 truncate">{r.author}</p>}
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs">
          <span className="px-1.5 py-0.5 rounded font-semibold uppercase bg-blue-50 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300">{r.format}</span>
          {meta && <span className="text-gray-500 dark:text-gray-400">{meta}</span>}
        </div>
        <div className="mt-auto pt-2 flex items-end justify-between gap-2">
          <span className="text-xs text-gray-500 dark:text-gray-400 min-w-0">
            {[...new Set(r.sources.map((s) => SOURCE_LABEL[s.source] ?? s.source))].join(' + ')}
          </span>
          <button
            type="button"
            onClick={onDownload}
            disabled={busy || queued}
            className={cn(
              'flex-shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium transition-colors whitespace-nowrap',
              queued
                ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300 cursor-default'
                : 'bg-blue-600 hover:bg-blue-700 text-white disabled:opacity-60'
            )}
          >
            {queued ? 'In My ebooks' : busy ? 'Adding…' : 'Download'}
          </button>
        </div>
      </div>
    </li>
  );
}
