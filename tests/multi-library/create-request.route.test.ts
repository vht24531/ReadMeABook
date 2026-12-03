/**
 * Component: Create request with a target library (multi-library, fork)
 * Documentation: documentation/features/multi-library.md
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const creator = vi.hoisted(() => ({ createRequestForUser: vi.fn() }));
const libs = vi.hoisted(() => ({ valid: new Set(['', 'abs-kids']) }));

vi.mock('@/lib/middleware/auth', () => ({
  requireAuth: (req: unknown, handler: (r: unknown) => unknown) => {
    (req as { user: unknown }).user = { id: 'user-1', role: 'user' };
    return handler(req);
  },
}));
vi.mock('@/lib/db', () => ({ prisma: {} }));
vi.mock('@/lib/services/request-creator.service', () => creator);
vi.mock('@/lib/services/audiobookshelf/explicit-flag', () => ({ isExplicitMarkOn: async () => false }));
vi.mock('@/lib/services/library/target-libraries', () => ({
  isValidTargetLibrary: async (id?: string | null) => libs.valid.has(id ?? ''),
}));

const { POST } = await import('@/app/api/requests/route');
const { NextRequest } = await import('next/server');

const book = { asin: 'B0TEST0001', title: 'Kid Book', author: 'Someone' };

function post(body: unknown) {
  return POST(new NextRequest('http://localhost/api/requests', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  creator.createRequestForUser.mockResolvedValue({ success: true, request: { id: 'req-1' } });
});

describe('POST /api/requests targetLibraryId', () => {
  it('passes a configured library through', async () => {
    const res = await post({ audiobook: book, targetLibraryId: 'abs-kids' });
    expect(res.status).toBe(201);
    expect(creator.createRequestForUser.mock.calls[0][2]).toMatchObject({ targetLibraryId: 'abs-kids' });
  });

  it('rejects a library that is not configured, creating nothing', async () => {
    const res = await post({ audiobook: book, targetLibraryId: 'abs-someone-elses' });
    expect(res.status).toBe(400);
    expect((await res.json()).message).toMatch(/not one of the configured libraries/);
    expect(creator.createRequestForUser).not.toHaveBeenCalled();
  });

  it('omitted: no target is passed, so a re-request keeps its old library', async () => {
    await post({ audiobook: book });
    expect(creator.createRequestForUser.mock.calls[0][2]).not.toHaveProperty('targetLibraryId');
  });

  it('generateChapters is passed for admins only', async () => {
    await post({ audiobook: book, generateChapters: true });
    expect(creator.createRequestForUser.mock.calls[0][2]).toMatchObject({ generateChapters: false }); // role user
  });
});
