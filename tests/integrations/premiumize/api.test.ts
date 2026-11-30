/**
 * Component: Premiumize API Client Tests
 * Documentation: documentation/integrations/premiumize.md
 */

import { describe, expect, it, vi } from 'vitest';

const axiosMock = vi.hoisted(() => ({ create: vi.fn(() => ({ get: vi.fn(), post: vi.fn() })) }));
vi.mock('axios', () => ({ default: axiosMock, ...axiosMock }));

import { apiBaseUrl, CACHE_CHECK_BATCH, PremiumizeApi, PremiumizeApiError } from '@/lib/integrations/premiumize/api';
import { isTransientConnectionError } from '@/lib/utils/connection-errors';

function fakeHttp() {
  return { get: vi.fn(), post: vi.fn() };
}

const ok = (data: Record<string, unknown>) => ({ data: { status: 'success', ...data } });

describe('apiBaseUrl', () => {
  it('defaults to the public API and accepts a base with or without /api', () => {
    expect(apiBaseUrl(undefined)).toBe('https://www.premiumize.me/api');
    expect(apiBaseUrl('')).toBe('https://www.premiumize.me/api');
    expect(apiBaseUrl('https://pm.example/')).toBe('https://pm.example/api');
    expect(apiBaseUrl('https://pm.example/api/')).toBe('https://pm.example/api');
  });
});

describe('PremiumizeApi', () => {
  it('puts the key only in the Authorization header', () => {
    axiosMock.create.mockReturnValue({ get: vi.fn(), post: vi.fn() });
    new PremiumizeApi('secret-key');
    const options = (axiosMock.create.mock.calls.at(-1) as unknown[] | undefined)?.[0] as { baseURL: string; headers: Record<string, string> };
    expect(options.headers.Authorization).toBe('Bearer secret-key');
    expect(options.baseURL).not.toContain('secret-key');
  });

  it('turns status:error into a classified PremiumizeApiError', async () => {
    const http = fakeHttp();
    http.get.mockResolvedValue({ data: { status: 'error', message: 'Not logged in.', code: 'authentication_failed' } });
    const api = new PremiumizeApi('k', undefined, http as never);
    const error = await api.accountInfo().catch((e: unknown) => e as PremiumizeApiError);
    expect(error).toBeInstanceOf(PremiumizeApiError);
    expect(error.kind).toBe('permanent');
    expect(error.apiCode).toBe('authentication_failed');
    expect(error.message).toContain('Not logged in.');
    expect(isTransientConnectionError(error)).toBe(false);
  });

  it('marks transient codes so Bull retries the job', async () => {
    const http = fakeHttp();
    http.get.mockResolvedValue({ data: { status: 'error', message: 'slow down', code: 'rate_limit_reached' } });
    const error = await new PremiumizeApi('k', undefined, http as never).listTransfers().catch((e: unknown) => e as PremiumizeApiError);
    expect(error.kind).toBe('transient');
    expect(isTransientConnectionError(error)).toBe(true);
  });

  it('classifies quota errors', () => {
    expect(new PremiumizeApiError('x', 'account_limit_reached', '/x').kind).toBe('quota');
  });

  it('checks the cache in batches and keeps request order', async () => {
    const http = fakeHttp();
    const items = Array.from({ length: CACHE_CHECK_BATCH + 3 }, (_, i) => i.toString(16).padStart(40, '0'));
    http.post.mockImplementation(async (_url: string, body: string) => {
      const sent = new URLSearchParams(body).getAll('items[]');
      return ok({
        response: sent.map((h) => h.endsWith('2')),
        filesize: sent.map((h) => (h.endsWith('2') ? '1234' : 0)),
        filename: sent.map((h) => (h.endsWith('2') ? 'Book' : null)),
      });
    });
    const result = await new PremiumizeApi('k', undefined, http as never).checkCache(items);
    expect(http.post).toHaveBeenCalledTimes(2);
    expect(new URLSearchParams(http.post.mock.calls[0][1]).getAll('items[]')).toHaveLength(CACHE_CHECK_BATCH);
    expect(result).toHaveLength(items.length);
    expect(result[2]).toEqual({ cached: true, size: 1234, name: 'Book' });
    expect(result[1]).toEqual({ cached: false });
  });

  it('ignores the "." placeholder name for single-file cache hits', async () => {
    const http = fakeHttp();
    http.post.mockResolvedValue(ok({ response: [true], filesize: ['785054172'], filename: ['.'] }));
    const [status] = await new PremiumizeApi('k', undefined, http as never).checkCache(['a'.repeat(40)]);
    expect(status).toEqual({ cached: true, size: 785054172 });
  });

  it('creates a transfer from a magnet into a folder', async () => {
    const http = fakeHttp();
    http.post.mockResolvedValue(ok({ id: 't1', name: 'Book' }));
    const result = await new PremiumizeApi('k', undefined, http as never).createTransfer('magnet:?xt=urn:btih:abc', 'f1');
    expect(result).toMatchObject({ id: 't1', name: 'Book' });
    const body = new URLSearchParams(http.post.mock.calls[0][1]);
    expect(body.get('src')).toBe('magnet:?xt=urn:btih:abc');
    expect(body.get('folder_id')).toBe('f1');
  });

  it('uploads .torrent bytes as multipart', async () => {
    const http = fakeHttp();
    http.post.mockResolvedValue(ok({ id: 't2' }));
    await new PremiumizeApi('k', undefined, http as never).createTransfer(Buffer.from('d4:infod4:name1:xee'));
    expect(http.post.mock.calls[0][1]).toBeInstanceOf(FormData);
  });

  it('returns an empty transfer list when the field is missing', async () => {
    const http = fakeHttp();
    http.get.mockResolvedValue(ok({}));
    expect(await new PremiumizeApi('k', undefined, http as never).listTransfers()).toEqual([]);
  });
});
