/**
 * Bundled Prowlarr detection (fork)
 * Documentation: documentation/deployment/fork-setup.md
 *
 * GET: { bundled: true, url, apiKey } when the container runs its own Prowlarr (it is answering
 * on 127.0.0.1:<PROWLARR_PORT> and its config.xml holds an API key), else { bundled: false }.
 * Setup wizard: open while setup is incomplete. Afterwards: admins only (the key is a secret).
 */

import { promises as fs } from 'fs';
import { NextRequest, NextResponse } from 'next/server';
import { requireSetupIncompleteOrAdmin } from '@/lib/middleware/auth';

const CONFIG = process.env.BUNDLED_PROWLARR_CONFIG || '/app/config/prowlarr/config.xml';

export async function GET(request: NextRequest) {
  return requireSetupIncompleteOrAdmin(request, async () => {
    if ((process.env.BUNDLED_PROWLARR ?? 'true') !== 'true') return NextResponse.json({ bundled: false });
    const port = Number(process.env.PROWLARR_PORT) || 9696;
    const url = `http://127.0.0.1:${port}`;
    try {
      const xml = await fs.readFile(CONFIG, 'utf8');
      const apiKey = /<ApiKey>([0-9a-f]{32})<\/ApiKey>/i.exec(xml)?.[1];
      if (!apiKey) return NextResponse.json({ bundled: false, starting: true });
      const res = await fetch(`${url}/api/v1/system/status`, { headers: { 'X-Api-Key': apiKey }, signal: AbortSignal.timeout(3000) });
      if (!res.ok) return NextResponse.json({ bundled: false, starting: true });
      const status = (await res.json()) as { version?: string };
      return NextResponse.json({ bundled: true, url, apiKey, version: status.version ?? null });
    } catch {
      return NextResponse.json({ bundled: false });
    }
  });
}
