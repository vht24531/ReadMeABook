/**
 * Component: Premiumize API Client
 * Documentation: documentation/integrations/premiumize.md
 *
 * Thin typed wrapper over the Premiumize REST API (https://www.premiumize.me/api).
 * The API key goes in the `Authorization: Bearer` header only, never in a URL.
 * Every endpoint answers HTTP 200 with `status: "error"` and a stable `code` on failure;
 * those become PremiumizeApiError, classified as transient / semi-permanent / permanent.
 */

import axios, { type AxiosInstance } from 'axios';
import { RMAB_USER_AGENT } from '@/lib/utils/user-agent';
import { DOWNLOAD_CLIENT_TIMEOUT } from '@/lib/constants/download-timeouts';

export const PREMIUMIZE_DEFAULT_URL = 'https://www.premiumize.me';

/** Premiumize accepts at most this many items per /cache/check call (larger lists are split) */
export const CACHE_CHECK_BATCH = 100;

const TRANSIENT_CODES = new Set(['link_generation_failed', 'transient_error', 'service_down', 'rate_limit_reached']);
const QUOTA_CODES = new Set(['service_limit_reached', 'account_limit_reached', 'semi_permanent_error']);

export type PremiumizeErrorKind = 'transient' | 'quota' | 'permanent';

export class PremiumizeApiError extends Error {
  readonly name = 'PremiumizeApiError';
  readonly kind: PremiumizeErrorKind;
  /**
   * `ETIMEDOUT` for a transient Premiumize error, so isTransientConnectionError() lets Bull
   * retry the job (same convention as DownloadSourceTimeoutError); otherwise undefined.
   */
  readonly code: string | undefined;

  constructor(message: string, public readonly apiCode: string | undefined, public readonly endpoint: string) {
    super(`Premiumize ${endpoint}: ${message}${apiCode ? ` (${apiCode})` : ''}`);
    this.kind = apiCode && TRANSIENT_CODES.has(apiCode) ? 'transient' : apiCode && QUOTA_CODES.has(apiCode) ? 'quota' : 'permanent';
    this.code = this.kind === 'transient' ? 'ETIMEDOUT' : undefined;
  }
}

export interface PremiumizeAccountInfo {
  customer_id: string;
  premium_until: number | null;
  limit_used: number;
  space_used?: number;
}

export type PremiumizeTransferStatus = 'queued' | 'running' | 'finished' | 'seeding' | 'error' | string;

export interface PremiumizeTransfer {
  id: string;
  name: string;
  status: PremiumizeTransferStatus;
  progress: number | null;
  message: string | null;
  folder_id: string | null;
  file_id: string | null;
  created_at?: number;
}

export interface PremiumizeFolderEntry {
  id: string;
  name: string;
  type: 'file' | 'folder';
  size?: number;
  link?: string;
}

export interface PremiumizeFolder {
  name?: string;
  folder_id?: string;
  parent_id?: string;
  content: PremiumizeFolderEntry[];
}

export interface PremiumizeItemDetails {
  id: string;
  name: string;
  size: number;
  link: string;
  folder_id?: string;
}

export interface CacheStatus {
  cached: boolean;
  size?: number;
  name?: string;
}

/** Strip trailing slashes and a trailing `/api` so both `https://www.premiumize.me` and `.../api` work */
export function apiBaseUrl(url: string | undefined): string {
  const base = (url && url.trim()) || PREMIUMIZE_DEFAULT_URL;
  return `${base.replace(/\/+$/, '').replace(/\/api$/i, '')}/api`;
}

export class PremiumizeApi {
  private readonly http: AxiosInstance;

  constructor(apiKey: string, baseUrl?: string, http?: AxiosInstance) {
    this.http = http ?? axios.create({
      baseURL: apiBaseUrl(baseUrl),
      timeout: DOWNLOAD_CLIENT_TIMEOUT,
      headers: { Authorization: `Bearer ${apiKey}`, 'User-Agent': RMAB_USER_AGENT },
    });
  }

  private async call<T>(method: 'GET' | 'POST', endpoint: string, params?: Record<string, unknown>): Promise<T> {
    const response = method === 'GET'
      ? await this.http.get(endpoint, { params, paramsSerializer: { indexes: true } })
      : await this.http.post(endpoint, toForm(params ?? {}), {
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        });
    const data = response.data;
    if (!data || typeof data !== 'object') {
      throw new PremiumizeApiError('unexpected response', undefined, endpoint);
    }
    if (data.status !== 'success') {
      throw new PremiumizeApiError(String(data.message || 'request failed'), data.code, endpoint);
    }
    return data as T;
  }

  accountInfo(): Promise<PremiumizeAccountInfo> {
    return this.call('GET', '/account/info');
  }

  /**
   * Cache status per item (info hash or magnet), in request order. Lists over
   * CACHE_CHECK_BATCH are split into several calls.
   */
  async checkCache(items: string[]): Promise<CacheStatus[]> {
    const out: CacheStatus[] = [];
    for (let i = 0; i < items.length; i += CACHE_CHECK_BATCH) {
      const batch = items.slice(i, i + CACHE_CHECK_BATCH);
      const data = await this.call<{ response: boolean[]; filesize?: Array<string | number>; filename?: Array<string | null> }>(
        'POST', '/cache/check', { 'items[]': batch }
      );
      batch.forEach((_, j) => {
        const size = Number(data.filesize?.[j] ?? 0);
        const name = data.filename?.[j];
        out.push({
          cached: data.response?.[j] === true,
          ...(size > 0 ? { size } : {}),
          ...(name && name !== '.' ? { name } : {}),
        });
      });
    }
    return out;
  }

  /** Start a cloud transfer from a magnet/URL, or from a .torrent file's bytes (multipart) */
  async createTransfer(src: string | Buffer, folderId?: string): Promise<{ id: string; name?: string }> {
    if (typeof src === 'string') {
      return this.call('POST', '/transfer/create', { src, ...(folderId ? { folder_id: folderId } : {}) });
    }
    const form = new FormData();
    form.append('src', new Blob([new Uint8Array(src)], { type: 'application/x-bittorrent' }), 'source.torrent');
    if (folderId) form.append('folder_id', folderId);
    const response = await this.http.post('/transfer/create', form);
    const data = response.data;
    if (data?.status !== 'success') {
      throw new PremiumizeApiError(String(data?.message || 'request failed'), data?.code, '/transfer/create');
    }
    return data;
  }

  async listTransfers(): Promise<PremiumizeTransfer[]> {
    const data = await this.call<{ transfers?: PremiumizeTransfer[] }>('GET', '/transfer/list');
    return data.transfers ?? [];
  }

  /** Deletes the transfer record and the cloud files it produced */
  async deleteTransfer(id: string): Promise<void> {
    await this.call('POST', '/transfer/delete', { id });
  }

  listFolder(id?: string): Promise<PremiumizeFolder> {
    return this.call('GET', '/folder/list', id ? { id } : undefined);
  }

  async createFolder(name: string, parentId?: string): Promise<string> {
    const data = await this.call<{ id: string }>('POST', '/folder/create', { name, ...(parentId ? { parent_id: parentId } : {}) });
    return data.id;
  }

  async deleteFolder(id: string): Promise<void> {
    await this.call('POST', '/folder/delete', { id });
  }

  itemDetails(id: string): Promise<PremiumizeItemDetails> {
    return this.call('GET', '/item/details', { id });
  }
}

/** URL-encoded form body; array values repeat the key (`items[]=a&items[]=b`) */
function toForm(params: Record<string, unknown>): string {
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (Array.isArray(value)) value.forEach((v) => form.append(key, String(v)));
    else if (value !== undefined && value !== null) form.append(key, String(value));
  }
  return form.toString();
}
