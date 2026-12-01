/**
 * Component: Target Libraries (multi-library, Audiobookshelf)
 * Documentation: documentation/features/multi-library.md
 *
 * The primary library is the existing pair `audiobookshelf.library_id` + `media_dir`. Extra
 * libraries come from `audiobookshelf.extra_libraries`: a JSON list of { id, name, mediaDir },
 * each an Audiobookshelf book library plus the folder (as RMAB sees it) that library watches.
 * A request stores its target in `targetLibraryId`; NULL means the primary. Plex mode has
 * only the primary library.
 */

import path from 'path';
import { getConfigService } from '../config.service';
import { getMediaDir } from '@/lib/utils/media-dir';
import { RMABLogger } from '@/lib/utils/logger';

const logger = RMABLogger.create('TargetLibraries');

export const EXTRA_LIBRARIES_KEY = 'audiobookshelf.extra_libraries';
export const PRIMARY_LIBRARY_NAME_KEY = 'audiobookshelf.library_name';
export const MAX_EXTRA_LIBRARIES = 10;

export interface ExtraLibrary {
  id: string;
  name: string;
  mediaDir: string;
}

export interface TargetLibrary extends ExtraLibrary {
  primary: boolean;
}

/** Parse the saved list; anything malformed is dropped (never throws) */
export function parseExtraLibraries(raw: string | null | undefined): ExtraLibrary[] {
  if (!raw) return [];
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    logger.warn(`${EXTRA_LIBRARIES_KEY} is not valid JSON; ignoring it`);
    return [];
  }
  if (!Array.isArray(data)) return [];
  const out: ExtraLibrary[] = [];
  for (const entry of data) {
    if (!entry || typeof entry !== 'object') continue;
    const { id, name, mediaDir } = entry as Record<string, unknown>;
    if (typeof id !== 'string' || !id.trim() || typeof mediaDir !== 'string' || !path.isAbsolute(mediaDir)) continue;
    out.push({ id: id.trim(), name: typeof name === 'string' && name.trim() ? name.trim() : id.trim(), mediaDir: path.resolve(mediaDir) });
  }
  return out.slice(0, MAX_EXTRA_LIBRARIES);
}

/** Every library a request can target: the primary first. Plex mode: the primary only. */
export async function getTargetLibraries(): Promise<TargetLibrary[]> {
  const config = getConfigService();
  const backend = await config.getBackendMode();
  const mediaDir = await getMediaDir();
  if (backend !== 'audiobookshelf') {
    const id = (await config.get('plex_audiobook_library_id')) || '';
    return [{ id, name: 'Library', mediaDir, primary: true }];
  }
  const [primaryId, primaryName, extrasRaw] = await Promise.all([
    config.get('audiobookshelf.library_id'),
    config.get(PRIMARY_LIBRARY_NAME_KEY),
    config.get(EXTRA_LIBRARIES_KEY),
  ]);
  const primary: TargetLibrary = { id: primaryId || '', name: primaryName || 'Main library', mediaDir, primary: true };
  const extras = parseExtraLibraries(extrasRaw).filter((lib) => lib.id !== primary.id);
  return [primary, ...extras.map((lib) => ({ ...lib, primary: false }))];
}

/**
 * The library a request goes to. NULL/empty, the primary's id, or an id that is no longer
 * configured (removed after the request was made) all resolve to the primary.
 */
export async function resolveTargetLibrary(libraryId: string | null | undefined): Promise<TargetLibrary> {
  const libraries = await getTargetLibraries();
  if (!libraryId) return libraries[0];
  const found = libraries.find((lib) => lib.id === libraryId);
  if (!found) {
    logger.warn(`Target library ${libraryId} is not configured any more; using the primary library`);
    return libraries[0];
  }
  return found;
}

/** The value to store on a request: null for the primary, the id for an extra library */
export async function storedTargetLibraryId(libraryId: string | null | undefined): Promise<string | null> {
  if (!libraryId) return null;
  const target = await resolveTargetLibrary(libraryId);
  return target.primary ? null : target.id;
}

/** Is this id a library a request may target? (empty = primary, always valid) */
export async function isValidTargetLibrary(libraryId: string | null | undefined): Promise<boolean> {
  if (!libraryId) return true;
  return (await getTargetLibraries()).some((lib) => lib.id === libraryId);
}

/** The folder RMAB writes a library's books to (unknown id: the primary's media_dir) */
export async function mediaDirForLibrary(libraryId: string | null | undefined): Promise<string> {
  if (!libraryId) return getMediaDir();
  const libraries = await getTargetLibraries();
  return (libraries.find((lib) => lib.id === libraryId) ?? libraries[0]).mediaDir;
}

/** media_dir plus every extra library folder: the roots delete and import guards protect */
export async function allMediaDirs(): Promise<string[]> {
  return [...new Set((await getTargetLibraries()).map((lib) => lib.mediaDir))];
}

/** The extra library folders only (no primary media_dir); [] in Plex mode or on a read error */
export async function extraMediaDirs(): Promise<string[]> {
  const primary = path.resolve(await getMediaDir());
  return (await allMediaDirs()).map((d) => path.resolve(d)).filter((d) => d !== primary);
}
