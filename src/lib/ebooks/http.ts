/**
 * Component: Ebook sources, HTTP helpers (fork)
 * Documentation: documentation/features/ebook-downloads.md
 *
 * Plain fetch with a browser User-Agent, a timeout, and a walk over a list of mirror domains: the
 * first domain that answers is used, a domain that fails at the network level is skipped. No
 * headless browser: every source used here answers plain HTTP.
 */

import { EbookSourceError } from './types';

export const BROWSER_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const DEFAULT_TIMEOUT_MS = 20_000;

/** Normalizes a domain list from settings: trims, drops scheme/paths/duplicates/empties */
export function parseDomains(raw: string | null | undefined, fallback: readonly string[]): string[] {
  const list = (raw ?? '')
    .split(/[\s,]+/)
    .map((d) => d.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
    .filter((d) => /^(localhost|[a-z0-9-]+(\.[a-z0-9-]+)+)(:\d+)?$/.test(d));
  const out = [...new Set(list)];
  return out.length ? out : [...fallback];
}

/** The base URL for a domain. Localhost/IP entries (tests, self-hosted mirrors) may use http. */
export function baseUrl(domain: string): string {
  return /^(localhost|127\.|\d+\.\d+\.\d+\.\d+)/.test(domain) ? `http://${domain}` : `https://${domain}`;
}

function timeoutSignal(ms: number, outer?: AbortSignal): AbortSignal {
  const t = AbortSignal.timeout(ms);
  return outer ? AbortSignal.any([t, outer]) : t;
}

export async function fetchWithTimeout(
  url: string,
  init: RequestInit & { timeoutMs?: number } = {},
  outer?: AbortSignal
): Promise<Response> {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, headers, ...rest } = init;
  try {
    return await fetch(url, {
      ...rest,
      headers: { 'User-Agent': BROWSER_UA, ...(headers as Record<string, string> | undefined) },
      signal: timeoutSignal(timeoutMs, outer),
    });
  } catch (error) {
    if (outer?.aborted) throw error;
    const msg = error instanceof Error ? (error.cause instanceof Error ? error.cause.message : error.message) : String(error);
    throw new EbookSourceError(`${new URL(url).host}: ${msg}`, 'network');
  }
}

/**
 * Runs `attempt` against each domain until one succeeds. Only network errors and 5xx/bot-wall
 * answers move to the next domain; any other error (bad credentials, not found) is final.
 */
export async function withMirrors<T>(
  domains: string[],
  attempt: (base: string) => Promise<T>
): Promise<T> {
  let last: unknown;
  for (const d of domains) {
    try {
      return await attempt(baseUrl(d));
    } catch (error) {
      last = error;
      if (!(error instanceof EbookSourceError) || error.kind !== 'network') throw error;
    }
  }
  throw last instanceof Error ? last : new EbookSourceError('No mirror answered', 'network');
}

/** Treats bot walls, redirects to themselves and server errors as "this mirror is unusable" */
export function assertUsable(res: Response, host: string): void {
  if (res.status >= 500 || res.status === 403 || res.status === 429 || (res.status >= 300 && res.status < 400)) {
    throw new EbookSourceError(`${host} answered HTTP ${res.status}`, 'network');
  }
}

/** File name from a Content-Disposition header (filename* wins over filename) */
export function dispositionFileName(header: string | null): string | undefined {
  if (!header) return undefined;
  const star = /filename\*\s*=\s*([^']*)''([^;]+)/i.exec(header);
  if (star) {
    try {
      return decodeURIComponent(star[2].trim().replace(/^"|"$/g, ''));
    } catch {
      /* fall through */
    }
  }
  const plain = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;]+)/i.exec(header);
  const name = plain?.[1] ?? plain?.[2]?.trim();
  return name || undefined;
}

/** Wraps a fetch Response body as an EbookFileResponse */
export function toFileResponse(res: Response): {
  body: ReadableStream<Uint8Array>;
  sizeBytes?: number;
  fileName?: string;
  contentType?: string;
} {
  if (!res.body) throw new EbookSourceError('Empty response', 'network');
  const len = Number(res.headers.get('content-length'));
  return {
    body: res.body,
    sizeBytes: Number.isFinite(len) && len > 0 ? len : undefined,
    fileName: dispositionFileName(res.headers.get('content-disposition')),
    contentType: res.headers.get('content-type') ?? undefined,
  };
}

/** Parses '9 MB', '514 kB', '1.21 MB' into bytes (approximate) */
export function parseSize(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const m = /([\d.,]+)\s*(b|kb|mb|gb)/i.exec(text.replace(/\u00a0/g, ' '));
  if (!m) return undefined;
  const n = Number(m[1].replace(',', '.'));
  const mult = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 }[m[2].toLowerCase() as 'b' | 'kb' | 'mb' | 'gb'];
  return Number.isFinite(n) ? Math.round(n * mult) : undefined;
}
