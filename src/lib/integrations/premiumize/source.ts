/**
 * Component: Premiumize Source Resolution
 * Documentation: documentation/integrations/premiumize.md
 *
 * Turns whatever an indexer hands RMAB (a magnet, a Prowlarr proxy link that redirects to
 * a magnet, or a .torrent file) into an info hash plus what Premiumize's transfer/create
 * accepts. Uses the shared source fetcher, so the Prowlarr key only goes to Prowlarr hops.
 */

import * as parseTorrentModule from 'parse-torrent';
import { fetchDownloadSource, type SourceAuth } from '../download-source';
import { INVALID_TORRENT_FILE, isWellFormedTorrentFile } from '../torrent-file-check';
import { magnetHashes, torrentFileHashes } from '../torrent-ids';
import { isMagnetUri } from '@/lib/utils/prowlarr-url';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const parseTorrent = (parseTorrentModule as any).default || parseTorrentModule;

export type ResolvedSource =
  | { kind: 'magnet'; infoHash: string; magnetUrl: string }
  | { kind: 'file'; infoHash: string; data: Buffer };

/** v1 info hash (lowercase hex) of a .torrent file's bytes; throws on a malformed file */
export async function torrentFileInfoHash(data: Buffer): Promise<string> {
  if (!isWellFormedTorrentFile(data)) throw new Error(INVALID_TORRENT_FILE);
  let parsed: unknown;
  try {
    parsed = await parseTorrent(data);
  } catch {
    throw new Error('Invalid .torrent file - failed to parse');
  }
  const hashes = torrentFileHashes(parsed as Parameters<typeof torrentFileHashes>[0]);
  if (!hashes?.v1) throw new Error('Failed to extract info_hash from .torrent file');
  return hashes.v1;
}

/** v1 info hash of a magnet link; throws when it has none */
export function magnetInfoHash(magnetUrl: string): string {
  const hash = magnetHashes(magnetUrl)?.v1;
  if (!hash) throw new Error('Invalid magnet link - could not extract info_hash');
  return hash;
}

export async function resolveTorrentSource(
  url: string,
  options: { sourceAuth?: SourceAuth; timeoutMs: number }
): Promise<ResolvedSource> {
  const trimmed = url.trim();
  if (isMagnetUri(trimmed)) return { kind: 'magnet', infoHash: magnetInfoHash(trimmed), magnetUrl: trimmed };

  const source = await fetchDownloadSource(trimmed, { sourceAuth: options.sourceAuth, allowMagnet: true, timeoutMs: options.timeoutMs });
  if (source.kind === 'magnet') {
    return { kind: 'magnet', infoHash: magnetInfoHash(source.magnetUrl), magnetUrl: source.magnetUrl };
  }
  return { kind: 'file', infoHash: await torrentFileInfoHash(source.data), data: source.data };
}
