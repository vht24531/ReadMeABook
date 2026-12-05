/**
 * Ebook sources (fork): Z-Library app API and Library Genesis, against captured real responses.
 */

import { readFileSync } from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ZLibrarySource } from '@/lib/ebooks/zlibrary';
import { LibgenSource, parseLibgenAds, parseLibgenSearch } from '@/lib/ebooks/libgen';
import { dispositionFileName, parseDomains, parseSize, withMirrors } from '@/lib/ebooks/http';
import { EbookSourceError } from '@/lib/ebooks/types';

const fx = (f: string) => readFileSync(path.join(__dirname, '..', 'fixtures', 'ebooks', f), 'utf8');

type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>;
let handler: Handler;
const calls: Array<{ url: URL; init: RequestInit }> = [];

beforeEach(() => {
  calls.length = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    calls.push({ url, init });
    return handler(url, init);
  }));
});
afterEach(() => vi.unstubAllGlobals());

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
const session = { userId: '1234567', userKey: 'abcdef0123456789' };

describe('http helpers', () => {
  it('parses domain lists and falls back to defaults', () => {
    expect(parseDomains(' https://A.example/x, b.example  b.example ', ['d'])).toEqual(['a.example', 'b.example']);
    expect(parseDomains('', ['d1', 'd2'])).toEqual(['d1', 'd2']);
    expect(parseDomains('not a domain!', ['d'])).toEqual(['d']);
  });

  it('reads file names from Content-Disposition', () => {
    expect(dispositionFileName(`attachment; filename="Project Hail Mary (Andy Weir).epub";filename*=UTF-8''Project%20Hail%20Mary%20%28Andy%20Weir%29.epub`)).toBe('Project Hail Mary (Andy Weir).epub');
    expect(dispositionFileName('attachment; filename="a b.epub"')).toBe('a b.epub');
    expect(dispositionFileName(null)).toBeUndefined();
  });

  it('parses sizes', () => {
    expect(parseSize('9 MB')).toBe(9 * 1024 * 1024);
    expect(parseSize('514 kB')).toBe(514 * 1024);
    expect(parseSize('1,5 MB')).toBe(Math.round(1.5 * 1024 * 1024));
    expect(parseSize('?')).toBeUndefined();
  });

  it('moves to the next mirror only on network-type errors', async () => {
    const seen: string[] = [];
    const r = await withMirrors(['a.example', 'b.example'], async (base) => {
      seen.push(base);
      if (base.includes('a.example')) throw new EbookSourceError('down', 'network');
      return 'ok';
    });
    expect(r).toBe('ok');
    expect(seen).toEqual(['https://a.example', 'https://b.example']);
    await expect(withMirrors(['a.example', 'b.example'], async () => { throw new EbookSourceError('bad key', 'auth'); })).rejects.toThrow('bad key');
  });
});

describe('Z-Library', () => {
  it('searches with the app headers and maps results (real response)', async () => {
    handler = () => json(JSON.parse(fx('zlib-search-project-hail-mary.json')));
    const z = new ZLibrarySource(['z.example'], session);
    const res = await z.search({ query: 'project hail mary', formats: ['epub'], limit: 10 });
    expect(res.length).toBeGreaterThan(3);
    const first = res[0];
    expect(first).toMatchObject({ source: 'zlibrary', title: 'Project Hail Mary', author: 'Andy Weir', format: 'epub', ref: { id: 17576434, hash: 'adfbf8' } });
    expect(first.identifiers).toContain('B08FHBV4ZX');
    expect(first.sizeBytes).toBe(1265015);
    expect(first.md5).toMatch(/^[a-f0-9]{32}$/);
    const { url, init } = calls[0];
    expect(url.pathname).toBe('/eapi/book/search');
    const h = init.headers as Record<string, string>;
    expect(h.source).toBe('android');
    expect(h['remix-userid']).toBe('1234567');
    expect(h.cookie).toContain('remix_userkey=abcdef0123456789');
    const body = new URLSearchParams(String(init.body));
    expect(body.get('message')).toBe('project hail mary');
    expect(body.getAll('extensions[]')).toEqual(['epub']);
  });

  it('reports a revoked key as an auth error', async () => {
    handler = () => json(JSON.parse(fx('zlib-profile-bad-key.json')));
    const z = new ZLibrarySource(['z.example'], session);
    await expect(z.account()).rejects.toMatchObject({ kind: 'auth' });
  });

  it('reads the account and daily quota', async () => {
    handler = () => json(JSON.parse(fx('zlib-profile.json')));
    const a = await new ZLibrarySource(['z.example'], session).account();
    expect(a).toMatchObject({ email: 'reader@example.com', downloadsLimit: 10 });
    expect(a.downloadsToday).toBeGreaterThanOrEqual(0);
  });

  it('logs in and returns only id + key', async () => {
    handler = (url, init) => {
      expect(url.pathname).toBe('/eapi/user/login');
      expect(new URLSearchParams(String(init.body)).get('email')).toBe('reader@example.com');
      return json({ success: 1, user: { id: 42, remix_userkey: 'k'.repeat(32), email: 'reader@example.com' } });
    };
    expect(await ZLibrarySource.login(['z.example'], 'reader@example.com', 'pw')).toEqual({ userId: '42', userKey: 'k'.repeat(32) });
  });

  it('wrong password → auth error with Z-Library\'s text (real response)', async () => {
    handler = () => json(JSON.parse(fx('zlib-login-bad.json')));
    await expect(ZLibrarySource.login(['z.example'], 'x@example.com', 'bad')).rejects.toMatchObject({ kind: 'auth', message: expect.stringContaining('Incorrect email or password') });
  });

  it('skips a mirror behind a bot wall (HTML) and uses the next one', async () => {
    handler = (url) => url.host === 'wall.example'
      ? new Response('<html>Checking your browser</html>', { status: 200, headers: { 'content-type': 'text/html' } })
      : json({ success: 1, books: [] });
    const res = await new ZLibrarySource(['wall.example', 'ok.example'], session).search({ query: 'x' });
    expect(res).toEqual([]);
    expect(calls.map((c) => c.url.host)).toEqual(['wall.example', 'ok.example']);
  });

  it('opens a file: link from /file, then the file with Content-Disposition', async () => {
    handler = (url) => {
      if (url.pathname === '/eapi/book/17576434/adfbf8/file') return json({ success: 1, file: { downloadLink: 'https://cdn.example/books/x', allowDownload: true, extension: 'epub' } });
      if (url.host === 'cdn.example') return new Response(new Uint8Array([0x50, 0x4b, 3, 4]), { headers: { 'content-type': 'application/epub+zip', 'content-length': '4', 'content-disposition': 'attachment; filename="PHM.epub"' } });
      return new Response('', { status: 404 });
    };
    const f = await new ZLibrarySource(['z.example'], session).open({ id: 17576434, hash: 'adfbf8' });
    expect(f.sizeBytes).toBe(4);
    expect(f.fileName).toBe('PHM.epub');
  });

  it('daily limit → quota error', async () => {
    handler = () => json({ success: 1, file: { allowDownload: false } });
    await expect(new ZLibrarySource(['z.example'], session).open({ id: 1, hash: 'a' })).rejects.toMatchObject({ kind: 'quota' });
  });

  it('refuses to work without an account', async () => {
    await expect(new ZLibrarySource(['z.example'], null).search({ query: 'x' })).rejects.toMatchObject({ kind: 'config' });
  });
});

describe('Library Genesis', () => {
  it('parses the real results table', () => {
    const r = parseLibgenSearch(fx('libgen-search-project-hail-mary.html'));
    expect(r.length).toBe(25);
    expect(r[0]).toMatchObject({ source: 'libgen', title: 'Project Hail Mary', author: 'Weir, Andy', year: 2021, language: 'english', format: 'epub', md5: '5158a15b74a5c3cea56ea4ed5661e801', ref: { md5: '5158a15b74a5c3cea56ea4ed5661e801' } });
    expect(r[0].sizeBytes).toBe(9 * 1024 * 1024);
    expect(r[0].identifiers).toContain('9780593135204');
    expect(r.some((x) => x.format === 'mobi')).toBe(true);
  });

  it('finds the get.php link on the real ads page', () => {
    expect(parseLibgenAds(fx('libgen-ads.html'))).toMatch(/^get\.php\?md5=5158a15b74a5c3cea56ea4ed5661e801&key=[A-Z0-9]+$/);
  });

  it('search filters formats and language', async () => {
    handler = () => new Response(fx('libgen-search-project-hail-mary.html'), { headers: { 'content-type': 'text/html' } });
    const r = await new LibgenSource(['lg.example']).search({ query: 'project hail mary', formats: ['mobi'], language: 'english' });
    expect(r.length).toBeGreaterThan(0);
    expect(r.every((x) => x.format === 'mobi')).toBe(true);
    expect(calls[0].url.searchParams.get('req')).toBe('project hail mary');
  });

  it('open: ads.php → get.php → file', async () => {
    handler = (url) => {
      if (url.pathname === '/ads.php') return new Response(fx('libgen-ads.html'), { headers: { 'content-type': 'text/html' } });
      if (url.pathname === '/get.php') return new Response(new Uint8Array([0x50, 0x4b, 1, 2, 3]), { headers: { 'content-type': 'application/octet-stream', 'content-length': '5' } });
      return new Response('', { status: 404 });
    };
    const f = await new LibgenSource(['lg.example']).open({ md5: '5158a15b74a5c3cea56ea4ed5661e801' });
    expect(f.sizeBytes).toBe(5);
    expect(calls.map((c) => c.url.pathname)).toEqual(['/ads.php', '/get.php']);
    expect(calls[1].url.searchParams.get('md5')).toBe('5158a15b74a5c3cea56ea4ed5661e801');
  });

  it('a mirror sending an HTML page instead of the file → next mirror', async () => {
    handler = (url) => {
      if (url.pathname === '/ads.php') return new Response(fx('libgen-ads.html'), { headers: { 'content-type': 'text/html' } });
      if (url.host === 'bad.example') return new Response('<html>busy</html>', { headers: { 'content-type': 'text/html' } });
      return new Response(new Uint8Array([1, 2]), { headers: { 'content-type': 'application/octet-stream' } });
    };
    const f = await new LibgenSource(['bad.example', 'good.example']).open({ md5: '5158a15b74a5c3cea56ea4ed5661e801' });
    expect(f.body).toBeTruthy();
    expect(calls.at(-1)!.url.host).toBe('good.example');
  });

  it('rejects a malformed md5 without any request', async () => {
    await expect(new LibgenSource(['lg.example']).open({ md5: '../etc' })).rejects.toThrow('wrong file reference');
    expect(calls).toHaveLength(0);
  });
});
