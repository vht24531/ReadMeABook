/**
 * Ebook downloads (fork): the download job (real files in a temp store), fallback between
 * sources, format check, retention cleanup.
 */

import { promises as fs, mkdtempSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const prismaMock = vi.hoisted(() => ({
  ebookDownload: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    update: vi.fn(async () => ({})),
    delete: vi.fn(async () => ({})),
  },
}));
vi.mock('@/lib/db', () => ({ prisma: prismaMock }));

const sources = vi.hoisted(() => ({ map: new Map<string, any>() }));
const settingsMock = vi.hoisted(() => ({ retentionDays: 30 }));
vi.mock('@/lib/ebooks/settings', async (orig) => {
  const real = await orig<typeof import('@/lib/ebooks/settings')>();
  return {
    ...real,
    getSource: vi.fn(async (id: string) => sources.map.get(id) ?? null),
    getEbookSettings: vi.fn(async () => ({ retentionDays: settingsMock.retentionDays })),
  };
});

import { ebookFileName, expiresAt, looksLike, processEbookCleanup, processEbookDownload, readyFilePath } from '@/lib/ebooks/download';
import { EbookSourceError } from '@/lib/ebooks/types';

const ID = '11111111-2222-3333-4444-555555555555';
const EPUB = Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.alloc(2000, 7)]);
let store: string;

function stream(buf: Buffer): ReadableStream<Uint8Array> {
  return new ReadableStream({ start(c) { c.enqueue(new Uint8Array(buf)); c.close(); } });
}

const row = (over: Record<string, unknown> = {}) => ({
  id: ID,
  title: 'Project Hail Mary',
  author: 'Andy Weir',
  source: 'libgen',
  sourceRef: { md5: 'a'.repeat(32) },
  format: 'epub',
  sizeBytes: null,
  alternatives: [],
  status: 'queued',
  ...over,
});

beforeEach(() => {
  store = mkdtempSync(path.join(os.tmpdir(), 'rmab-ebooks-'));
  process.env.EBOOK_STORE_DIR = store;
  sources.map.clear();
  vi.clearAllMocks();
  prismaMock.ebookDownload.findUnique.mockReset();
  prismaMock.ebookDownload.findMany.mockReset();
  prismaMock.ebookDownload.update.mockReset().mockResolvedValue({});
  prismaMock.ebookDownload.delete.mockReset().mockResolvedValue({});
});
afterEach(async () => {
  delete process.env.EBOOK_STORE_DIR;
  await fs.rm(store, { recursive: true, force: true });
});

describe('helpers', () => {
  it('checks file signatures', () => {
    expect(looksLike('epub', EPUB)).toBe(true);
    expect(looksLike('epub', Buffer.from('<!DOCTYPE html><html>'))).toBe(false);
    expect(looksLike('pdf', Buffer.from('%PDF-1.7 ...'))).toBe(true);
    const mobi = Buffer.alloc(80); mobi.write('BOOKMOBI', 60, 'latin1');
    expect(looksLike('mobi', mobi)).toBe(true);
    expect(looksLike('azw3', Buffer.alloc(80))).toBe(false);
  });

  it('builds safe file names', () => {
    expect(ebookFileName('Project: Hail/Mary?', 'Andy Weir', 'EPUB')).toBe('Andy Weir - Project Hail Mary.epub');
    expect(ebookFileName('', '', 'pdf')).toBe('ebook.pdf');
    expect(Buffer.byteLength(ebookFileName('ż'.repeat(200), 'a', 'epub'))).toBeLessThanOrEqual(155);
  });

  it('computes the expiry', () => {
    expect(expiresAt(new Date('2026-01-01T00:00:00Z'), 30)!.toISOString()).toBe('2026-01-31T00:00:00.000Z');
    expect(expiresAt(new Date(), 0)).toBeNull();
    expect(expiresAt(null, 30)).toBeNull();
  });
});

describe('processEbookDownload', () => {
  it('saves the file and marks the download ready', async () => {
    prismaMock.ebookDownload.findUnique.mockResolvedValueOnce(row()).mockResolvedValueOnce({ id: ID });
    sources.map.set('libgen', { open: vi.fn(async () => ({ body: stream(EPUB), sizeBytes: EPUB.length })) });
    await processEbookDownload({ downloadId: ID });
    const file = path.join(store, ID, 'Andy Weir - Project Hail Mary.epub');
    expect((await fs.readFile(file)).equals(EPUB)).toBe(true);
    const last = prismaMock.ebookDownload.update.mock.calls.at(-1)[0];
    expect(last.data).toMatchObject({ status: 'ready', progress: 100, fileName: 'Andy Weir - Project Hail Mary.epub', sizeBytes: EPUB.length, source: 'libgen' });
    expect(await fs.readdir(path.join(store, ID))).toEqual(['Andy Weir - Project Hail Mary.epub']);
  });

  it('falls back to the next source when one fails or sends a fake file', async () => {
    prismaMock.ebookDownload.findUnique
      .mockResolvedValueOnce(row({ alternatives: [
        { source: 'libgen', ref: { md5: 'b'.repeat(32) }, format: 'epub' },
        { source: 'zlibrary', ref: { id: 5, hash: 'h' }, format: 'epub' },
      ] }))
      .mockResolvedValueOnce({ id: ID });
    const libgenOpen = vi.fn()
      .mockRejectedValueOnce(new EbookSourceError('libgen.li answered HTTP 503', 'network'))
      .mockResolvedValueOnce({ body: stream(Buffer.from('<!DOCTYPE html><html>nope</html>')) });
    sources.map.set('libgen', { open: libgenOpen });
    sources.map.set('zlibrary', { open: vi.fn(async () => ({ body: stream(EPUB) })) });
    await processEbookDownload({ downloadId: ID });
    const last = prismaMock.ebookDownload.update.mock.calls.at(-1)[0];
    expect(last.data).toMatchObject({ status: 'ready', source: 'zlibrary', sourceRef: { id: 5, hash: 'h' } });
    expect(libgenOpen).toHaveBeenCalledTimes(2);
    // no .part left behind
    expect((await fs.readdir(path.join(store, ID))).some((f) => f.endsWith('.part'))).toBe(false);
  });

  it('every source failing → failed with the reasons, folder removed', async () => {
    prismaMock.ebookDownload.findUnique.mockResolvedValueOnce(row());
    sources.map.set('libgen', { open: vi.fn(async () => { throw new EbookSourceError('Library Genesis: file not found', 'notfound'); }) });
    await processEbookDownload({ downloadId: ID });
    const last = prismaMock.ebookDownload.update.mock.calls.at(-1)[0];
    expect(last.data).toMatchObject({ status: 'failed', errorMessage: 'Library Genesis: file not found' });
    await expect(fs.stat(path.join(store, ID))).rejects.toThrow();
  });

  it('a download deleted while running removes its file again', async () => {
    prismaMock.ebookDownload.findUnique.mockResolvedValueOnce(row()).mockResolvedValueOnce(null);
    sources.map.set('libgen', { open: vi.fn(async () => ({ body: stream(EPUB) })) });
    await processEbookDownload({ downloadId: ID });
    await expect(fs.stat(path.join(store, ID))).rejects.toThrow();
    expect(prismaMock.ebookDownload.update.mock.calls.some((c: any[]) => c[0].data.status === 'ready')).toBe(false);
  });
});

describe('processEbookCleanup', () => {
  it('removes ready downloads past the retention period, failed ones after a week, and orphan folders', async () => {
    const OLD = '99999999-2222-3333-4444-555555555555';
    const ORPHAN = '88888888-2222-3333-4444-555555555555';
    const KEEP = '77777777-2222-3333-4444-555555555555';
    for (const d of [OLD, ORPHAN, KEEP]) await fs.mkdir(path.join(store, d), { recursive: true });
    await fs.writeFile(path.join(store, OLD, 'x.epub'), 'x');
    settingsMock.retentionDays = 30;
    prismaMock.ebookDownload.findMany
      .mockResolvedValueOnce([{ id: OLD }])
      .mockResolvedValueOnce([{ id: KEEP }]);
    const now = new Date('2026-06-01T00:00:00Z');
    const r = await processEbookCleanup(now);
    expect(r.removed).toBe(1);
    const where = prismaMock.ebookDownload.findMany.mock.calls[0][0].where;
    expect(where.OR).toContainEqual({ status: 'ready', completedAt: { lt: new Date('2026-05-02T00:00:00Z') } });
    expect(where.OR).toContainEqual({ status: 'failed', updatedAt: { lt: new Date('2026-05-25T00:00:00Z') } });
    expect(prismaMock.ebookDownload.delete).toHaveBeenCalledWith({ where: { id: OLD } });
    expect((await fs.readdir(store)).sort()).toEqual([KEEP]);
  });

  it('retention 0 keeps ready files', async () => {
    settingsMock.retentionDays = 0;
    prismaMock.ebookDownload.findMany.mockResolvedValue([]);
    await processEbookCleanup(new Date());
    const where = prismaMock.ebookDownload.findMany.mock.calls[0][0].where;
    expect(where.OR.some((c: any) => c.status === 'ready')).toBe(false);
  });
});

describe('readyFilePath', () => {
  it('only returns a regular file inside the download folder', async () => {
    await fs.mkdir(path.join(store, ID), { recursive: true });
    await fs.writeFile(path.join(store, ID, 'a.epub'), 'x');
    expect(await readyFilePath({ id: ID, fileName: 'a.epub' })).toBe(path.join(store, ID, 'a.epub'));
    expect(await readyFilePath({ id: ID, fileName: '../x' })).toBeNull();
    expect(await readyFilePath({ id: ID, fileName: 'missing.epub' })).toBeNull();
    expect(await readyFilePath({ id: ID, fileName: null })).toBeNull();
  });
});
