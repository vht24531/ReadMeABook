/**
 * Component: Premiumize Live Smoke Test (opt-in)
 * Documentation: documentation/integrations/premiumize.md
 *
 * Talks to the real Premiumize API. Skipped unless PREMIUMIZE_LIVE_KEY_FILE points at a
 * file holding an API key, so CI and normal `npm test` never call out:
 *   PREMIUMIZE_LIVE_KEY_FILE=~/.config/rmab/premiumize.key npx vitest run tests/integrations/premiumize/live.test.ts
 */

import fs from 'fs';
import { describe, expect, it } from 'vitest';
import { PremiumizeApi } from '@/lib/integrations/premiumize/api';
import { PremiumizeService } from '@/lib/integrations/premiumize/premiumize.service';

const keyFile = process.env.PREMIUMIZE_LIVE_KEY_FILE;
const key = keyFile && fs.existsSync(keyFile) ? fs.readFileSync(keyFile, 'utf8').trim() : '';

// A long-lived, widely seeded audiobook torrent (single file) and a random hash nobody has
const POPULAR_HASH = '84a0cb46662577dc7df54bbce56b6d45eee83461';
const RANDOM_HASH = 'f'.repeat(39) + '0';

describe.skipIf(!key)('Premiumize live API', () => {
  it('authenticates and reports the account', async () => {
    const service = new PremiumizeService(new PremiumizeApi(key), '/tmp');
    const result = await service.testConnection();
    expect(result.success).toBe(true);
    expect(result.detail).toMatch(/premium until \d{4}-\d{2}-\d{2}, fair use \d+% used/);
  }, 30_000);

  it('answers the cache check in request order', async () => {
    const [popular, random] = await new PremiumizeApi(key).checkCache([POPULAR_HASH, RANDOM_HASH]);
    expect(random.cached).toBe(false);
    expect(typeof popular.cached).toBe('boolean');
  }, 30_000);

  it('rejects a bad key with authentication_failed', async () => {
    const error = await new PremiumizeApi('definitely-not-a-key').accountInfo().catch((e: unknown) => e as { apiCode?: string });
    expect(error.apiCode).toBe('authentication_failed');
  }, 30_000);
});
