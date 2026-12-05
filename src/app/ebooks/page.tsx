/**
 * Component: Ebooks page (fork)
 * Documentation: documentation/features/ebook-downloads.md
 *
 * Search Z-Library + Library Genesis, download a file into ReadMeABook, save it on this device.
 * "My ebooks" lists the user's downloads (admins: everyone's) with progress, expiry and Delete.
 */

'use client';

import { useEffect, useMemo, useState } from 'react';
import { Header } from '@/components/layout/Header';
import { ProtectedRoute } from '@/components/auth/ProtectedRoute';
import { ToastProvider, useToast } from '@/components/ui/Toast';
import { useAuth } from '@/contexts/AuthContext';
import { EbookResultCard } from '@/components/ebooks/EbookResultCard';
import { EbookDownloadItem } from '@/components/ebooks/EbookDownloadItem';
import {
  alternativesFor,
  deleteEbookDownload,
  retryEbookDownload,
  saveEbookToDevice,
  startEbookDownload,
  useEbookDownloads,
  useEbookFeature,
  useEbookSearch,
} from '@/lib/hooks/useEbooks';

const FORMATS = ['epub', 'pdf', 'mobi', 'azw3', 'fb2', 'any'];
const SOURCE_NAMES: Record<string, string> = { zlibrary: 'Z-Library', libgen: 'Library Genesis' };

/** Same title + format + size = the file already in My ebooks */
function sig(title: string, format: string, size?: number | null): string {
  return `${title.toLowerCase().trim()}|${format}|${size ?? ''}`;
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function EbooksContent() {
  const { user } = useAuth();
  const toast = useToast();
  const { status, isLoading: statusLoading } = useEbookFeature(!!user);
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  const [format, setFormat] = useState<string | null>(null);
  const fmt = format ?? status?.format ?? 'epub';
  const { data, error, isLoading } = useEbookSearch(status?.enabled && status.canDownload ? query : '', fmt);
  const { downloads, mutate } = useEbookDownloads();
  const [busy, setBusy] = useState<string | null>(null);
  const [added, setAdded] = useState<Set<string>>(new Set());

  useEffect(() => {
    const t = setTimeout(() => setQuery(input), 600);
    return () => clearTimeout(t);
  }, [input]);

  const downloadedKeys = useMemo(
    () => new Set(downloads.filter((d) => d.status !== 'failed').map((d) => sig(d.title, d.format, d.sizeBytes))),
    [downloads]
  );

  const failedSources = useMemo(
    () => Object.entries(data?.sources ?? {}).filter(([, s]) => s && !s.ok),
    [data]
  );

  if (statusLoading || !status) {
    return <main className="container mx-auto px-4 py-8 max-w-5xl text-sm text-gray-500">Loading…</main>;
  }
  if (!status.enabled || !status.canDownload) {
    return (
      <main className="container mx-auto px-4 py-16 max-w-xl text-center space-y-2">
        <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">Ebooks</h1>
        <p className="text-gray-600 dark:text-gray-400">
          {!status.enabled
            ? user?.role === 'admin'
              ? 'Ebook downloads are off. Turn them on in Admin → Settings → Ebooks.'
              : 'Ebook downloads are not turned on.'
            : 'Your account may not download files. Ask an admin for download access.'}
        </p>
      </main>
    );
  }

  const download = async (key: string) => {
    const r = data?.results.find((x) => x.key === key);
    if (!r) return;
    setBusy(key);
    try {
      await startEbookDownload(r, alternativesFor(r, data!.results));
      setAdded((s) => new Set(s).add(key));
      toast.success(`Downloading “${r.title}”`);
      await mutate();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const act = async (id: string, fn: () => Promise<void>, ok?: string) => {
    setBusy(id);
    try {
      await fn();
      if (ok) toast.success(ok);
      await mutate();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const showOwner = user?.role === 'admin' && downloads.some((d) => d.user && d.user.id !== user.id);

  return (
    <main className="container mx-auto px-4 py-8 max-w-6xl space-y-6">
      <div className="space-y-1">
        <h1 className="text-3xl font-bold text-gray-900 dark:text-gray-100">Ebooks</h1>
        <p className="text-sm text-gray-600 dark:text-gray-400">
          Search Z-Library and Library Genesis. Downloaded files stay here
          {status.retentionDays > 0 ? ` for ${status.retentionDays} days` : ' until you delete them'}; save them on any device.
        </p>
      </div>
      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_360px]">
        <section className="space-y-5 min-w-0 order-2 lg:order-1">
          <form onSubmit={(e) => { e.preventDefault(); setQuery(input); }} className="flex flex-col sm:flex-row gap-2">
            <div className="relative flex-1">
              <svg className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden>
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
              </svg>
              <input
                type="search"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder="Title, author or ISBN"
                aria-label="Search ebooks"
                spellCheck={false}
                autoComplete="off"
                className="w-full pl-10 pr-3 py-3 rounded-xl border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 focus:ring-2 focus:ring-blue-500 focus:border-transparent"
              />
            </div>
            <select
              value={fmt}
              onChange={(e) => setFormat(e.target.value)}
              aria-label="Format"
              className="sm:w-36 px-3 py-3 rounded-xl border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100"
            >
              {FORMATS.map((f) => (
                <option key={f} value={f}>{f === 'any' ? 'Any format' : f.toUpperCase()}</option>
              ))}
            </select>
          </form>

          {failedSources.length > 0 && (
            <div className="rounded-lg border border-amber-200 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-500/10 px-3 py-2 text-sm text-amber-800 dark:text-amber-300" role="status">
              {failedSources.map(([id, s]) => (
                <p key={id}>{SOURCE_NAMES[id] ?? id}: {s!.error}</p>
              ))}
            </div>
          )}
          {error && <p className="text-sm text-red-600 dark:text-red-400">{errorMessage(error)}</p>}
          {isLoading && (
            <ul className="grid gap-3 sm:grid-cols-2" aria-busy>
              {Array.from({ length: 4 }).map((_, i) => (
                <li key={i} className="h-28 rounded-xl bg-gray-100 dark:bg-white/[0.04] animate-pulse" />
              ))}
            </ul>
          )}
          {!isLoading && data && (
            data.results.length ? (
              <>
                <p className="text-xs text-gray-500 dark:text-gray-400">{data.results.length} {data.results.length === 1 ? 'result' : 'results'}</p>
                <ul className="grid gap-3 sm:grid-cols-2">
                  {data.results.map((r) => (
                    <EbookResultCard key={r.key} result={r} busy={busy === r.key} queued={added.has(r.key) || downloadedKeys.has(sig(r.title, r.format, r.sizeBytes))} onDownload={() => download(r.key)} />
                  ))}
                </ul>
              </>
            ) : (
              <p className="text-sm text-gray-500 dark:text-gray-400 py-8 text-center">
                No {fmt === 'any' ? '' : fmt.toUpperCase() + ' '}files found{fmt !== 'any' ? '. Try “Any format”.' : '.'}
              </p>
            )
          )}
        </section>

        <aside className={`space-y-3 lg:sticky lg:top-4 self-start order-1 lg:order-2 ${downloads.length === 0 ? 'hidden lg:block' : ''}`} aria-label="My ebooks">
          <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100 uppercase tracking-wider">
            {user?.role === 'admin' ? 'Downloaded ebooks' : 'My ebooks'}
          </h2>
          {downloads.length === 0 ? (
            <p className="text-sm text-gray-500 dark:text-gray-400">Nothing yet. Pick a file on the left.</p>
          ) : (
            <ul className="space-y-2">
              {downloads.map((d) => (
                <EbookDownloadItem
                  key={d.id}
                  item={d}
                  showOwner={!!showOwner}
                  busy={busy === d.id}
                  onSave={() => act(d.id, () => saveEbookToDevice(d.id))}
                  onRetry={() => act(d.id, () => retryEbookDownload(d.id), 'Trying again')}
                  onDelete={() => {
                    if (window.confirm(`Delete “${d.title}” from ReadMeABook?`)) void act(d.id, () => deleteEbookDownload(d.id), 'Deleted');
                  }}
                />
              ))}
            </ul>
          )}
        </aside>
      </div>
    </main>
  );
}

export default function EbooksPage() {
  return (
    <ProtectedRoute>
      <ToastProvider>
        <div className="min-h-screen">
          <Header />
          <EbooksContent />
        </div>
      </ToastProvider>
    </ProtectedRoute>
  );
}
