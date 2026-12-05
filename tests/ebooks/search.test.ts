/**
 * Ebook search (fork): merging copies across sources and ranking.
 */

import { describe, expect, it } from 'vitest';
import { cleanTitle, displayAuthor, matchScore, mergeCandidates, rankResults, searchEbooks } from '@/lib/ebooks/search';
import { EbookSourceError, type EbookCandidate, type EbookSource } from '@/lib/ebooks/types';

const c = (over: Partial<EbookCandidate>): EbookCandidate => ({
  source: 'libgen',
  ref: { md5: 'a'.repeat(32) },
  title: 'Project Hail Mary',
  author: 'Andy Weir',
  format: 'epub',
  identifiers: [],
  ...over,
});

describe('mergeCandidates', () => {
  it('one result per MD5, LibGen tried before Z-Library, Z-Library metadata kept', () => {
    const md5 = 'b'.repeat(32);
    const merged = mergeCandidates([
      c({ source: 'zlibrary', ref: { id: 1, hash: 'h' }, md5, title: 'Project Hail Mary', coverUrl: 'https://cover', identifiers: ['ASIN1'] }),
      c({ source: 'libgen', ref: { md5 }, md5, title: 'Weir - project hail mary', identifiers: ['978'] }),
      c({ source: 'libgen', ref: { md5: 'c'.repeat(32) }, md5: 'c'.repeat(32) }),
    ]);
    expect(merged).toHaveLength(2);
    const both = merged.find((m) => m.sources.length === 2)!;
    expect(both.sources.map((s) => s.source)).toEqual(['libgen', 'zlibrary']);
    expect(both.title).toBe('Project Hail Mary');
    expect(both.coverUrl).toBe('https://cover');
    expect(both.identifiers.sort()).toEqual(['978', 'ASIN1']);
  });

  it('collapses near-identical copies (same book, format, size, language) into one result with fallbacks', () => {
    const merged = mergeCandidates([
      c({ ref: { md5: '1'.repeat(32) }, md5: '1'.repeat(32), sizeBytes: 718_848, language: 'english' }),
      c({ ref: { md5: '2'.repeat(32) }, md5: '2'.repeat(32), sizeBytes: 719_000, language: 'english', author: 'Weir, Andy' }),
      c({ ref: { md5: '3'.repeat(32) }, md5: '3'.repeat(32), sizeBytes: 2_000_000, language: 'english' }),
      c({ ref: { md5: '4'.repeat(32) }, md5: '4'.repeat(32), sizeBytes: 718_848, language: 'italian' }),
    ]);
    expect(merged).toHaveLength(3);
    expect(merged[0].sources.map((s) => (s.ref as { md5: string }).md5)).toEqual(['1'.repeat(32), '2'.repeat(32)]);
  });

  it('shows "Last, First" authors as "First Last"', () => {
    expect(displayAuthor('Weir, Andy')).toBe('Andy Weir');
    expect(displayAuthor('Andy Weir,')).toBe('Andy Weir');
    expect(displayAuthor('Pratchett, Terry; Gaiman, Neil')).toBe('Terry Pratchett & Neil Gaiman');
    expect(displayAuthor('Herbert, Frank;Santos, Domingo')).toBe('Frank Herbert & Domingo Santos');
    // idempotent: applying it again changes nothing
    expect(displayAuthor(displayAuthor('Herbert, Frank;Santos, Domingo'))).toBe('Frank Herbert & Domingo Santos');
    expect(mergeCandidates([c({ author: 'Herbert, Frank;Santos, Domingo', sizeBytes: 2_000_000 })])[0].author).toBe('Frank Herbert & Domingo Santos');
    expect(displayAuthor('Le Guin, Ursula K.')).toBe('Ursula K. Le Guin');
    expect(mergeCandidates([c({ author: 'Weir, Andy' })])[0].author).toBe('Andy Weir');
  });

  it('drops a trailing " - Author" from titles', () => {
    expect(cleanTitle('Dune - Frank Herbert', 'Herbert, Frank')).toBe('Dune');
    expect(cleanTitle('Star Wars - A New Hope', 'George Lucas')).toBe('Star Wars - A New Hope');
    expect(mergeCandidates([c({ title: 'Project Hail Mary - Andy Weir' })])[0].title).toBe('Project Hail Mary');
  });

  it('drops entries without a format', () => {
    expect(mergeCandidates([c({ format: '' })])).toHaveLength(0);
  });
});

describe('ranking', () => {
  it('scores title/author word matches', () => {
    expect(matchScore('project hail mary weir', { title: 'Project Hail Mary', author: 'Andy Weir' })).toBe(100);
    expect(matchScore('project hail mary', { title: 'The Martian', author: 'Andy Weir' })).toBeLessThan(30);
  });

  it('prefers the wanted format and language, pushes absurd sizes down', () => {
    const r = rankResults(
      'project hail mary',
      mergeCandidates([
        c({ ref: { md5: '1'.repeat(32) }, md5: '1'.repeat(32), format: 'pdf', language: 'english' }),
        c({ ref: { md5: '2'.repeat(32) }, md5: '2'.repeat(32), format: 'epub', language: 'german' }),
        c({ ref: { md5: '3'.repeat(32) }, md5: '3'.repeat(32), format: 'epub', language: 'english', sizeBytes: 500 }),
        c({ ref: { md5: '4'.repeat(32) }, md5: '4'.repeat(32), format: 'epub', language: 'english', sizeBytes: 2_000_000 }),
      ]),
      { format: 'epub', language: 'english' }
    );
    expect(r[0].key).toBe(`md5:${'4'.repeat(32)}`);
    expect(r.at(-1)!.key).not.toBe(`md5:${'4'.repeat(32)}`);
  });
});

describe('searchEbooks', () => {
  it('searches all sources; one failing source is reported, the others still return', async () => {
    const ok: EbookSource = { id: 'libgen', search: async () => [c({})], open: async () => { throw new Error('x'); } };
    const bad: EbookSource = { id: 'zlibrary', search: async () => { throw new EbookSourceError('Z-Library: Invalid credentials', 'auth'); }, open: async () => { throw new Error('x'); } };
    const out = await searchEbooks([bad, ok], { query: 'project hail mary' });
    expect(out.results).toHaveLength(1);
    expect(out.sources.libgen).toEqual({ ok: true, count: 1 });
    expect(out.sources.zlibrary).toMatchObject({ ok: false, kind: 'auth', error: 'Z-Library: Invalid credentials' });
  });
});
