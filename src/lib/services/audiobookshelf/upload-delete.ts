/**
 * Component: Remove an uploaded book (fork, upload delivery)
 * Documentation: documentation/features/abs-upload-delivery.md
 *
 * A book RMAB uploaded lives only in Audiobookshelf; RMAB has no folder to remove. Deleting its
 * request removes exactly the files RMAB uploaded, through Audiobookshelf, and only when they are
 * still what RMAB uploaded:
 *   - the item still exists at the recorded path (not moved by someone)
 *   - each recorded file is still there with the same size
 * Every recorded file still there: the whole item goes (DELETE /api/items/:id?hard=1, the folder
 * with it). Some files added later by someone else: only RMAB's files go
 * (DELETE /api/items/:id/file/:ino) and the item stays with the rest. A changed file keeps
 * everything (nothing removed, the reason is reported).
 */

import { RMABLogger } from '@/lib/utils/logger';
import { getConfigService } from '@/lib/services/config.service';
import { getItemFiles } from './upload-verify';
import type { AbsUploadRecord } from '@/lib/processors/deliver-to-abs-finish';

const logger = RMABLogger.create('UploadDelete');

export type UploadedDeleteOutcome =
  | { kind: 'removed'; message: string }
  | { kind: 'gone' }
  | { kind: 'kept'; reason: string };

const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');

async function absDelete(endpoint: string): Promise<number> {
  const config = getConfigService();
  const [serverUrl, token] = await Promise.all([config.get('audiobookshelf.server_url'), config.get('audiobookshelf.api_token')]);
  if (!serverUrl || !token) throw new Error('Audiobookshelf not configured');
  const res = await fetch(`${serverUrl.replace(/\/$/, '')}/api${endpoint}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30_000),
  });
  return res.status;
}

export async function removeUploadedBook(record: AbsUploadRecord, title: string): Promise<UploadedDeleteOutcome> {
  let item;
  try {
    item = await getItemFiles(record.itemId);
  } catch (error) {
    return { kind: 'kept', reason: `Audiobookshelf could not be reached (${error instanceof Error ? error.message : String(error)}); nothing was removed` };
  }
  if (!item) {
    logger.info(`Uploaded item ${record.itemId} for "${title}" is already gone from Audiobookshelf`);
    return { kind: 'gone' };
  }
  if (norm(item.path) !== norm(record.path)) {
    return { kind: 'kept', reason: `the Audiobookshelf item moved (now ${item.path}, uploaded to ${record.path}); nothing was removed` };
  }
  const byName = new Map(item.files.map((f) => [f.name, f]));
  const changed: string[] = [];
  const ours: Array<{ name: string; ino?: string }> = [];
  for (const f of record.files) {
    const have = byName.get(f.name);
    if (!have) continue; // already removed in Audiobookshelf
    if (have.size !== f.size) changed.push(f.name);
    else ours.push(have);
  }
  if (changed.length > 0) {
    return { kind: 'kept', reason: `${changed.slice(0, 3).join(', ')} changed in Audiobookshelf since RMAB uploaded it; nothing was removed` };
  }
  const others = item.files.filter((f) => !record.files.some((r) => r.name === f.name));
  try {
    if (others.length === 0) {
      const status = await absDelete(`/items/${encodeURIComponent(record.itemId)}?hard=1`);
      if (status === 403) return { kind: 'kept', reason: "Audiobookshelf refused the delete (403): the API key's user needs the Delete permission" };
      if (status !== 200 && status !== 404) return { kind: 'kept', reason: `Audiobookshelf answered ${status} to the delete; nothing was removed` };
      logger.info(`Removed uploaded book "${title}" from Audiobookshelf (item ${record.itemId}, ${record.path})`);
      return { kind: 'removed', message: `removed from Audiobookshelf (${record.path})` };
    }
    let removed = 0;
    for (const f of ours) {
      if (!f.ino) continue;
      const status = await absDelete(`/items/${encodeURIComponent(record.itemId)}/file/${encodeURIComponent(f.ino)}`);
      if (status === 403) return { kind: 'kept', reason: "Audiobookshelf refused the delete (403): the API key's user needs the Delete permission" };
      if (status === 200) removed++;
    }
    logger.info(`Removed ${removed} uploaded file(s) of "${title}" from Audiobookshelf; ${others.length} other file(s) stay in ${record.path}`);
    return { kind: 'removed', message: `removed ${removed} file(s) from Audiobookshelf; ${others.length} file(s) added there later stay` };
  } catch (error) {
    return { kind: 'kept', reason: `Audiobookshelf delete failed (${error instanceof Error ? error.message : String(error)})` };
  }
}
