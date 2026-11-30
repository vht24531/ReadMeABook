/**
 * Component: Premiumize Helpers Tests (settings, paths, transfer state)
 * Documentation: documentation/integrations/premiumize.md
 */

import os from 'os';
import fs from 'fs/promises';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_PREMIUMIZE_SETTINGS, normalizePremiumizeSettings } from '@/lib/integrations/premiumize/settings';
import { joinInside, safeRelativePath, safeSegment } from '@/lib/integrations/premiumize/paths';
import { TransferStateStore } from '@/lib/integrations/premiumize/state';

describe('normalizePremiumizeSettings', () => {
  it('defaults everything for missing or junk input', () => {
    expect(normalizePremiumizeSettings(undefined)).toEqual(DEFAULT_PREMIUMIZE_SETTINGS);
    expect(normalizePremiumizeSettings('nope')).toEqual(DEFAULT_PREMIUMIZE_SETTINGS);
    expect(normalizePremiumizeSettings({ cachedOnly: 'yes', cacheBonus: 'abc' })).toEqual(DEFAULT_PREMIUMIZE_SETTINGS);
  });

  it('clamps and rounds numbers, keeps booleans', () => {
    expect(normalizePremiumizeSettings({ cachedOnly: true, cacheBonus: 250, lookupLimit: 0, cleanupCloud: false })).toEqual({
      cachedOnly: true,
      cacheBonus: 100,
      lookupLimit: 1,
      cleanupCloud: false,
    });
    expect(normalizePremiumizeSettings({ cacheBonus: '33.6', lookupLimit: 99 })).toMatchObject({ cacheBonus: 34, lookupLimit: 20 });
  });
});

describe('safe paths', () => {
  it('sanitizes a segment and never yields . or ..', () => {
    expect(safeSegment('The Hobbit: A/B?', 'x')).toBe('The Hobbit_ A_B_');
    expect(safeSegment('..', 'fallback')).toBe('fallback');
    expect(safeSegment('  ...hidden. ', 'f')).toBe('hidden');
    expect(safeSegment('a'.repeat(300), 'f')).toHaveLength(180);
  });

  it('keeps nested cloud folders but neutralizes traversal', () => {
    expect(safeRelativePath('Book/Disc 1/01.mp3', 'f')).toBe(path.join('Book', 'Disc 1', '01.mp3'));
    expect(safeRelativePath('../../etc/passwd', 'f')).toBe(path.join('f-0', 'f-1', 'etc', 'passwd'));
  });

  it('joinInside refuses anything that leaves the root', () => {
    expect(joinInside('/downloads', 'Book')).toBe(path.resolve('/downloads/Book'));
    expect(joinInside('/downloads', '../etc')).toBeNull();
    expect(joinInside('/downloads', '/etc/passwd')).toBeNull();
  });
});

describe('TransferStateStore', () => {
  let dir: string;
  beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-state-')); });
  afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

  it('writes, updates, lists and removes state atomically', async () => {
    const store = new TransferStateStore(dir);
    await store.write({ transferId: 'abc-1', infoHash: 'h1', createdAt: '2026-01-01T00:00:00Z' });
    await store.update('abc-1', { done: true, bytes: 10 });
    await store.write({ transferId: 'abc_2', createdAt: '2026-02-01T00:00:00Z' });
    expect(await store.read('abc-1')).toMatchObject({ infoHash: 'h1', done: true, bytes: 10 });
    expect((await store.list()).map((s) => s.transferId)).toEqual(['abc_2', 'abc-1']);
    expect((await fs.readdir(store.dir)).some((f) => f.endsWith('.tmp'))).toBe(false);
    await store.remove('abc-1');
    expect(await store.read('abc-1')).toBeNull();
  });

  it('rejects ids that could escape the state folder', async () => {
    const store = new TransferStateStore(dir);
    await expect(store.read('../x')).rejects.toThrow('Invalid Premiumize transfer id');
  });

  it('treats a corrupt file as missing', async () => {
    const store = new TransferStateStore(dir);
    await fs.mkdir(store.dir, { recursive: true });
    await fs.writeFile(path.join(store.dir, 'bad.json'), '{not json');
    expect(await store.read('bad')).toBeNull();
    expect(await store.list()).toEqual([]);
  });
});
