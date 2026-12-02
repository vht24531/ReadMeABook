/**
 * Component: Audiobookshelf delivery mode (fork, upload delivery)
 * Documentation: documentation/features/abs-upload-delivery.md
 *
 * How finished books reach Audiobookshelf:
 *   folder (default, upstream behaviour): RMAB writes into the library folder, shared with ABS.
 *   upload: RMAB organizes into its own local folder (media_dir), uploads the book to ABS over the
 *           network (POST /api/upload), verifies the item, then removes its local copy.
 */

import { prisma } from '@/lib/db';

export type DeliveryMode = 'folder' | 'upload';

export const DELIVERY_MODE_KEY = 'audiobookshelf.delivery_mode';
/** Keep RMAB's local copy after a verified upload (off by default: the point is not to keep it) */
export const DELIVERY_KEEP_LOCAL_KEY = 'audiobookshelf.delivery_keep_local';

/** Local folders for extra libraries in upload mode (inside the container, never shared) */
export function uploadStagingDir(): string {
  return process.env.UPLOAD_STAGING_DIR || '/app/cache/staging';
}

/** Read through prisma (not config.service): guards and processors run with prisma mocked in tests */
export async function getDeliveryMode(): Promise<DeliveryMode> {
  const [mode, backend] = await Promise.all([
    prisma.configuration.findUnique({ where: { key: DELIVERY_MODE_KEY } }).catch(() => null),
    prisma.configuration.findUnique({ where: { key: 'system.backend_mode' } }).catch(() => null),
  ]);
  if (backend?.value && backend.value !== 'audiobookshelf') return 'folder';
  return mode?.value === 'upload' ? 'upload' : 'folder';
}

export async function getKeepLocalCopy(): Promise<boolean> {
  const row = await prisma.configuration.findUnique({ where: { key: DELIVERY_KEEP_LOCAL_KEY } }).catch(() => null);
  return row?.value === 'true';
}
