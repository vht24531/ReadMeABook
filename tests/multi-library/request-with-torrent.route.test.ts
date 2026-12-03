/**
 * Multi-library (fork): a release picked in interactive search goes to the chosen library.
 * Documentation: documentation/features/multi-library.md
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../helpers/prisma';

const prismaMock = createPrismaMock();
const state = vi.hoisted(() => ({ body: {} as unknown }));
const jobQueueMock = vi.hoisted(() => ({ addDownloadJob: vi.fn(), addNotificationJob: vi.fn(() => Promise.resolve()) }));
const audibleServiceMock = vi.hoisted(() => ({ getAudiobookDetails: vi.fn() }));

vi.mock('@/lib/middleware/auth', () => ({
  requireAuth: (_req: unknown, handler: (r: unknown) => unknown) => handler({ user: { id: 'user-1', role: 'admin' }, json: async () => state.body }),
}));
vi.mock('@/lib/db', () => ({ prisma: prismaMock }));
vi.mock('@/lib/services/job-queue.service', () => ({ getJobQueueService: () => jobQueueMock }));
vi.mock('@/lib/utils/audiobook-matcher', () => ({ findPlexMatch: vi.fn().mockResolvedValue(null) }));
vi.mock('@/lib/integrations/audible.service', () => ({ getAudibleService: () => audibleServiceMock }));
vi.mock('@/lib/integrations/prowlarr-connection', () => ({
  getProwlarrConnection: async () => ({
    baseUrl: 'http://prowlarr:9696',
    apiKey: 'test-prowlarr-key',
    base: { origin: 'http://prowlarr:9696', protocol: 'http:', hostname: 'prowlarr', host: 'prowlarr:9696', port: '9696', defaultPort: false, userinfo: '', basePath: '' },
  }),
}));
vi.mock('@/lib/services/library/target-libraries', () => ({
  isValidTargetLibrary: async (id?: string | null) => ['', 'abs-kids'].includes(id ?? ''),
  storedTargetLibraryId: async (id?: string | null) => (id ? id : null),
}));
vi.mock('@/lib/middleware/interactive-search-access', () => ({ denyWithoutInteractiveSearchAccess: async () => null }));

const TORRENT = { guid: 'guid', title: 'Torrent', size: 100, indexer: 'Indexer', downloadUrl: 'http://prowlarr:9696/1/download', publishDate: '2024-01-01' };
const book = { asin: 'B0TORRLIB1', title: 'Kid Book', author: 'Someone' };

async function post(body: Record<string, unknown>) {
  state.body = { audiobook: book, torrent: TORRENT, ...body };
  const { POST } = await import('@/app/api/audiobooks/request-with-torrent/route');
  return POST({} as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  audibleServiceMock.getAudiobookDetails.mockResolvedValue(null);
  prismaMock.audiobook.findFirst.mockResolvedValue(null);
  prismaMock.user.findUnique.mockResolvedValue({ id: 'user-1', role: 'admin', autoApproveRequests: null, plexUsername: 'user' });
  prismaMock.audiobook.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'ab-1', ...data }));
  prismaMock.audiobook.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'ab-1', ...data }));
  prismaMock.request.create.mockResolvedValue({ id: 'req-1', audiobook: { id: 'ab-1' }, user: { id: 'user-1', plexUsername: 'user' } });
});

describe('POST /api/audiobooks/request-with-torrent targetLibraryId', () => {
  it('saves the chosen library on the new request', async () => {
    prismaMock.request.findFirst.mockResolvedValue(null);
    const res = await post({ targetLibraryId: 'abs-kids' });
    expect(res.status).toBe(201);
    expect(prismaMock.request.create.mock.calls[0][0].data).toMatchObject({ targetLibraryId: 'abs-kids' });
  });

  it('no choice: the main library (null)', async () => {
    prismaMock.request.findFirst.mockResolvedValue(null);
    await post({});
    expect(prismaMock.request.create.mock.calls[0][0].data).toMatchObject({ targetLibraryId: null });
  });

  it('refuses a library that is not configured, creating nothing', async () => {
    prismaMock.request.findFirst.mockResolvedValue(null);
    const res = await post({ targetLibraryId: 'abs-someone-elses' });
    expect(res.status).toBe(400);
    expect(prismaMock.request.create).not.toHaveBeenCalled();
  });

  it('generateChapters (admin): the new request is marked to get chapters after import', async () => {
    prismaMock.request.findFirst.mockResolvedValue(null);
    await post({ generateChapters: true });
    expect(prismaMock.request.create.mock.calls[0][0].data.chapterJob).toMatchObject({ wanted: true, state: 'queued' });
  });
});
