/**
 * Multi-library (fork): the Library page switches between Audiobookshelf libraries.
 * Documentation: documentation/features/multi-library.md
 */
import { describe, expect, it } from 'vitest';
import { requestInScope } from '@/lib/library-view/memo';
import { parseLibraryParams } from '@/lib/library-view/params';
import { parseLibraryQuery, libraryQueryString } from '@/lib/hooks/useLibraryQuery';
import type { RequestRecord } from '@/lib/library-view/types';

const req = (targetLibraryId: string | null | undefined) => ({ targetLibraryId }) as unknown as RequestRecord;

describe('requestInScope', () => {
  const extraIds = ['kids', 'dad'];
  it('the main library takes untargeted requests and ones aimed at a library removed since', () => {
    const main = { extraId: null, extraIds };
    expect(requestInScope(req(null), main)).toBe(true);
    expect(requestInScope(req(undefined), main)).toBe(true);
    expect(requestInScope(req('gone'), main)).toBe(true);
    expect(requestInScope(req('kids'), main)).toBe(false);
  });
  it('an extra library takes only its own requests', () => {
    const kids = { extraId: 'kids', extraIds };
    expect(requestInScope(req('kids'), kids)).toBe(true);
    expect(requestInScope(req('dad'), kids)).toBe(false);
    expect(requestInScope(req(null), kids)).toBe(false);
  });
});

describe('library param', () => {
  const parse = (qs: string) => parseLibraryParams(new URLSearchParams(qs));
  it('absent or empty = the main library', () => {
    expect(parse('').ok && !parse('').params.live && (parse('') as any).params.library).toBe(null);
    expect((parse('library=') as any).params.library).toBe(null);
  });
  it('an id is passed on and changes the cursor filter hash', () => {
    const a = parse('library=kids-123') as any;
    const b = parse('') as any;
    expect(a.params.library).toBe('kids-123');
    expect(a.params.scope.filterHash).not.toBe(b.params.scope.filterHash);
  });
  it('refuses odd ids', () => {
    expect(parse('library=../x').ok).toBe(false);
    expect(parse(`library=${'a'.repeat(201)}`).ok).toBe(false);
  });
  it('round-trips through the page URL', () => {
    const q = parseLibraryQuery(new URLSearchParams('library=kids-1&q=dune'));
    expect(q.library).toBe('kids-1');
    expect(libraryQueryString(q)).toContain('library=kids-1');
    expect(parseLibraryQuery(new URLSearchParams('library=../x')).library).toBe('');
  });
});
