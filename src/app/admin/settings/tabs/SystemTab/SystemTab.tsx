/**
 * Component: System tab — in-place update, rollback, backup and restore (fork)
 * Documentation: documentation/features/self-update.md
 */

'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { ConfirmDialog } from '@/app/admin/components/ConfirmDialog';
import { fetchWithAuth } from '@/lib/utils/api';

interface Build { appVersion?: string; commit?: string; buildDate?: string }
interface Latest { tag: string; commit: string; buildDate: string; url: string; notes: string }
interface Status {
  state?: 'idle' | 'running' | 'done' | 'failed';
  action?: 'update' | 'rollback' | 'backup' | 'restore';
  step?: string | null;
  message?: string | null;
  error?: string | null;
  progress?: { done: number; total: number } | null;
  log?: string[];
  rollbackAvailable?: boolean;
  backupReadyAt?: string;
}
interface Info {
  repo: string;
  installed: Build | null;
  latest: Latest | null;
  latestError: string | null;
  updateAvailable: boolean;
  helper: { available: boolean };
  docker?: boolean;
  status: Status;
}

const STEP_LABEL: Record<string, string> = {
  check: 'Checking the release',
  download: 'Downloading',
  extract: 'Unpacking and checking',
  backup: 'Backing up',
  install: 'Installing',
  migrate: 'Updating the database',
  start: 'Starting the new version',
  rollback: 'Going back to the previous version',
  restore: 'Restoring',
};

const short = (c?: string) => (c ? c.slice(0, 7) : 'unknown');
const day = (d?: string) => (d && !Number.isNaN(Date.parse(d)) ? new Date(d).toLocaleString() : 'unknown date');

type Pending = null | 'update' | 'rollback' | 'backup' | 'restore';

async function errorText(res: Response) {
  return ((await res.json().catch(() => ({}))) as { error?: string }).error || `HTTP ${res.status}`;
}

async function downloadBackup() {
  const res = await fetchWithAuth('/api/admin/system/backup?download=1');
  if (!res.ok) throw new Error(await errorText(res));
  const blob = await res.blob();
  const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') || '')?.[1] || 'readmeabook-backup.tar.gz';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}

export function SystemTab() {
  const [info, setInfo] = useState<Info | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The task this page started and is waiting for */
  const [pending, setPending] = useState<Pending>(null);
  const [confirm, setConfirm] = useState<null | 'update' | 'rollback' | 'restore'>(null);
  const [restoreFile, setRestoreFile] = useState<File | null>(null);
  const [uploadPct, setUploadPct] = useState<number | null>(null);
  const [offline, setOffline] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const pendingRef = useRef<Pending>(null);
  const latestRef = useRef<Pick<Info, 'latest' | 'latestError' | 'updateAvailable'> | null>(null);

  const finish = useCallback((message?: string) => {
    pendingRef.current = null;
    setPending(null);
    if (message) setError(message);
  }, []);

  /** Loads the status; on a finished task this page waits for, completes it (download, refresh) */
  const load = useCallback(async (check: boolean) => {
    try {
      const res = await fetchWithAuth(`/api/admin/system/update${check ? '' : '?check=0'}`);
      if (!res.ok) throw new Error(await errorText(res));
      let data = (await res.json()) as Info;
      if (check) latestRef.current = { latest: data.latest, latestError: data.latestError, updateAvailable: data.updateAvailable };
      else if (latestRef.current) data = { ...data, ...latestRef.current, updateAvailable: latestRef.current.latest ? data.updateAvailable : latestRef.current.updateAvailable };
      setOffline(false);
      setInfo(data);

      const wait = pendingRef.current;
      const st = data.status;
      if (wait && st.action === wait && st.state !== 'running') {
        if (st.state === 'failed') finish();
        else if (wait === 'backup') {
          try { await downloadBackup(); finish(); } catch (e) { finish(e instanceof Error ? e.message : String(e)); }
        } else {
          finish();
          if (wait === 'update' || wait === 'rollback') void load(true);
        }
      }
    } catch (e) {
      // While ReadMeABook restarts during an update it doesn't answer: keep polling
      setOffline(true);
      setError((prev) => prev ?? (pendingRef.current ? null : e instanceof Error ? e.message : String(e)));
    }
  }, [finish]);

  useEffect(() => {
    const t = setTimeout(() => void load(true), 0);
    return () => clearTimeout(t);
  }, [load]);

  const running = info?.status.state === 'running' || offline || pending !== null;
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => void load(false), 2000);
    return () => clearInterval(t);
  }, [running, load]);

  async function begin(what: Exclude<Pending, null>, url: string, body?: object) {
    setError(null);
    setConfirm(null);
    pendingRef.current = what;
    setPending(what);
    try {
      const res = await fetchWithAuth(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      if (!res.ok) throw new Error(await errorText(res));
      await load(false);
    } catch (e) {
      finish(e instanceof Error ? e.message : String(e));
    }
  }

  /** XHR for upload progress (fetch has none) */
  function restore() {
    const file = restoreFile;
    setConfirm(null);
    if (!file) return;
    setError(null);
    pendingRef.current = 'restore';
    setPending('restore');
    setUploadPct(0);
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', '/api/admin/system/backup');
    const token = localStorage.getItem('accessToken');
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.setRequestHeader('Content-Type', 'application/gzip');
    xhr.upload.onprogress = (ev) => ev.lengthComputable && setUploadPct(Math.floor((ev.loaded / ev.total) * 100));
    xhr.onload = () => {
      setUploadPct(null);
      if (xhr.status === 202) {
        setRestoreFile(null);
        if (fileInput.current) fileInput.current.value = '';
        void load(false);
      } else {
        let message = `Upload failed (HTTP ${xhr.status})`;
        try { message = JSON.parse(xhr.responseText).error || message; } catch { /* keep */ }
        finish(message);
      }
    };
    xhr.onerror = () => { setUploadPct(null); finish('Upload failed (network error)'); };
    xhr.send(file);
  }

  if (!info && !error) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600" />
      </div>
    );
  }

  const st = info?.status;
  const helperOk = info?.helper.available ?? false;
  const pct = st?.progress && st.progress.total ? Math.floor((st.progress.done / st.progress.total) * 100) : null;

  return (
    <div className="space-y-8" data-testid="system-tab">
      <div>
        <h2 className="text-xl font-semibold text-gray-900 dark:text-gray-100">Version and updates</h2>
        <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
          Updates come from the fork&apos;s release builds on{' '}
          <a className="text-blue-600 dark:text-blue-400 hover:underline" href={`https://github.com/${info?.repo ?? 'vht24531/ReadMeABook'}/releases`} target="_blank" rel="noreferrer">GitHub</a>.
          The update replaces the program files inside this container and restarts ReadMeABook; your settings, requests and
          downloads stay. The database is backed up first, and if the new version doesn&apos;t start, the old one is put back.
        </p>
      </div>

      {error && <div className="p-3 rounded-lg bg-red-50 dark:bg-red-900/20 text-red-800 dark:text-red-200 text-sm">{error}</div>}

      {info && (
        <div className="grid gap-3 sm:grid-cols-2 text-sm">
          <div className="p-4 rounded-lg border border-gray-200 dark:border-gray-700">
            <div className="text-gray-500 dark:text-gray-400">Installed</div>
            <div className="font-mono text-gray-900 dark:text-gray-100" data-testid="installed-version">{short(info.installed?.commit)}</div>
            <div className="text-gray-500 dark:text-gray-400">{day(info.installed?.buildDate)}</div>
          </div>
          <div className="p-4 rounded-lg border border-gray-200 dark:border-gray-700">
            <div className="text-gray-500 dark:text-gray-400">Latest release</div>
            {info.latest ? (
              <>
                <div className="font-mono text-gray-900 dark:text-gray-100">
                  <a className="hover:underline" href={info.latest.url} target="_blank" rel="noreferrer">{short(info.latest.commit)}</a>
                </div>
                <div className="text-gray-500 dark:text-gray-400">{day(info.latest.buildDate)}</div>
              </>
            ) : (
              <div className="text-gray-500 dark:text-gray-400">{info.latestError ? `Couldn't check: ${info.latestError}` : 'No release found'}</div>
            )}
          </div>
        </div>
      )}

      {!helperOk && info && (
        <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-900/20 text-amber-800 dark:text-amber-200 text-sm">
          The update helper isn&apos;t running in this container, so updates, backup and restore are unavailable here.
          Containers created from images older than this feature don&apos;t have it.
        </div>
      )}

      {info?.docker && (
        <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-900/20 text-amber-800 dark:text-amber-200 text-sm">
          This runs in Docker: update by pulling the new image (<code>docker compose pull &amp;&amp; docker compose up -d</code>).
          An update from here is lost when the container is recreated from its image.
        </div>
      )}

      {info && !running && (
        <div className="flex flex-wrap items-center gap-3">
          {info.updateAvailable ? (
            <Button variant="primary" disabled={!helperOk} onClick={() => setConfirm('update')} data-testid="update-button">Update to {short(info.latest?.commit)}</Button>
          ) : (
            <span className="text-sm text-green-700 dark:text-green-400">
              {!info.latest ? '' : info.latest.commit.startsWith(short(info.installed?.commit)) ? '✓ Up to date' : '✓ This build is newer than the latest release'}
            </span>
          )}
          <Button variant="outline" onClick={() => void load(true)}>Check again</Button>
          {st?.rollbackAvailable && (
            <Button variant="outline" disabled={!helperOk} onClick={() => setConfirm('rollback')}>Go back to the previous version</Button>
          )}
        </div>
      )}

      {info?.updateAvailable && info.latest?.notes && !running && (
        <details className="text-sm">
          <summary className="cursor-pointer text-gray-700 dark:text-gray-300">What&apos;s new</summary>
          <pre className="mt-2 whitespace-pre-wrap text-gray-600 dark:text-gray-400 font-sans">{info.latest.notes}</pre>
        </details>
      )}

      {st && (st.state === 'running' || offline) && (
        <div className="p-4 rounded-lg border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-900/20 text-sm space-y-2" data-testid="maintenance-progress">
          <div className="font-medium text-blue-900 dark:text-blue-100">
            {offline ? 'ReadMeABook is restarting…' : `${STEP_LABEL[st.step ?? ''] ?? 'Working'}${pct !== null && st.step === 'download' ? `: ${pct}%` : '…'}`}
          </div>
          {pct !== null && st.step === 'download' && (
            <div className="h-2 rounded bg-blue-100 dark:bg-blue-950 overflow-hidden"><div className="h-2 bg-blue-600" style={{ width: `${pct}%` }} /></div>
          )}
          <p className="text-blue-800 dark:text-blue-200">This page keeps checking; it can take a few minutes. Don&apos;t stop the container meanwhile.</p>
        </div>
      )}

      {st?.state === 'done' && st.message && !running && (
        <div className="p-3 rounded-lg bg-green-50 dark:bg-green-900/20 text-green-800 dark:text-green-200 text-sm">{st.message}</div>
      )}
      {st?.state === 'failed' && st.error && !running && (
        <div className="p-3 rounded-lg bg-red-50 dark:bg-red-900/20 text-red-800 dark:text-red-200 text-sm">{st.error}</div>
      )}
      {st?.log && st.log.length > 0 && (
        <details className="text-xs">
          <summary className="cursor-pointer text-gray-600 dark:text-gray-400">Log of the last task</summary>
          <pre className="mt-2 p-3 rounded bg-gray-50 dark:bg-gray-900 text-gray-700 dark:text-gray-300 whitespace-pre-wrap">{st.log.join('\n')}</pre>
        </details>
      )}

      <div className="pt-6 border-t border-gray-200 dark:border-gray-700 space-y-4">
        <div>
          <h2 className="text-xl font-semibold text-gray-900 dark:text-gray-100">Backup and restore</h2>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
            The backup holds all settings, users, requests and history, the keys that unlock the stored API keys, and the
            bundled Prowlarr&apos;s settings and indexers. Books and downloads are not in it. Keep it private: it contains secrets.
            Restoring it into a new container (also one created from a newer image) brings everything back.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="outline" disabled={!helperOk || running} onClick={() => void begin('backup', '/api/admin/system/backup')}>
            {pending === 'backup' ? 'Creating backup…' : 'Download backup'}
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <input
            ref={fileInput}
            type="file"
            accept=".tar.gz,.tgz,application/gzip"
            disabled={!helperOk || running}
            onChange={(e) => setRestoreFile(e.target.files?.[0] ?? null)}
            className="text-sm text-gray-700 dark:text-gray-300"
            data-testid="restore-file"
          />
          <Button variant="danger" disabled={!helperOk || running || !restoreFile} onClick={() => setConfirm('restore')}>Restore backup</Button>
          {uploadPct !== null && <span className="text-sm text-gray-600 dark:text-gray-400">Uploading {uploadPct}%</span>}
        </div>
      </div>

      <ConfirmDialog
        isOpen={confirm === 'update'}
        onCancel={() => setConfirm(null)}
        onConfirm={() => void begin('update', '/api/admin/system/update', { action: 'update' })}
        title="Update ReadMeABook?"
        message={`ReadMeABook restarts with ${short(info?.latest?.commit)} and is unavailable for a minute or two. Running downloads continue afterwards.`}
        confirmLabel="Update"
        confirmVariant="primary"
      />
      <ConfirmDialog
        isOpen={confirm === 'rollback'}
        onCancel={() => setConfirm(null)}
        onConfirm={() => void begin('rollback', '/api/admin/system/update', { action: 'rollback' })}
        title="Go back to the previous version?"
        message="The previous version comes back with the database as it was right before the update. Changes since the update (new requests, settings) are lost."
        confirmLabel="Go back"
      />
      <ConfirmDialog
        isOpen={confirm === 'restore'}
        onCancel={() => setConfirm(null)}
        onConfirm={restore}
        title="Restore this backup?"
        message={`All current settings, users and requests are replaced by the ones in ${restoreFile?.name ?? 'the backup'}. ReadMeABook restarts and you may have to log in again.`}
        confirmLabel="Restore"
      />
    </div>
  );
}
