/**
 * Upload delivery (fork): a new Audiobookshelf install starts with upload delivery; an existing
 * choice is not changed.
 * Documentation: documentation/features/abs-upload-delivery.md
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../helpers/prisma';

const prismaMock = createPrismaMock();
const listCategories = vi.hoisted(() => vi.fn());

vi.mock('@/lib/db', () => ({ prisma: prismaMock }));
vi.mock('bcrypt', () => ({ default: { hash: vi.fn(async () => 'hashed') }, hash: vi.fn(async () => 'hashed') }));
vi.mock('@/lib/services/encryption.service', () => ({
  getEncryptionService: () => ({ encrypt: (v: string) => `enc-${v}`, isEncryptedFormat: (v: string) => typeof v === 'string' && v.startsWith('enc-') }),
}));
vi.mock('@/lib/utils/jwt', () => ({ generateAccessToken: () => 'access', generateRefreshToken: () => 'refresh' }));
vi.mock('@/lib/services/download-client-manager.service', () => ({
  getDownloadClientManager: () => ({ listCategories }),
}));


const body = {
  json: async () => ({
    backendMode: 'audiobookshelf',
    authMethod: 'both',
    admin: { username: 'admin', password: 'pass' },
    audiobookshelf: { server_url: 'http://abs:13378', api_token: 'tok', library_id: 'lib-1', trigger_scan_after_import: false },
    prowlarr: { url: 'http://prowlarr', api_key: 'key', indexers: [{ id: 1 }] },
    downloadClient: [{ id: 'temp-1', type: 'premiumize', name: 'Premiumize', enabled: true, url: 'https://www.premiumize.me', password: 'key', disableSSLVerify: false, remotePathMappingEnabled: false }],
    oidc: { provider_name: 'OIDC', issuer_url: 'https://issuer', client_id: 'c', client_secret: 's' },
    registration: { require_admin_approval: false },
    paths: { download_dir: '/downloads', media_dir: '/media/audiobooks' },
  }),
} as never;

describe('setup complete: delivery mode', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.user.create.mockResolvedValue({ id: 'admin-1', plexId: 'local-admin', plexUsername: 'admin', plexEmail: null, role: 'admin', avatarUrl: null });
    prismaMock.configuration.upsert.mockResolvedValue({});
    prismaMock.scheduledJob.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.bookDateConfig.findFirst.mockResolvedValue(null);
  });

  it('writes upload as the default, without overwriting an existing value', async () => {
    const { POST } = await import('@/app/api/setup/complete/route');
    await POST(body); // later steps (job scheduling) are not mocked here; the config writes come first
    const call = prismaMock.configuration.upsert.mock.calls.find((c: unknown[]) => (c[0] as { where: { key: string } }).where.key === 'audiobookshelf.delivery_mode');
    expect(call?.[0]).toEqual({ where: { key: 'audiobookshelf.delivery_mode' }, update: {}, create: { key: 'audiobookshelf.delivery_mode', value: 'upload' } });
  });
});
