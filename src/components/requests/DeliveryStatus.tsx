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

/**
 * A downloaded book with no upload job yet: it is not in Audiobookshelf. Upload mode: the upload
 * starts after chapters. Folder mode: Audiobookshelf has to find it in the shared folder; if that
 * folder isn't shared, it never will (admins get the hint).
 */
export function DeliveryPending({ mode, chaptersRunning, isAdmin }: { mode: 'upload' | 'folder'; chaptersRunning: boolean; isAdmin: boolean }) {
  if (mode === 'upload') {
    return (
      <div className="text-xs text-blue-700 dark:text-blue-300" data-testid="delivery-status" data-state="pending">
        Not in Audiobookshelf yet: {chaptersRunning ? 'uploads once the chapters are done' : 'waiting to upload'}
      </div>
    );
  }
  return (
    <div className="text-xs text-amber-700 dark:text-amber-300" data-testid="delivery-status" data-state="folder">
      Not in Audiobookshelf yet: waiting for Audiobookshelf to find it in the library folder
      {isAdmin && (
        <span className="block text-gray-500 dark:text-gray-400">
          Delivery is set to <em>Shared folder</em>. Without a folder shared with Audiobookshelf, switch to
          {' '}<a href="/admin/settings?tab=library" className="underline">Upload over the network</a> (Settings → Audiobookshelf); waiting books are uploaded then.
        </span>
      )}
    </div>
  );
}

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
