/**
 * Component: Ebooks page hooks (fork)
 * Documentation: documentation/features/ebook-downloads.md
 */

'use client';

import useSWR from 'swr';
import { authenticatedFetcher, fetchWithAuth } from '@/lib/utils/api';

export interface EbookResultSource {
  source: 'zlibrary' | 'libgen';
  ref: { id: number; hash: string } | { md5: string };
}

export interface EbookResult {
  key: string;
  title: string;
  author: string;
  format: string;
  sizeBytes?: number;
  language?: string;
  year?: number;
  publisher?: string;
  coverUrl?: string;
  identifiers: string[];
  sources: EbookResultSource[];
  score: number;
}

export interface SourceStatus {
  ok: boolean;
  count: number;
  error?: string;
  kind?: string;
}

export interface EbookSearchResponse {
  query: string;
  format: string;
  results: EbookResult[];
  sources: Partial<Record<'zlibrary' | 'libgen', SourceStatus>>;
}

export interface EbookDownload {
  id: string;
  title: string;
  author: string;
  format: string;
  sizeBytes: number | null;
  language: string | null;
  year: number | null;
  coverUrl: string | null;
  source: string;
  sourceLabel: string;
  status: 'queued' | 'downloading' | 'ready' | 'failed' | string;
  progress: number;
  errorMessage: string | null;
  createdAt: string;
  completedAt: string | null;
  expiresAt: string | null;
  user?: { id: string; name: string };
}

export interface EbookStatus {
  enabled: boolean;
  canDownload: boolean;
  retentionDays: number;
  format: string;
}

export function useEbookFeature(enabled = true) {
  const { data, error, isLoading } = useSWR<EbookStatus>(enabled ? '/api/ebooks/status' : null, authenticatedFetcher, {
    revalidateOnFocus: false,
  });
  return { status: data, error, isLoading };
}

export function useEbookSearch(query: string, format: string) {
  const key = query.trim().length >= 2 ? `/api/ebooks/search?q=${encodeURIComponent(query.trim())}&format=${encodeURIComponent(format)}` : null;
  const { data, error, isLoading } = useSWR<EbookSearchResponse>(key, authenticatedFetcher, {
    revalidateOnFocus: false,
    revalidateIfStale: false,
    shouldRetryOnError: false,
  });
  return { data, error: error as (Error & { status?: number }) | undefined, isLoading: !!key && isLoading };
}

export function useEbookDownloads() {
  const { data, error, isLoading, mutate } = useSWR<{ downloads: EbookDownload[]; retentionDays: number }>(
    '/api/ebooks/downloads',
    authenticatedFetcher,
    {
      // Poll while something is downloading
      refreshInterval: (d) => (d?.downloads?.some((x) => x.status === 'queued' || x.status === 'downloading') ? 2000 : 0),
    }
  );
  return { downloads: data?.downloads ?? [], retentionDays: data?.retentionDays, error, isLoading, mutate };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- JSON from our own routes
type Json = Record<string, any>;

async function jsonOrError(res: Response): Promise<Json> {
  let body: Json = {};
  try {
    body = await res.json();
  } catch {
    body = {};
  }
  if (!res.ok) throw new Error(body.error || body.message || `HTTP ${res.status}`);
  return body;
}

/** Same title + author, other files: tried in order when the chosen file can't be fetched */
export function alternativesFor(chosen: EbookResult, all: EbookResult[]): EbookResult[] {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const t = norm(chosen.title);
  const a = norm(chosen.author).split(' ')[0] ?? '';
  return all
    .filter((r) => r.key !== chosen.key && r.format === chosen.format && norm(r.title) === t && (!a || norm(r.author).includes(a)))
    .slice(0, 3);
}

function strip(r: EbookResult) {
  return {
    title: r.title,
    author: r.author,
    format: r.format,
    ...(r.sizeBytes ? { sizeBytes: r.sizeBytes } : {}),
    ...(r.language ? { language: r.language } : {}),
    ...(r.year ? { year: r.year } : {}),
    ...(r.coverUrl?.startsWith('https://') ? { coverUrl: r.coverUrl } : {}),
    sources: r.sources,
  };
}

export async function startEbookDownload(result: EbookResult, alternatives: EbookResult[]): Promise<EbookDownload> {
  const res = await fetchWithAuth('/api/ebooks/downloads', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ result: strip(result), alternatives: alternatives.map(strip) }),
  });
  return (await jsonOrError(res)).download;
}

export async function deleteEbookDownload(id: string): Promise<void> {
  await jsonOrError(await fetchWithAuth(`/api/ebooks/downloads/${id}`, { method: 'DELETE' }));
}

export async function retryEbookDownload(id: string): Promise<void> {
  await jsonOrError(
    await fetchWithAuth(`/api/ebooks/downloads/${id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'retry' }),
    })
  );
}

/** Asks for a short-lived link, then lets the browser save the file */
export async function saveEbookToDevice(id: string): Promise<void> {
  const { url } = await jsonOrError(await fetchWithAuth(`/api/ebooks/downloads/${id}/file`, { method: 'POST' }));
  const a = document.createElement('a');
  a.href = url;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export function formatBytes(n?: number | null): string {
  if (!n) return '';
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / (1024 * 1024)).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}
