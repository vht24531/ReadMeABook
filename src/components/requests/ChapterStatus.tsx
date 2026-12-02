/**
 * Component: Chapter status on a request card (fork)
 * Documentation: documentation/features/chapter-generation.md
 *
 * Shows the request's chapter job (queued / progress / done / review / failed). Admins get
 * Generate, Apply and a list preview. Renders nothing when chapters were never generated and
 * the viewer is not an admin.
 */

'use client';

import React, { useState } from 'react';
import { fetchWithAuth } from '@/lib/utils/api';

export interface ChapterJobView {
  state: 'queued' | 'running' | 'done' | 'review' | 'skipped' | 'failed';
  step?: string;
  progress?: number;
  source?: string;
  count?: number;
  confidence?: number;
  applied?: Array<'file' | 'abs'>;
  message?: string;
  chapters?: Array<{ title: string; start: number }>;
  notes?: string[];
}

const SOURCE_LABEL: Record<string, string> = {
  existing: 'already in the file',
  'audible-exact': 'Audible, exact',
  'audible-fit': 'Audible, fitted to the audio',
  'audible-titles': 'Audible titles',
  transcribed: 'from speech',
};

function clock(t: number): string {
  const s = Math.floor(t);
  return `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

export function ChapterStatus({ requestId, job, isAdmin, canGenerate, canRegenerate = true, onChanged }: {
  requestId: string;
  job: ChapterJobView | null | undefined;
  isAdmin: boolean;
  canGenerate: boolean;
  /** False when RMAB has no copy of the files (uploaded to Audiobookshelf): only Apply stays */
  canRegenerate?: boolean;
  onChanged?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  if (!job && !(isAdmin && canGenerate && canRegenerate)) return null;

  const act = async (action: 'generate' | 'apply') => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetchWithAuth(`/api/admin/requests/${requestId}/chapters`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Request failed');
      onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Request failed');
    } finally {
      setBusy(false);
    }
  };

  let text = 'Chapters: not generated';
  let tone = 'text-gray-500 dark:text-gray-400';
  if (job) {
    const where = job.applied?.length ? ` → ${job.applied.map((a) => (a === 'file' ? 'file' : 'Audiobookshelf')).join(' + ')}` : '';
    const what = `${job.count ?? 0} ${job.count === 1 ? 'chapter' : 'chapters'}${job.source ? ` (${SOURCE_LABEL[job.source] ?? job.source}` : ''}${job.confidence !== undefined && job.source ? `, ${Math.round(job.confidence * 100)}%)` : job.source ? ')' : ''}`;
    switch (job.state) {
      case 'queued': text = `Chapters: ${job.step ?? 'queued'}`; break;
      case 'running': text = `Chapters: ${job.step ?? 'working'}${job.progress !== undefined ? ` ${job.progress}%` : ''}`; tone = 'text-blue-600 dark:text-blue-400'; break;
      case 'done': text = `Chapters ✓ ${what}${where}`; tone = 'text-green-700 dark:text-green-400'; break;
      case 'review': text = `Chapters need review: ${what}`; tone = 'text-amber-600 dark:text-amber-400'; break;
      case 'skipped': text = `Chapters: ${job.message ?? 'skipped'}`; break;
      case 'failed': text = `Chapters failed: ${job.message ?? 'unknown error'}`; tone = 'text-red-600 dark:text-red-400'; break;
    }
  }
  const idle = !job || !['queued', 'running'].includes(job.state);

  return (
    <div className="text-xs space-y-1" data-testid="chapter-status">
      <div className="flex flex-wrap items-center gap-2">
        <span className={tone}>{text}</span>
        {job?.state === 'running' && job.progress !== undefined && (
          <span className="inline-block w-24 h-1.5 bg-gray-200 dark:bg-gray-700 rounded overflow-hidden" aria-hidden>
            <span className="block h-full bg-blue-500" style={{ width: `${job.progress}%` }} />
          </span>
        )}
        {job?.chapters?.length ? (
          <button type="button" className="underline text-gray-600 dark:text-gray-300" onClick={() => setOpen(!open)}>{open ? 'Hide list' : 'Show list'}</button>
        ) : null}
        {isAdmin && canGenerate && idle && (
          <>
            {job?.state === 'review' && job.chapters?.length ? (
              <button type="button" disabled={busy} className="underline text-amber-700 dark:text-amber-300" onClick={() => void act('apply')}>Apply</button>
            ) : null}
            {canRegenerate && (
              <button type="button" disabled={busy} className="underline text-gray-600 dark:text-gray-300" onClick={() => void act('generate')}>
                {job ? 'Regenerate' : 'Generate chapters'}
              </button>
            )}
          </>
        )}
      </div>
      {job?.message && job.state !== 'failed' && job.state !== 'skipped' && <div className="text-gray-500 dark:text-gray-400">{job.message}</div>}
      {error && <div role="alert" className="text-red-600 dark:text-red-400">{error}</div>}
      {open && job?.chapters && (
        <div className="max-h-56 overflow-auto rounded border border-gray-200 dark:border-gray-700 p-2 font-mono">
          {job.notes?.length ? <div className="mb-1 text-gray-500 dark:text-gray-400 font-sans">{job.notes.join(' · ')}</div> : null}
          {job.chapters.map((c, i) => (
            <div key={i} className="text-gray-700 dark:text-gray-300">#{i + 1} - {clock(c.start)} - {c.title}</div>
          ))}
        </div>
      )}
    </div>
  );
}
