/**
 * Component: Ebook source, Library Genesis (fork)
 * Documentation: documentation/features/ebook-downloads.md
 *
 * libgen.li-style mirrors: search = the HTML results table (index.php, files view), download =
 * ads.php?md5=… which links get.php?md5=…&key=…, which sends the file. No account, no limit.
 */

import * as cheerio from 'cheerio';
import { assertUsable, fetchWithTimeout, parseSize, toFileResponse, withMirrors } from './http';
import {
  EbookCandidate,
  EbookFileResponse,
  EbookSearchQuery,
  EbookSource,
  EbookSourceError,
  EbookSourceRef,
} from './types';

export const LIBGEN_DEFAULT_DOMAINS = ['libgen.li', 'libgen.bz', 'libgen.gl', 'libgen.la', 'libgen.vg'] as const;

const MD5 = /^[a-f0-9]{32}$/;

/** "Weir, Andy - Project Hail Mary" → title without a leading "author - " when it repeats the author */
function cleanTitle(raw: string, author: string): string {
  const t = raw.replace(/\s+/g, ' ').trim();
  const dash = t.indexOf(' - ');
  if (dash > 0) {
    const head = t.slice(0, dash).toLowerCase();
    const a = author.toLowerCase();
    if (a && (a.includes(head) || head.includes(a.split(',')[0].trim()))) return t.slice(dash + 3).trim();
  }
  return t;
}

/** Parses one page of libgen.li search results (exported for tests) */
export function parseLibgenSearch(html: string): EbookCandidate[] {
  const $ = cheerio.load(html);
  const out: EbookCandidate[] = [];
  $('#tablelibgen tr').each((_, tr) => {
    const td = $(tr).children('td');
    if (td.length < 9) return;
    const href = td.eq(8).find('a[href*="ads.php"]').attr('href') ?? '';
    const md5 = /md5=([a-f0-9]{32})/i.exec(href)?.[1]?.toLowerCase();
    if (!md5) return;
    const author = td.eq(1).text().replace(/\s+/g, ' ').replace(/,\s*$/, '').trim();
    const titleLink = td.eq(0).find('a').first();
    const ids = td.eq(0).find('font').first().text();
    const year = Number(td.eq(3).text().trim());
    out.push({
      source: 'libgen',
      ref: { md5 },
      md5,
      title: cleanTitle(titleLink.text(), author),
      author,
      publisher: td.eq(2).text().trim() || undefined,
      year: Number.isFinite(year) && year > 0 ? year : undefined,
      language: td.eq(4).text().trim().toLowerCase() || undefined,
      sizeBytes: parseSize(td.eq(6).text()),
      format: td.eq(7).text().trim().toLowerCase(),
      identifiers: ids
        .split(/[;,\s]+/)
        .map((x) => x.trim().toUpperCase())
        .filter((x) => /^[0-9X]{10,13}$/.test(x)),
    });
  });
  return out;
}

/** The get.php link on an ads.php page (exported for tests) */
export function parseLibgenAds(html: string): string | null {
  const $ = cheerio.load(html);
  const href = $('a[href*="get.php"]').first().attr('href');
  return href ? href.replace(/&amp;/g, '&') : null;
}

export class LibgenSource implements EbookSource {
  readonly id = 'libgen' as const;

  constructor(private readonly domains: string[]) {}

  async search(q: EbookSearchQuery, signal?: AbortSignal): Promise<EbookCandidate[]> {
    const params = new URLSearchParams({ req: q.query, res: '100', filesuns: 'all' });
    for (const c of ['t', 'a', 's', 'i']) params.append('columns[]', c);
    params.append('objects[]', 'f');
    for (const t of ['l', 'f']) params.append('topics[]', t); // non-fiction and fiction
    const results = await withMirrors(this.domains, async (base) => {
      const host = new URL(base).host;
      const res = await fetchWithTimeout(`${base}/index.php?${params}`, {}, signal);
      assertUsable(res, host);
      const html = await res.text();
      if (!html.includes('tablelibgen')) throw new EbookSourceError(`${host} did not show search results`, 'network');
      return parseLibgenSearch(html);
    });
    const wanted = (q.formats ?? []).map((f) => f.toLowerCase());
    const lang = q.language?.toLowerCase();
    return results
      .filter((c) => !wanted.length || wanted.includes(c.format))
      .filter((c) => !lang || !c.language || c.language === lang)
      .slice(0, q.limit ?? 30);
  }

  async open(ref: EbookSourceRef, signal?: AbortSignal): Promise<EbookFileResponse> {
    if (!('md5' in ref) || !MD5.test(ref.md5)) throw new EbookSourceError('Library Genesis: wrong file reference', 'other');
    return withMirrors(this.domains, async (base) => {
      const host = new URL(base).host;
      const ads = await fetchWithTimeout(`${base}/ads.php?md5=${ref.md5}`, {}, signal);
      if (ads.status === 404) throw new EbookSourceError('Library Genesis: file not found', 'notfound');
      assertUsable(ads, host);
      const link = parseLibgenAds(await ads.text());
      if (!link) throw new EbookSourceError(`${host} has no download link for this file`, 'network');
      const url = new URL(link, `${base}/`).toString();
      const res = await fetchWithTimeout(url, { timeoutMs: 120_000 }, signal);
      assertUsable(res, host);
      if (!res.ok) throw new EbookSourceError(`Library Genesis download answered HTTP ${res.status}`, 'network');
      if (/text\/html/i.test(res.headers.get('content-type') ?? '')) {
        await res.body?.cancel();
        throw new EbookSourceError(`${host} sent a page instead of the file`, 'network');
      }
      return toFileResponse(res);
    });
  }
}
