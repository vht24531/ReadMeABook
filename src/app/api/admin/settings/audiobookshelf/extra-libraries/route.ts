/**
 * Extra Audiobookshelf libraries (multi-library, fork)
 * Documentation: documentation/features/multi-library.md
 *
 * GET  admin: the primary library's display name and the extra libraries ({ id, name, mediaDir }).
 * PUT  admin: replace them. Each extra library must be an Audiobookshelf book library other than
 *      the primary, and its folder an existing, writable directory that is not inside (or around)
 *      another library folder or a download folder.
 */

import fs from 'fs/promises';
import path from 'path';
import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, requireAdmin, AuthenticatedRequest } from '@/lib/middleware/auth';
import { getConfigService } from '@/lib/services/config.service';
import {
  EXTRA_LIBRARIES_KEY,
  MAX_EXTRA_LIBRARIES,
  PRIMARY_LIBRARY_NAME_KEY,
  parseExtraLibraries,
  type ExtraLibrary,
} from '@/lib/services/library/target-libraries';
import { getMediaDir } from '@/lib/utils/media-dir';
import { readJsonBody } from '@/lib/utils/request-body';
import { RMABLogger } from '@/lib/utils/logger';

const logger = RMABLogger.create('API.Admin.ExtraLibraries');

const inside = (child: string, parent: string) => child === parent || child.startsWith(parent.endsWith('/') ? parent : `${parent}/`);

export async function GET(request: NextRequest) {
  return requireAuth(request, async (req: AuthenticatedRequest) => {
    return requireAdmin(req, async () => {
      const config = getConfigService();
      const [primaryName, raw] = await Promise.all([config.get(PRIMARY_LIBRARY_NAME_KEY), config.get(EXTRA_LIBRARIES_KEY)]);
      const { getDeliveryMode } = await import('@/lib/services/audiobookshelf/delivery-settings');
      return NextResponse.json({ primaryName: primaryName || '', libraries: parseExtraLibraries(raw), deliveryMode: await getDeliveryMode() });
    });
  });
}

/**
 * Why this folder can't be a library folder, or null when it can. Upload delivery (fork): the
 * folder is RMAB's own working folder and is created when missing.
 */
async function folderProblem(dir: string, taken: Array<{ dir: string; what: string }>, create = false): Promise<string | null> {
  if (!path.isAbsolute(dir)) return 'must be an absolute path';
  const resolved = path.resolve(dir);
  if (path.dirname(resolved) === resolved) return 'cannot be a filesystem root';
  for (const other of taken) {
    const o = path.resolve(other.dir);
    if (inside(resolved, o) || inside(o, resolved)) return `overlaps ${other.what} (${other.dir})`;
  }
  try {
    if (create) await fs.mkdir(resolved, { recursive: true });
    const stat = await fs.stat(resolved);
    if (!stat.isDirectory()) return 'is not a folder';
    await fs.access(resolved, fs.constants.W_OK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? 'does not exist (mount it into the container first)' : `is not writable (${code ?? 'error'})`;
  }
  return null;
}

export async function PUT(request: NextRequest) {
  return requireAuth(request, async (req: AuthenticatedRequest) => {
    return requireAdmin(req, async () => {
      try {
        const bodyResult = await readJsonBody(request);
        if (!bodyResult.ok) return bodyResult.response;
        const { primaryName, libraries } = (bodyResult.data ?? {}) as { primaryName?: unknown; libraries?: unknown };
        if (!Array.isArray(libraries)) return bad('libraries must be a list');
        if (libraries.length > MAX_EXTRA_LIBRARIES) return bad(`At most ${MAX_EXTRA_LIBRARIES} extra libraries`);
        if (primaryName !== undefined && typeof primaryName !== 'string') return bad('primaryName must be a string');

        const config = getConfigService();
        const [primaryId, mediaDir, downloadDir] = await Promise.all([
          config.get('audiobookshelf.library_id'),
          getMediaDir(),
          config.get('download_dir'),
        ]);
        if ((await config.getBackendMode()) !== 'audiobookshelf') return bad('Extra libraries need Audiobookshelf mode');
        if (!primaryId && libraries.length > 0) return bad('Choose the main Audiobookshelf library first');

        const taken = [
          { dir: mediaDir, what: 'the main library folder' },
          { dir: downloadDir || '/downloads', what: 'the download folder' },
        ];
        const { getDeliveryMode, uploadStagingDir } = await import('@/lib/services/audiobookshelf/delivery-settings');
        const upload = (await getDeliveryMode()) === 'upload';
        const seen = new Set<string>([primaryId || '']);
        const clean: ExtraLibrary[] = [];
        for (const [i, entry] of libraries.entries()) {
          const { id, name, mediaDir: dir } = (entry ?? {}) as Record<string, unknown>;
          const label = `Library ${i + 1}`;
          if (typeof id !== 'string' || !id.trim()) return bad(`${label}: choose an Audiobookshelf library`);
          if (seen.has(id.trim())) return bad(`${label}: that library is already used`);
          // Upload delivery: no shared folder; books for this library are staged in RMAB's own folder
          const folderIn = typeof dir === 'string' && dir.trim() ? dir.trim() : upload ? path.join(uploadStagingDir(), id.trim()) : '';
          if (!folderIn) return bad(`${label}: enter the folder RMAB writes its books to`);
          const problem = await folderProblem(folderIn, taken, upload);
          if (problem) return bad(`${label}: the folder ${problem}`);
          seen.add(id.trim());
          taken.push({ dir: folderIn, what: `library ${i + 1}'s folder` });
          clean.push({
            id: id.trim(),
            name: typeof name === 'string' && name.trim() ? name.trim().slice(0, 80) : id.trim(),
            mediaDir: path.resolve(folderIn),
          });
        }

        await config.setMany([
          { key: EXTRA_LIBRARIES_KEY, value: JSON.stringify(clean) },
          ...(typeof primaryName === 'string' ? [{ key: PRIMARY_LIBRARY_NAME_KEY, value: primaryName.trim().slice(0, 80) }] : []),
        ]);
        logger.info(`Saved ${clean.length} extra Audiobookshelf libraries`);
        return NextResponse.json({ success: true, libraries: clean });
      } catch (error) {
        logger.error('Failed to save extra libraries', { error: error instanceof Error ? error.message : String(error) });
        return NextResponse.json({ error: 'Failed to save the libraries' }, { status: 500 });
      }
    });
  });
}

function bad(error: string) {
  return NextResponse.json({ error }, { status: 400 });
}
