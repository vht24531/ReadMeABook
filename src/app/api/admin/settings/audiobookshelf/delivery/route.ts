/**
 * Audiobookshelf delivery settings (fork, upload delivery)
 * Documentation: documentation/features/abs-upload-delivery.md
 *
 * GET  admin: { mode, keepLocal, check } — check: the main library's Audiobookshelf folder and
 *      whether the API key may upload and delete (shown next to the setting).
 * PUT  admin: { mode: 'folder' | 'upload', keepLocal?: boolean }. Upload needs an API key with the
 *      Upload permission; the save is refused otherwise.
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, requireAdmin, AuthenticatedRequest } from '@/lib/middleware/auth';
import { getConfigService } from '@/lib/services/config.service';
import { DELIVERY_KEEP_LOCAL_KEY, DELIVERY_MODE_KEY, getDeliveryMode, getKeepLocalCopy } from '@/lib/services/audiobookshelf/delivery-settings';
import { getAbsKeyPermissions, getAbsLibrary } from '@/lib/services/audiobookshelf/upload';
import { readJsonBody } from '@/lib/utils/request-body';
import { prisma } from '@/lib/db';
import { queueUploadDelivery } from '@/lib/services/audiobookshelf/delivery-queue';
import { RMABLogger } from '@/lib/utils/logger';

const logger = RMABLogger.create('API.Admin.AbsDelivery');

interface Check {
  ok: boolean;
  folder?: string;
  canUpload?: boolean;
  canDelete?: boolean;
  error?: string;
}

async function check(): Promise<Check> {
  try {
    const libraryId = await getConfigService().get('audiobookshelf.library_id');
    if (!libraryId) return { ok: false, error: 'Choose the Audiobookshelf library first' };
    const [lib, perms] = await Promise.all([getAbsLibrary(libraryId), getAbsKeyPermissions()]);
    const folder = lib.folders[0]?.fullPath;
    if (!folder) return { ok: false, error: `The library "${lib.name}" has no folder in Audiobookshelf` };
    return { ok: perms.upload, folder, canUpload: perms.upload, canDelete: perms.delete, ...(perms.upload ? {} : { error: "The API key's user has no Upload permission in Audiobookshelf" }) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Downloaded audiobooks with a local copy, never uploaded and not linked to an Audiobookshelf item */
async function queuePendingUploads(): Promise<number> {
  const pending = await prisma.request.findMany({
    where: {
      deletedAt: null,
      type: 'audiobook',
      status: 'downloaded',
      audiobook: { filePath: { not: null }, absItemId: null },
    },
    select: { id: true, deliveryJob: true, audiobook: { select: { absUpload: true } } },
    take: 200,
  }).catch(() => []);
  let queued = 0;
  for (const r of pending) {
    if (r.deliveryJob || r.audiobook.absUpload) continue;
    if (await queueUploadDelivery(r.id, logger)) queued++;
  }
  if (queued) logger.info(`Queued ${queued} downloaded book(s) for upload`);
  return queued;
}

export async function GET(request: NextRequest) {
  return requireAuth(request, async (req: AuthenticatedRequest) => {
    return requireAdmin(req, async () => {
      const [mode, keepLocal, result] = await Promise.all([getDeliveryMode(), getKeepLocalCopy(), check()]);
      return NextResponse.json({ mode, keepLocal, check: result });
    });
  });
}

export async function PUT(request: NextRequest) {
  return requireAuth(request, async (req: AuthenticatedRequest) => {
    return requireAdmin(req, async () => {
      const body = await readJsonBody(request);
      if (!body.ok) return body.response;
      const { mode, keepLocal } = (body.data ?? {}) as { mode?: unknown; keepLocal?: unknown };
      if (mode !== 'folder' && mode !== 'upload') return NextResponse.json({ error: 'mode must be folder or upload' }, { status: 400 });
      if (keepLocal !== undefined && typeof keepLocal !== 'boolean') return NextResponse.json({ error: 'keepLocal must be true or false' }, { status: 400 });
      const config = getConfigService();
      if ((await config.getBackendMode()) !== 'audiobookshelf') return NextResponse.json({ error: 'Upload delivery needs Audiobookshelf mode' }, { status: 400 });
      let result: Check | undefined;
      if (mode === 'upload') {
        result = await check();
        if (!result.ok) return NextResponse.json({ error: `Upload can't be used: ${result.error}`, check: result }, { status: 400 });
      }
      await config.setMany([
        { key: DELIVERY_MODE_KEY, value: mode },
        ...(keepLocal !== undefined ? [{ key: DELIVERY_KEEP_LOCAL_KEY, value: String(keepLocal) }] : []),
      ]);
      logger.info(`Audiobookshelf delivery: ${mode}${keepLocal !== undefined ? `, keep local copy ${keepLocal}` : ''}`);
      // Books imported while uploads were off and not in Audiobookshelf yet go up now
      const queued = mode === 'upload' ? await queuePendingUploads() : 0;
      return NextResponse.json({ success: true, mode, keepLocal: keepLocal ?? (await getKeepLocalCopy()), queued, ...(result ? { check: result } : {}) });
    });
  });
}
