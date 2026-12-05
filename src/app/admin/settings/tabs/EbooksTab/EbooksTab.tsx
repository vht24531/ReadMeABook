/**
 * Component: Ebooks settings tab (fork)
 * Documentation: documentation/features/ebook-downloads.md
 *
 * Z-Library account (required), Library Genesis on/off, how long files are kept, preferred format
 * and language, mirror lists, and a Test button per source.
 */

'use client';

import React from 'react';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { useEbooksSettings, type SourceTest } from './useEbooksSettings';
import { ZlibAccountBox } from './ZlibAccountBox';

interface Props {
  onSuccess: (message: string) => void;
  onError: (message: string) => void;
}

const FORMATS = [
  { value: 'epub', label: 'EPUB' },
  { value: 'pdf', label: 'PDF' },
  { value: 'mobi', label: 'MOBI' },
  { value: 'azw3', label: 'AZW3' },
  { value: 'fb2', label: 'FB2' },
  { value: 'any', label: 'Any format' },
];

function Section({ title, children, aside }: { title: string; children: React.ReactNode; aside?: React.ReactNode }) {
  return (
    <section className="rounded-xl border border-gray-200 dark:border-gray-700 overflow-hidden">
      <div className="flex items-center justify-between gap-3 px-4 py-3 bg-gray-50 dark:bg-gray-800/60 border-b border-gray-200 dark:border-gray-700">
        <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100 uppercase tracking-wider">{title}</h3>
        {aside}
      </div>
      <div className="p-4 space-y-4">{children}</div>
    </section>
  );
}

function TestLine({ t }: { t?: SourceTest }) {
  if (!t) return null;
  return (
    <p className={`text-sm ${t.ok ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}`} role="status">
      {t.ok ? '✓ ' : '✗ '}
      {t.message}
    </p>
  );
}

const label = 'block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5';
const hint = 'text-xs text-gray-500 dark:text-gray-400 mt-1';

export function EbooksTab({ onSuccess, onError }: Props) {
  const { settings, draft, setDraft, busy, tests, signIn, signOut, test, save, dirty } = useEbooksSettings(onSuccess, onError);

  if (!draft || !settings) {
    return <div className="text-sm text-gray-500 dark:text-gray-400">Loading…</div>;
  }
  const set = (patch: Partial<typeof draft>) => setDraft({ ...draft, ...patch });

  return (
    <div className="space-y-6 max-w-3xl">
      <div>
        <h2 className="text-xl font-semibold text-gray-900 dark:text-gray-100 mb-2">Ebooks</h2>
        <p className="text-sm text-gray-600 dark:text-gray-400">
          Search ebooks on Z-Library and Library Genesis, download them into ReadMeABook and save them on a device from the{' '}
          <strong>Ebooks</strong> page. Files are kept for the number of days set below. This is separate from the
          E-book Sidecar, which adds ebooks next to audiobooks.
        </p>
      </div>

      <Section title="Z-Library account (required)">
        <ZlibAccountBox configured={settings.zlib.configured} email={settings.zlib.email} busy={busy} test={tests?.zlibrary} onSignIn={signIn} onSignOut={signOut} />
        {!settings.zlib.configured && (
          <p className={hint}>
            Create a free account at z-library.sk, then sign in here. Free accounts can download about 10 books a day;
            Library Genesis has no limit and is tried first when it has the same file.
          </p>
        )}
      </Section>

      <Section
        title="Ebook downloads"
        aside={
          <label className="inline-flex items-center gap-2 text-sm font-medium text-gray-800 dark:text-gray-200 normal-case tracking-normal cursor-pointer">
            <input
              type="checkbox"
              className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
              checked={draft.enabled}
              disabled={!settings.zlib.configured}
              onChange={(e) => set({ enabled: e.target.checked })}
              aria-label="Turn on ebook downloads"
            />
            On
          </label>
        }
      >
        {!settings.zlib.configured && <p className="text-sm text-amber-700 dark:text-amber-400">Sign in to Z-Library to turn this on.</p>}
        <div className="grid gap-4 sm:grid-cols-3">
          <div>
            <label className={label} htmlFor="ebooks-retention">Keep files for (days)</label>
            <Input
              id="ebooks-retention"
              type="number"
              min={0}
              max={3650}
              value={String(draft.retentionDays)}
              onChange={(e) => set({ retentionDays: Math.max(0, Math.min(3650, Number.parseInt(e.target.value || '0', 10) || 0)) })}
            />
            <p className={hint}>0 = keep until deleted by hand.</p>
          </div>
          <div>
            <label className={label} htmlFor="ebooks-format">Preferred format</label>
            <select
              id="ebooks-format"
              value={draft.format}
              onChange={(e) => set({ format: e.target.value })}
              className="block w-full rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-4 py-2 text-base text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2"
            >
              {FORMATS.map((f) => (
                <option key={f.value} value={f.value}>{f.label}</option>
              ))}
            </select>
            <p className={hint}>Users can change it per search.</p>
          </div>
          <div>
            <label className={label} htmlFor="ebooks-language">Preferred language</label>
            <Input id="ebooks-language" placeholder="e.g. english" value={draft.language} onChange={(e) => set({ language: e.target.value })} />
            <p className={hint}>Ranked first; empty = any.</p>
          </div>
        </div>
      </Section>

      <Section
        title="Library Genesis"
        aside={
          <label className="inline-flex items-center gap-2 text-sm font-medium text-gray-800 dark:text-gray-200 normal-case tracking-normal cursor-pointer">
            <input
              type="checkbox"
              className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
              checked={draft.libgen.enabled}
              onChange={(e) => set({ libgen: { ...draft.libgen, enabled: e.target.checked } })}
              aria-label="Use Library Genesis"
            />
            On
          </label>
        }
      >
        <p className="text-sm text-gray-600 dark:text-gray-400">No account and no daily limit. Searched together with Z-Library.</p>
      </Section>

      <details className="rounded-xl border border-gray-200 dark:border-gray-700 px-4 py-3">
        <summary className="text-sm font-medium text-gray-800 dark:text-gray-200 cursor-pointer">Mirrors (advanced)</summary>
        <div className="space-y-4 mt-4">
          <div>
            <label className={label} htmlFor="zlib-domains">Z-Library domains</label>
            <Input id="zlib-domains" className="font-mono text-xs" placeholder={settings.zlib.defaultDomains} value={draft.zlib.domains} onChange={(e) => set({ zlib: { ...draft.zlib, domains: e.target.value } })} />
          </div>
          <div>
            <label className={label} htmlFor="libgen-domains">Library Genesis domains</label>
            <Input id="libgen-domains" className="font-mono text-xs" placeholder={settings.libgen.defaultDomains} value={draft.libgen.domains} onChange={(e) => set({ libgen: { ...draft.libgen, domains: e.target.value } })} />
          </div>
          <p className={hint}>Tried in order; the next one is used when a domain doesn&apos;t answer. Empty = the built-in list shown.</p>
        </div>
      </details>

      <div className="flex flex-wrap items-center gap-3">
        <Button variant="primary" onClick={save} disabled={!dirty || busy === 'save'}>
          {busy === 'save' ? 'Saving…' : 'Save'}
        </Button>
        <Button variant="secondary" onClick={test} disabled={busy === 'test'}>
          {busy === 'test' ? 'Testing…' : 'Test sources'}
        </Button>
        {dirty && <span className="text-xs text-gray-500 dark:text-gray-400">Unsaved changes</span>}
      </div>
      {tests && (
        <div className="space-y-1" data-testid="ebook-source-tests">
          {tests.zlibrary && (<div><span className="text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase">Z-Library</span><TestLine t={tests.zlibrary} /></div>)}
          {tests.libgen && (<div><span className="text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase">Library Genesis</span><TestLine t={tests.libgen} /></div>)}
        </div>
      )}
    </div>
  );
}
