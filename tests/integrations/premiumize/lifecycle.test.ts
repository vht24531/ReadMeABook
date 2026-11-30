/**
 * Component: Premiumize in the shared download lifecycle (cleanup plan, protocol map)
 * Documentation: documentation/integrations/premiumize.md
 *
 * A cloud client's local copy exists only for the import: after a verified import it is
 * always removed (no seeding, no per-indexer remove-after-processing switch needed).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../../helpers/prisma';

const prismaMock = createPrismaMock();
vi.mock('@/lib/db', () => ({ prisma: prismaMock }));

import { CLIENT_PROTOCOL_MAP, getClientDisplayName, isCloudClient, SUPPORTED_CLIENT_TYPES } from '@/lib/interfaces/download-client.interface';

const DOWNLOAD_PATH = '/downloads/The Book';
// A torrent indexer without remove-after-processing: a qBittorrent download here is never removed
const indexers = async () => JSON.stringify([{ id: 1, name: 'AudioBook Bay', protocol: 'torrent' }]);

const row = (downloadClient: string, addedByRmab: boolean | null = true) => ({
  id: 'dh-1', requestId: 'req-1', downloadClient, downloadClientId: 'tr1',
  indexerId: 1, downloadStatus: 'completed', downloadPath: DOWNLOAD_PATH, addedByRmab,
});

describe('Premiumize client type', () => {
  it('is a supported torrent-protocol cloud client', () => {
    expect(SUPPORTED_CLIENT_TYPES).toContain('premiumize');
    expect(CLIENT_PROTOCOL_MAP.premiumize).toBe('torrent');
    expect(getClientDisplayName('premiumize')).toBe('Premiumize');
    expect(isCloudClient('premiumize')).toBe(true);
    expect(isCloudClient('qbittorrent')).toBe(false);
    expect(isCloudClient(null)).toBe(false);
  });
});

describe('planDownloadCleanup for a cloud client', () => {
  beforeEach(() => vi.clearAllMocks());

  it('plans removal of the local copy even for a torrent indexer', async () => {
    prismaMock.downloadHistory.findUnique.mockResolvedValue(row('premiumize'));
    const { planDownloadCleanup } = await import('@/lib/processors/organize-cleanup-guard');
    expect(await planDownloadCleanup('req-1', DOWNLOAD_PATH, 'dh-1', indexers)).toMatchObject({ kind: 'indexer', indexerId: 1 });
  });

  it('still never cleans a qBittorrent torrent (it seeds)', async () => {
    prismaMock.downloadHistory.findUnique.mockResolvedValue(row('qbittorrent'));
    const { planDownloadCleanup } = await import('@/lib/processors/organize-cleanup-guard');
    expect(await planDownloadCleanup('req-1', DOWNLOAD_PATH, 'dh-1', indexers)).toBeNull();
  });

  it('keeps the path guard: a job path that is not the completed download plans nothing', async () => {
    prismaMock.downloadHistory.findUnique.mockResolvedValue(row('premiumize'));
    const { planDownloadCleanup } = await import('@/lib/processors/organize-cleanup-guard');
    expect(await planDownloadCleanup('req-1', '/downloads/Other', 'dh-1', indexers)).toBeNull();
  });
});
