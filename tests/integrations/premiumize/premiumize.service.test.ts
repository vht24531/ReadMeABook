/**
 * Component: Premiumize Download Client Tests
 * Documentation: documentation/integrations/premiumize.md
 */

import os from 'os';
import fs from 'fs/promises';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const copyMock = vi.hoisted(() => ({ copyFilesToLocal: vi.fn(), listTransferFiles: vi.fn() }));
vi.mock('@/lib/integrations/premiumize/local-copy', () => copyMock);
const sourceMock = vi.hoisted(() => ({ resolveTorrentSource: vi.fn(), torrentFileInfoHash: vi.fn() }));
vi.mock('@/lib/integrations/premiumize/source', () => sourceMock);

import { PremiumizeService } from '@/lib/integrations/premiumize/premiumize.service';
import { PremiumizeApiError, type PremiumizeTransfer } from '@/lib/integrations/premiumize/api';
import { TransferStateStore } from '@/lib/integrations/premiumize/state';
import { cancelCopy, copyStatus, MAX_COPY_FAILURES, resetCopyJobs } from '@/lib/integrations/premiumize/copy-jobs';
import { DEFAULT_PREMIUMIZE_SETTINGS } from '@/lib/integrations/premiumize/settings';

const HASH = '84a0cb46662577dc7df54bbce56b6d45eee83461';
const MAGNET = `magnet:?xt=urn:btih:${HASH}&dn=Book`;

function fakeApi() {
  return {
    accountInfo: vi.fn(),
    createTransfer: vi.fn().mockResolvedValue({ id: 'tr1', name: 'The Book' }),
    listTransfers: vi.fn().mockResolvedValue([]),
    deleteTransfer: vi.fn().mockResolvedValue(undefined),
    listFolder: vi.fn().mockResolvedValue({ content: [] }),
    createFolder: vi.fn().mockResolvedValue('folder-rmab'),
    itemDetails: vi.fn(),
    checkCache: vi.fn(),
  };
}

const transfer = (over: Partial<PremiumizeTransfer> = {}): PremiumizeTransfer => ({
  id: 'tr1', name: 'The Book', status: 'running', progress: 0.4, message: null, folder_id: null, file_id: null, created_at: 1_800_000_000, ...over,
});

const flush = () => new Promise((r) => setTimeout(r, 0));

let dir: string;
let api: ReturnType<typeof fakeApi>;
let service: PremiumizeService;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-svc-'));
  api = fakeApi();
  service = new PremiumizeService(api as never, dir, 'readmeabook', DEFAULT_PREMIUMIZE_SETTINGS);
  sourceMock.resolveTorrentSource.mockResolvedValue({ kind: 'magnet', infoHash: HASH, magnetUrl: MAGNET });
  copyMock.listTransferFiles.mockResolvedValue([{ relativePath: 'a.mp3', size: 100, link: 'L' }]);
});
afterEach(async () => {
  await resetCopyJobs();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('testConnection', () => {
  it('reports plan expiry and fair-use on success', async () => {
    api.accountInfo.mockResolvedValue({ customer_id: '1', premium_until: 4_102_444_800, limit_used: 0.256 });
    const r = await service.testConnection();
    expect(r.success).toBe(true);
    expect(r.detail).toBe('premium until 2100-01-01, fair use 26% used');
  });

  it('fails for an account without premium', async () => {
    api.accountInfo.mockResolvedValue({ customer_id: '1', premium_until: null, limit_used: 0 });
    expect((await service.testConnection()).success).toBe(false);
  });

  it('fails with the API message for a bad key', async () => {
    api.accountInfo.mockRejectedValue(new PremiumizeApiError('Not logged in.', 'authentication_failed', '/account/info'));
    const r = await service.testConnection();
    expect(r).toMatchObject({ success: false });
    expect(r.message).toContain('Not logged in.');
  });
});

describe('addDownload', () => {
  it('creates the category folder once and a transfer into it', async () => {
    const r = await service.addDownload('http://prowlarr/1/download?x=1', { category: 'readmeabook' });
    expect(r).toEqual({ id: 'tr1', alreadyInClient: false, infoHash: HASH });
    expect(api.createFolder).toHaveBeenCalledWith('readmeabook');
    expect(api.createTransfer).toHaveBeenCalledWith(MAGNET, 'folder-rmab');
    await service.addDownload(MAGNET);
    expect(api.createFolder).toHaveBeenCalledTimes(1);
  });

  it('reuses an existing category folder', async () => {
    api.listFolder.mockResolvedValue({ content: [{ id: 'existing', name: 'readmeabook', type: 'folder' }] });
    await service.addDownload(MAGNET);
    expect(api.createFolder).not.toHaveBeenCalled();
    expect(api.createTransfer).toHaveBeenCalledWith(MAGNET, 'existing');
  });

  it('tracks the live transfer it made earlier for the same hash instead of adding again', async () => {
    await service.addDownload(MAGNET);
    api.listTransfers.mockResolvedValue([transfer()]);
    const again = await service.addDownload(MAGNET);
    expect(again.id).toBe('tr1');
    expect(api.createTransfer).toHaveBeenCalledTimes(1);
  });

  it('adds again when the earlier transfer errored', async () => {
    await service.addDownload(MAGNET);
    api.listTransfers.mockResolvedValue([transfer({ status: 'error' })]);
    api.createTransfer.mockResolvedValue({ id: 'tr2', name: 'The Book' });
    expect((await service.addDownload(MAGNET)).id).toBe('tr2');
  });

  it('uploads .torrent bytes for addTorrentData', async () => {
    sourceMock.torrentFileInfoHash.mockResolvedValue(HASH);
    const data = Buffer.from('torrent');
    await service.addTorrentData(data);
    expect(api.createTransfer).toHaveBeenCalledWith(data, 'folder-rmab');
  });

  it('rejects an empty URL', async () => {
    await expect(service.addDownload('  ')).rejects.toThrow('Invalid download URL');
  });
});

describe('getDownload status mapping', () => {
  it('maps queued, running and error transfers', async () => {
    api.listTransfers.mockResolvedValue([transfer({ status: 'queued', progress: 0 })]);
    expect((await service.getDownload('tr1'))?.status).toBe('queued');

    api.listTransfers.mockResolvedValue([transfer({ status: 'running', progress: 0.4 })]);
    const running = await service.getDownload('tr1');
    expect(running).toMatchObject({ status: 'downloading', progress: 0.2 });

    api.listTransfers.mockResolvedValue([transfer({ status: 'error', message: 'dead torrent' })]);
    expect(await service.getDownload('tr1')).toMatchObject({ status: 'failed', errorMessage: 'dead torrent' });
  });

  it('returns null for a transfer Premiumize does not list and RMAB never copied', async () => {
    expect(await service.getDownload('nope')).toBeNull();
    expect(await service.probeDownload('nope')).toEqual({ found: false });
  });

  it('starts the local copy when the cloud finished, then reports completed with the local path', async () => {
    copyMock.copyFilesToLocal.mockImplementation(async (_f: unknown, _d: string, onProgress: (p: { totalBytes: number; doneBytes: number }) => void) => {
      onProgress({ totalBytes: 100, doneBytes: 100 });
      return 100;
    });
    api.listTransfers.mockResolvedValue([transfer({ status: 'finished', progress: null, file_id: 'f1' })]);

    const first = await service.getDownload('tr1');
    expect(first?.status).toBe('downloading');
    expect(first!.progress).toBeGreaterThanOrEqual(0.5);
    // The finish writes the state file (real disk I/O): wait for it, not for a fixed number of ticks
    await vi.waitFor(async () => expect((await new TransferStateStore(dir).read('tr1'))?.done).toBe(true));

    const done = await service.getDownload('tr1');
    expect(done).toMatchObject({ status: 'completed', progress: 1, size: 100, downloadPath: path.join(dir, 'The Book') });
    expect(copyMock.copyFilesToLocal).toHaveBeenCalledTimes(1);
  });

  it('a strict probe (cancel/cleanup) never starts the local copy', async () => {
    api.listTransfers.mockResolvedValue([transfer({ status: 'finished', file_id: 'f1' })]);
    const probe = await service.probeDownload('tr1');
    expect(probe).toMatchObject({ found: true, info: { status: 'downloading' } });
    expect(copyMock.listTransferFiles).not.toHaveBeenCalled();
    expect(copyStatus('tr1')).toBeNull();
  });

  it('still reports a finished copy after the cloud transfer was removed', async () => {
    await new TransferStateStore(dir).write({ transferId: 'tr9', name: 'Old', localDir: path.join(dir, 'Old'), done: true, bytes: 5, createdAt: 'x' });
    expect(await service.getDownload('tr9')).toMatchObject({ status: 'completed', downloadPath: path.join(dir, 'Old') });
  });

  it('picks a distinct folder when the name is already taken', async () => {
    await fs.mkdir(path.join(dir, 'The Book'));
    copyMock.copyFilesToLocal.mockResolvedValue(1);
    api.listTransfers.mockResolvedValue([transfer({ status: 'finished', file_id: 'f1' })]);
    await service.getDownload('tr1');
    expect((await new TransferStateStore(dir).read('tr1'))?.localDir).toBe(path.join(dir, 'The Book [tr1]'));
  });

  it('retries a failed copy and reports failed after the limit', async () => {
    copyMock.copyFilesToLocal.mockRejectedValue(new Error('network down'));
    api.listTransfers.mockResolvedValue([transfer({ status: 'finished', file_id: 'f1' })]);
    for (let i = 0; i < MAX_COPY_FAILURES; i++) {
      expect((await service.getDownload('tr1'))?.status).toBe('downloading');
      await flush();
    }
    expect(copyStatus('tr1')?.failures).toBe(MAX_COPY_FAILURES);
    const failed = await service.getDownload('tr1');
    expect(failed).toMatchObject({ status: 'failed' });
    expect(failed?.errorMessage).toContain('network down');
  });
});

describe('cancel during the local copy (found driving the UI)', () => {
  it('stops the running copy before removing its folder, so nothing is written afterwards', async () => {
    let sawAbort = false;
    copyMock.copyFilesToLocal.mockImplementation((_f: unknown, d: string, _p: unknown, signal: AbortSignal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          sawAbort = true;
          // A real stream needs a moment to stop: one last write lands, then it fails
          setTimeout(() => fs.mkdir(d, { recursive: true })
            .then(() => fs.writeFile(path.join(d, 'late.mp3'), 'x'))
            .finally(() => reject(new Error('aborted'))), 20);
        });
      }));
    api.listTransfers.mockResolvedValue([transfer({ status: 'finished', file_id: 'f1' })]);
    await service.getDownload('tr1');
    const local = (await new TransferStateStore(dir).read('tr1'))!.localDir!;
    await fs.mkdir(local, { recursive: true });

    await service.deleteDownload('tr1', true);
    await new Promise((r) => setTimeout(r, 60));
    expect(sawAbort).toBe(true);
    await expect(fs.access(local)).rejects.toThrow();
  });

  it('an aborted copy that still completes never marks the transfer done', async () => {
    // The last file finished just as the cancel came in: the copy resolves instead of throwing
    let finish!: () => void;
    copyMock.copyFilesToLocal.mockImplementation(() => new Promise((resolve) => { finish = () => resolve(5); }));
    api.listTransfers.mockResolvedValue([transfer({ status: 'finished', file_id: 'f1' })]);
    await service.getDownload('tr1');
    await flush();
    const cancel = cancelCopy('tr1');
    finish();
    await cancel;
    await new Promise((r) => setTimeout(r, 100)); // room for the state write the old code made
    expect((await new TransferStateStore(dir).read('tr1'))?.done).toBeUndefined();
  });

  it('reports no added time, so a skewed clock never disowns RMAB\'s own transfer', async () => {
    api.listTransfers.mockResolvedValue([transfer({ created_at: 1_900_000_000 })]);
    expect((await service.getDownload('tr1'))?.addedAt).toBeUndefined();
  });
});

describe('delete and post-process', () => {
  it('deleteDownload removes the transfer, the local copy and the state', async () => {
    const local = path.join(dir, 'The Book');
    await fs.mkdir(local);
    await fs.writeFile(path.join(local, 'a.mp3'), 'x');
    await new TransferStateStore(dir).write({ transferId: 'tr1', localDir: local, createdAt: 'x' });
    await service.deleteDownload('tr1', true);
    expect(api.deleteTransfer).toHaveBeenCalledWith('tr1');
    await expect(fs.access(local)).rejects.toThrow();
    expect(await new TransferStateStore(dir).read('tr1')).toBeNull();
  });

  it('deleteDownload never removes the download folder itself', async () => {
    await new TransferStateStore(dir).write({ transferId: 'tr1', localDir: dir, createdAt: 'x' });
    await service.deleteDownload('tr1', true);
    await expect(fs.access(dir)).resolves.toBeUndefined();
  });

  it('a transfer already gone in the cloud is not an error', async () => {
    api.deleteTransfer.mockRejectedValue(new PremiumizeApiError('gone', 'not_found', '/transfer/delete'));
    await expect(service.deleteDownload('tr1')).resolves.toBeUndefined();
  });

  it('postProcess removes the cloud transfer when cleanup is on', async () => {
    await service.postProcess('tr1');
    expect(api.deleteTransfer).toHaveBeenCalledWith('tr1');
  });

  it('postProcess keeps the cloud transfer when cleanup is off', async () => {
    const keep = new PremiumizeService(api as never, dir, 'readmeabook', { ...DEFAULT_PREMIUMIZE_SETTINGS, cleanupCloud: false });
    await keep.postProcess('tr1');
    expect(api.deleteTransfer).not.toHaveBeenCalled();
  });
});
