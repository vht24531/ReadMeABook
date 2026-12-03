/**
 * Upload delivery (fork): a downloaded book that is not in Audiobookshelf says so on its card.
 * Documentation: documentation/features/abs-upload-delivery.md
 */

// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { DeliveryPending } from '@/components/requests/DeliveryStatus';

describe('DeliveryPending', () => {
  it('upload mode: waiting to upload, or after the chapters', () => {
    const { rerender } = render(<DeliveryPending mode="upload" chaptersRunning={false} isAdmin={false} />);
    expect(screen.getByTestId('delivery-status').textContent).toMatch(/Not in Audiobookshelf yet: waiting to upload/);
    rerender(<DeliveryPending mode="upload" chaptersRunning isAdmin={false} />);
    expect(screen.getByTestId('delivery-status').textContent).toMatch(/uploads once the chapters are done/);
  });

  it('folder mode: says it waits for Audiobookshelf; admins get the switch-to-upload hint', () => {
    const { rerender } = render(<DeliveryPending mode="folder" chaptersRunning={false} isAdmin={false} />);
    expect(screen.getByTestId('delivery-status').textContent).toMatch(/waiting for Audiobookshelf to find it/);
    expect(screen.queryByRole('link')).toBeNull();
    rerender(<DeliveryPending mode="folder" chaptersRunning={false} isAdmin />);
    expect(screen.getByRole('link', { name: /Upload over the network/ })).toBeTruthy();
  });
});
