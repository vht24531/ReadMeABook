/**
 * Component: Chapter generation settings (fork)
 * Documentation: documentation/features/chapter-generation.md
 *
 * Self-contained: loads and saves through /api/admin/settings/chapters (separate Save button).
 */

'use client';

import React, { useEffect, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { fetchWithAuth } from '@/lib/utils/api';

type Mode = 'off' | 'audible' | 'full';
interface Settings { mode: Mode; minConfidence: number; writeFile: boolean; pushAbs: boolean }
interface Speech { binary: boolean; modelDownloaded: boolean; modelMb: number }

const MODES: Array<{ value: Mode; label: string; hint: string }> = [
  { value: 'off', label: 'Off', hint: 'Chapters are left as they come.' },
  { value: 'audible', label: 'Audible chapters', hint: "Audible's chapter list, fitted to the audio by its silences. No speech model." },
  { value: 'full', label: 'Audible + speech-to-text', hint: 'Also listens to the start of each long pause with a small local model (whisper tiny.en, downloaded on first use). Works without an Audible list.' },
];
const hint = 'text-xs text-gray-500 dark:text-gray-400';

export function ChapterGenerationSection() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [speech, setSpeech] = useState<Speech | null>(null);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);

  useEffect(() => {
    let active = true;
    void fetchWithAuth('/api/admin/settings/chapters')
      .then((r) => r.json())
      .then((d) => { if (active && d.settings) { setSettings(d.settings); setSpeech(d.speech); } })
      .catch(() => { if (active) setResult({ ok: false, message: 'Could not load the chapter settings' }); });
    return () => { active = false; };
  }, []);

  if (!settings) return null;
  const update = (patch: Partial<Settings>) => { setResult(null); setSettings({ ...settings, ...patch }); };

  const save = async () => {
    setSaving(true);
    setResult(null);
    try {
      const res = await fetchWithAuth('/api/admin/settings/chapters', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settings),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Saving failed');
      setSettings(data.settings);
      setResult({ ok: true, message: 'Chapter settings saved.' });
    } catch (e) {
      setResult({ ok: false, message: e instanceof Error ? e.message : 'Saving failed' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="border-t border-gray-200 dark:border-gray-700 pt-6 space-y-4" data-testid="chapter-generation">
      <div>
        <h4 className="text-sm font-semibold text-gray-900 dark:text-gray-100">Chapters</h4>
        <p className={hint}>
          Generate a proper chapter list after each import. Runs in the background, one book at a time; a 16-hour
          book takes about 2 minutes on one CPU core. Lists below the confidence threshold wait for your review on the request.
        </p>
      </div>
      <div className="space-y-2" role="radiogroup" aria-label="Chapter generation">
        {MODES.map((m) => {
          const disabled = m.value === 'full' && speech?.binary === false;
          return (
            <label key={m.value} className={`flex items-start gap-2 ${disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'}`}>
              <input type="radio" name="chapter-mode" className="mt-1" value={m.value} checked={settings.mode === m.value} disabled={disabled} onChange={() => update({ mode: m.value })} />
              <span>
                <span className="block text-sm font-medium text-gray-900 dark:text-gray-100">{m.label}</span>
                <span className={hint}>{m.hint}{m.value === 'full' && speech ? ` ${speech.modelDownloaded ? 'Model downloaded.' : `Model not downloaded yet (${speech.modelMb} MB).`}` : ''}{disabled ? ' Not available in this image.' : ''}</span>
              </span>
            </label>
          );
        })}
      </div>
      {settings.mode !== 'off' && (
        <div className="space-y-3 pl-6">
          <label className="flex items-start gap-2 cursor-pointer">
            <input type="checkbox" className="mt-1" checked={settings.writeFile} onChange={(e) => update({ writeFile: e.target.checked })} />
            <span>
              <span className="block text-sm text-gray-900 dark:text-gray-100">Write chapters into the file on import</span>
              <span className={hint}>Single-file M4B/M4A/MP3 only, stream copy (no re-encode), verified before it replaces the file. Only for new imports, never for a book that may be in progress.</span>
            </span>
          </label>
          <label className="flex items-start gap-2 cursor-pointer">
            <input type="checkbox" className="mt-1" checked={settings.pushAbs} onChange={(e) => update({ pushAbs: e.target.checked })} />
            <span>
              <span className="block text-sm text-gray-900 dark:text-gray-100">Set the chapters in Audiobookshelf</span>
              <span className={hint}>Uses Audiobookshelf&apos;s chapter editor: no file change, listening progress is kept. Needs an API key with update permission.</span>
            </span>
          </label>
          <div>
            <label htmlFor="chapter-min-confidence" className="block text-sm text-gray-900 dark:text-gray-100">
              Apply automatically from {Math.round(settings.minConfidence * 100)}% confidence
            </label>
            <input id="chapter-min-confidence" type="range" min={50} max={100} step={5} value={Math.round(settings.minConfidence * 100)}
              onChange={(e) => update({ minConfidence: Number(e.target.value) / 100 })} className="w-64" />
            <p className={hint}>Confidence = the share of chapter breaks that land on a real pause (or a spoken chapter heading).</p>
          </div>
        </div>
      )}
      <Button size="sm" onClick={() => void save()} loading={saving}>Save chapter settings</Button>
      {result && (
        <p role={result.ok ? 'status' : 'alert'} className={`text-sm ${result.ok ? 'text-green-700 dark:text-green-300' : 'text-red-600 dark:text-red-400'}`}>{result.message}</p>
      )}
    </div>
  );
}
