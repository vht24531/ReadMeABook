/**
 * Component: Queue an upload delivery, and its place after import / chapters (fork, upload delivery)
 * Documentation: documentation/features/abs-upload-delivery.md
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../helpers/prisma';

const prismaMock = createPrismaMock();
vi.mock('@/lib/db', () => ({ prisma: prismaMock }));
const queue = vi.hoisted(() => ({ addDeliverToAbsJob: vi.fn(async () => 'j') }));
vi.mock('@/lib/services/job-queue.service', () => ({ getJobQueueService: () => queue }));

const { queueUploadDelivery } = await import('@/lib/services/audiobookshelf/delivery-queue');
const { getDeliveryMode } = await import('@/lib/services/audiobookshelf/delivery-settings');

const log = { info: vi.fn(), warn: vi.fn() };
let config: Record<string, string> = {};

beforeEach(() => {
  vi.clearAllMocks();
  config = { 'system.backend_mode': 'audiobookshelf', 'audiobookshelf.delivery_mode': 'upload' };
  prismaMock.configuration.findUnique.mockImplementation(async ({ where }: { where: { key: string } }) => (config[where.key] !== undefined ? { key: where.key, value: config[where.key] } : null));
  prismaMock.request.findFirst.mockResolvedValue({ type: 'audiobook', deliveryJob: null, audiobook: { absUpload: null, filePath: '/media/A/T' } });
});

const savedJobs = () => prismaMock.request.update.mock.calls.map((c) => (c[0] as { data: { deliveryJob: unknown } }).data.deliveryJob);

describe('getDeliveryMode', () => {
  it('upload only in Audiobookshelf mode; default folder', async () => {
    expect(await getDeliveryMode()).toBe('upload');
    config['system.backend_mode'] = 'plex';
    expect(await getDeliveryMode()).toBe('folder');
    config = { 'system.backend_mode': 'audiobookshelf' };
    expect(await getDeliveryMode()).toBe('folder');
  });
});

describe('queueUploadDelivery', () => {
  it('queues an imported book once', async () => {
    expect(await queueUploadDelivery('r1', log)).toBe(true);
    expect(queue.addDeliverToAbsJob).toHaveBeenCalledWith('r1');
    expect(savedJobs()[0]).toMatchObject({ state: 'queued' });
  });

  it('folder mode: nothing', async () => {
    config['audiobookshelf.delivery_mode'] = 'folder';
    expect(await queueUploadDelivery('r1', log)).toBe(false);
    expect(queue.addDeliverToAbsJob).not.toHaveBeenCalled();
  });

  it('not again automatically once it ran (failed or done); a Retry (force) may, unless one is active', async () => {
    for (const state of ['failed', 'done']) {
      prismaMock.request.findFirst.mockResolvedValue({ type: 'audiobook', deliveryJob: { state, absPath: '/abs/A/T' }, audiobook: { absUpload: null, filePath: '/media/A/T' } });
      expect(await queueUploadDelivery('r1', log)).toBe(false);
    }
    expect(await queueUploadDelivery('r1', log, { force: true })).toBe(true);
    expect(savedJobs().at(-1)).toMatchObject({ state: 'queued', absPath: '/abs/A/T' }); // its own earlier upload stays recognizable
    prismaMock.request.findFirst.mockResolvedValue({ type: 'audiobook', deliveryJob: { state: 'uploading' }, audiobook: { absUpload: null, filePath: '/media/A/T' } });
    expect(await queueUploadDelivery('r1', log, { force: true })).toBe(false);
  });

  it('already uploaded, no local copy, or an ebook: nothing', async () => {
    for (const row of [
      { type: 'audiobook', deliveryJob: null, audiobook: { absUpload: { itemId: 'x' }, filePath: null } },
      { type: 'audiobook', deliveryJob: null, audiobook: { absUpload: null, filePath: null } },
      { type: 'ebook', deliveryJob: null, audiobook: { absUpload: null, filePath: '/media/A/T' } },
    ]) {
      prismaMock.request.findFirst.mockResolvedValue(row);
      expect(await queueUploadDelivery('r1', log)).toBe(false);
    }
    expect(queue.addDeliverToAbsJob).not.toHaveBeenCalled();
  });

  it('never throws', async () => {
    prismaMock.request.findFirst.mockRejectedValue(new Error('db down'));
    expect(await queueUploadDelivery('r1', log)).toBe(false);
    expect(log.warn).toHaveBeenCalled();
  });
});
