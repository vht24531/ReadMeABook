/**
 * Component: Premiumize Download Client
 * Documentation: documentation/integrations/premiumize.md
 *
 * A torrent "client" backed by the Premiumize cloud: a release becomes a cloud transfer
 * (instant when Premiumize has it cached), then RMAB copies the finished files into its
 * own download folder and reports the download complete. The download ID is the
 * Premiumize transfer ID. Nothing seeds: no ratio, no seeding time.
 *
 * Progress: the cloud transfer is the first half (0-50%), the local copy the second.
 */

import fs from 'fs/promises';
import path from 'path';
import { RMABLogger } from '@/lib/utils/logger';
import { DOWNLOAD_CLIENT_TIMEOUT } from '@/lib/constants/download-timeouts';
import type {
  AddDownloadOptions,
  AddDownloadResult,
  ConnectionTestResult,
  DownloadInfo,
  DownloadProbe,
  IDownloadClient,
} from '@/lib/interfaces/download-client.interface';
import { PremiumizeApi, PremiumizeApiError, type PremiumizeTransfer } from './api';
import { DEFAULT_PREMIUMIZE_SETTINGS, type PremiumizeSettings } from './settings';
import { TransferStateStore, type TransferState } from './state';
import { copyFilesToLocal, listTransferFiles } from './local-copy';
import { cancelCopy, copyStatus, MAX_COPY_FAILURES, startCopy } from './copy-jobs';
import { joinInside, safeSegment } from './paths';
import { resolveTorrentSource, torrentFileInfoHash } from './source';

const logger = RMABLogger.create('Premiumize');

const CLOUD_WEIGHT = 0.5;

export class PremiumizeService implements IDownloadClient {
  readonly clientType = 'premiumize' as const;
  readonly protocol = 'torrent' as const;

  private readonly state: TransferStateStore;
  private folderIds = new Map<string, string>();

  constructor(
    private readonly api: PremiumizeApi,
    private readonly downloadDir: string,
    private readonly defaultCategory = 'readmeabook',
    readonly settings: PremiumizeSettings = DEFAULT_PREMIUMIZE_SETTINGS
  ) {
    this.state = new TransferStateStore(downloadDir);
  }

  async testConnection(): Promise<ConnectionTestResult> {
    try {
      const info = await this.api.accountInfo();
      if (!info.premium_until || info.premium_until * 1000 < Date.now()) {
        return { success: false, message: 'Connected, but this Premiumize account has no active premium plan' };
      }
      const until = new Date(info.premium_until * 1000).toISOString().slice(0, 10);
      const used = Math.round((info.limit_used ?? 0) * 100);
      return { success: true, detail: `premium until ${until}, fair use ${used}% used`, message: 'Connected to Premiumize' };
    } catch (error) {
      return { success: false, message: error instanceof Error ? error.message : String(error) };
    }
  }

  async addDownload(url: string, options?: AddDownloadOptions): Promise<AddDownloadResult> {
    if (!url || typeof url !== 'string' || url.trim() === '') {
      throw new Error('Invalid download URL: URL is required and must be a non-empty string');
    }
    const source = await resolveTorrentSource(url, { sourceAuth: options?.sourceAuth, timeoutMs: DOWNLOAD_CLIENT_TIMEOUT });
    return this.createTransfer(source.kind === 'magnet' ? source.magnetUrl : source.data, source.infoHash, options);
  }

  async addTorrentData(data: Buffer, options?: AddDownloadOptions): Promise<AddDownloadResult> {
    return this.createTransfer(data, await torrentFileInfoHash(data), options);
  }

  private async createTransfer(src: string | Buffer, infoHash: string, options?: AddDownloadOptions): Promise<AddDownloadResult> {
    // A retried add, or the same release again: reuse the transfer RMAB already made for this hash
    const existing = await this.liveTransferFor(infoHash);
    if (existing) {
      logger.info(`Transfer ${existing.id} for ${infoHash} already exists in Premiumize; tracking it`);
      return { id: existing.id, alreadyInClient: false, infoHash };
    }

    const folderId = await this.categoryFolder(options?.category || this.defaultCategory);
    const created = await this.api.createTransfer(src, folderId);
    await this.state.write({ transferId: created.id, infoHash, name: created.name, createdAt: new Date().toISOString() });
    logger.info(`Created Premiumize transfer ${created.id} (${created.name ?? infoHash})`);
    return { id: created.id, alreadyInClient: false, infoHash };
  }

  /** Transfer RMAB created earlier for this hash that Premiumize still lists */
  private async liveTransferFor(infoHash: string): Promise<PremiumizeTransfer | null> {
    const states = (await this.state.list()).filter((s) => s.infoHash === infoHash.toLowerCase());
    if (states.length === 0) return null;
    const transfers = await this.api.listTransfers();
    for (const s of states) {
      const t = transfers.find((x) => x.id === s.transferId);
      if (t && t.status !== 'error') return t;
    }
    return null;
  }

  /** Root-level cloud folder named after the category (created on first use) */
  private async categoryFolder(category: string): Promise<string> {
    const name = safeSegment(category, 'readmeabook');
    const cached = this.folderIds.get(name);
    if (cached) return cached;
    const root = await this.api.listFolder();
    const found = root.content.find((c) => c.type === 'folder' && c.name === name);
    const id = found?.id ?? (await this.api.createFolder(name));
    this.folderIds.set(name, id);
    return id;
  }

  /** Monitor poll: also starts the local copy once the cloud transfer finished */
  async getDownload(id: string): Promise<DownloadInfo | null> {
    const probe = await this.lookup(id, true);
    return probe.found ? probe.info : null;
  }

  /** Strict check (cancel / cleanup): one transfer/list call, never starts a copy; errors throw */
  async probeDownload(id: string): Promise<DownloadProbe> {
    return this.lookup(id, false);
  }

  private async lookup(id: string, startCopies: boolean): Promise<DownloadProbe> {
    const [transfers, state] = await Promise.all([this.api.listTransfers(), this.state.read(id)]);
    const transfer = transfers.find((t) => t.id === id);
    if (transfer) return { found: true, info: await this.toInfo(transfer, state, startCopies) };
    // Cloud transfer gone (cleaned up) but the local copy finished: still complete here
    if (state?.done && state.localDir) return { found: true, info: this.completedInfo(id, state) };
    return { found: false };
  }

  private async toInfo(t: PremiumizeTransfer, state: TransferState | null, startCopies: boolean): Promise<DownloadInfo> {
    const base = {
      id: t.id,
      name: t.name,
      category: this.defaultCategory,
      eta: 0,
      // No addedAt on purpose: created_at comes from Premiumize's clock, and the shared
      // ownership rules compare it with RMAB's (a skewed host clock made RMAB disown its own
      // transfers). Every add makes a new transfer id, so "re-added" can't happen anyway.
    };
    const cloudProgress = Math.min(1, Math.max(0, t.progress ?? 0));

    if (t.status === 'error') {
      return { ...base, size: 0, bytesDownloaded: 0, progress: 0, status: 'failed', downloadSpeed: 0, errorMessage: t.message || 'Premiumize transfer failed' };
    }
    if (t.status === 'queued') {
      return { ...base, size: 0, bytesDownloaded: 0, progress: 0, status: 'queued', downloadSpeed: 0 };
    }
    if (t.status !== 'finished' && t.status !== 'seeding') {
      return { ...base, size: 0, bytesDownloaded: 0, progress: cloudProgress * CLOUD_WEIGHT, status: 'downloading', downloadSpeed: 0 };
    }

    if (state?.done && state.localDir) return this.completedInfo(t.id, state, t.name);
    const copy = copyStatus(t.id);
    if (copy && !copy.running && copy.failures >= MAX_COPY_FAILURES) {
      return { ...base, size: copy.totalBytes, bytesDownloaded: copy.doneBytes, progress: CLOUD_WEIGHT, status: 'failed', downloadSpeed: 0, errorMessage: `Copy from Premiumize failed: ${copy.lastError}` };
    }
    if (!copy?.running && startCopies) await this.beginCopy(t, state);
    const now = copyStatus(t.id);
    const fraction = now && now.totalBytes > 0 ? now.doneBytes / now.totalBytes : 0;
    return {
      ...base,
      size: now?.totalBytes ?? 0,
      bytesDownloaded: now?.doneBytes ?? 0,
      progress: CLOUD_WEIGHT + (1 - CLOUD_WEIGHT) * Math.min(1, fraction),
      status: 'downloading',
      downloadSpeed: now?.speed ?? 0,
      eta: now && now.speed > 0 ? Math.round((now.totalBytes - now.doneBytes) / now.speed) : 0,
    };
  }

  private completedInfo(id: string, state: TransferState, name?: string): DownloadInfo {
    return {
      id,
      name: name ?? state.name ?? id,
      size: state.bytes ?? 0,
      bytesDownloaded: state.bytes ?? 0,
      progress: 1,
      status: 'completed',
      downloadSpeed: 0,
      eta: 0,
      category: this.defaultCategory,
      downloadPath: state.localDir,
      completedAt: state.completedAt ? new Date(state.completedAt) : undefined,
    };
  }

  /** Pick the local folder (once, stored) and start the background copy */
  private async beginCopy(t: PremiumizeTransfer, state: TransferState | null): Promise<void> {
    let localDir = state?.localDir;
    if (!localDir) {
      const name = safeSegment(t.name || state?.name || t.id, t.id);
      const inside = joinInside(this.downloadDir, name);
      if (!inside) throw new Error(`Unsafe transfer name: ${t.name}`);
      localDir = (await exists(inside)) ? joinInside(this.downloadDir, `${name} [${t.id.slice(0, 8)}]`)! : inside;
      await this.state.update(t.id, { localDir, name: t.name });
    }
    const dir = localDir;
    startCopy(
      t.id,
      async (signal, onProgress) => copyFilesToLocal(await listTransferFiles(this.api, t), dir, onProgress, signal),
      async (bytes) => {
        await this.state.update(t.id, { done: true, bytes, completedAt: new Date().toISOString() });
        logger.info(`Copied ${t.name} from Premiumize to ${dir} (${bytes} bytes)`);
      },
      (message, failures) => logger.warn(`Copy of ${t.name} from Premiumize failed (${failures}/${MAX_COPY_FAILURES}): ${message}`)
    );
  }

  async pauseDownload(id: string): Promise<void> {
    logger.info(`Pause is not supported by Premiumize; transfer ${id} keeps running`);
  }

  /** No-op: Premiumize transfers can't be paused, so there is nothing to resume */
  async resumeDownload(): Promise<void> {}

  /** Removes the cloud transfer (and its cloud files); with deleteFiles also the local copy */
  async deleteDownload(id: string, deleteFiles: boolean = false): Promise<void> {
    await cancelCopy(id);
    const state = await this.state.read(id);
    await this.deleteTransferQuietly(id);
    if (deleteFiles && state?.localDir) {
      const inside = joinInside(this.downloadDir, path.relative(this.downloadDir, state.localDir));
      if (inside && inside !== path.resolve(this.downloadDir)) await fs.rm(inside, { recursive: true, force: true });
    }
    await this.state.remove(id);
    logger.info(`Deleted Premiumize transfer ${id}${deleteFiles ? ' and its local copy' : ''}`);
  }

  /** After a verified import: drop the cloud copy (when enabled) and the local state */
  async postProcess(id: string): Promise<void> {
    await cancelCopy(id);
    if (this.settings.cleanupCloud) {
      await this.deleteTransferQuietly(id);
      logger.info(`Removed Premiumize transfer ${id} from the cloud after import`);
    }
    await this.state.remove(id);
  }

  private async deleteTransferQuietly(id: string): Promise<void> {
    try {
      await this.api.deleteTransfer(id);
    } catch (error) {
      if (error instanceof PremiumizeApiError && error.apiCode === 'not_found') return;
      throw error;
    }
  }

  async getCategories(): Promise<string[]> {
    return [];
  }

  /** No-op: the cloud folder is chosen when the transfer is created */
  async setCategory(): Promise<void> {}
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}
