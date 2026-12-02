/**
 * Chapter generation settings (fork)
 * Documentation: documentation/features/chapter-generation.md
 *
 * GET  admin: settings + whether the speech-to-text binary and model are present.
 * PUT  admin: save { mode, minConfidence, writeFile, pushAbs }.
 */

import { promises as fs } from 'fs';
import path from 'path';
import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, requireAdmin, AuthenticatedRequest } from '@/lib/middleware/auth';
import { getChapterSettings, normalizeChapterSettings, saveChapterSettings } from '@/lib/chapters/settings';
import { MODEL_DIR, WHISPER_MODELS, whisperAvailable } from '@/lib/chapters/whisper';
import { readJsonBody } from '@/lib/utils/request-body';
import { RMABLogger } from '@/lib/utils/logger';

const logger = RMABLogger.create('API.Admin.Chapters');

async function speechStatus() {
  const model = WHISPER_MODELS['tiny.en'];
  const stat = await fs.stat(path.join(MODEL_DIR, model.file)).catch(() => null);
  return { binary: await whisperAvailable(), modelDownloaded: stat?.size === model.bytes, modelMb: Math.round(model.bytes / 1_048_576) };
}

export async function GET(request: NextRequest) {
  return requireAuth(request, async (req: AuthenticatedRequest) => {
    return requireAdmin(req, async () => {
      const [settings, speech] = await Promise.all([getChapterSettings(), speechStatus()]);
      return NextResponse.json({ settings, speech });
    });
  });
}

export async function PUT(request: NextRequest) {
  return requireAuth(request, async (req: AuthenticatedRequest) => {
    return requireAdmin(req, async () => {
      const body = await readJsonBody(request);
      if (!body.ok) return body.response;
      const raw = (body.data ?? {}) as Record<string, unknown>;
      if (raw.mode !== undefined && !['off', 'audible', 'full'].includes(String(raw.mode))) {
        return NextResponse.json({ error: 'mode must be off, audible or full' }, { status: 400 });
      }
      const current = await getChapterSettings();
      const settings = normalizeChapterSettings({ ...current, ...raw });
      if (settings.mode === 'full' && !(await whisperAvailable())) {
        return NextResponse.json({ error: 'Speech-to-text is not installed in this image (whisper-cli missing)' }, { status: 400 });
      }
      await saveChapterSettings(settings);
      logger.info(`Chapter settings saved: mode ${settings.mode}, min confidence ${settings.minConfidence}, file ${settings.writeFile}, ABS ${settings.pushAbs}`);
      return NextResponse.json({ success: true, settings });
    });
  });
}
