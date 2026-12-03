/**
 * Backup and restore (fork)
 * Documentation: documentation/features/self-update.md
 *
 * POST                    admin: start a backup (database, .secrets, Prowlarr settings + indexers).
 * GET  ?download=1        admin: the finished backup file (readmeabook-backup-<date>.tar.gz).
 * PUT  (body = archive)   admin: restore that backup. Replaces ALL current data; the helper keeps
 *                         a copy of what it replaces in /app/.update/before-restore.tar.gz.
 */

import { promises as fs, createReadStream, createWriteStream } from 'fs';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, requireAdmin, AuthenticatedRequest } from '@/lib/middleware/auth';
import { RMABLogger } from '@/lib/utils/logger';
import {
  BACKUP_FILE, MAINTENANCE_DIR, MAX_RESTORE_BYTES, MaintenanceError, RESTORE_FILE, getHelperStatus, helperAlive, requestAction,
} from '@/lib/services/maintenance/maintenance.service';

const logger = RMABLogger.create('API.Admin.SystemBackup');
const GZIP_MAGIC = [0x1f, 0x8b];

function fail(error: unknown) {
  if (error instanceof MaintenanceError) return NextResponse.json({ error: error.message }, { status: error.status });
  throw error;
}

export async function POST(request: NextRequest) {
  return requireAuth(request, async (req: AuthenticatedRequest) => {
    return requireAdmin(req, async () => {
      try {
        await fs.rm(BACKUP_FILE, { force: true });
        await requestAction('backup');
      } catch (error) {
        return fail(error);
      }
      logger.info(`Backup requested by ${req.user?.username ?? 'admin'}`);
      return NextResponse.json({ success: true }, { status: 202 });
    });
  });
}

export async function GET(request: NextRequest) {
  return requireAuth(request, async (req: AuthenticatedRequest) => {
    return requireAdmin(req, async () => {
      let size: number;
      try {
        const st = await fs.lstat(BACKUP_FILE);
        if (!st.isFile()) throw new Error('not a file');
        size = st.size;
      } catch {
        return NextResponse.json({ error: 'No backup is ready. Start one first.' }, { status: 404 });
      }
      const date = new Date().toISOString().slice(0, 10);
      const stream = Readable.toWeb(createReadStream(BACKUP_FILE)) as ReadableStream<Uint8Array>;
      return new NextResponse(stream, {
        headers: {
          'Content-Type': 'application/gzip',
          'Content-Length': String(size),
          'Content-Disposition': `attachment; filename="readmeabook-backup-${date}.tar.gz"`,
          'Cache-Control': 'no-store',
        },
      });
    });
  });
}

export async function PUT(request: NextRequest) {
  return requireAuth(request, async (req: AuthenticatedRequest) => {
    return requireAdmin(req, async () => {
      const status = await getHelperStatus();
      if (!helperAlive(status)) return NextResponse.json({ error: 'The update helper is not running in this container' }, { status: 409 });
      if (status.state === 'running') return NextResponse.json({ error: `Another task is running (${status.action})` }, { status: 409 });
      const declared = Number(request.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > MAX_RESTORE_BYTES) return NextResponse.json({ error: 'Backup file is too large' }, { status: 413 });
      if (!request.body) return NextResponse.json({ error: 'Send the backup file as the request body' }, { status: 400 });

      await fs.mkdir(MAINTENANCE_DIR, { recursive: true });
      const tmp = `${RESTORE_FILE}.${process.pid}.upload`;
      let bytes = 0;
      let head: number[] = [];
      try {
        await pipeline(
          Readable.fromWeb(request.body as import('stream/web').ReadableStream<Uint8Array>),
          async function* limit(source: AsyncIterable<Buffer>) {
            for await (const chunk of source) {
              if (head.length < 2) head = [...head, ...chunk.subarray(0, 2 - head.length)];
              bytes += chunk.length;
              if (bytes > MAX_RESTORE_BYTES) throw new MaintenanceError('Backup file is too large', 413);
              yield chunk;
            }
          },
          createWriteStream(tmp, { mode: 0o600 }),
        );
        if (bytes === 0 || head[0] !== GZIP_MAGIC[0] || head[1] !== GZIP_MAGIC[1]) throw new MaintenanceError('This is not a ReadMeABook backup (.tar.gz)');
        await fs.rename(tmp, RESTORE_FILE);
        await requestAction('restore');
      } catch (error) {
        await fs.rm(tmp, { force: true });
        if (!(error instanceof MaintenanceError)) await fs.rm(RESTORE_FILE, { force: true });
        return fail(error);
      }
      logger.info(`Restore of a ${(bytes / 1e6).toFixed(1)} MB backup requested by ${req.user?.username ?? 'admin'}`);
      return NextResponse.json({ success: true }, { status: 202 });
    });
  });
}
