/**
 * Component: Ebook source, Z-Library (fork)
 * Documentation: documentation/features/ebook-downloads.md
 *
 * Uses Z-Library's app API (/eapi, the one its Android app uses): plain HTTP with the `source:
 * android` header, signed in with the account's id + key (remix_userid / remix_userkey). Free
 * accounts have a daily download limit (10 at the time of writing); a search costs nothing, each
 * file download costs one.
 */

import { assertUsable, fetchWithTimeout, toFileResponse, withMirrors } from './http';
import {
  EbookCandidate,
  EbookFileResponse,
  EbookQuota,
  EbookSearchQuery,
  EbookSource,
  EbookSourceError,
  EbookSourceRef,
} from './types';

export const ZLIB_DEFAULT_DOMAINS = ['z-library.sk', 'z-lib.gd', 'zlib.bz', '1lib.sk'] as const;

export interface ZlibSession {
  userId: string;
  userKey: string;
}

export interface ZlibAccount {
  id: string;
  email: string;
  name: string;
  downloadsToday: number;
  downloadsLimit: number;
}

interface ZlibBook {
  id: number;
  hash: string;
  title?: string;
  author?: string;
  extension?: string;
  filesize?: number | string;
  language?: string;
  year?: number | string;
  publisher?: string;
  identifier?: string;
  cover?: string;
  md5?: string;
}

function authHeaders(s: ZlibSession | null): Record<string, string> {
  const h: Record<string, string> = { source: 'android' };
  if (s) {
    h['remix-userid'] = s.userId;
    h['remix-userkey'] = s.userKey;
    h.cookie = `remix_userid=${s.userId}; remix_userkey=${s.userKey}`;
  }
  return h;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- third-party JSON, fields checked where used
type Json = Record<string, any>;

async function readJson(res: Response, host: string): Promise<Json> {
  assertUsable(res, host);
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    // An HTML page instead of JSON = a bot wall or a parked domain: try the next mirror
    throw new EbookSourceError(`${host} did not answer with JSON`, 'network');
  }
}

/** Maps Z-Library's error text to a kind the UI can explain */
function apiError(body: Json): EbookSourceError {
  const msg = String(body.error || body.message || 'Z-Library refused the request');
  if (/credential|login|password|auth/i.test(msg)) return new EbookSourceError(`Z-Library: ${msg}`, 'auth');
  if (/limit|daily/i.test(msg)) return new EbookSourceError(`Z-Library: ${msg}`, 'quota');
  if (/not found|deleted|unavailable/i.test(msg)) return new EbookSourceError(`Z-Library: ${msg}`, 'notfound');
  return new EbookSourceError(`Z-Library: ${msg}`);
}

function toCandidate(b: ZlibBook): EbookCandidate | null {
  if (!b?.id || !b.hash) return null;
  const size = Number(b.filesize);
  const year = Number(b.year);
  return {
    source: 'zlibrary',
    ref: { id: Number(b.id), hash: String(b.hash) },
    title: String(b.title ?? '').trim(),
    author: String(b.author ?? '').trim(),
    format: String(b.extension ?? '').toLowerCase(),
    sizeBytes: Number.isFinite(size) && size > 0 ? size : undefined,
    language: b.language ? String(b.language).toLowerCase() : undefined,
    year: Number.isFinite(year) && year > 0 ? year : undefined,
    publisher: b.publisher ? String(b.publisher) : undefined,
    coverUrl: b.cover && /^https:\/\//.test(b.cover) ? b.cover : undefined,
    identifiers: String(b.identifier ?? '')
      .split(/[,;\s]+/)
      .map((x) => x.trim().toUpperCase())
      .filter(Boolean),
    md5: b.md5 ? String(b.md5).toLowerCase() : undefined,
  };
}

export class ZLibrarySource implements EbookSource {
  readonly id = 'zlibrary' as const;

  constructor(
    private readonly domains: string[],
    private readonly session: ZlibSession | null
  ) {}

  /** Signs in with email + password; returns the id + key to store (never the password) */
  static async login(domains: string[], email: string, password: string, signal?: AbortSignal): Promise<ZlibSession> {
    return withMirrors(domains, async (base) => {
      const host = new URL(base).host;
      const res = await fetchWithTimeout(
        `${base}/eapi/user/login`,
        {
          method: 'POST',
          headers: { ...authHeaders(null), 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ email, password }).toString(),
        },
        signal
      );
      const body = await readJson(res, host);
      if (!body.success || !body.user?.id || !body.user?.remix_userkey) {
        const err = apiError(body);
        throw new EbookSourceError(err.message, err.kind === 'other' ? 'auth' : err.kind);
      }
      return { userId: String(body.user.id), userKey: String(body.user.remix_userkey) };
    });
  }

  private requireSession(): ZlibSession {
    if (!this.session) throw new EbookSourceError('Z-Library: no account set up', 'config');
    return this.session;
  }

  async account(signal?: AbortSignal): Promise<ZlibAccount> {
    const s = this.requireSession();
    return withMirrors(this.domains, async (base) => {
      const host = new URL(base).host;
      const res = await fetchWithTimeout(`${base}/eapi/user/profile`, { headers: authHeaders(s) }, signal);
      const body = await readJson(res, host);
      if (!body.success || !body.user) throw apiError(body);
      const u = body.user;
      return {
        id: String(u.id),
        email: String(u.email ?? ''),
        name: String(u.name ?? ''),
        downloadsToday: Number(u.downloads_today) || 0,
        downloadsLimit: Number(u.downloads_limit) || 0,
      };
    });
  }

  async quota(signal?: AbortSignal): Promise<EbookQuota> {
    const a = await this.account(signal);
    return { used: a.downloadsToday, limit: a.downloadsLimit };
  }

  async search(q: EbookSearchQuery, signal?: AbortSignal): Promise<EbookCandidate[]> {
    const s = this.requireSession();
    const form = new URLSearchParams({ message: q.query, limit: String(q.limit ?? 30) });
    for (const f of q.formats ?? []) form.append('extensions[]', f);
    if (q.language) form.append('languages[]', q.language.toLowerCase());
    return withMirrors(this.domains, async (base) => {
      const host = new URL(base).host;
      const res = await fetchWithTimeout(
        `${base}/eapi/book/search`,
        {
          method: 'POST',
          headers: { ...authHeaders(s), 'content-type': 'application/x-www-form-urlencoded' },
          body: form.toString(),
        },
        signal
      );
      const body = await readJson(res, host);
      if (!body.success) throw apiError(body);
      const books: ZlibBook[] = Array.isArray(body.books) ? body.books : [];
      return books.map(toCandidate).filter((c): c is EbookCandidate => c !== null);
    });
  }

  async open(ref: EbookSourceRef, signal?: AbortSignal): Promise<EbookFileResponse> {
    const s = this.requireSession();
    if (!('id' in ref)) throw new EbookSourceError('Z-Library: wrong file reference', 'other');
    const link = await withMirrors(this.domains, async (base) => {
      const host = new URL(base).host;
      const res = await fetchWithTimeout(
        `${base}/eapi/book/${encodeURIComponent(String(ref.id))}/${encodeURIComponent(ref.hash)}/file`,
        { headers: authHeaders(s) },
        signal
      );
      const body = await readJson(res, host);
      if (!body.success) throw apiError(body);
      const file = body.file ?? {};
      if (file.allowDownload === false) throw new EbookSourceError('Z-Library: daily download limit reached', 'quota');
      const url = String(file.downloadLink ?? '');
      if (!/^https?:\/\//.test(url)) throw new EbookSourceError('Z-Library: no download link for this file', 'notfound');
      return url;
    });
    const res = await fetchWithTimeout(link, { headers: authHeaders(s), timeoutMs: 120_000 }, signal);
    if (res.status === 404 || res.status === 410) throw new EbookSourceError('Z-Library: file not found', 'notfound');
    if (!res.ok) throw new EbookSourceError(`Z-Library download answered HTTP ${res.status}`, 'network');
    const type = res.headers.get('content-type') ?? '';
    if (/text\/html|application\/json/i.test(type)) {
      const text = (await res.text()).slice(0, 300);
      if (/limit/i.test(text)) throw new EbookSourceError('Z-Library: daily download limit reached', 'quota');
      throw new EbookSourceError('Z-Library sent a page instead of the file', 'network');
    }
    return toFileResponse(res);
  }
}
