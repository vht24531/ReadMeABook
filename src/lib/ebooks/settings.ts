/**
 * Component: Ebook downloads, settings (fork)
 * Documentation: documentation/features/ebook-downloads.md
 *
 * Configuration keys (table `configuration`):
 *   ebooks.enabled          'true' | 'false'  feature on (needs a Z-Library account)
 *   ebooks.zlib.user_id     Z-Library account id
 *   ebooks.zlib.user_key    Z-Library account key (encrypted)
 *   ebooks.zlib.email       e-mail shown in settings (the password is never stored)
 *   ebooks.zlib.domains     mirror list, comma separated ('' = built-in list)
 *   ebooks.libgen.enabled   'true' | 'false'  (default true)
 *   ebooks.libgen.domains   mirror list ('' = built-in list)
 *   ebooks.retention_days   days a finished file is kept (default 30; 0 = until deleted by hand)
 *   ebooks.format           preferred format: epub | pdf | mobi | azw3 | fb2 | any (default epub)
 *   ebooks.language         preferred language, e.g. 'english' ('' = any)
 */

import path from 'path';
import { prisma } from '@/lib/db';
import { getEncryptionService } from '@/lib/services/encryption.service';
import { parseDomains } from './http';
import { LIBGEN_DEFAULT_DOMAINS, LibgenSource } from './libgen';
import { ZLIB_DEFAULT_DOMAINS, ZLibrarySource, type ZlibSession } from './zlibrary';
import type { EbookSource } from './types';

export const EBOOK_KEYS = {
  enabled: 'ebooks.enabled',
  zlibUserId: 'ebooks.zlib.user_id',
  zlibUserKey: 'ebooks.zlib.user_key',
  zlibEmail: 'ebooks.zlib.email',
  zlibDomains: 'ebooks.zlib.domains',
  libgenEnabled: 'ebooks.libgen.enabled',
  libgenDomains: 'ebooks.libgen.domains',
  retentionDays: 'ebooks.retention_days',
  format: 'ebooks.format',
  language: 'ebooks.language',
} as const;

export const DEFAULT_RETENTION_DAYS = 30;
export const MAX_RETENTION_DAYS = 3650;

/** Where downloaded ebooks live inside the container (one folder per download) */
export function ebookStoreDir(): string {
  return process.env.EBOOK_STORE_DIR || '/app/config/ebooks';
}

export function ebookFileDir(id: string): string {
  return path.join(ebookStoreDir(), id);
}

export interface EbookSettings {
  enabled: boolean;
  zlib: { configured: boolean; email: string; domains: string[]; domainsRaw: string };
  libgen: { enabled: boolean; domains: string[]; domainsRaw: string };
  retentionDays: number;
  format: string;
  language: string;
}

async function readKeys(): Promise<Record<string, { value: string; encrypted: boolean }>> {
  const rows = await prisma.configuration.findMany({ where: { key: { startsWith: 'ebooks.' } } });
  const out: Record<string, { value: string; encrypted: boolean }> = {};
  for (const r of rows ?? []) out[r.key] = { value: r.value ?? '', encrypted: !!r.encrypted };
  return out;
}

function intOr(v: string | undefined, d: number): number {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, MAX_RETENTION_DAYS) : d;
}

export async function getEbookSettings(): Promise<EbookSettings> {
  const k = await readKeys();
  const v = (key: string) => k[key]?.value ?? '';
  const configured = !!v(EBOOK_KEYS.zlibUserId) && !!v(EBOOK_KEYS.zlibUserKey);
  return {
    enabled: v(EBOOK_KEYS.enabled) === 'true' && configured,
    zlib: {
      configured,
      email: v(EBOOK_KEYS.zlibEmail),
      domains: parseDomains(v(EBOOK_KEYS.zlibDomains), ZLIB_DEFAULT_DOMAINS),
      domainsRaw: v(EBOOK_KEYS.zlibDomains),
    },
    libgen: {
      enabled: v(EBOOK_KEYS.libgenEnabled) !== 'false',
      domains: parseDomains(v(EBOOK_KEYS.libgenDomains), LIBGEN_DEFAULT_DOMAINS),
      domainsRaw: v(EBOOK_KEYS.libgenDomains),
    },
    retentionDays: intOr(v(EBOOK_KEYS.retentionDays), DEFAULT_RETENTION_DAYS),
    format: v(EBOOK_KEYS.format) || 'epub',
    language: v(EBOOK_KEYS.language) || '',
  };
}

/** The stored Z-Library id + key (decrypted), or null */
export async function getZlibSession(): Promise<ZlibSession | null> {
  const k = await readKeys();
  const id = k[EBOOK_KEYS.zlibUserId]?.value;
  const key = k[EBOOK_KEYS.zlibUserKey];
  if (!id || !key?.value) return null;
  try {
    return { userId: id, userKey: key.encrypted ? getEncryptionService().decrypt(key.value) : key.value };
  } catch {
    return null;
  }
}

export async function setEbookConfig(entries: Array<{ key: string; value: string; encrypted?: boolean }>): Promise<void> {
  const enc = getEncryptionService();
  for (const e of entries) {
    const data = {
      value: e.encrypted && e.value ? enc.encrypt(e.value) : e.value,
      encrypted: !!(e.encrypted && e.value),
      category: 'ebooks',
    };
    await prisma.configuration.upsert({ where: { key: e.key }, create: { key: e.key, ...data }, update: data });
  }
}

export async function getZlibSource(settings?: EbookSettings): Promise<ZLibrarySource | null> {
  const s = settings ?? (await getEbookSettings());
  const session = await getZlibSession();
  return session ? new ZLibrarySource(s.zlib.domains, session) : null;
}

/** Sources to search, in priority order */
export async function getEnabledSources(settings?: EbookSettings): Promise<EbookSource[]> {
  const s = settings ?? (await getEbookSettings());
  const out: EbookSource[] = [];
  const z = await getZlibSource(s);
  if (z) out.push(z);
  if (s.libgen.enabled) out.push(new LibgenSource(s.libgen.domains));
  return out;
}

export async function getSource(id: string, settings?: EbookSettings): Promise<EbookSource | null> {
  const s = settings ?? (await getEbookSettings());
  if (id === 'zlibrary') return getZlibSource(s);
  if (id === 'libgen') return s.libgen.enabled ? new LibgenSource(s.libgen.domains) : null;
  return null;
}
