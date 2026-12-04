/**
 * Component: BookDate preferences + refresh, Hardcover reading history (fork)
 * Documentation: documentation/features/bookdate-hardcover.md
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../helpers/prisma';

const prismaMock = createPrismaMock();
const auth = vi.hoisted(() => ({ body: {} as unknown }));
const hc = vi.hoisted(() => ({
  fetchHardcoverHistory: vi.fn(),
  refreshHardcoverHistory: vi.fn(),
  resolveHardcoverToken: vi.fn(),
}));

vi.mock('@/lib/db', () => ({ prisma: prismaMock }));
vi.mock('@/lib/middleware/auth', () => ({
  requireAuth: (_req: unknown, handler: (r: unknown) => unknown) =>
    handler({ user: { id: 'user-1', role: 'user' }, json: async () => auth.body, headers: new Headers({ 'content-type': 'application/json' }) }),
}));
vi.mock('@/lib/utils/request-body', () => ({ readJsonBody: async () => ({ ok: true, data: auth.body }) }));
vi.mock('@/lib/services/config.service', () => ({ getConfigService: () => ({ getBackendMode: async () => 'audiobookshelf' }) }));
vi.mock('@/lib/services/encryption.service', () => ({ getEncryptionService: () => ({ encrypt: (v: string) => `enc:${v}`, decrypt: (v: string) => v }) }));
vi.mock('@/lib/bookdate/hardcover-history', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookdate/hardcover-history')>()),
  ...hc,
}));

const { GET, PUT } = await import('@/app/api/bookdate/preferences/route');
const { POST: REFRESH } = await import('@/app/api/bookdate/hardcover/refresh/route');
const { HardcoverHistoryError } = await import('@/lib/bookdate/hardcover-history');

const counts = { total: 120, read: 90, rated: 70, wantToRead: 25, didNotFinish: 5 };
const userRow = (over: Record<string, unknown> = {}) => ({
  bookDateLibraryScope: 'full', bookDateFavoriteBookIds: null, bookDateCustomPrompt: null, bookDateOnboardingComplete: true,
  bookDateHardcoverEnabled: false, bookDateHardcoverToken: null, bookDateHardcoverHistory: null, bookDateHardcoverSyncedAt: null,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.hardcoverShelf.count.mockResolvedValue(0);
  prismaMock.bookDateRecommendation.deleteMany.mockResolvedValue({ count: 0 });
});

describe('GET /api/bookdate/preferences: hardcover', () => {
  it('reports enabled, token source, counts and last fetch, never the token', async () => {
    const synced = new Date('2026-12-04T10:00:00Z');
    prismaMock.user.findUnique.mockResolvedValue(userRow({ bookDateHardcoverEnabled: true, bookDateHardcoverToken: 'enc:secret', bookDateHardcoverHistory: { books: [], counts }, bookDateHardcoverSyncedAt: synced }));
    const body = await (await GET({} as never)).json();
    expect(body.hardcover).toEqual({ enabled: true, tokenSource: 'own', counts, syncedAt: synced.toISOString() });
    expect(JSON.stringify(body)).not.toContain('secret');
  });

  it('no own token but a Hardcover shelf: tokenSource shelf', async () => {
    prismaMock.user.findUnique.mockResolvedValue(userRow());
    prismaMock.hardcoverShelf.count.mockResolvedValue(1);
    expect((await (await GET({} as never)).json()).hardcover.tokenSource).toBe('shelf');
  });
});

describe('PUT /api/bookdate/preferences: hardcover', () => {
  it('a new token is checked against Hardcover, stored encrypted with the history; cached cards are dropped', async () => {
    auth.body = { hardcoverEnabled: true, hardcoverToken: ' Bearer tok ' };
    hc.fetchHardcoverHistory.mockResolvedValue({ books: [], counts });
    prismaMock.user.update.mockResolvedValue(userRow({ bookDateHardcoverEnabled: true, bookDateHardcoverToken: 'enc:tok' }));
    prismaMock.user.findUnique.mockResolvedValue(userRow({ bookDateHardcoverEnabled: true, bookDateHardcoverToken: 'enc:tok', bookDateHardcoverHistory: { counts } }));

    const res = await PUT({} as never);
    expect(res.status).toBe(200);
    expect(hc.fetchHardcoverHistory).toHaveBeenCalledWith('tok');
    const data = prismaMock.user.update.mock.calls[0][0].data;
    expect(data).toMatchObject({ bookDateHardcoverEnabled: true, bookDateHardcoverToken: 'enc:tok' });
    expect(data.bookDateHardcoverHistory).toEqual({ books: [], counts });
    expect(prismaMock.bookDateRecommendation.deleteMany).toHaveBeenCalledWith({ where: { userId: 'user-1', swipes: { none: {} } } });
    const body = await res.json();
    expect(body.hardcover).toMatchObject({ enabled: true, tokenSource: 'own', counts });
  });

  it('a token Hardcover refuses is not stored: 400 with the reason', async () => {
    auth.body = { hardcoverEnabled: true, hardcoverToken: 'bad' };
    hc.fetchHardcoverHistory.mockRejectedValue(new HardcoverHistoryError('Hardcover did not accept the API token', 'auth'));
    const res = await PUT({} as never);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/did not accept/);
    expect(prismaMock.user.update).not.toHaveBeenCalled();
  });

  it('turning it on without any token is refused', async () => {
    auth.body = { hardcoverEnabled: true };
    hc.resolveHardcoverToken.mockResolvedValue(null);
    const res = await PUT({} as never);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/Add a Hardcover API token/);
    expect(prismaMock.user.update).not.toHaveBeenCalled();
  });

  it('turning it on with the shelf token fetches the history right away', async () => {
    auth.body = { hardcoverEnabled: true };
    hc.resolveHardcoverToken.mockResolvedValue({ token: 'shelf', source: 'shelf' });
    prismaMock.user.update.mockResolvedValue(userRow({ bookDateHardcoverEnabled: true }));
    prismaMock.user.findUnique.mockResolvedValue(userRow({ bookDateHardcoverEnabled: true }));
    hc.refreshHardcoverHistory.mockResolvedValue({ books: [], counts });
    await PUT({} as never);
    expect(hc.refreshHardcoverHistory).toHaveBeenCalledWith('user-1');
  });

  it('a failing first fetch keeps the setting and says why', async () => {
    auth.body = { hardcoverEnabled: true };
    hc.resolveHardcoverToken.mockResolvedValue({ token: 'shelf', source: 'shelf' });
    prismaMock.user.update.mockResolvedValue(userRow({ bookDateHardcoverEnabled: true }));
    prismaMock.user.findUnique.mockResolvedValue(userRow({ bookDateHardcoverEnabled: true }));
    hc.refreshHardcoverHistory.mockRejectedValue(new Error('Hardcover rate limit reached'));
    const body = await (await PUT({} as never)).json();
    expect(body.success).toBe(true);
    expect(body.hardcover).toMatchObject({ enabled: true, error: 'Hardcover rate limit reached' });
  });

  it('an empty token removes it; other preference saves leave Hardcover and the cards alone', async () => {
    auth.body = { hardcoverToken: '' };
    prismaMock.user.update.mockResolvedValue(userRow());
    prismaMock.user.findUnique.mockResolvedValue(userRow());
    await PUT({} as never);
    expect(prismaMock.user.update.mock.calls[0][0].data.bookDateHardcoverToken).toBeNull();

    vi.clearAllMocks();
    auth.body = { customPrompt: 'more space opera' };
    prismaMock.user.update.mockResolvedValue(userRow());
    prismaMock.user.findUnique.mockResolvedValue(userRow());
    await PUT({} as never);
    expect(prismaMock.user.update.mock.calls[0][0].data).not.toHaveProperty('bookDateHardcoverEnabled');
    expect(prismaMock.bookDateRecommendation.deleteMany).not.toHaveBeenCalled();
  });

  it.each([[{ hardcoverEnabled: 'yes' }], [{ hardcoverToken: 42 }]])('rejects bad input %j', async (body) => {
    auth.body = body;
    expect((await PUT({} as never)).status).toBe(400);
  });
});

describe('POST /api/bookdate/hardcover/refresh', () => {
  it('refreshes, drops cached cards, returns counts', async () => {
    hc.refreshHardcoverHistory.mockResolvedValue({ books: [], counts });
    const res = await REFRESH({} as never);
    expect(res.status).toBe(200);
    expect((await res.json()).counts).toEqual(counts);
    expect(prismaMock.bookDateRecommendation.deleteMany).toHaveBeenCalled();
  });

  it('rate limit -> 429, other failures -> 400, with the message', async () => {
    hc.refreshHardcoverHistory.mockRejectedValueOnce(new HardcoverHistoryError('Hardcover rate limit reached', 'rate'));
    expect((await REFRESH({} as never)).status).toBe(429);
    hc.refreshHardcoverHistory.mockRejectedValueOnce(new HardcoverHistoryError('No Hardcover API token', 'auth'));
    const res = await REFRESH({} as never);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/No Hardcover API token/);
  });
});
