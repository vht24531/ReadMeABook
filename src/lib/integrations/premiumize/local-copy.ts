/**
 * Component: Premiumize Cloud-to-Local Copy
 * Documentation: documentation/integrations/premiumize.md
 *
 * Copies a finished transfer's files from the Premiumize cloud into the local download
 * folder. Each file is streamed to `<name>.partial`, resumed with an HTTP Range request
 * when a partial exists, size-checked, then renamed into place. A file already complete
 * on disk (same size) is skipped, so a restarted copy only fetches what is missing.
 */

import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import { pipeline } from 'stream/promises';
import { Transform } from 'stream';
import axios from 'axios';
import { RMAB_USER_AGENT } from '@/lib/utils/user-agent';
import type { PremiumizeApi, PremiumizeTransfer } from './api';
import { joinInside, safeRelativePath } from './paths';

export interface CloudFile {
  /** Path relative to the transfer's local folder (already sanitized) */
  relativePath: string;
  size: number;
  link: string;
}

export interface CopyProgress {
  totalBytes: number;
  doneBytes: number;
}

/** Idle timeout for one file stream (no bytes for this long aborts it) */
const STREAM_IDLE_MS = 120_000;
const MAX_FOLDER_DEPTH = 10;

/**
 * Every file of a finished transfer with its download link: a single-file transfer
 * (`file_id`) or a folder (`folder_id`, walked recursively).
 */
export async function listTransferFiles(api: PremiumizeApi, transfer: PremiumizeTransfer): Promise<CloudFile[]> {
  if (transfer.file_id) {
    const item = await api.itemDetails(transfer.file_id);
    return [{ relativePath: safeRelativePath(item.name, 'file'), size: Number(item.size) || 0, link: item.link }];
  }
  if (!transfer.folder_id) {
    throw new Error(`Premiumize transfer ${transfer.id} has no files in the cloud (finished outside your own cloud?)`);
  }
  const files: CloudFile[] = [];
  const walk = async (folderId: string, prefix: string, depth: number): Promise<void> => {
    if (depth > MAX_FOLDER_DEPTH) throw new Error(`Premiumize folder nesting deeper than ${MAX_FOLDER_DEPTH}`);
    const folder = await api.listFolder(folderId);
    for (const entry of folder.content ?? []) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.type === 'folder') await walk(entry.id, rel, depth + 1);
      else if (entry.link) files.push({ relativePath: safeRelativePath(rel, 'file'), size: Number(entry.size) || 0, link: entry.link });
    }
  };
  await walk(transfer.folder_id, '', 0);
  return files;
}

async function sizeOf(file: string): Promise<number | null> {
  try {
    return (await fsp.stat(file)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Bytes of `files` already on disk under `localDir` (complete files and partials) */
export async function bytesOnDisk(localDir: string, files: CloudFile[]): Promise<number> {
  let total = 0;
  for (const f of files) {
    const target = joinInside(localDir, f.relativePath);
    if (!target) continue;
    const done = await sizeOf(target);
    if (done !== null && done === f.size) {
      total += done;
      continue;
    }
    total += Math.min((await sizeOf(`${target}.partial`)) ?? 0, f.size);
  }
  return total;
}

/**
 * Copy every file into `localDir`. `onProgress` gets running totals. Throws on a size
 * mismatch, an unsafe path, or a failed stream (the partial stays for the next resume).
 */
export async function copyFilesToLocal(
  files: CloudFile[],
  localDir: string,
  onProgress: (progress: CopyProgress) => void,
  signal?: AbortSignal
): Promise<number> {
  const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
  let doneBytes = await bytesOnDisk(localDir, files);
  onProgress({ totalBytes, doneBytes });

  for (const file of files) {
    signal?.throwIfAborted();
    const target = joinInside(localDir, file.relativePath);
    if (!target) throw new Error(`Unsafe cloud file path: ${file.relativePath}`);
    if ((await sizeOf(target)) === file.size) continue;

    await fsp.mkdir(path.dirname(target), { recursive: true });
    const partial = `${target}.partial`;
    let offset = (await sizeOf(partial)) ?? 0;
    if (offset > file.size) {
      await fsp.rm(partial, { force: true });
      doneBytes -= Math.min(offset, file.size);
      offset = 0;
    }

    if (offset < file.size || file.size === 0) {
      const response = await axios.get(file.link, {
        responseType: 'stream',
        headers: { 'User-Agent': RMAB_USER_AGENT, ...(offset > 0 ? { Range: `bytes=${offset}-` } : {}) },
        signal,
        maxRedirects: 5,
        validateStatus: (s) => s === 200 || s === 206,
      });
      // A server that ignores Range answers 200 with the whole file: start over
      if (offset > 0 && response.status === 200) {
        doneBytes -= offset;
        offset = 0;
      }

      let idle: NodeJS.Timeout | undefined;
      const resetIdle = (stream: NodeJS.ReadableStream & { destroy: (e?: Error) => void }) => {
        if (idle) clearTimeout(idle);
        idle = setTimeout(() => stream.destroy(new Error('Premiumize download stalled (no data for 120s)')), STREAM_IDLE_MS);
      };
      const counter = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          doneBytes += chunk.length;
          resetIdle(response.data);
          onProgress({ totalBytes, doneBytes });
          cb(null, chunk);
        },
      });
      resetIdle(response.data);
      try {
        await pipeline(response.data, counter, fs.createWriteStream(partial, { flags: offset > 0 ? 'a' : 'w' }));
      } finally {
        if (idle) clearTimeout(idle);
      }
    }

    const written = (await sizeOf(partial)) ?? 0;
    if (written !== file.size) {
      throw new Error(`Size mismatch for ${file.relativePath}: expected ${file.size} bytes, got ${written}`);
    }
    await fsp.rename(partial, target);
  }
  onProgress({ totalBytes, doneBytes: totalBytes });
  return totalBytes;
}
