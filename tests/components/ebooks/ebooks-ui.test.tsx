// @vitest-environment jsdom
/**
 * Ebooks UI (fork): result card and "My ebooks" item.
 */

import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { EbookResultCard } from '@/components/ebooks/EbookResultCard';
import { EbookDownloadItem } from '@/components/ebooks/EbookDownloadItem';
import { alternativesFor, formatBytes, type EbookDownload, type EbookResult } from '@/lib/hooks/useEbooks';

const result = (over: Partial<EbookResult> = {}): EbookResult => ({
  key: 'md5:1',
  title: 'The Martian',
  author: 'Andy Weir',
  format: 'epub',
  sizeBytes: 427164,
  language: 'english',
  year: 2011,
  identifiers: [],
  sources: [{ source: 'libgen', ref: { md5: 'a'.repeat(32) } }, { source: 'zlibrary', ref: { id: 1, hash: 'h' } }],
  score: 90,
  ...over,
});

const item = (over: Partial<EbookDownload> = {}): EbookDownload => ({
  id: 'id-1',
  title: 'The Martian',
  author: 'Andy Weir',
  format: 'epub',
  sizeBytes: 427164,
  language: 'english',
  year: 2011,
  coverUrl: null,
  source: 'zlibrary',
  sourceLabel: 'Z-Library',
  status: 'ready',
  progress: 100,
  errorMessage: null,
  createdAt: new Date().toISOString(),
  completedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 14 * 86_400_000 - 1000).toISOString(),
  ...over,
});

describe('EbookResultCard', () => {
  it('shows format, year, language, size and both sources; Download calls back', () => {
    const onDownload = vi.fn();
    render(<ul><EbookResultCard result={result()} busy={false} queued={false} onDownload={onDownload} /></ul>);
    expect(screen.getByText('epub')).toBeTruthy();
    expect(screen.getByText('2011 · English · 417 KB')).toBeTruthy();
    expect(screen.getByText('Library Genesis + Z-Library')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    expect(onDownload).toHaveBeenCalledTimes(1);
  });

  it('a file already in My ebooks cannot be added twice', () => {
    render(<ul><EbookResultCard result={result()} busy={false} queued onDownload={vi.fn()} /></ul>);
    const b = screen.getByRole('button', { name: 'In My ebooks' }) as HTMLButtonElement;
    expect(b.disabled).toBe(true);
  });
});

describe('EbookDownloadItem', () => {
  const handlers = () => ({ onSave: vi.fn(), onDelete: vi.fn(), onRetry: vi.fn() });

  it('ready: Save to device, expiry, source', () => {
    const h = handlers();
    render(<ul><EbookDownloadItem item={item()} showOwner={false} busy={false} {...h} /></ul>);
    expect(screen.getByText('Ready')).toBeTruthy();
    expect(screen.getByText(/Deleted in 14 days/)).toBeTruthy();
    expect(screen.getByText(/Z-Library/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Save to device/ }));
    expect(h.onSave).toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('downloading: progress, no Save', () => {
    render(<ul><EbookDownloadItem item={item({ status: 'downloading', progress: 42, expiresAt: null })} showOwner={false} busy={false} {...handlers()} /></ul>);
    expect(screen.getByText('Downloading 42%')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Save to device/ })).toBeNull();
  });

  it('failed: reason and Retry', () => {
    const h = handlers();
    render(<ul><EbookDownloadItem item={item({ status: 'failed', errorMessage: 'Z-Library: daily download limit reached', expiresAt: null })} showOwner={false} busy={false} {...h} /></ul>);
    expect(screen.getByText('Failed')).toBeTruthy();
    expect(screen.getByText('Z-Library: daily download limit reached')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(h.onRetry).toHaveBeenCalled();
  });

  it('admins see whose download it is; kept files show no expiry', () => {
    render(<ul><EbookDownloadItem item={item({ user: { id: 'u2', name: 'reader' }, expiresAt: null })} showOwner busy={false} {...handlers()} /></ul>);
    expect(screen.getByText(/for reader/)).toBeTruthy();
    expect(screen.queryByText(/Deleted in/)).toBeNull();
  });

  it('Delete calls back', () => {
    const h = handlers();
    render(<ul><EbookDownloadItem item={item()} showOwner={false} busy={false} {...h} /></ul>);
    fireEvent.click(screen.getByRole('button', { name: 'Delete The Martian' }));
    expect(h.onDelete).toHaveBeenCalled();
  });
});

describe('helpers', () => {
  it('alternatives: same title/author/format, not the chosen one, at most 3', () => {
    const chosen = result({ key: 'a' });
    const all = [chosen, result({ key: 'b' }), result({ key: 'c', format: 'pdf' }), result({ key: 'd', title: 'Artemis' }), result({ key: 'e' }), result({ key: 'f' }), result({ key: 'g' })];
    expect(alternativesFor(chosen, all).map((r) => r.key)).toEqual(['b', 'e', 'f']);
  });

  it('formats sizes', () => {
    expect(formatBytes(427164)).toBe('417 KB');
    expect(formatBytes(9.4 * 1024 * 1024)).toBe('9.4 MB');
    expect(formatBytes(12 * 1024 * 1024)).toBe('12 MB');
    expect(formatBytes(null)).toBe('');
  });
});
