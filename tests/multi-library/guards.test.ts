/**
 * Component: Multi-library guards (real filesystem, fork)
 * Documentation: documentation/features/multi-library.md
 *
 * Extra library folders are protected like media_dir by every guard: the download cleanup
 * guard, the library delete guard (a book in an extra library is bounded by its own folder),
 * and the import roots.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../helpers/prisma';
import { generateFilesHash } from '@/lib/utils/files-hash';

const prismaMock = createPrismaMock();
vi.mock('@/lib/db', () => ({ prisma: prismaMock }));

const { assertSafeLibraryDelete, isStaleStoredFolder } = await import('@/lib/utils/library-delete-guard');
const { collectGuardRoots } = await import('@/lib/processors/organize-cleanup-guard');
const { assertSafeToDelete } = await import('@/lib/utils/delete-guard');

let root: string;
let media: string;
let kids: string;
let downloads: string;
let extras: unknown;

function write(file: string, content = 'x') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(() => null, (e: Error & { reason?: string }) => e);
  expect(error, 'expected a refusal').not.toBeNull();
  expect(error!.name).toBe('UnsafeDeleteError');
  return error!.reason ?? '';
}

beforeEach(() => {
  vi.clearAllMocks();
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rmab-multilib-')));
  media = path.join(root, 'media', 'audiobooks');
  kids = path.join(root, 'media', 'kids');
  downloads = path.join(root, 'downloads');
  for (const d of [media, kids, downloads]) fs.mkdirSync(d, { recursive: true });
  write(path.join(media, 'Other', 'Book', 'a.mp3'));
  extras = [{ id: 'lib-kids', name: 'Kids', mediaDir: kids }];
  prismaMock.configuration.findUnique.mockImplementation(async ({ where }: { where: { key: string } }) => {
    if (where.key === 'media_dir') return { key: 'media_dir', value: media, encrypted: false };
    if (where.key === 'download_dir') return { key: 'download_dir', value: downloads, encrypted: false };
    if (where.key === 'audiobookshelf.extra_libraries') return { key: 'x', value: JSON.stringify(extras), encrypted: false };
    return null;
  });
  prismaMock.audiobook.findMany.mockResolvedValue([{ id: 'other', title: 'Other', filePath: path.join(media, 'Other', 'Book') }]);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('collectGuardRoots', () => {
  it('lists every extra library folder next to media_dir', async () => {
    const roots = await collectGuardRoots();
    expect(roots.mediaDir).toBe(media);
    expect(roots.extraMediaDirs).toEqual([kids]);
    expect(roots.sweepRoots).toContain(kids);
  });

  it('ignores a malformed list and an entry that repeats media_dir', async () => {
    extras = [{ id: 'same', mediaDir: media }, { id: 'rel', mediaDir: 'relative/dir' }, 'junk'];
    expect((await collectGuardRoots()).extraMediaDirs).toEqual([]);
  });

  it('fails closed when an extra library folder is the filesystem root', async () => {
    extras = [{ id: 'bad', mediaDir: '/' }];
    await expect(collectGuardRoots()).rejects.toThrow('is a filesystem root');
  });
});

describe('download cleanup guard (assertSafeToDelete)', () => {
  it('refuses anything inside or equal to an extra library folder', async () => {
    const roots = await collectGuardRoots();
    const book = path.join(kids, 'Author', 'Book');
    write(path.join(book, 'a.mp3'));
    expect(await refusal(assertSafeToDelete(book, roots))).toBe('it is inside the media library');
    expect(await refusal(assertSafeToDelete(kids, roots))).toMatch(/is a configured root/);
    expect(await refusal(assertSafeToDelete(path.join(root, 'media'), roots))).toMatch(/contains a configured root/);
  });

  it('still allows a download folder', async () => {
    const roots = await collectGuardRoots();
    const dl = path.join(downloads, 'Some Book');
    write(path.join(dl, 'a.mp3'));
    await expect(assertSafeToDelete(dl, roots)).resolves.toBe(dl);
  });
});

describe('library delete guard (assertSafeLibraryDelete)', () => {
  it('allows deleting a book that lives in an extra library', async () => {
    const dir = path.join(kids, 'Author', 'Kid Book');
    write(path.join(dir, '01.mp3'));
    const safe = await assertSafeLibraryDelete(dir, { id: 'kid', filePath: dir, filesHash: generateFilesHash(['01.mp3']) });
    expect(safe.exists).toBe(true);
    expect(path.resolve(safe.canonicalPath)).toBe(path.resolve(dir));
    // The ABS item check after the delete matches paths relative to this folder
    expect(safe.libraryDir).toBe(kids);
  });

  it('a main-library book reports media_dir as its library folder', async () => {
    const dir = path.join(media, 'Author', 'Main Book');
    write(path.join(dir, '01.mp3'));
    const safe = await assertSafeLibraryDelete(dir, { id: 'main', filePath: dir, filesHash: generateFilesHash(['01.mp3']) });
    expect(safe.libraryDir).toBe(media);
  });

  it('refuses an extra library folder itself', async () => {
    const reason = await refusal(assertSafeLibraryDelete(kids, { id: 'kid', filePath: kids, filesHash: generateFilesHash([]) }));
    expect(reason).toBe('it is the media library root');
  });

  it('refuses a folder outside every library', async () => {
    const dir = path.join(downloads, 'Book');
    write(path.join(dir, 'a.mp3'));
    const reason = await refusal(assertSafeLibraryDelete(dir, { id: 'x', filePath: dir, filesHash: generateFilesHash(['a.mp3']) }));
    expect(reason).toMatch(/outside the media library/);
  });

  it('a missing folder in an extra library is gone (not stale), one outside all libraries is stale', async () => {
    expect(await isStaleStoredFolder(path.join(kids, 'Gone', 'Book'))).toBe(false);
    expect(await isStaleStoredFolder(path.join(root, 'old-library', 'Book'))).toBe(true);
  });
});
