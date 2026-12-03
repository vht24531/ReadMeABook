/**
 * Upload delivery (fork): switching to upload sends books that are downloaded but not in
 * Audiobookshelf.
 * Documentation: documentation/features/abs-upload-delivery.md
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../helpers/prisma';

const prismaMock = createPrismaMock();
vi.mock('@/lib/db', () => ({ prisma: prismaMock }));
vi.mock('@/lib/middleware/auth', () => ({
  requireAuth: (req: unknown, h: (r: unknown) => unknown) => h(req),
  requireAdmin: (_req: unknown, h: () => unknown) => h(),
}));
const config = { getBackendMode: async () => 'audiobookshelf', get: async () => 'lib-1', setMany: vi.fn() };
vi.mock('@/lib/services/config.service', () => ({ getConfigService: () => config }));
vi.mock('@/lib/services/audiobookshelf/upload', () => ({
  getAbsLibrary: async () => ({ name: 'Main', folders: [{ fullPath: '/audiobooks' }] }),
  getAbsKeyPermissions: async () => ({ upload: true, delete: true, admin: false }),
}));
const queue = vi.hoisted(() => ({ queueUploadDelivery: vi.fn(async () => true) }));
vi.mock('@/lib/services/audiobookshelf/delivery-queue', () => queue);

const { PUT } = await import('@/app/api/admin/settings/audiobookshelf/delivery/route');
const { NextRequest } = await import('next/server');
const put = (body: unknown) => PUT(new NextRequest('http://x/api/admin/settings/audiobookshelf/delivery', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.configuration.findUnique.mockResolvedValue(null);
  prismaMock.request.findMany.mockResolvedValue([
    { id: 'waiting', deliveryJob: null, audiobook: { absUpload: null } },
    { id: 'has-job', deliveryJob: { state: 'failed' }, audiobook: { absUpload: null } },
    { id: 'uploaded', deliveryJob: null, audiobook: { absUpload: { itemId: 'x' } } },
  ]);
});

describe('PUT delivery mode', () => {
  it('upload: queues downloaded books that never went to Audiobookshelf', async () => {
    const res = await put({ mode: 'upload' });
    expect(res.status).toBe(200);
    expect((await res.json()).queued).toBe(1);
    expect(queue.queueUploadDelivery).toHaveBeenCalledTimes(1);
    expect(queue.queueUploadDelivery.mock.calls[0][0]).toBe('waiting');
    expect(prismaMock.request.findMany.mock.calls[0][0].where).toMatchObject({ status: 'downloaded', audiobook: { absItemId: null } });
  });

  it('folder: queues nothing', async () => {
    await put({ mode: 'folder' });
    expect(queue.queueUploadDelivery).not.toHaveBeenCalled();
  });
});
