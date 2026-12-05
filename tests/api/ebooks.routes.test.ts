/**
 * Ebook download routes (fork): search, create, list, delete, retry, file-to-device, admin settings.
 * Documentation: documentation/features/ebook-downloads.md
 */

import { promises as fs, mkdtempSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  user: { id: 'user-1', role: 'user' } as { id: string; role: string },
  body: {} as unknown,
  url: 'http://localhost/api/ebooks/search?q=project+hail+mary',
  settings: {
    enabled: true,
    zlib: { configured: true, email: 'reader@example.com', domains: ['z.example'], domainsRaw: '' },
    libgen: { enabled: true, domains: ['lg.example'], domainsRaw: '' },
    retentionDays: 30,
    format: 'epub',
    language: '',
  },
  downloadAccess: true,
  config: [] as Array<{ key: string; value: string; encrypted?: boolean }>,
}));

const prismaMock = vi.hoisted(() => ({
  ebookDownload: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(async () => ({})),
    delete: vi.fn(async () => ({})),
    count: vi.fn(async () => 0),
  },
  user: { findUnique: vi.fn() },
}));
const queue = vi.hoisted(() => ({ addEbookDownloadJob: vi.fn(async () => 'job-1') }));
const src = vi.hoisted(() => ({
  search: vi.fn(),
  login: vi.fn(),
  account: vi.fn(),
}));

vi.mock('@/lib/db', () => ({ prisma: prismaMock }));
vi.mock('@/lib/middleware/auth', () => ({
  requireAuth: (_req: unknown, handler: (r: unknown) => unknown) =>
    handler({ user: h.user, url: h.url, signal: undefined, headers: new Headers({ 'content-type': 'application/json' }), json: async () => h.body }),
  requireAdmin: (req: { user: { role: string } }, handler: (r: unknown) => unknown) =>
    req.user.role === 'admin' ? handler(req) : new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 }),
}));
vi.mock('@/lib/utils/request-body', async (orig) => ({
  ...(await orig<typeof import('@/lib/utils/request-body')>()),
  readJsonBody: async () => ({ ok: true, data: h.body }),
}));
vi.mock('@/lib/utils/permissions', () => ({ resolveDownloadAccess: async () => h.downloadAccess }));
vi.mock('@/lib/services/job-queue.service', () => ({ getJobQueueService: () => queue }));
vi.mock('@/lib/services/auth/local-account-status', () => ({ getSessionRefusal: () => null }));
vi.mock('@/lib/ebooks/settings', async (orig) => ({
  ...(await orig<typeof import('@/lib/ebooks/settings')>()),
  getEbookSettings: vi.fn(async () => h.settings),
  getEnabledSources: vi.fn(async () => [{ id: 'zlibrary', search: src.search, open: vi.fn() }]),
  getZlibSource: vi.fn(async () => ({ account: src.account, search: src.search })),
  setEbookConfig: vi.fn(async (entries: typeof h.config) => { h.config.push(...entries); }),
}));
vi.mock('@/lib/ebooks/zlibrary', async (orig) => {
  const real = await orig<typeof import('@/lib/ebooks/zlibrary')>();
  class Fake {
    static login = src.login;
    account = src.account;
    search = src.search;
  }
  return { ...real, ZLibrarySource: Fake };
});
vi.mock('@/lib/ebooks/libgen', async (orig) => {
  const real = await orig<typeof import('@/lib/ebooks/libgen')>();
  class Fake { search = vi.fn(async () => [{}, {}]); }
  return { ...real, LibgenSource: Fake };
});

const { GET: SEARCH } = await import('@/app/api/ebooks/search/route');
const { GET: LIST, POST: CREATE } = await import('@/app/api/ebooks/downloads/route');
const { DELETE: REMOVE, POST: ACTION } = await import('@/app/api/ebooks/downloads/[id]/route');
const { POST: LINK, GET: FILE } = await import('@/app/api/ebooks/downloads/[id]/file/route');
const { GET: ADMIN_GET, PUT: ADMIN_PUT, POST: ADMIN_POST } = await import('@/app/api/admin/settings/ebooks/route');
const { EbookSourceError } = await import('@/lib/ebooks/types');

const ID = '11111111-2222-3333-4444-555555555555';
const ctx = { params: Promise.resolve({ id: ID }) };
const req = (url = 'http://localhost/x') => ({ nextUrl: new URL(url), url } as never);

const result = {
  title: 'Project Hail Mary',
  author: 'Andy Weir',
  format: 'epub',
  sizeBytes: 1265015,
  coverUrl: 'https://covers.example/x.jpg',
  sources: [
    { source: 'libgen', ref: { md5: 'a'.repeat(32) } },
    { source: 'zlibrary', ref: { id: 17576434, hash: 'adfbf8' } },
  ],
};
const row = (over: Record<string, unknown> = {}) => ({
  id: ID, userId: 'user-1', title: 'Project Hail Mary', author: 'Andy Weir', format: 'epub', sizeBytes: 5, language: 'english', year: 2021,
  coverUrl: null, source: 'libgen', status: 'ready', progress: 100, errorMessage: null, fileName: 'Andy Weir - Project Hail Mary.epub',
  createdAt: new Date('2026-12-01T00:00:00Z'), completedAt: new Date('2026-12-01T00:00:00Z'), ...over,
});

let store: string;
beforeEach(() => {
  vi.clearAllMocks();
  h.user = { id: 'user-1', role: 'user' };
  h.downloadAccess = true;
  h.settings.enabled = true;
  h.settings.zlib.configured = true;
  h.config = [];
  prismaMock.user.findUnique.mockResolvedValue({ id: 'user-1', role: 'user', downloadAccess: null, deletedAt: null });
  prismaMock.ebookDownload.count.mockResolvedValue(0);
  store = mkdtempSync(path.join(os.tmpdir(), 'rmab-ebook-routes-'));
  process.env.EBOOK_STORE_DIR = store;
});
afterEach(async () => {
  delete process.env.EBOOK_STORE_DIR;
  await fs.rm(store, { recursive: true, force: true });
});

describe('GET /api/ebooks/search', () => {
  it('404 when the feature is off', async () => {
    h.settings.enabled = false;
    expect((await SEARCH(req())).status).toBe(404);
  });

  it('403 without download access', async () => {
    h.downloadAccess = false;
    expect((await SEARCH(req())).status).toBe(403);
  });

  it('searches with the preferred format and returns merged results + source status', async () => {
    h.url = 'http://localhost/api/ebooks/search?q=project+hail+mary';
    src.search.mockResolvedValue([{ source: 'zlibrary', ref: { id: 1, hash: 'h' }, title: 'Project Hail Mary', author: 'Andy Weir', format: 'epub', identifiers: [] }]);
    const res = await SEARCH(req());
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.format).toBe('epub');
    expect(body.results).toHaveLength(1);
    expect(body.sources.zlibrary).toEqual({ ok: true, count: 1 });
    expect(src.search.mock.calls[0][0]).toMatchObject({ query: 'project hail mary', formats: ['epub'] });
  });

  it('rejects one-letter queries; an unknown format falls back to the preference', async () => {
    h.url = 'http://localhost/api/ebooks/search?q=a';
    expect((await SEARCH(req())).status).toBe(400);
    h.url = 'http://localhost/api/ebooks/search?q=dune&format=exe';
    src.search.mockResolvedValue([]);
    expect((await (await SEARCH(req())).json()).format).toBe('epub');
  });
});

describe('POST /api/ebooks/downloads', () => {
  it('creates a download (first source + the rest as fallbacks) and queues the job', async () => {
    h.body = { result, alternatives: [{ ...result, sources: [{ source: 'libgen', ref: { md5: 'b'.repeat(32) } }] }] };
    prismaMock.ebookDownload.create.mockImplementation(async ({ data }: any) => ({ ...row({ status: 'queued', completedAt: null }), ...data }));
    const res = await CREATE(req());
    expect(res.status).toBe(201);
    const data = prismaMock.ebookDownload.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ userId: 'user-1', source: 'libgen', sourceRef: { md5: 'a'.repeat(32) }, format: 'epub', status: 'queued' });
    expect(data.alternatives).toEqual([
      { source: 'zlibrary', ref: { id: 17576434, hash: 'adfbf8' }, format: 'epub', sizeBytes: 1265015 },
      { source: 'libgen', ref: { md5: 'b'.repeat(32) }, format: 'epub', sizeBytes: 1265015 },
    ]);
    expect(queue.addEbookDownloadJob).toHaveBeenCalledWith(data.id ?? ID);
  });

  it('rejects mismatched refs, unknown sources and non-https covers', async () => {
    for (const bad of [
      { ...result, sources: [{ source: 'libgen', ref: { id: 1, hash: 'x' } }] },
      { ...result, sources: [{ source: 'annas', ref: { md5: 'a'.repeat(32) } }] },
      { ...result, sources: [{ source: 'libgen', ref: { md5: '../../etc/passwd' } }] },
      { ...result, coverUrl: 'javascript:alert(1)' },
    ]) {
      h.body = { result: bad };
      expect((await CREATE(req())).status).toBe(400);
    }
    expect(prismaMock.ebookDownload.create).not.toHaveBeenCalled();
  });

  it('caps active downloads per user', async () => {
    h.body = { result };
    prismaMock.ebookDownload.count.mockResolvedValue(10);
    expect((await CREATE(req())).status).toBe(429);
  });
});

describe('GET /api/ebooks/downloads', () => {
  it('users see their own, with the expiry date', async () => {
    prismaMock.ebookDownload.findMany.mockResolvedValue([row()]);
    const body = await (await LIST(req())).json();
    expect(prismaMock.ebookDownload.findMany.mock.calls[0][0].where).toEqual({ userId: 'user-1' });
    expect(body.downloads[0]).toMatchObject({ id: ID, status: 'ready', sourceLabel: 'Library Genesis', expiresAt: '2026-12-31T00:00:00.000Z' });
    expect(body.retentionDays).toBe(30);
  });

  it('admins see everyone\'s', async () => {
    h.user = { id: 'admin-1', role: 'admin' };
    prismaMock.ebookDownload.findMany.mockResolvedValue([]);
    await LIST(req());
    expect(prismaMock.ebookDownload.findMany.mock.calls[0][0].where).toEqual({});
  });
});

describe('DELETE / retry', () => {
  it('deletes only the owner\'s download and its folder', async () => {
    await fs.mkdir(path.join(store, ID));
    await fs.writeFile(path.join(store, ID, 'a.epub'), 'x');
    prismaMock.ebookDownload.findFirst.mockResolvedValue(row());
    const res = await REMOVE(req(), ctx);
    expect(res.status).toBe(200);
    expect(prismaMock.ebookDownload.findFirst.mock.calls[0][0].where).toEqual({ id: ID, userId: 'user-1' });
    await expect(fs.stat(path.join(store, ID))).rejects.toThrow();
  });

  it('someone else\'s download → 404', async () => {
    prismaMock.ebookDownload.findFirst.mockResolvedValue(null);
    expect((await REMOVE(req(), ctx)).status).toBe(404);
    expect(prismaMock.ebookDownload.delete).not.toHaveBeenCalled();
  });

  it('retry only from failed', async () => {
    h.body = { action: 'retry' };
    prismaMock.ebookDownload.findFirst.mockResolvedValue(row({ status: 'ready' }));
    expect((await ACTION(req(), ctx)).status).toBe(409);
    prismaMock.ebookDownload.findFirst.mockResolvedValue(row({ status: 'failed' }));
    expect((await ACTION(req(), ctx)).status).toBe(200);
    expect(queue.addEbookDownloadJob).toHaveBeenCalledWith(ID);
  });
});

describe('file to device', () => {
  async function withFile() {
    await fs.mkdir(path.join(store, ID));
    await fs.writeFile(path.join(store, ID, 'Andy Weir - Project Hail Mary.epub'), 'PK\x03\x04data');
    prismaMock.ebookDownload.findFirst.mockResolvedValue(row());
  }

  it('issues a link scoped to this ebook and streams the file', async () => {
    await withFile();
    const link = await (await LINK(req(), ctx)).json();
    expect(link.url).toMatch(new RegExp(`^/api/ebooks/downloads/${ID}/file\\?token=`));
    const res = await FILE(req(`http://localhost${link.url}`), ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/epub+zip');
    expect(res.headers.get('content-disposition')).toContain('Andy%20Weir%20-%20Project%20Hail%20Mary.epub');
    expect(await res.text()).toBe('PK\x03\x04data');
  });

  it('refuses a missing or foreign token, and an audiobook download token', async () => {
    await withFile();
    expect((await FILE(req(`http://localhost/x`), ctx)).status).toBe(401);
    const { generateDownloadToken } = await import('@/lib/utils/jwt');
    const audiobookToken = generateDownloadToken('user-1', ID);
    expect((await FILE(req(`http://localhost/x?token=${audiobookToken}`), ctx)).status).toBe(401);
  });

  it('no link without download access', async () => {
    await withFile();
    h.downloadAccess = false;
    expect((await LINK(req(), ctx)).status).toBe(403);
  });

  it('no link when the file is gone', async () => {
    prismaMock.ebookDownload.findFirst.mockResolvedValue(row());
    expect((await LINK(req(), ctx)).status).toBe(404);
  });
});

describe('admin settings', () => {
  it('admin only', async () => {
    expect((await ADMIN_GET(req())).status).toBe(403);
  });

  it('cannot turn on without a Z-Library account', async () => {
    h.user = { id: 'admin-1', role: 'admin' };
    h.settings.zlib.configured = false;
    h.body = { enabled: true };
    const res = await ADMIN_PUT(req());
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/Z-Library/);
  });

  it('saves retention, format and normalized mirrors', async () => {
    h.user = { id: 'admin-1', role: 'admin' };
    h.body = { retentionDays: 14, format: 'pdf', zlibDomains: 'https://my.mirror/x, z-lib.gd' };
    expect((await ADMIN_PUT(req())).status).toBe(200);
    expect(h.config).toEqual(expect.arrayContaining([
      { key: 'ebooks.retention_days', value: '14' },
      { key: 'ebooks.format', value: 'pdf' },
      { key: 'ebooks.zlib.domains', value: 'my.mirror, z-lib.gd' },
    ]));
    h.body = { retentionDays: -1 };
    expect((await ADMIN_PUT(req())).status).toBe(400);
  });

  it('login stores id + encrypted key + e-mail, never the password', async () => {
    h.user = { id: 'admin-1', role: 'admin' };
    h.body = { action: 'login', email: 'reader@example.com', password: 'hunter2-secret' };
    src.login.mockResolvedValue({ userId: '42', userKey: 'k'.repeat(32) });
    src.account.mockResolvedValue({ id: '42', email: 'reader@example.com', name: 'reader', downloadsToday: 1, downloadsLimit: 10 });
    const res = await ADMIN_POST(req());
    expect(res.status).toBe(200);
    expect(h.config).toEqual([
      { key: 'ebooks.zlib.user_id', value: '42' },
      { key: 'ebooks.zlib.user_key', value: 'k'.repeat(32), encrypted: true },
      { key: 'ebooks.zlib.email', value: 'reader@example.com' },
    ]);
    const text = JSON.stringify(await res.json()) + JSON.stringify(h.config);
    expect(text).not.toContain('hunter2-secret');
    expect(text).not.toContain('k'.repeat(32).slice(0, 20) + '"}],"account');
  });

  it('wrong password → 400 with Z-Library\'s message, nothing stored', async () => {
    h.user = { id: 'admin-1', role: 'admin' };
    h.body = { action: 'login', email: 'reader@example.com', password: 'bad' };
    src.login.mockRejectedValue(new EbookSourceError('Z-Library: Incorrect email or password', 'auth'));
    const res = await ADMIN_POST(req());
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Z-Library: Incorrect email or password');
    expect(h.config).toEqual([]);
  });

  it('GET never returns the key', async () => {
    h.user = { id: 'admin-1', role: 'admin' };
    const body = await (await ADMIN_GET(req())).json();
    expect(body.zlib).toEqual({ configured: true, email: 'reader@example.com', domains: '', defaultDomains: expect.any(String) });
  });

  it('test reports account quota and LibGen search', async () => {
    h.user = { id: 'admin-1', role: 'admin' };
    h.body = { action: 'test' };
    src.account.mockResolvedValue({ id: '42', email: 'reader@example.com', name: 'reader', downloadsToday: 3, downloadsLimit: 10 });
    src.search.mockResolvedValue([{}, {}, {}]);
    const body = await (await ADMIN_POST(req())).json();
    expect(body.results.zlibrary).toMatchObject({ ok: true, downloadsToday: 3, downloadsLimit: 10 });
    expect(body.results.libgen).toMatchObject({ ok: true, message: 'Search works (2 results)' });
  });
});
