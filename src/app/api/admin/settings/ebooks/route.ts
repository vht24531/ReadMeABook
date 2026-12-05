/**
 * Component: Ebook downloads, admin settings API (fork)
 * Documentation: documentation/features/ebook-downloads.md
 *
 * GET  admin: settings + Z-Library account status (never the key)
 * PUT  admin: { enabled?, libgenEnabled?, zlibDomains?, libgenDomains?, retentionDays?, format?, language? }
 * POST admin: { action: 'login', email, password }      signs in to Z-Library, stores id + key
 *             { action: 'session', userId, userKey }    stores id + key copied from a browser
 *             { action: 'logout' }                      forgets the account (turns the feature off)
 *             { action: 'test' }                        checks each source: account + quota, search
 * The password is used once to sign in and is never stored.
 */

import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireAuth, requireAdmin, AuthenticatedRequest } from '@/lib/middleware/auth';
import { readJsonBody, AUTH_JSON_BODY_LIMIT_BYTES } from '@/lib/utils/request-body';
import {
  EBOOK_KEYS,
  MAX_RETENTION_DAYS,
  getEbookSettings,
  getZlibSource,
  setEbookConfig,
} from '@/lib/ebooks/settings';
import { parseDomains } from '@/lib/ebooks/http';
import { ZLIB_DEFAULT_DOMAINS, ZLibrarySource } from '@/lib/ebooks/zlibrary';
import { LIBGEN_DEFAULT_DOMAINS, LibgenSource } from '@/lib/ebooks/libgen';
import { EBOOK_FORMATS, EbookSourceError } from '@/lib/ebooks/types';
import { RMABLogger } from '@/lib/utils/logger';

const logger = RMABLogger.create('API.Admin.Ebooks');

const domains = z.string().max(1000);
const putBody = z.object({
  enabled: z.boolean().optional(),
  libgenEnabled: z.boolean().optional(),
  zlibDomains: domains.optional(),
  libgenDomains: domains.optional(),
  retentionDays: z.number().int().min(0).max(MAX_RETENTION_DAYS).optional(),
  format: z.enum([...EBOOK_FORMATS, 'any']).optional(),
  language: z.string().trim().toLowerCase().max(40).regex(/^[a-z ]*$/).optional(),
});
const postBody = z.discriminatedUnion('action', [
  z.object({ action: z.literal('login'), email: z.string().trim().email().max(200), password: z.string().min(1).max(200) }),
  z.object({ action: z.literal('session'), userId: z.string().trim().regex(/^\d{1,15}$/), userKey: z.string().trim().regex(/^[A-Za-z0-9]{8,128}$/) }),
  z.object({ action: z.literal('logout') }),
  z.object({ action: z.literal('test') }),
]);

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function view() {
  const s = await getEbookSettings();
  return {
    enabled: s.enabled,
    zlib: { configured: s.zlib.configured, email: s.zlib.email, domains: s.zlib.domainsRaw, defaultDomains: ZLIB_DEFAULT_DOMAINS.join(', ') },
    libgen: { enabled: s.libgen.enabled, domains: s.libgen.domainsRaw, defaultDomains: LIBGEN_DEFAULT_DOMAINS.join(', ') },
    retentionDays: s.retentionDays,
    format: s.format,
    language: s.language,
  };
}

async function get() {
  return NextResponse.json(await view());
}

async function put(req: AuthenticatedRequest) {
  const read = await readJsonBody(req);
  if (!read.ok) return read.response;
  const p = putBody.safeParse(read.data);
  if (!p.success) return NextResponse.json({ error: p.error.issues[0]?.message ?? 'Invalid settings' }, { status: 400 });
  const b = p.data;
  const cur = await getEbookSettings();
  if (b.enabled && !cur.zlib.configured) {
    return NextResponse.json({ error: 'Sign in to Z-Library first: ebook downloads need a Z-Library account' }, { status: 400 });
  }
  const norm = (raw: string, fallback: readonly string[]) => {
    const list = parseDomains(raw, []);
    return list.length && list.join(',') !== fallback.join(',') ? list.join(', ') : '';
  };
  const entries: Array<{ key: string; value: string }> = [];
  if (b.enabled !== undefined) entries.push({ key: EBOOK_KEYS.enabled, value: String(b.enabled) });
  if (b.libgenEnabled !== undefined) entries.push({ key: EBOOK_KEYS.libgenEnabled, value: String(b.libgenEnabled) });
  if (b.zlibDomains !== undefined) entries.push({ key: EBOOK_KEYS.zlibDomains, value: norm(b.zlibDomains, ZLIB_DEFAULT_DOMAINS) });
  if (b.libgenDomains !== undefined) entries.push({ key: EBOOK_KEYS.libgenDomains, value: norm(b.libgenDomains, LIBGEN_DEFAULT_DOMAINS) });
  if (b.retentionDays !== undefined) entries.push({ key: EBOOK_KEYS.retentionDays, value: String(b.retentionDays) });
  if (b.format !== undefined) entries.push({ key: EBOOK_KEYS.format, value: b.format });
  if (b.language !== undefined) entries.push({ key: EBOOK_KEYS.language, value: b.language.trim() });
  await setEbookConfig(entries);
  return NextResponse.json(await view());
}

async function storeSession(userId: string, userKey: string, email: string) {
  await setEbookConfig([
    { key: EBOOK_KEYS.zlibUserId, value: userId },
    { key: EBOOK_KEYS.zlibUserKey, value: userKey, encrypted: true },
    { key: EBOOK_KEYS.zlibEmail, value: email },
  ]);
}

async function post(req: AuthenticatedRequest) {
  const read = await readJsonBody(req, { maxBytes: AUTH_JSON_BODY_LIMIT_BYTES });
  if (!read.ok) return read.response;
  const p = postBody.safeParse(read.data);
  if (!p.success) return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  const b = p.data;
  const s = await getEbookSettings();

  if (b.action === 'logout') {
    await setEbookConfig([
      { key: EBOOK_KEYS.zlibUserId, value: '' },
      { key: EBOOK_KEYS.zlibUserKey, value: '' },
      { key: EBOOK_KEYS.zlibEmail, value: '' },
      { key: EBOOK_KEYS.enabled, value: 'false' },
    ]);
    return NextResponse.json(await view());
  }

  if (b.action === 'login' || b.action === 'session') {
    try {
      const session =
        b.action === 'login'
          ? await ZLibrarySource.login(s.zlib.domains, b.email, b.password, req.signal)
          : { userId: b.userId, userKey: b.userKey };
      const account = await new ZLibrarySource(s.zlib.domains, session).account(req.signal);
      await storeSession(session.userId, session.userKey, account.email || (b.action === 'login' ? b.email : ''));
      logger.info('Z-Library account connected', { userId: session.userId });
      return NextResponse.json({ ...(await view()), account: { name: account.name, email: account.email, downloadsToday: account.downloadsToday, downloadsLimit: account.downloadsLimit } });
    } catch (e) {
      const kind = e instanceof EbookSourceError ? e.kind : 'other';
      logger.warn('Z-Library sign-in failed', { kind, error: errText(e) });
      return NextResponse.json({ error: errText(e), kind }, { status: kind === 'network' ? 502 : 400 });
    }
  }

  // test
  const results: Record<string, { ok: boolean; message: string; downloadsToday?: number; downloadsLimit?: number }> = {};
  const z = await getZlibSource(s);
  if (!z) {
    results.zlibrary = { ok: false, message: 'Not signed in' };
  } else {
    try {
      const a = await z.account(req.signal);
      const found = await z.search({ query: 'pride and prejudice', limit: 3 }, req.signal);
      results.zlibrary = {
        ok: true,
        message: `Signed in as ${a.name || a.email}; search works (${found.length} results)`,
        downloadsToday: a.downloadsToday,
        downloadsLimit: a.downloadsLimit,
      };
    } catch (e) {
      results.zlibrary = { ok: false, message: errText(e) };
    }
  }
  if (s.libgen.enabled) {
    try {
      const found = await new LibgenSource(s.libgen.domains).search({ query: 'pride and prejudice', limit: 3 }, req.signal);
      results.libgen = { ok: found.length > 0, message: found.length ? `Search works (${found.length} results)` : 'Search returned nothing' };
    } catch (e) {
      results.libgen = { ok: false, message: errText(e) };
    }
  }
  return NextResponse.json({ results });
}

export async function GET(request: NextRequest) {
  return requireAuth(request, (req) => requireAdmin(req, get));
}

export async function PUT(request: NextRequest) {
  return requireAuth(request, (req) => requireAdmin(req, put));
}

export async function POST(request: NextRequest) {
  return requireAuth(request, (req) => requireAdmin(req, post));
}
