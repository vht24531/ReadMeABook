/**
 * Component: Audiobookshelf delivery setting (fork, upload delivery)
 * Documentation: documentation/features/abs-upload-delivery.md
 *
 * Self-contained: loads and saves through /api/admin/settings/audiobookshelf/delivery.
 */

'use client';

import React, { useEffect, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { fetchWithAuth } from '@/lib/utils/api';

type Mode = 'folder' | 'upload';
interface Check { ok: boolean; folder?: string; canUpload?: boolean; canDelete?: boolean; error?: string }

const hint = 'text-xs text-gray-500 dark:text-gray-400';

export function DeliveryModeSection() {
  const [mode, setMode] = useState<Mode | null>(null);
  const [keepLocal, setKeepLocal] = useState(false);
  const [check, setCheck] = useState<Check | null>(null);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);

  useEffect(() => {
    let active = true;
    void fetchWithAuth('/api/admin/settings/audiobookshelf/delivery')
      .then((r) => r.json())
      .then((d) => { if (active && d.mode) { setMode(d.mode); setKeepLocal(!!d.keepLocal); setCheck(d.check ?? null); } })
      .catch(() => { if (active) setResult({ ok: false, message: 'Could not load the delivery setting' }); });
    return () => { active = false; };
  }, []);

  if (!mode) return null;

  const save = async () => {
    setSaving(true);
    setResult(null);
    try {
      const res = await fetchWithAuth('/api/admin/settings/audiobookshelf/delivery', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode, keepLocal }),
      });
      const data = await res.json();
      if (data.check) setCheck(data.check);
      if (!res.ok) throw new Error(data.error || 'Saving failed');
      setResult({ ok: true, message: mode === 'upload' ? 'Saved. New imports are uploaded to Audiobookshelf.' : 'Saved. New imports are written to the library folder.' });
    } catch (e) {
      setResult({ ok: false, message: e instanceof Error ? e.message : 'Saving failed' });
    } finally {
      setSaving(false);
    }
  };

  const option = (value: Mode, label: string, text: React.ReactNode) => (
    <label className="flex items-start gap-2 cursor-pointer">
      <input type="radio" name="abs-delivery" className="mt-1" value={value} checked={mode === value} onChange={() => { setResult(null); setMode(value); }} />
      <span>
        <span className="block text-sm font-medium text-gray-900 dark:text-gray-100">{label}</span>
        <span className={hint}>{text}</span>
      </span>
    </label>
  );

  return (
    <div className="border-t border-gray-200 dark:border-gray-700 pt-6 space-y-4" data-testid="abs-delivery">
      <div>
        <h4 className="text-sm font-semibold text-gray-900 dark:text-gray-100">How books reach Audiobookshelf</h4>
        <p className={hint}>Choose how a finished book gets from RMAB into your Audiobookshelf library.</p>
      </div>
      <div className="space-y-2" role="radiogroup" aria-label="Delivery to Audiobookshelf">
        {option('folder', 'Shared folder', 'RMAB writes straight into the library folder. That folder must be mounted into both RMAB and Audiobookshelf.')}
        {option('upload', 'Upload over the network', <>RMAB keeps the book in its own folder, uploads it to Audiobookshelf through its API (like Audiobookshelf&apos;s Upload page), checks every file arrived, then deletes its copy. No shared folder needed. The API key&apos;s user needs the <strong>Upload</strong> permission (and <strong>Delete</strong>, so deleting a request can remove the book).</>)}
      </div>
      {mode === 'upload' && (
        <div className="space-y-3 ml-1.5 border-l-2 border-blue-100 dark:border-blue-900">
          {check && (
            <p className={`pl-3 text-xs ${check.ok ? 'text-gray-700 dark:text-gray-300' : 'text-red-600 dark:text-red-400'}`} data-testid="abs-delivery-check">
              {check.ok
                ? <>Books go to <code className="font-mono">{check.folder}/Author/Title</code> in Audiobookshelf.{check.canDelete ? '' : ' The API key has no Delete permission: deleting a request will keep the book in Audiobookshelf.'}</>
                : check.error}
            </p>
          )}
          <label className="flex items-start gap-2 cursor-pointer pl-3">
            <input type="checkbox" className="mt-1" checked={keepLocal} onChange={(e) => { setResult(null); setKeepLocal(e.target.checked); }} />
            <span>
              <span className="block text-sm text-gray-900 dark:text-gray-100">Keep RMAB&apos;s copy after the upload</span>
              <span className={hint}>Off: the copy is deleted once Audiobookshelf has every file, so RMAB&apos;s disk only holds books in progress.</span>
            </span>
          </label>
        </div>
      )}
      <Button size="sm" onClick={() => void save()} loading={saving}>Save delivery setting</Button>
      {result && (
        <p role={result.ok ? 'status' : 'alert'} className={`text-sm ${result.ok ? 'text-green-700 dark:text-green-300' : 'text-red-600 dark:text-red-400'}`}>{result.message}</p>
      )}
    </div>
  );
}
