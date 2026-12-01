/**
 * Component: Target library resolution (multi-library, fork)
 * Documentation: documentation/features/multi-library.md
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const config = vi.hoisted(() => ({ values: {} as Record<string, string | null>, mode: 'audiobookshelf' }));
vi.mock('@/lib/services/config.service', () => ({
  getConfigService: () => ({
    get: async (key: string) => config.values[key] ?? null,
    getBackendMode: async () => config.mode,
  }),
}));
vi.mock('@/lib/utils/media-dir', () => ({ getMediaDir: async () => '/media/audiobooks' }));

import {
  allMediaDirs,
  extraMediaDirs,
  getTargetLibraries,
  isValidTargetLibrary,
  mediaDirForLibrary,
  parseExtraLibraries,
  resolveTargetLibrary,
  storedTargetLibraryId,
} from '@/lib/services/library/target-libraries';

const EXTRAS = JSON.stringify([
  { id: 'lib-kids', name: 'Kids', mediaDir: '/media/kids' },
  { id: 'lib-shared', name: '', mediaDir: '/media/shared/' },
]);

beforeEach(() => {
  config.mode = 'audiobookshelf';
  config.values = {
    'audiobookshelf.library_id': 'lib-main',
    'audiobookshelf.library_name': 'Adults',
    'audiobookshelf.extra_libraries': EXTRAS,
  };
});

describe('parseExtraLibraries', () => {
  it('keeps valid entries, normalizes folders, names fall back to the id', () => {
    expect(parseExtraLibraries(EXTRAS)).toEqual([
      { id: 'lib-kids', name: 'Kids', mediaDir: '/media/kids' },
      { id: 'lib-shared', name: 'lib-shared', mediaDir: '/media/shared' },
    ]);
  });

  it('drops junk and never throws', () => {
    expect(parseExtraLibraries('{nope')).toEqual([]);
    expect(parseExtraLibraries('{"a":1}')).toEqual([]);
    expect(parseExtraLibraries(JSON.stringify([null, { id: '' , mediaDir: '/x' }, { id: 'r', mediaDir: 'rel' }]))).toEqual([]);
    expect(parseExtraLibraries(null)).toEqual([]);
  });

  it('caps the list at 10', () => {
    const many = Array.from({ length: 15 }, (_, i) => ({ id: `l${i}`, mediaDir: `/m/${i}` }));
    expect(parseExtraLibraries(JSON.stringify(many))).toHaveLength(10);
  });
});

describe('getTargetLibraries', () => {
  it('primary first with media_dir, then the extras', async () => {
    expect(await getTargetLibraries()).toEqual([
      { id: 'lib-main', name: 'Adults', mediaDir: '/media/audiobooks', primary: true },
      { id: 'lib-kids', name: 'Kids', mediaDir: '/media/kids', primary: false },
      { id: 'lib-shared', name: 'lib-shared', mediaDir: '/media/shared', primary: false },
    ]);
  });

  it('an extra that repeats the primary id is dropped', async () => {
    config.values['audiobookshelf.extra_libraries'] = JSON.stringify([{ id: 'lib-main', mediaDir: '/media/x' }]);
    expect((await getTargetLibraries()).map((l) => l.id)).toEqual(['lib-main']);
  });

  it('Plex mode has the one library, extras ignored', async () => {
    config.mode = 'plex';
    config.values.plex_audiobook_library_id = '7';
    expect(await getTargetLibraries()).toEqual([{ id: '7', name: 'Library', mediaDir: '/media/audiobooks', primary: true }]);
  });
});

describe('resolving a request target', () => {
  it('null, empty, the primary id and an unknown id all mean the primary', async () => {
    for (const id of [null, undefined, '', 'lib-main', 'lib-removed']) {
      expect((await resolveTargetLibrary(id)).primary).toBe(true);
    }
    expect((await resolveTargetLibrary('lib-kids')).mediaDir).toBe('/media/kids');
  });

  it('stores null for the primary and the id for an extra', async () => {
    expect(await storedTargetLibraryId('')).toBeNull();
    expect(await storedTargetLibraryId('lib-main')).toBeNull();
    expect(await storedTargetLibraryId('lib-kids')).toBe('lib-kids');
  });

  it('validates ids against the configured libraries', async () => {
    expect(await isValidTargetLibrary(undefined)).toBe(true);
    expect(await isValidTargetLibrary('')).toBe(true);
    expect(await isValidTargetLibrary('lib-kids')).toBe(true);
    expect(await isValidTargetLibrary('lib-evil')).toBe(false);
  });

  it('maps a library to its folder (unknown: media_dir)', async () => {
    expect(await mediaDirForLibrary('lib-shared')).toBe('/media/shared');
    expect(await mediaDirForLibrary('lib-gone')).toBe('/media/audiobooks');
    expect(await mediaDirForLibrary(null)).toBe('/media/audiobooks');
  });

  it('lists every library folder, and the extras only', async () => {
    expect(await allMediaDirs()).toEqual(['/media/audiobooks', '/media/kids', '/media/shared']);
    expect(await extraMediaDirs()).toEqual(['/media/kids', '/media/shared']);
  });
});
