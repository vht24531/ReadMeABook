/**
 * Component: Remove an uploaded book (fork, upload delivery)
 * Documentation: documentation/features/abs-upload-delivery.md
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/services/config.service', () => ({
  getConfigService: () => ({ get: async (k: string) => (k === 'audiobookshelf.server_url' ? 'http://abs:13378' : k === 'audiobookshelf.api_token' ? 'tok' : null) }),
}));
const verify = vi.hoisted(() => ({ getItemFiles: vi.fn() }));
vi.mock('@/lib/services/audiobookshelf/upload-verify', () => verify);

const { removeUploadedBook } = await import('@/lib/services/audiobookshelf/upload-delete');

const RECORD = { itemId: 'item-9', libraryId: 'lib', path: '/audiobooks/A/T', files: [{ name: 'book.m4b', size: 1000 }, { name: 'cover.jpg', size: 3 }] };
let deletes: string[] = [];
let deleteStatus = 200;

beforeEach(() => {
  deletes = [];
  deleteStatus = 200;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: { method: string }) => {
    deletes.push(`${init.method} ${url}`);
    return new Response(null, { status: deleteStatus });
  }));
});

const item = (files: Array<[string, number]>, p = '/audiobooks/A/T') => ({ id: 'item-9', path: p, files: files.map(([name, size]) => ({ name, size, ino: `ino-${name}` })) });

describe('removeUploadedBook', () => {
  it('all files still RMAB\'s: the whole item goes with its folder (hard delete)', async () => {
    verify.getItemFiles.mockResolvedValue(item([['book.m4b', 1000], ['cover.jpg', 3]]));
    const out = await removeUploadedBook(RECORD, 'T');
    expect(out.kind).toBe('removed');
    expect(deletes).toEqual(['DELETE http://abs:13378/api/items/item-9?hard=1']);
  });

  it('someone added a file there later: only RMAB\'s files go, the item stays', async () => {
    verify.getItemFiles.mockResolvedValue(item([['book.m4b', 1000], ['cover.jpg', 3], ['my-notes.pdf', 50]]));
    const out = await removeUploadedBook(RECORD, 'T');
    expect(out).toMatchObject({ kind: 'removed', message: expect.stringMatching(/1 file\(s\) added there later stay/) });
    expect(deletes).toEqual([
      'DELETE http://abs:13378/api/items/item-9/file/ino-book.m4b',
      'DELETE http://abs:13378/api/items/item-9/file/ino-cover.jpg',
    ]);
  });

  it('a file changed since the upload: nothing is removed', async () => {
    verify.getItemFiles.mockResolvedValue(item([['book.m4b', 999], ['cover.jpg', 3]]));
    const out = await removeUploadedBook(RECORD, 'T');
    expect(out).toMatchObject({ kind: 'kept', reason: expect.stringMatching(/book\.m4b changed/) });
    expect(deletes).toEqual([]);
  });

  it('the item moved: nothing is removed', async () => {
    verify.getItemFiles.mockResolvedValue(item([['book.m4b', 1000]], '/audiobooks/Other/T'));
    const out = await removeUploadedBook(RECORD, 'T');
    expect(out.kind).toBe('kept');
    expect(deletes).toEqual([]);
  });

  it('already gone in Audiobookshelf', async () => {
    verify.getItemFiles.mockResolvedValue(null);
    expect((await removeUploadedBook(RECORD, 'T')).kind).toBe('gone');
  });

  it('no Delete permission (403): kept with the reason', async () => {
    verify.getItemFiles.mockResolvedValue(item([['book.m4b', 1000], ['cover.jpg', 3]]));
    deleteStatus = 403;
    expect(await removeUploadedBook(RECORD, 'T')).toMatchObject({ kind: 'kept', reason: expect.stringMatching(/Delete permission/) });
  });

  it('Audiobookshelf unreachable: kept', async () => {
    verify.getItemFiles.mockRejectedValue(new Error('ECONNREFUSED'));
    expect(await removeUploadedBook(RECORD, 'T')).toMatchObject({ kind: 'kept', reason: expect.stringMatching(/could not be reached/) });
  });
});
