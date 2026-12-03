/**
 * Self-update bridge: release lookup, "is newer", helper liveness, request handoff, and the
 * admin routes for update and backup/restore.
 * Documentation: documentation/features/self-update.md
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const realFetch = globalThis.fetch;
let dir: string;

const auth = vi.hoisted(() => ({ role: 'admin' as 'admin' | 'user' }));
vi.mock('@/lib/middleware/auth', () => ({
  requireAuth: (req: unknown, h: (r: unknown) => unknown) => h({ ...(req as object), user: { username: 'admin', role: auth.role } }),
  requireAdmin: (_req: unknown, h: () => unknown) =>
    auth.role === 'admin' ? h() : new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 }),
}));

async function loadService() {
  vi.resetModules();
  return import('@/lib/services/maintenance/maintenance.service');
}

function writeStatus(status: object) {
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'state/status.json'), JSON.stringify(status));
}

beforeEach(() => {
  vi.stubGlobal('fetch', realFetch);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rmab-su-'));
  process.env.RMAB_MAINTENANCE_DIR = path.join(dir, 'maint');
  process.env.RMAB_UPDATE_STATE_DIR = path.join(dir, 'state');
  process.env.RMAB_BUILD_MANIFEST = path.join(dir, 'build-manifest.json');
  auth.role = 'admin';
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.RMAB_MAINTENANCE_DIR;
  delete process.env.RMAB_UPDATE_STATE_DIR;
  delete process.env.RMAB_BUILD_MANIFEST;
  vi.unstubAllGlobals();
});

describe('maintenance service', () => {
  const release = (over: object = {}) => ({
    tag_name: 'build-20261203-abc1234',
    html_url: 'https://github.com/x/y/releases/tag/build-20261203-abc1234',
    body: 'Latest change: fix\n\n<!-- rmab-build {"commit":"abc1234","buildDate":"2026-12-03T10:00:00Z","appVersion":"1.3.0-fork"} -->',
    ...over,
  });

  it('reads the latest update build from GitHub', async () => {
    const svc = await loadService();
    const fetchMock = vi.fn(async (url: string) => url && new Response(JSON.stringify(release())));
    const latest = await svc.getLatestRelease(fetchMock as unknown as typeof fetch);
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.github.com/repos/vht24531/ReadMeABook/releases/latest');
    expect(latest).toMatchObject({ tag: 'build-20261203-abc1234', commit: 'abc1234', buildDate: '2026-12-03T10:00:00Z', notes: 'Latest change: fix' });
  });

  it('ignores releases that are not update builds and repos without releases', async () => {
    const svc = await loadService();
    expect(await svc.getLatestRelease((async () => new Response(JSON.stringify(release({ tag_name: 'v1.3.0' })))) as unknown as typeof fetch)).toBeNull();
    expect(await svc.getLatestRelease((async () => new Response('{}', { status: 404 })) as unknown as typeof fetch)).toBeNull();
    await expect(svc.getLatestRelease((async () => new Response('{}', { status: 403 })) as unknown as typeof fetch)).rejects.toThrow(/HTTP 403/);
  });

  it('calls a release newer only when it is a different, later build', async () => {
    const svc = await loadService();
    const latest = { tag: 't', commit: 'abc1234', buildDate: '2026-12-03T10:00:00Z', url: '', notes: '' };
    expect(svc.isNewer({ commit: 'def5678', buildDate: '2026-12-02T10:00:00Z' }, latest)).toBe(true);
    expect(svc.isNewer({ commit: 'abc1234', buildDate: '2026-12-01T10:00:00Z' }, latest)).toBe(false);
    expect(svc.isNewer({ commit: 'def5678', buildDate: '2026-12-04T10:00:00Z' }, latest)).toBe(false);
    expect(svc.isNewer(null, latest)).toBe(false);
  });

  it('hands a request to a live, idle helper, and refuses otherwise', async () => {
    const svc = await loadService();
    await expect(svc.requestAction('update')).rejects.toThrow(/not running/);

    writeStatus({ state: 'idle', heartbeat: new Date(Date.now() - 10 * 60_000).toISOString() });
    await expect(svc.requestAction('update')).rejects.toThrow(/not running/);

    writeStatus({ state: 'running', action: 'backup', heartbeat: new Date().toISOString() });
    await expect(svc.requestAction('update')).rejects.toThrow(/Another task is running \(backup\)/);

    writeStatus({ state: 'done', heartbeat: new Date().toISOString() });
    await svc.requestAction('update');
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'maint/request.json'), 'utf8'))).toMatchObject({ action: 'update' });
    await expect(svc.requestAction('rollback')).rejects.toThrow(/already requested/);
  });
});

describe('admin routes', () => {
  const req = (url: string, init: RequestInit = {}) => {
    const r = new Request(`http://localhost${url}`, init) as Request & { nextUrl: URL };
    r.nextUrl = new URL(r.url);
    return r as never;
  };

  it('update GET reports installed build, latest release and status', async () => {
    fs.writeFileSync(path.join(dir, 'build-manifest.json'), JSON.stringify({ commit: 'def5678', buildDate: '2026-12-02T10:00:00Z' }));
    writeStatus({ state: 'idle', heartbeat: new Date().toISOString() });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ tag_name: 'build-20261203-abc1234', body: '<!-- rmab-build {"commit":"abc1234","buildDate":"2026-12-03T10:00:00Z"} -->' }))));
    vi.resetModules();
    const { GET } = await import('@/app/api/admin/system/update/route');
    const res = await GET(req('/api/admin/system/update'));
    const body = await res.json();
    expect(body).toMatchObject({ installed: { commit: 'def5678' }, latest: { commit: 'abc1234' }, updateAvailable: true, helper: { available: true } });
  });

  it('update POST accepts only update/rollback and queues it', async () => {
    writeStatus({ state: 'idle', heartbeat: new Date().toISOString() });
    vi.resetModules();
    const { POST } = await import('@/app/api/admin/system/update/route');
    const bad = await POST(req('/api/admin/system/update', { method: 'POST', body: JSON.stringify({ action: 'restore' }), headers: { 'content-type': 'application/json' } }));
    expect(bad.status).toBe(400);
    const ok = await POST(req('/api/admin/system/update', { method: 'POST', body: JSON.stringify({ action: 'update', tag: 'build-20000101-0000000' }), headers: { 'content-type': 'application/json' } }));
    expect(ok.status).toBe(202);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'maint/request.json'), 'utf8'))).toEqual({ action: 'update', at: expect.any(String) });
  });

  it('non-admins get 403', async () => {
    auth.role = 'user';
    vi.resetModules();
    const { POST } = await import('@/app/api/admin/system/update/route');
    const res = await POST(req('/api/admin/system/update', { method: 'POST', body: '{"action":"update"}', headers: { 'content-type': 'application/json' } }));
    expect(res.status).toBe(403);
    expect(fs.existsSync(path.join(dir, 'maint/request.json'))).toBe(false);
  });

  it('restore PUT stores a gzip upload and queues the restore; rejects non-gzip', async () => {
    writeStatus({ state: 'idle', heartbeat: new Date().toISOString() });
    vi.resetModules();
    const { PUT } = await import('@/app/api/admin/system/backup/route');
    const notGzip = await PUT(req('/api/admin/system/backup', { method: 'PUT', body: 'hello' }));
    expect(notGzip.status).toBe(400);
    expect(fs.existsSync(path.join(dir, 'maint/restore.tar.gz'))).toBe(false);

    const gz = Buffer.from([0x1f, 0x8b, 8, 0, 1, 2, 3]);
    const ok = await PUT(req('/api/admin/system/backup', { method: 'PUT', body: gz }));
    expect(ok.status).toBe(202);
    expect(fs.readFileSync(path.join(dir, 'maint/restore.tar.gz'))).toEqual(gz);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'maint/request.json'), 'utf8')).action).toBe('restore');
  });

  it('backup GET serves the finished file, 404 before', async () => {
    vi.resetModules();
    const { GET } = await import('@/app/api/admin/system/backup/route');
    expect((await GET(req('/api/admin/system/backup?download=1'))).status).toBe(404);
    fs.mkdirSync(path.join(dir, 'maint'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'maint/backup.tar.gz'), 'data');
    const res = await GET(req('/api/admin/system/backup?download=1'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toMatch(/readmeabook-backup-\d{4}-\d{2}-\d{2}\.tar\.gz/);
    expect(await res.text()).toBe('data');
  });
});
