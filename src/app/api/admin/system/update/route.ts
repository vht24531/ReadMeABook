/**
 * In-place update (fork)
 * Documentation: documentation/features/self-update.md
 *
 * GET  admin: installed build, the fork's newest update build on GitHub, whether it is newer,
 *      and the helper's status (progress, log, last error, whether a rollback is possible).
 *      `?check=0` skips the GitHub lookup (for polling during an update).
 * POST admin: { action: 'update' | 'rollback' }. Always installs the newest release; nothing else
 *      is taken from the request.
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, requireAdmin, AuthenticatedRequest } from '@/lib/middleware/auth';
import { readJsonBody } from '@/lib/utils/request-body';
import { RMABLogger } from '@/lib/utils/logger';
import {
  MaintenanceError, UPDATE_REPO, getHelperStatus, getInstalledBuild, getLatestRelease, helperAlive, isNewer, requestAction, runningInDocker,
} from '@/lib/services/maintenance/maintenance.service';

const logger = RMABLogger.create('API.Admin.SystemUpdate');

export async function GET(request: NextRequest) {
  return requireAuth(request, async (req: AuthenticatedRequest) => {
    return requireAdmin(req, async () => {
      const check = request.nextUrl.searchParams.get('check') !== '0';
      const [installed, status, docker] = await Promise.all([getInstalledBuild(), getHelperStatus(), runningInDocker()]);
      let latest = null;
      let latestError: string | null = null;
      if (check) {
        try {
          latest = await getLatestRelease();
        } catch (error) {
          latestError = error instanceof Error ? error.message : String(error);
        }
      }
      return NextResponse.json({
        repo: UPDATE_REPO,
        installed,
        latest,
        latestError,
        updateAvailable: isNewer(installed, latest),
        helper: { available: helperAlive(status) },
        docker,
        status,
      });
    });
  });
}

export async function POST(request: NextRequest) {
  return requireAuth(request, async (req: AuthenticatedRequest) => {
    return requireAdmin(req, async () => {
      const body = await readJsonBody(request);
      if (!body.ok) return body.response;
      const action = (body.data as { action?: unknown } | null)?.action;
      if (action !== 'update' && action !== 'rollback') return NextResponse.json({ error: 'action must be update or rollback' }, { status: 400 });
      try {
        await requestAction(action);
      } catch (error) {
        if (error instanceof MaintenanceError) return NextResponse.json({ error: error.message }, { status: error.status });
        throw error;
      }
      logger.info(`${action === 'update' ? 'Update' : 'Rollback'} requested by ${req.user?.username ?? 'admin'}`);
      return NextResponse.json({ success: true }, { status: 202 });
    });
  });
}
