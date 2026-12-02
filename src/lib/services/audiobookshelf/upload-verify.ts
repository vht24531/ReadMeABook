/**
 * Component: Verify an upload in Audiobookshelf (fork, upload delivery)
 * Documentation: documentation/features/abs-upload-delivery.md
 *
 * Audiobookshelf answers an upload with 200 even when a file was not saved, and adds the item only
 * when its watcher (about 10-15 s) or a scan sees the folder. So a delivery counts only when an
 * item exists at the expected path and holds every uploaded file with the same size.
 */

import path from 'path';
import { absSanitize, type UploadFile } from './upload';
import { absRequest } from './api';

export interface AbsItemFile {
  name: string;
  size: number;
  ino?: string;
}

export interface FoundItem {
  id: string;
  path: string;
  files: AbsItemFile[];
}

export type VerifyResult =
  | { ok: true; item: FoundItem }
  | { ok: false; reason: string; item?: FoundItem };

const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');

/** The newest items of a library; the one at `absPath`, or null */
export async function findItemAtPath(libraryId: string, absPath: string, limit = 50): Promise<FoundItem | null> {
  const res = await absRequest<{ results?: Array<{ id: string; path: string; isMissing?: boolean }> }>(
    `/libraries/${encodeURIComponent(libraryId)}/items?sort=addedAt&desc=1&limit=${limit}`, { timeoutMs: 30_000 });
  const want = norm(absPath);
  const hit = (res.results ?? []).find((i) => norm(i.path) === want && !i.isMissing);
  if (!hit) return null;
  return getItemFiles(hit.id);
}

/** An item with its files (name, size, ino); null when it is gone (404) */
export async function getItemFiles(itemId: string): Promise<FoundItem | null> {
  try {
    const item = await absRequest<{ id: string; path: string; libraryFiles?: Array<{ ino?: string; metadata?: { filename?: string; size?: number } }> }>(
      `/items/${encodeURIComponent(itemId)}?expanded=1`, { timeoutMs: 30_000 });
    return {
      id: item.id,
      path: item.path,
      files: (item.libraryFiles ?? []).map((f) => ({ name: f.metadata?.filename ?? '', size: Number(f.metadata?.size ?? -1), ino: f.ino })),
    };
  } catch (error) {
    if ((error as { status?: number }).status === 404) return null;
    throw error;
  }
}

/** Every uploaded file is in the item with the same size (names as Audiobookshelf saved them) */
export function compareFiles(uploaded: UploadFile[], item: FoundItem): VerifyResult {
  const have = new Map(item.files.map((f) => [f.name, f.size]));
  const missing: string[] = [];
  const wrong: string[] = [];
  for (const f of uploaded) {
    const name = absSanitize(path.basename(f.name));
    const size = have.get(name);
    if (size === undefined) missing.push(name);
    else if (size !== f.size) wrong.push(`${name} (${size} of ${f.size} bytes)`);
  }
  if (missing.length === 0 && wrong.length === 0) return { ok: true, item };
  const parts = [];
  if (missing.length) parts.push(`missing in Audiobookshelf: ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ` and ${missing.length - 5} more` : ''}`);
  if (wrong.length) parts.push(`wrong size: ${wrong.slice(0, 5).join(', ')}`);
  return { ok: false, reason: parts.join('; '), item };
}
