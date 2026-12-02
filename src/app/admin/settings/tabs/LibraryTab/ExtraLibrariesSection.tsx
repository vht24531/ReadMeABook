/**
 * Component: Extra Audiobookshelf Libraries (multi-library, fork)
 * Documentation: documentation/features/multi-library.md
 *
 * Self-contained: loads the Audiobookshelf book libraries and the saved extra libraries, and
 * saves through its own endpoint (separate from the tab's Save button). Each extra library is
 * an ABS library plus the folder RMAB writes its books to (that library's folder as mounted
 * into the RMAB container).
 */

'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { fetchWithAuth } from '@/lib/utils/api';

interface AbsLib { id: string; name: string }
interface Extra { id: string; name: string; mediaDir: string }

interface Props {
  /** The main library's id (from the form above): it can't also be an extra library */
  primaryLibraryId: string;
}

const field = 'w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 text-sm';
const hint = 'text-xs text-gray-500 dark:text-gray-400 mt-1';

export function ExtraLibrariesSection({ primaryLibraryId }: Props) {
  const [absLibraries, setAbsLibraries] = useState<AbsLib[]>([]);
  const [primaryName, setPrimaryName] = useState('');
  const [extras, setExtras] = useState<Extra[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  // Upload delivery (fork): no shared folder per library; RMAB stages the books itself
  const [uploadMode, setUploadMode] = useState(false);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const [libsRes, savedRes] = await Promise.all([
        fetchWithAuth('/api/admin/settings/audiobookshelf/libraries'),
        fetchWithAuth('/api/admin/settings/audiobookshelf/extra-libraries'),
      ]);
      const libs = await libsRes.json();
      const saved = await savedRes.json();
      if (!libsRes.ok) throw new Error(libs.error || 'Could not load the Audiobookshelf libraries');
      setAbsLibraries((libs.libraries ?? []).map((l: AbsLib) => ({ id: l.id, name: l.name })));
      setPrimaryName(saved.primaryName ?? '');
      setExtras(saved.libraries ?? []);
      setUploadMode(saved.deliveryMode === 'upload');
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : 'Could not load the libraries');
    }
  }, []);

  // Load once on mount; the state updates happen after the awaits, not synchronously in the effect
  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => { if (active) void load(); });
    return () => { active = false; };
  }, [load]);

  const update = (i: number, patch: Partial<Extra>) => {
    setResult(null);
    setExtras((list) => list.map((e, j) => (j === i ? { ...e, ...patch } : e)));
  };
  const pickLibrary = (i: number, id: string) => {
    const lib = absLibraries.find((l) => l.id === id);
    const current = extras[i];
    // Keep a custom display name; otherwise follow the ABS library's name
    const nameFollows = !current.name || current.name === absLibraries.find((l) => l.id === current.id)?.name;
    update(i, { id, ...(nameFollows && lib ? { name: lib.name } : {}) });
  };

  const save = async () => {
    setSaving(true);
    setResult(null);
    try {
      const res = await fetchWithAuth('/api/admin/settings/audiobookshelf/extra-libraries', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        // Upload mode: the server picks each library's local staging folder
        body: JSON.stringify({ primaryName, libraries: uploadMode ? extras.map((e) => ({ ...e, mediaDir: '' })) : extras }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Saving failed');
      setExtras(data.libraries);
      setResult({ ok: true, message: `Saved ${data.libraries.length} extra ${data.libraries.length === 1 ? 'library' : 'libraries'}.` });
    } catch (error) {
      setResult({ ok: false, message: error instanceof Error ? error.message : 'Saving failed' });
    } finally {
      setSaving(false);
    }
  };

  const choices = absLibraries.filter((l) => l.id !== primaryLibraryId);

  return (
    <div className="border-t border-gray-200 dark:border-gray-700 pt-6 space-y-4" data-testid="extra-libraries">
      <div>
        <h4 className="text-sm font-semibold text-gray-900 dark:text-gray-100">Extra libraries</h4>
        <p className={hint}>
          Let requests go to more Audiobookshelf libraries (e.g. a kids&apos; or a shared shelf).{' '}
          {uploadMode
            ? 'Books are uploaded to the chosen library over the network; no folder to set up.'
            : 'Each one needs its folder mounted into this container; RMAB writes the book there and Audiobookshelf picks it up.'}{' '}
          People choose the library when they request a book; the main library is the default.
        </p>
      </div>

      {loadError && (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">
          {loadError}{' '}
          <button type="button" className="underline" onClick={() => void load()}>Retry</button>
        </p>
      )}

      <div>
        <label htmlFor="primary-library-name" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
          Main library display name
        </label>
        <input
          id="primary-library-name"
          className={field}
          value={primaryName}
          placeholder="Main library"
          maxLength={80}
          onChange={(e) => { setResult(null); setPrimaryName(e.target.value); }}
        />
      </div>

      {extras.map((extra, i) => (
        <div key={i} className="rounded-lg border border-gray-200 dark:border-gray-700 p-3 space-y-3" data-testid="extra-library-row">
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium text-gray-800 dark:text-gray-200">Library {i + 1}</span>
            <button
              type="button"
              className="text-sm text-red-600 dark:text-red-400 hover:underline"
              onClick={() => { setResult(null); setExtras((list) => list.filter((_, j) => j !== i)); }}
            >
              Remove
            </button>
          </div>
          <div>
            <label htmlFor={`extra-lib-${i}`} className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">Audiobookshelf library</label>
            <select id={`extra-lib-${i}`} className={field} value={extra.id} onChange={(e) => pickLibrary(i, e.target.value)}>
              <option value="">Select a library...</option>
              {extra.id && !choices.some((l) => l.id === extra.id) && <option value={extra.id}>Unknown library ({extra.id})</option>}
              {choices.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor={`extra-name-${i}`} className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">Display name</label>
            <input id={`extra-name-${i}`} className={field} value={extra.name} maxLength={80} onChange={(e) => update(i, { name: e.target.value })} />
          </div>
          {!uploadMode && <div>
            <label htmlFor={`extra-dir-${i}`} className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">Folder in this container</label>
            <input
              id={`extra-dir-${i}`}
              className={`${field} font-mono`}
              value={extra.mediaDir}
              placeholder="/media/kids"
              onChange={(e) => update(i, { mediaDir: e.target.value })}
            />
            <p className={hint}>The same folder this Audiobookshelf library watches, as mounted into RMAB.</p>
          </div>}
        </div>
      ))}

      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={extras.length >= 10 || choices.length === 0}
          onClick={() => { setResult(null); setExtras((list) => [...list, { id: '', name: '', mediaDir: '' }]); }}
        >
          Add library
        </Button>
        <Button size="sm" onClick={() => void save()} loading={saving}>Save libraries</Button>
      </div>
      {choices.length === 0 && !loadError && (
        <p className={hint}>Audiobookshelf has no other book library yet. Create one there first.</p>
      )}
      {result && (
        <p role={result.ok ? 'status' : 'alert'} className={`text-sm ${result.ok ? 'text-green-700 dark:text-green-300' : 'text-red-600 dark:text-red-400'}`}>
          {result.message}
        </p>
      )}
    </div>
  );
}
