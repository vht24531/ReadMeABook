/**
 * Component: BookDate + Hardcover reading history (fork)
 * Documentation: documentation/features/bookdate-hardcover.md
 *
 * Reads a user's whole Hardcover library (status + rating per book) so BookDate recommends from
 * everything they have read, not only the few books in this server's library:
 *   - prompt: a compact selection (loved, disliked, recent, current, a few wanted), at most 150
 *   - filter: every book in their Hardcover library is never recommended (any status)
 * The history is cached on the user and refreshed at most once a day (Hardcover rate limits),
 * or on demand from BookDate's settings.
 */

import axios from 'axios';
import { prisma } from '@/lib/db';
import { getEncryptionService } from '@/lib/services/encryption.service';
import { RMAB_USER_AGENT } from '@/lib/utils/user-agent';
import { RMABLogger } from '@/lib/utils/logger';

const logger = RMABLogger.create('BookDate.Hardcover');

export const HARDCOVER_STATUS = { want: 1, reading: 2, read: 3, paused: 4, dnf: 5, ignored: 6 } as const;
const STATUS_NAME: Record<number, HardcoverEntry['status']> = {
  1: 'want_to_read', 2: 'reading', 3: 'read', 4: 'paused', 5: 'did_not_finish', 6: 'ignored',
};

export interface HardcoverEntry {
  title: string;
  author: string;
  status: 'want_to_read' | 'reading' | 'read' | 'paused' | 'did_not_finish' | 'ignored';
  /** 0.5-5 stars, null when not rated */
  rating: number | null;
  /** ISO date: last finished, else added */
  date: string | null;
}

export interface HardcoverCounts {
  total: number;
  read: number;
  rated: number;
  wantToRead: number;
  didNotFinish: number;
  /** Currently reading or paused */
  reading?: number;
}

export interface HardcoverHistory {
  books: HardcoverEntry[];
  counts: HardcoverCounts;
}

/** History older than this is fetched again before generating */
export const HISTORY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const PAGE_SIZE = 500;
const MAX_PAGES = 20; // 10,000 books

function apiUrl(): string {
  return process.env.HARDCOVER_API_URL || 'https://api.hardcover.app/v1/graphql';
}

/** "Bearer abc" / " abc " -> "abc" */
export function cleanToken(token: string): string {
  const t = token.trim();
  return t.toLowerCase().startsWith('bearer ') ? t.slice(7).trim() : t;
}

const QUERY = `
  query BookDateHistory($limit: Int!, $offset: Int!) {
    me {
      user_books(limit: $limit, offset: $offset, order_by: {id: asc}) {
        status_id
        rating
        last_read_date
        date_added
        book {
          title
          contributions(limit: 1) { author { name } }
        }
      }
    }
  }
`;

interface Row {
  status_id?: number;
  rating?: number | string | null;
  last_read_date?: string | null;
  date_added?: string | null;
  book?: { title?: string | null; contributions?: Array<{ author?: { name?: string | null } | null }> | null } | null;
}

export class HardcoverHistoryError extends Error {
  constructor(message: string, readonly kind: 'auth' | 'rate' | 'other') {
    super(message);
  }
}

/** Every book in the token owner's Hardcover library (any status) */
export async function fetchHardcoverHistory(token: string): Promise<HardcoverHistory> {
  const books: HardcoverEntry[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    let rows: Row[];
    try {
      const res = await axios.post(
        apiUrl(),
        { query: QUERY, variables: { limit: PAGE_SIZE, offset: page * PAGE_SIZE } },
        { headers: { Authorization: `Bearer ${cleanToken(token)}`, 'Content-Type': 'application/json', 'User-Agent': RMAB_USER_AGENT }, timeout: 30000 },
      );
      if (res.data?.errors?.length) {
        const msg = String(res.data.errors[0]?.message ?? 'unknown error');
        throw new HardcoverHistoryError(`Hardcover: ${msg}`, /jwt|token|auth|permission|scope/i.test(msg) ? 'auth' : 'other');
      }
      const me = res.data?.data?.me;
      rows = (Array.isArray(me) ? me[0]?.user_books : me?.user_books) ?? [];
    } catch (error) {
      if (error instanceof HardcoverHistoryError) throw error;
      const status = (error as { response?: { status?: number } }).response?.status;
      if (status === 401 || status === 403) throw new HardcoverHistoryError('Hardcover did not accept the API token (expired, or missing the read:library permission)', 'auth');
      if (status === 429) throw new HardcoverHistoryError('Hardcover rate limit reached; try again in a minute', 'rate');
      throw new HardcoverHistoryError(`Hardcover could not be reached: ${error instanceof Error ? error.message : String(error)}`, 'other');
    }
    for (const row of rows) {
      const title = row.book?.title?.trim();
      const status = STATUS_NAME[row.status_id ?? 0];
      if (!title || !status) continue;
      const rating = row.rating === null || row.rating === undefined || row.rating === '' ? null : Number(row.rating);
      books.push({
        title,
        author: row.book?.contributions?.[0]?.author?.name?.trim() || '',
        status,
        rating: rating !== null && Number.isFinite(rating) && rating > 0 ? Math.round(rating * 2) / 2 : null,
        date: row.last_read_date || row.date_added || null,
      });
    }
    if (rows.length < PAGE_SIZE) break;
  }
  return { books, counts: countHistory(books) };
}

export function countHistory(books: HardcoverEntry[]): HardcoverCounts {
  return {
    total: books.length,
    read: books.filter((b) => b.status === 'read').length,
    rated: books.filter((b) => b.rating !== null).length,
    wantToRead: books.filter((b) => b.status === 'want_to_read').length,
    didNotFinish: books.filter((b) => b.status === 'did_not_finish').length,
    reading: books.filter((b) => b.status === 'reading' || b.status === 'paused').length,
  };
}

// ---------------------------------------------------------------------------------------------
// Prompt selection
// ---------------------------------------------------------------------------------------------

export interface HistoryForPrompt {
  loved: Array<{ title: string; author: string; rating: number }>;
  disliked: Array<{ title: string; author: string; rating: number | null; did_not_finish: boolean }>;
  recently_read: Array<{ title: string; author: string; rating: number | null }>;
  currently_reading: Array<{ title: string; author: string }>;
  want_to_read_sample: Array<{ title: string; author: string }>;
  totals: HardcoverCounts;
}

export const PROMPT_LIMITS = { loved: 60, disliked: 25, recent: 40, reading: 10, want: 15 } as const;

const byDateDesc = (a: HardcoverEntry, b: HardcoverEntry) => (b.date ?? '').localeCompare(a.date ?? '');

/** A compact, taste-revealing slice of the history (at most 150 books) */
export function selectForPrompt(history: HardcoverHistory): HistoryForPrompt {
  const used = new Set<HardcoverEntry>();
  const take = (list: HardcoverEntry[], n: number) => {
    const out = list.filter((b) => !used.has(b)).slice(0, n);
    out.forEach((b) => used.add(b));
    return out;
  };
  const books = history.books;
  const loved = take(
    books.filter((b) => b.rating !== null && b.rating >= 4 && b.status !== 'did_not_finish').sort((a, b) => (b.rating! - a.rating!) || byDateDesc(a, b)),
    PROMPT_LIMITS.loved,
  );
  const disliked = take(
    books.filter((b) => b.status === 'did_not_finish' || (b.rating !== null && b.rating <= 2)).sort(byDateDesc),
    PROMPT_LIMITS.disliked,
  );
  const recent = take(books.filter((b) => b.status === 'read').sort(byDateDesc), PROMPT_LIMITS.recent);
  const reading = take(books.filter((b) => b.status === 'reading').sort(byDateDesc), PROMPT_LIMITS.reading);
  const want = take(books.filter((b) => b.status === 'want_to_read').sort(byDateDesc), PROMPT_LIMITS.want);
  return {
    loved: loved.map((b) => ({ title: b.title, author: b.author, rating: b.rating! })),
    disliked: disliked.map((b) => ({ title: b.title, author: b.author, rating: b.rating, did_not_finish: b.status === 'did_not_finish' })),
    recently_read: recent.map((b) => ({ title: b.title, author: b.author, rating: b.rating })),
    currently_reading: reading.map((b) => ({ title: b.title, author: b.author })),
    want_to_read_sample: want.map((b) => ({ title: b.title, author: b.author })),
    totals: history.counts,
  };
}

// ---------------------------------------------------------------------------------------------
// "Already known" filter
// ---------------------------------------------------------------------------------------------

/** Lower-case title without subtitle, series/edition brackets, articles and punctuation */
export function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/\s*[([].*?[)\]]\s*/g, ' ')
    .split(/:|\s[-–—]\s/)[0]
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/^(the|a|an) /, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Last word of the author's name, lower case ("J. R. R. Tolkien" -> "tolkien") */
export function authorKey(author: string): string {
  const words = author.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z ]+/g, ' ').trim().split(/\s+/);
  return words[words.length - 1] ?? '';
}

export interface KnownBooks {
  has(title: string, author: string): boolean;
  size: number;
}

/**
 * Every book in the history, any status (want to read included: the user knows about it).
 * Matches on the normalized title plus the author's last name; an entry without an author
 * matches on the title alone.
 */
export function knownBooks(history: HardcoverHistory | null): KnownBooks {
  const exact = new Set<string>();
  const titleOnly = new Set<string>();
  for (const b of history?.books ?? []) {
    const t = normalizeTitle(b.title);
    if (!t) continue;
    const a = authorKey(b.author);
    if (a) exact.add(`${t}|${a}`);
    else titleOnly.add(t);
  }
  return {
    size: exact.size + titleOnly.size,
    has(title: string, author: string) {
      const t = normalizeTitle(title);
      if (!t) return false;
      return exact.has(`${t}|${authorKey(author)}`) || titleOnly.has(t);
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------------------------

/** The user's own BookDate token, else the token of their newest Hardcover shelf (decrypted) */
export async function resolveHardcoverToken(userId: string): Promise<{ token: string; source: 'own' | 'shelf' } | null> {
  const enc = getEncryptionService();
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { bookDateHardcoverToken: true } });
  if (user?.bookDateHardcoverToken) {
    try { return { token: enc.decrypt(user.bookDateHardcoverToken), source: 'own' }; } catch { /* fall through */ }
  }
  const shelf = await prisma.hardcoverShelf.findFirst({ where: { userId }, orderBy: { updatedAt: 'desc' }, select: { apiToken: true } });
  if (shelf?.apiToken) {
    try { return { token: enc.decrypt(shelf.apiToken), source: 'shelf' }; } catch { /* unusable */ }
  }
  return null;
}

/** Fetch now and store on the user */
export async function refreshHardcoverHistory(userId: string): Promise<HardcoverHistory> {
  const resolved = await resolveHardcoverToken(userId);
  if (!resolved) throw new HardcoverHistoryError('No Hardcover API token: add one in BookDate preferences', 'auth');
  const history = await fetchHardcoverHistory(resolved.token);
  await prisma.user.update({
    where: { id: userId },
    data: { bookDateHardcoverHistory: history as unknown as object, bookDateHardcoverSyncedAt: new Date() },
  });
  logger.info('Hardcover history fetched', { userId, ...history.counts });
  return history;
}

/**
 * The history to use for a generation: null when the user has it off; the cache when fresh;
 * otherwise fetched again. A failed fetch falls back to the cache (stale is better than none)
 * and never fails the generation.
 */
export async function getHardcoverHistoryForUser(userId: string, now = Date.now()): Promise<HardcoverHistory | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { bookDateHardcoverEnabled: true, bookDateHardcoverHistory: true, bookDateHardcoverSyncedAt: true },
  });
  if (!user?.bookDateHardcoverEnabled) return null;
  const cached = (user.bookDateHardcoverHistory ?? null) as HardcoverHistory | null;
  const fresh = user.bookDateHardcoverSyncedAt && now - user.bookDateHardcoverSyncedAt.getTime() < HISTORY_MAX_AGE_MS;
  if (cached?.books && fresh) return cached;
  try {
    return await refreshHardcoverHistory(userId);
  } catch (error) {
    logger.warn('Hardcover history not refreshed; using the cached copy', { userId, error: error instanceof Error ? error.message : String(error), cached: cached?.books?.length ?? 0 });
    return cached?.books ? cached : null;
  }
}
