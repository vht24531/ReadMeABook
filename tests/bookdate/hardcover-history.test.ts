/**
 * Component: BookDate + Hardcover reading history (fork)
 * Documentation: documentation/features/bookdate-hardcover.md
 *
 * Hardcover answers are mocks shaped per docs.hardcover.app (user_books: status_id 1-6, rating
 * 0-5 with halves, me returned as an array); nothing here calls the live API.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../helpers/prisma';

const prismaMock = createPrismaMock();
const axiosMock = vi.hoisted(() => ({ post: vi.fn() }));
const enc = vi.hoisted(() => ({ encrypt: (v: string) => `enc:${v}`, decrypt: vi.fn((v: string) => v.replace(/^enc:/, '')) }));

vi.mock('@/lib/db', () => ({ prisma: prismaMock }));
vi.mock('axios', () => ({ default: axiosMock }));
vi.mock('@/lib/services/encryption.service', () => ({ getEncryptionService: () => enc }));

const hc = await import('@/lib/bookdate/hardcover-history');

type Row = { status_id: number; rating?: number | string | null; title: string; author?: string; last_read_date?: string | null; date_added?: string };
const row = (r: Row) => ({
  status_id: r.status_id,
  rating: r.rating ?? null,
  last_read_date: r.last_read_date ?? null,
  date_added: r.date_added ?? '2025-01-01',
  book: { title: r.title, contributions: r.author === undefined ? [{ author: { name: 'Some Author' } }] : r.author ? [{ author: { name: r.author } }] : [] },
});
const page = (rows: unknown[]) => ({ data: { data: { me: [{ user_books: rows }] } } });

beforeEach(() => {
  vi.clearAllMocks();
});

describe('fetchHardcoverHistory', () => {
  it('maps status and rating, sends the token as Bearer (a pasted "Bearer x" too)', async () => {
    axiosMock.post.mockResolvedValueOnce(page([
      row({ status_id: 3, rating: '4.5', title: 'The Martian', author: 'Andy Weir', last_read_date: '2024-05-01' }),
      row({ status_id: 1, title: 'Dune', author: 'Frank Herbert' }),
      row({ status_id: 5, rating: 1, title: 'Bad Book', author: 'X' }),
      row({ status_id: 3, rating: 0, title: 'Unrated', author: 'Y' }),
      row({ status_id: 99, title: 'Unknown status' }),
      { status_id: 3, rating: 5, book: null },
    ]));
    const h = await hc.fetchHardcoverHistory('Bearer tok');
    expect(axiosMock.post.mock.calls[0][2].headers.Authorization).toBe('Bearer tok');
    expect(h.books).toEqual([
      { title: 'The Martian', author: 'Andy Weir', status: 'read', rating: 4.5, date: '2024-05-01' },
      { title: 'Dune', author: 'Frank Herbert', status: 'want_to_read', rating: null, date: '2025-01-01' },
      { title: 'Bad Book', author: 'X', status: 'did_not_finish', rating: 1, date: '2025-01-01' },
      { title: 'Unrated', author: 'Y', status: 'read', rating: null, date: '2025-01-01' },
    ]);
    expect(h.counts).toEqual({ total: 4, read: 2, rated: 2, wantToRead: 1, didNotFinish: 1, reading: 0 });
  });

  it('pages until a short page', async () => {
    const full = Array.from({ length: 500 }, (_, i) => row({ status_id: 3, title: `Book ${i}` }));
    axiosMock.post.mockResolvedValueOnce(page(full)).mockResolvedValueOnce(page([row({ status_id: 3, title: 'Last' })]));
    const h = await hc.fetchHardcoverHistory('t');
    expect(h.books).toHaveLength(501);
    expect(axiosMock.post.mock.calls[1][1].variables).toEqual({ limit: 500, offset: 500 });
  });

  it.each([
    [{ response: { status: 401 } }, 'auth', /did not accept the API token/],
    [{ response: { status: 403 } }, 'auth', /read:library/],
    [{ response: { status: 429 } }, 'rate', /rate limit/],
    [new Error('ECONNREFUSED'), 'other', /could not be reached: ECONNREFUSED/],
  ])('HTTP failure %#: clear error, kind %s', async (err, kind, msg) => {
    axiosMock.post.mockRejectedValueOnce(err);
    const e = await hc.fetchHardcoverHistory('t').catch((x) => x);
    expect(e).toBeInstanceOf(hc.HardcoverHistoryError);
    expect(e.kind).toBe(kind);
    expect(e.message).toMatch(msg);
  });

  it('a GraphQL error about the token is an auth error', async () => {
    axiosMock.post.mockResolvedValueOnce({ data: { errors: [{ message: 'Could not verify JWT: JWTExpired' }] } });
    const e = await hc.fetchHardcoverHistory('t').catch((x) => x);
    expect(e.kind).toBe('auth');
  });
});

describe('selectForPrompt', () => {
  const entry = (over: Partial<import('@/lib/bookdate/hardcover-history').HardcoverEntry>) => ({ title: 'T', author: 'A', status: 'read' as const, rating: null, date: '2024-01-01', ...over });

  it('loved = 4+ stars best first; disliked = ≤2 stars or DNF; each book in one group only', () => {
    const books = [
      entry({ title: 'Five', rating: 5 }),
      entry({ title: 'FourHalf', rating: 4.5 }),
      entry({ title: 'Three', rating: 3, date: '2025-06-01' }),
      entry({ title: 'Two', rating: 2 }),
      entry({ title: 'Dnf', status: 'did_not_finish' }),
      entry({ title: 'Reading', status: 'reading' }),
      entry({ title: 'Want', status: 'want_to_read' }),
    ];
    const p = hc.selectForPrompt({ books, counts: hc.countHistory(books) });
    expect(p.loved.map((b) => b.title)).toEqual(['Five', 'FourHalf']);
    expect(p.disliked.map((b) => [b.title, b.did_not_finish])).toEqual([['Two', false], ['Dnf', true]]);
    expect(p.recently_read.map((b) => b.title)).toEqual(['Three']);
    expect(p.currently_reading.map((b) => b.title)).toEqual(['Reading']);
    expect(p.want_to_read_sample.map((b) => b.title)).toEqual(['Want']);
    expect(p.totals.total).toBe(7);
  });

  it('stays small for a big history (at most 150 books)', () => {
    const books = Array.from({ length: 3000 }, (_, i) => entry({
      title: `B${i}`,
      rating: i % 3 === 0 ? 5 : i % 3 === 1 ? 1 : null,
      status: i % 7 === 0 ? 'want_to_read' : i % 11 === 0 ? 'reading' : 'read',
      date: `2020-01-${String((i % 28) + 1).padStart(2, '0')}`,
    }));
    const p = hc.selectForPrompt({ books, counts: hc.countHistory(books) });
    const n = p.loved.length + p.disliked.length + p.recently_read.length + p.currently_reading.length + p.want_to_read_sample.length;
    expect(n).toBeLessThanOrEqual(150);
    expect(p.loved).toHaveLength(hc.PROMPT_LIMITS.loved);
    expect(JSON.stringify(p).length).toBeLessThan(15_000);
  });
});

describe('knownBooks', () => {
  const history = (books: Array<[string, string]>) => ({
    books: books.map(([title, author]) => ({ title, author, status: 'read' as const, rating: null, date: null })),
    counts: hc.countHistory([]),
  });

  it.each([
    ['Project Hail Mary', 'Andy Weir', true],
    ['Project Hail Mary: A Novel', 'Andy Weir', true],
    ['project hail mary (Unabridged)', 'Weir, Andy'.split(', ').reverse().join(' '), true],
    ['The Way of Kings', 'Brandon Sanderson', true],
    ['Way of Kings', 'B. Sanderson', true],
    ['Project Hail Mary', 'Someone Else', false],
    ['Artemis', 'Andy Weir', false],
  ])('%s / %s -> %s', (title, author, expected) => {
    const known = hc.knownBooks(history([['Project Hail Mary', 'Andy Weir'], ['The Way of Kings (The Stormlight Archive, #1)', 'Brandon Sanderson']]));
    expect(known.has(title, author)).toBe(expected);
  });

  it('an entry without an author matches on the title; null history knows nothing', () => {
    expect(hc.knownBooks(history([['Dune', '']])).has('Dune', 'Frank Herbert')).toBe(true);
    expect(hc.knownBooks(null).has('Dune', 'Frank Herbert')).toBe(false);
  });

  it('normalizeTitle drops subtitle, brackets, leading article and punctuation', () => {
    expect(hc.normalizeTitle('The Hitchhiker’s Guide to the Galaxy: The Trilogy (Book 1)')).toBe('hitchhiker s guide to the galaxy');
    expect(hc.normalizeTitle('Café — Stories')).toBe('cafe');
  });
});

describe('getHardcoverHistoryForUser', () => {
  const now = Date.parse('2026-12-04T12:00:00Z');
  const cached = { books: [{ title: 'Old', author: 'A', status: 'read', rating: 5, date: null }], counts: { total: 1, read: 1, rated: 1, wantToRead: 0, didNotFinish: 0 } };

  it('off: null without touching Hardcover', async () => {
    prismaMock.user.findUnique.mockResolvedValue({ bookDateHardcoverEnabled: false });
    expect(await hc.getHardcoverHistoryForUser('u1', now)).toBeNull();
    expect(axiosMock.post).not.toHaveBeenCalled();
  });

  it('fresh cache (under a day): used as is', async () => {
    prismaMock.user.findUnique.mockResolvedValue({ bookDateHardcoverEnabled: true, bookDateHardcoverHistory: cached, bookDateHardcoverSyncedAt: new Date(now - 3600_000) });
    expect(await hc.getHardcoverHistoryForUser('u1', now)).toBe(cached);
    expect(axiosMock.post).not.toHaveBeenCalled();
  });

  it('stale: fetched again with the own token and stored', async () => {
    prismaMock.user.findUnique
      .mockResolvedValueOnce({ bookDateHardcoverEnabled: true, bookDateHardcoverHistory: cached, bookDateHardcoverSyncedAt: new Date(now - 2 * 86400_000) })
      .mockResolvedValueOnce({ bookDateHardcoverToken: 'enc:own' });
    axiosMock.post.mockResolvedValueOnce(page([row({ status_id: 3, rating: 4, title: 'New' })]));
    const h = await hc.getHardcoverHistoryForUser('u1', now);
    expect(h?.books.map((b) => b.title)).toEqual(['New']);
    expect(axiosMock.post.mock.calls[0][2].headers.Authorization).toBe('Bearer own');
    expect(prismaMock.user.update.mock.calls[0][0].data.bookDateHardcoverHistory.books).toHaveLength(1);
  });

  it('no own token: the Hardcover shelf token is used', async () => {
    prismaMock.user.findUnique
      .mockResolvedValueOnce({ bookDateHardcoverEnabled: true, bookDateHardcoverHistory: null, bookDateHardcoverSyncedAt: null })
      .mockResolvedValueOnce({ bookDateHardcoverToken: null });
    prismaMock.hardcoverShelf.findFirst.mockResolvedValue({ apiToken: 'enc:shelf' });
    axiosMock.post.mockResolvedValueOnce(page([]));
    await hc.getHardcoverHistoryForUser('u1', now);
    expect(axiosMock.post.mock.calls[0][2].headers.Authorization).toBe('Bearer shelf');
  });

  it('a failed refresh falls back to the stale cache, and to null without one (never throws)', async () => {
    prismaMock.user.findUnique
      .mockResolvedValueOnce({ bookDateHardcoverEnabled: true, bookDateHardcoverHistory: cached, bookDateHardcoverSyncedAt: new Date(now - 2 * 86400_000) })
      .mockResolvedValueOnce({ bookDateHardcoverToken: 'enc:own' });
    axiosMock.post.mockRejectedValueOnce({ response: { status: 429 } });
    expect(await hc.getHardcoverHistoryForUser('u1', now)).toBe(cached);

    prismaMock.user.findUnique
      .mockResolvedValueOnce({ bookDateHardcoverEnabled: true, bookDateHardcoverHistory: null, bookDateHardcoverSyncedAt: null })
      .mockResolvedValueOnce({ bookDateHardcoverToken: null });
    prismaMock.hardcoverShelf.findFirst.mockResolvedValue(null);
    expect(await hc.getHardcoverHistoryForUser('u1', now)).toBeNull();
  });
});
