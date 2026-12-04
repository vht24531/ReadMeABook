/**
 * Component: BookDate Hardcover reading history section (fork)
 * Documentation: documentation/features/bookdate-hardcover.md
 */

// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('@/lib/utils/api', () => ({ fetchWithAuth }));

const { HardcoverSection } = await import('@/components/bookdate/HardcoverSection');

const counts = { total: 120, read: 90, rated: 70, wantToRead: 25, didNotFinish: 4, reading: 1 };
const base = { enabled: true, tokenSource: null as 'own' | 'shelf' | null, counts: null, syncedAt: null };

function setup(over: Partial<React.ComponentProps<typeof HardcoverSection>> = {}) {
  const props = {
    state: base,
    enabled: true,
    onEnabledChange: vi.fn(),
    token: '',
    onTokenChange: vi.fn(),
    onRefreshed: vi.fn(),
    ...over,
  };
  render(<HardcoverSection {...props} />);
  return props;
}

describe('HardcoverSection', () => {
  it('off: only the toggle with its explanation', () => {
    const p = setup({ enabled: false });
    expect(screen.getByText('Use my Hardcover reading history')).toBeTruthy();
    expect(screen.queryByLabelText('Hardcover API token')).toBeNull();
    fireEvent.click(screen.getByRole('checkbox'));
    expect(p.onEnabledChange).toHaveBeenCalledWith(true);
  });

  it('on without a token: asks for one (password field)', () => {
    const p = setup();
    const input = screen.getByLabelText('Hardcover API token') as HTMLInputElement;
    expect(input.type).toBe('password');
    fireEvent.change(input, { target: { value: 'tok' } });
    expect(p.onTokenChange).toHaveBeenCalledWith('tok');
  });

  it('shelf token: says so, the field appears only on request', () => {
    setup({ state: { ...base, tokenSource: 'shelf' } });
    expect(screen.getByText(/Uses the API token of your Hardcover shelf/)).toBeTruthy();
    expect(screen.queryByLabelText('Hardcover API token')).toBeNull();
    fireEvent.click(screen.getByText('Use a different token'));
    expect(screen.getByLabelText('Hardcover API token')).toBeTruthy();
  });

  it('shows the counts; Refresh now updates them', async () => {
    fetchWithAuth.mockResolvedValueOnce({ ok: true, json: async () => ({ counts: { ...counts, total: 121 }, syncedAt: '2026-12-04T12:00:00Z' }) });
    const p = setup({ state: { ...base, tokenSource: 'own', counts, syncedAt: new Date().toISOString() } });
    expect(screen.getByTestId('bookdate-hardcover-counts').textContent).toMatch(/120 books: 90 read \(70 rated\), 1 reading, 25 want to read, 4 not finished/);
    fireEvent.click(screen.getByText('Refresh now'));
    await waitFor(() => expect(p.onRefreshed).toHaveBeenCalledWith(expect.objectContaining({ counts: expect.objectContaining({ total: 121 }) })));
    expect(fetchWithAuth).toHaveBeenCalledWith('/api/bookdate/hardcover/refresh', { method: 'POST' });
  });

  it('a failed refresh shows the reason', async () => {
    fetchWithAuth.mockResolvedValueOnce({ ok: false, json: async () => ({ error: 'Hardcover rate limit reached' }) });
    setup({ state: { ...base, tokenSource: 'own', counts, syncedAt: null } });
    fireEvent.click(screen.getByText('Refresh now'));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Hardcover rate limit reached');
  });
});
