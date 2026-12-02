/**
 * Component: Setup Prowlarr step with the bundled Prowlarr (fork)
 * Documentation: documentation/deployment/fork-setup.md
 */

// @vitest-environment jsdom

import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/admin/indexers/IndexerManagement', () => ({ IndexerManagement: () => null }));

const { ProwlarrStep } = await import('@/app/setup/steps/ProwlarrStep');

function renderStep(over: Partial<{ prowlarrUrl: string; prowlarrApiKey: string }> = {}) {
  const onUpdate = vi.fn();
  render(<ProwlarrStep prowlarrUrl={over.prowlarrUrl ?? ''} prowlarrApiKey={over.prowlarrApiKey ?? ''} prowlarrIndexers={[]} onUpdate={onUpdate} onNext={vi.fn()} onBack={vi.fn()} />);
  return onUpdate;
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('ProwlarrStep bundled Prowlarr', () => {
  it('fills URL and key from the bundled Prowlarr and says so', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ bundled: true, url: 'http://127.0.0.1:9696', apiKey: 'k'.repeat(32), version: '3.1.0.5799' }))));
    const onUpdate = renderStep();
    await waitFor(() => expect(onUpdate).toHaveBeenCalledWith('prowlarrUrl', 'http://127.0.0.1:9696'));
    expect(onUpdate).toHaveBeenCalledWith('prowlarrApiKey', 'k'.repeat(32));
    expect(screen.getByTestId('bundled-prowlarr').textContent).toMatch(/built into this container \(v3\.1\.0\.5799\)/);
  });

  it('keeps values the admin already entered', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ bundled: true, url: 'http://127.0.0.1:9696', apiKey: 'k'.repeat(32) }))));
    const onUpdate = renderStep({ prowlarrUrl: 'http://prowlarr.lan:9696', prowlarrApiKey: 'mine' });
    await screen.findByTestId('bundled-prowlarr');
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it('no bundled Prowlarr: nothing changes', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ bundled: false })));
    vi.stubGlobal('fetch', fetchMock);
    const onUpdate = renderStep();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(onUpdate).not.toHaveBeenCalled();
    expect(screen.queryByTestId('bundled-prowlarr')).toBeNull();
  });
});
