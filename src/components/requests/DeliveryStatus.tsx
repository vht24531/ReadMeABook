/**
 * Component: Upload to Audiobookshelf status on a request card (fork, upload delivery)
 * Documentation: documentation/features/abs-upload-delivery.md
 *
 * Shows the request's upload (queued / progress with MB / waiting for Audiobookshelf / done / failed).
 * Admins get Retry on a failed upload. Renders nothing when there is no upload job.
 */

'use client';

import React, { useState } from 'react';
import { fetchWithAuth } from '@/lib/utils/api';

export interface DeliveryJobView {
  state: 'queued' | 'uploading' | 'verifying' | 'done' | 'failed';
  step?: string;
  progress?: number;
  bytesDone?: number;
  bytesTotal?: number;
  absPath?: string;
  message?: string;
}

const mb = (n?: number) => `${Math.round((n ?? 0) / 1_048_576)} MB`;

export function DeliveryStatus({ requestId, job, isAdmin, onChanged }: { requestId: string; job: DeliveryJobView | null | undefined; isAdmin: boolean; onChanged?: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!job) return null;

  const retry = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetchWithAuth(`/api/admin/requests/${requestId}/delivery`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'retry' }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Retry failed');
      onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Retry failed');
    } finally {
      setBusy(false);
    }
  };

  let text: React.ReactNode;
  let tone = 'text-gray-600 dark:text-gray-400';
  switch (job.state) {
    case 'queued':
      text = <>Upload to Audiobookshelf: {job.step ?? 'waiting'}{job.message ? ` (${job.message})` : ''}</>;
      break;
    case 'uploading':
      text = <>Uploading to Audiobookshelf: {job.progress ?? 0}% ({mb(job.bytesDone)} of {mb(job.bytesTotal)})</>;
      tone = 'text-blue-700 dark:text-blue-300';
      break;
    case 'verifying':
      text = <>Uploaded {mb(job.bytesTotal)}; waiting for Audiobookshelf to add it</>;
      tone = 'text-blue-700 dark:text-blue-300';
      break;
    case 'done':
      text = <>In Audiobookshelf ✓{isAdmin && job.message ? ` · ${job.message}` : ''}</>;
      tone = 'text-green-700 dark:text-green-300';
      break;
    case 'failed':
      text = <>Upload to Audiobookshelf failed{job.message ? <>: <span className="break-words">{job.message}</span></> : ''}</>;
      tone = 'text-red-600 dark:text-red-400';
      break;
  }

  return (
    <div className={`text-xs ${tone}`} data-testid="delivery-status" data-state={job.state}>
      <span>{text}</span>
      {job.state === 'uploading' && (
        <div className="mt-1 h-1.5 w-full max-w-xs rounded bg-gray-200 dark:bg-gray-700" aria-hidden="true">
          <div className="h-1.5 rounded bg-blue-500" style={{ width: `${Math.min(100, Math.max(0, job.progress ?? 0))}%` }} />
        </div>
      )}
      {isAdmin && job.state === 'failed' && (
        <div className="mt-1">
          <button
            type="button"
            className="px-2 py-0.5 rounded border border-red-300 dark:border-red-700 text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-900/30 disabled:opacity-50"
            disabled={busy}
            onClick={() => void retry()}
          >
            {busy ? 'Retrying…' : '↻ Retry upload'}
          </button>
        </div>
      )}
      {error && <span role="alert" className="ml-2 text-red-600 dark:text-red-400">{error}</span>}
    </div>
  );
}
