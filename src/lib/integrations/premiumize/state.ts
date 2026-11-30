/**
 * Component: Premiumize Transfer State
 * Documentation: documentation/integrations/premiumize.md
 *
 * One small JSON file per transfer under `<downloadDir>/.rmab-premiumize/`, so the local
 * copy survives restarts: which hash it is, where its files go, and whether the copy finished.
 * Writes are atomic (temp file + rename).
 */

import fs from 'fs/promises';
import path from 'path';

export const STATE_DIR_NAME = '.rmab-premiumize';

export interface TransferState {
  transferId: string;
  infoHash?: string;
  name?: string;
  /** Absolute local folder the files are copied into (set when the copy starts) */
  localDir?: string;
  /** Bytes the finished copy holds (set with `done`) */
  bytes?: number;
  done?: boolean;
  createdAt: string;
  completedAt?: string;
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;

export class TransferStateStore {
  constructor(private readonly downloadDir: string) {}

  get dir(): string {
    return path.join(this.downloadDir, STATE_DIR_NAME);
  }

  private file(transferId: string): string {
    if (!ID.test(transferId)) throw new Error(`Invalid Premiumize transfer id: ${transferId}`);
    return path.join(this.dir, `${transferId}.json`);
  }

  async read(transferId: string): Promise<TransferState | null> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.file(transferId), 'utf8'));
      return parsed && parsed.transferId === transferId ? (parsed as TransferState) : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return null;
      throw error;
    }
  }

  async write(state: TransferState): Promise<void> {
    const target = this.file(state.transferId);
    await fs.mkdir(this.dir, { recursive: true });
    const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(temp, JSON.stringify(state, null, 2));
    await fs.rename(temp, target);
  }

  async update(transferId: string, patch: Partial<TransferState>): Promise<TransferState> {
    const current = (await this.read(transferId)) ?? { transferId, createdAt: new Date().toISOString() };
    const next = { ...current, ...patch, transferId };
    await this.write(next);
    return next;
  }

  async remove(transferId: string): Promise<void> {
    await fs.rm(this.file(transferId), { force: true });
  }

  /** Every readable state (newest first); unreadable files are skipped */
  async list(): Promise<TransferState[]> {
    let names: string[];
    try {
      names = await fs.readdir(this.dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const states = await Promise.all(
      names.filter((n) => n.endsWith('.json')).map((n) => this.read(n.slice(0, -5)).catch(() => null))
    );
    return states
      .filter((s): s is TransferState => !!s)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
}
