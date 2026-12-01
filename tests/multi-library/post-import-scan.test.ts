/**
 * Component: Multi-library post-import scan (fork)
 * Documentation: documentation/features/multi-library.md
 *
 * An audiobook for an extra library scans that library; the primary, an unknown id and every
 * ebook keep the old target.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RMABLogger } from '@/lib/utils/logger';

const libraryServiceMock = vi.hoisted(() => ({ triggerLibraryScan: vi.fn() }));
const values = vi.hoisted(() => ({} as Record<string, string>));

vi.mock('@/lib/services/library', () => ({ getLibraryService: async () => libraryServiceMock }));
vi.mock('@/lib/services/config.service', () => ({
  getConfigService: () => ({
    get: async (key: string) => values[key] ?? null,
    getBackendMode: async () => 'audiobookshelf',
  }),
}));
vi.mock('@/lib/utils/media-dir', () => ({ getMediaDir: async () => '/media/audiobooks' }));

const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } as unknown as RMABLogger;

beforeEach(() => {
  vi.clearAllMocks();
  libraryServiceMock.triggerLibraryScan.mockResolvedValue(undefined);
  Object.assign(values, {
    'audiobookshelf.trigger_scan_after_import': 'true',
    'audiobookshelf.library_id': 'abs-main',
    'audiobookshelf.ebook_library_id': 'abs-ebooks',
    'audiobookshelf.extra_libraries': JSON.stringify([{ id: 'abs-kids', name: 'Kids', mediaDir: '/media/kids' }]),
  });
});

async function scan(kind: 'audiobook' | 'ebook', target?: string | null) {
  const { triggerScanAfterImport } = await import('@/lib/processors/post-import-scan');
  await triggerScanAfterImport(kind, logger, target);
  return libraryServiceMock.triggerLibraryScan.mock.calls.map((c) => c[0]);
}

describe('post-import scan with extra libraries', () => {
  it('scans the extra library an audiobook went to', async () => {
    expect(await scan('audiobook', 'abs-kids')).toEqual(['abs-kids']);
  });

  it('scans the main library for the primary or no target', async () => {
    expect(await scan('audiobook', null)).toEqual(['abs-main']);
    vi.clearAllMocks();
    expect(await scan('audiobook')).toEqual(['abs-main']);
  });

  it('a removed library falls back to the main library', async () => {
    expect(await scan('audiobook', 'abs-removed')).toEqual(['abs-main']);
  });

  it('ebooks keep the ebook library whatever the target', async () => {
    expect(await scan('ebook', 'abs-kids')).toEqual(['abs-ebooks']);
  });
});
