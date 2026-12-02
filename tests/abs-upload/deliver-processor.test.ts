/**
 * Component: Deliver to Audiobookshelf by upload (fork, upload delivery)
 * Documentation: documentation/features/abs-upload-delivery.md
 *
 * Real files on disk (the local copy and its removal); Audiobookshelf calls mocked.
 */

import os from 'os';
import path from 'path';
import { promises as fs } from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../helpers/prisma';

const prismaMock = createPrismaMock();
vi.mock('@/lib/db', () => ({ prisma: prismaMock }));

const abs = vi.hoisted(() => ({
  getAbsLibrary: vi.fn(),
  absPathExists: vi.fn(),
  uploadBookToAbs: vi.fn(),
  findItemAtPath: vi.fn(),
  triggerABSScan: vi.fn(async () => undefined),
}));
vi.mock('@/lib/services/audiobookshelf/upload', async (orig) => ({
  ...(await orig<typeof import('@/lib/services/audiobookshelf/upload')>()),
  getAbsLibrary: abs.getAbsLibrary,
  absPathExists: abs.absPathExists,
  uploadBookToAbs: abs.uploadBookToAbs,
}));
vi.mock('@/lib/services/audiobookshelf/upload-verify', async (orig) => ({
  ...(await orig<typeof import('@/lib/services/audiobookshelf/upload-verify')>()),
  findItemAtPath: abs.findItemAtPath,
}));
vi.mock('@/lib/services/audiobookshelf/api', () => ({ triggerABSScan: abs.triggerABSScan }));
const keep = vi.hoisted(() => ({ value: false }));
vi.mock('@/lib/services/audiobookshelf/delivery-settings', () => ({ getKeepLocalCopy: async () => keep.value, getDeliveryMode: async () => 'upload' }));
const target = vi.hoisted(() => ({ mediaDir: '' }));
vi.mock('@/lib/services/library/target-libraries', () => ({
  resolveTargetLibrary: async () => ({ id: 'lib-main', name: 'Main', mediaDir: target.mediaDir, primary: true }),
  allMediaDirs: async () => [target.mediaDir],
}));
const queue = vi.hoisted(() => ({ addDeliverToAbsJob: vi.fn(), addNotificationJob: vi.fn(async () => 'n') }));
vi.mock('@/lib/services/job-queue.service', () => ({ getJobQueueService: () => queue }));
const marks = vi.hoisted(() => ({ runItemMarkStep: vi.fn(async () => ({})) }));
vi.mock('@/lib/services/audiobookshelf/requester-tags', () => marks);

const { processDeliverToAbs, uploadNames } = await import('@/lib/processors/deliver-to-abs.processor');

let root = '';
let folder = '';
let clock = 0;
const deps = { sleep: async (ms: number) => { clock += ms; }, now: () => clock };
const saved = () => prismaMock.request.update.mock.calls.map((c) => (c[0] as { data: { deliveryJob?: { state: string; message?: string } } }).data.deliveryJob).filter(Boolean);

function requestRow(over: Record<string, unknown> = {}) {
  return {
    id: 'r1', status: 'downloaded', type: 'audiobook', targetLibraryId: null, deliveryJob: null, userId: 'u1',
    audiobook: { id: 'a1', title: 'Dune Messiah', author: 'Frank Herbert', filePath: folder, absUpload: null },
    ...over,
  };
}

const item = (files: Array<[string, number]>) => ({ id: 'item-9', path: '/audiobooks/Frank Herbert/Dune Messiah B002V8H660', files: files.map(([name, size]) => ({ name, size, ino: name })) });

beforeEach(async () => {
  vi.clearAllMocks();
  clock = 0;
  keep.value = false;
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'rmab-deliver-'));
  target.mediaDir = root;
  folder = path.join(root, 'Frank Herbert', 'Dune Messiah B002V8H660');
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, 'Dune Messiah.m4b'), Buffer.alloc(1000, 1));
  await fs.writeFile(path.join(folder, 'cover.jpg'), 'jpg');
  prismaMock.request.findFirst.mockResolvedValue(requestRow());
  prismaMock.request.updateMany.mockResolvedValue({ count: 1 });
  prismaMock.user.findUnique.mockResolvedValue({ plexUsername: 'alex' });
  abs.getAbsLibrary.mockResolvedValue({ id: 'lib-main', name: 'Audiobooks', mediaType: 'book', folders: [{ id: 'fold-1', fullPath: '/audiobooks' }] });
  abs.absPathExists.mockResolvedValue(false);
  abs.uploadBookToAbs.mockImplementation(async (_t: unknown, files: Array<{ size: number }>, onBytes: (s: number, t: number) => void) => {
    const total = files.reduce((n, f) => n + f.size, 0);
    onBytes(total, total);
  });
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('processDeliverToAbs', () => {
  it('uploads, verifies every file, completes the request, then removes the local copy and empty parents', async () => {
    abs.findItemAtPath.mockResolvedValueOnce(null).mockResolvedValue(item([['Dune Messiah.m4b', 1000], ['cover.jpg', 3]]));
    const job = await processDeliverToAbs({ requestId: 'r1' }, deps);

    expect(job.state).toBe('done');
    expect(abs.uploadBookToAbs.mock.calls[0][0]).toEqual({ libraryId: 'lib-main', folderId: 'fold-1', title: 'Dune Messiah B002V8H660', author: 'Frank Herbert', series: null });
    expect(abs.findItemAtPath).toHaveBeenCalledWith('lib-main', '/audiobooks/Frank Herbert/Dune Messiah B002V8H660');
    const bookUpdate = prismaMock.audiobook.update.mock.calls[0][0] as { data: Record<string, unknown> };
    expect(bookUpdate.data).toMatchObject({ absItemId: 'item-9', filePath: null, absUpload: { itemId: 'item-9', path: '/audiobooks/Frank Herbert/Dune Messiah B002V8H660', files: [{ name: 'cover.jpg', size: 3 }, { name: 'Dune Messiah.m4b', size: 1000 }] } });
    expect(prismaMock.request.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'r1', status: 'downloaded' }, data: expect.objectContaining({ status: 'available' }) }));
    expect(queue.addNotificationJob).toHaveBeenCalledTimes(1);
    expect(marks.runItemMarkStep).toHaveBeenCalledWith(expect.objectContaining({ deliveredBookIds: ['a1'] }));
    await expect(fs.stat(folder)).rejects.toThrow();
    await expect(fs.stat(path.join(root, 'Frank Herbert'))).rejects.toThrow();
    await expect(fs.stat(root)).resolves.toBeTruthy();
    expect(saved().map((j) => j!.state)).toEqual(expect.arrayContaining(['uploading', 'verifying', 'done']));
  });

  it('Audiobookshelf said OK but a file is missing: not done, local copy kept, request stays downloaded', async () => {
    abs.findItemAtPath.mockResolvedValue(item([['cover.jpg', 3]]));
    const job = await processDeliverToAbs({ requestId: 'r1' }, deps);
    expect(job.state).toBe('failed');
    expect(job.message).toMatch(/missing in Audiobookshelf: Dune Messiah\.m4b/);
    expect(job.message).toMatch(/local copy is kept/);
    expect(prismaMock.request.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.audiobook.update).not.toHaveBeenCalled();
    await expect(fs.stat(path.join(folder, 'Dune Messiah.m4b'))).resolves.toBeTruthy();
    expect(abs.triggerABSScan).toHaveBeenCalledTimes(1); // after a minute without the item, one scan is asked for
  });

  it('a file with the wrong size in Audiobookshelf is not accepted', async () => {
    abs.findItemAtPath.mockResolvedValue(item([['Dune Messiah.m4b', 400], ['cover.jpg', 3]]));
    const job = await processDeliverToAbs({ requestId: 'r1' }, deps);
    expect(job.state).toBe('failed');
    expect(job.message).toMatch(/wrong size: Dune Messiah\.m4b \(400 of 1000 bytes\)/);
    await expect(fs.stat(path.join(folder, 'Dune Messiah.m4b'))).resolves.toBeTruthy();
  });

  it('never overwrites a folder that already exists in Audiobookshelf, even with the same files', async () => {
    abs.absPathExists.mockResolvedValue(true);
    abs.findItemAtPath.mockResolvedValue(item([['Dune Messiah.m4b', 1000], ['cover.jpg', 3]]));
    const job = await processDeliverToAbs({ requestId: 'r1' }, deps);
    expect(job.state).toBe('failed');
    expect(job.message).toMatch(/already has a folder at \/audiobooks\/Frank Herbert\/Dune Messiah B002V8H660; not overwritten/);
    expect(abs.uploadBookToAbs).not.toHaveBeenCalled();
    expect(prismaMock.audiobook.update).not.toHaveBeenCalled();
  });

  it("its own earlier unconfirmed upload: a retry finds it complete and finishes without uploading again", async () => {
    prismaMock.request.findFirst.mockResolvedValue(requestRow({ deliveryJob: { state: 'queued', absPath: '/audiobooks/Frank Herbert/Dune Messiah B002V8H660' } }));
    abs.absPathExists.mockResolvedValue(true);
    abs.findItemAtPath.mockResolvedValue(item([['Dune Messiah.m4b', 1000], ['cover.jpg', 3]]));
    const job = await processDeliverToAbs({ requestId: 'r1' }, deps);
    expect(job.state).toBe('done');
    expect(abs.uploadBookToAbs).not.toHaveBeenCalled();
  });

  it('a dropped connection is retried later (3 times), then reported', async () => {
    const { AbsUploadError } = await import('@/lib/services/audiobookshelf/upload');
    abs.uploadBookToAbs.mockRejectedValue(new AbsUploadError('upload interrupted: socket hang up', 0));
    const first = await processDeliverToAbs({ requestId: 'r1' }, deps);
    expect(first.state).toBe('queued');
    expect(queue.addDeliverToAbsJob).toHaveBeenCalledWith('r1', 1, 120_000);
    const last = await processDeliverToAbs({ requestId: 'r1', retries: 3 }, deps);
    expect(last.state).toBe('failed');
    expect(last.message).toMatch(/socket hang up/);
    await expect(fs.stat(path.join(folder, 'Dune Messiah.m4b'))).resolves.toBeTruthy();
  });

  it('a refusal (403) is not retried', async () => {
    const { AbsUploadError } = await import('@/lib/services/audiobookshelf/upload');
    abs.uploadBookToAbs.mockRejectedValue(new AbsUploadError("Audiobookshelf refused the upload (403): the API key's user needs the Upload permission", 403));
    const job = await processDeliverToAbs({ requestId: 'r1' }, deps);
    expect(job.state).toBe('failed');
    expect(queue.addDeliverToAbsJob).not.toHaveBeenCalled();
  });

  it('"keep local copy" keeps the folder and the book path', async () => {
    keep.value = true;
    abs.findItemAtPath.mockResolvedValue(item([['Dune Messiah.m4b', 1000], ['cover.jpg', 3]]));
    const job = await processDeliverToAbs({ requestId: 'r1' }, deps);
    expect(job.state).toBe('done');
    expect((prismaMock.audiobook.update.mock.calls[0][0] as { data: { filePath: string } }).data.filePath).toBe(folder);
    await expect(fs.stat(path.join(folder, 'Dune Messiah.m4b'))).resolves.toBeTruthy();
  });

  it('a file added to the local folder meanwhile stays (only uploaded files are removed)', async () => {
    abs.findItemAtPath.mockImplementation(async () => {
      await fs.writeFile(path.join(folder, 'notes.txt'), 'mine');
      return item([['Dune Messiah.m4b', 1000], ['cover.jpg', 3]]);
    });
    const job = await processDeliverToAbs({ requestId: 'r1' }, deps);
    expect(job.state).toBe('done');
    expect(await fs.readdir(folder)).toEqual(['notes.txt']);
  });

  it('nothing to upload: no local copy', async () => {
    prismaMock.request.findFirst.mockResolvedValue(requestRow({ audiobook: { id: 'a1', title: 'T', author: 'A', filePath: null, absUpload: null } }));
    const job = await processDeliverToAbs({ requestId: 'r1' }, deps);
    expect(job).toMatchObject({ state: 'failed', message: 'RMAB has no local copy of this book to upload' });
  });
});

describe('uploadNames', () => {
  it('reads author / series / title from the local layout', () => {
    expect(uploadNames('/m/A/S/T', '/m', { title: 'x', author: 'y' })).toEqual({ author: 'A', series: 'S', title: 'T' });
    expect(uploadNames('/m/A/T', '/m', { title: 'x', author: 'y' })).toEqual({ author: 'A', series: null, title: 'T' });
    expect(uploadNames('/elsewhere/T', '/m', { title: 'Title', author: 'Auth' })).toEqual({ author: 'Auth', series: null, title: 'Title' });
  });
});
