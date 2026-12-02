/**
 * Component: Chapter writers (fork)
 * Documentation: documentation/features/chapter-generation.md
 *
 * - File: a single-file book gets the chapter table written by stream copy (no re-encode) into
 *   a temp copy next to it; the copy replaces the original only after ffprobe reads back the
 *   same table and the same audio duration. All other tags and the cover are kept.
 * - Audiobookshelf: POST /api/items/:id/chapters (ABS's own chapter editor endpoint). Changes
 *   no file, so listening progress is untouched. Needs an ABS user with update permission.
 */

import { promises as fs } from 'fs';
import path from 'path';
import { absRequest } from '@/lib/services/audiobookshelf/api';
import { firstChapterDifference, probeChapters } from '@/lib/utils/chapter-guard';
import { movieTimescaleArgs } from '@/lib/utils/mp4-movie-timescale';
import { MP4_CONTAINER_FORMATS } from '@/lib/constants/audio-formats';
import { probeDuration, runTool } from './audio';
import type { Chapter } from './types';

const TEMP_SUFFIX = '.rmab-chapters.tmp';

/** FFMETADATA1 with only chapters (TIMEBASE 1/1000). Titles escaped; line breaks removed. */
export function ffmetadataChapters(chapters: Chapter[]): string {
  const esc = (t: string) => t.replace(/\\/g, '\\\\').replace(/=/g, '\\=').replace(/;/g, '\\;').replace(/#/g, '\\#').replace(/[\r\n\0]/g, ' ');
  let out = ';FFMETADATA1\n';
  for (const c of chapters) {
    out += `\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=${Math.round(c.start * 1000)}\nEND=${Math.round(c.end * 1000)}\ntitle=${esc(c.title)}\n`;
  }
  return out;
}

/** Formats a chapter table can be written into by stream copy */
export function canWriteChapters(file: string): boolean {
  const ext = path.extname(file).toLowerCase();
  return (MP4_CONTAINER_FORMATS as readonly string[]).includes(ext) || ext === '.mp3';
}

/** Write `chapters` into `file` (replaced atomically after verification). Throws on any mismatch. */
export async function writeChaptersToFile(file: string, chapters: Chapter[]): Promise<void> {
  const ext = path.extname(file).toLowerCase();
  if (!canWriteChapters(file)) throw new Error(`cannot write chapters into ${ext} files`);
  const meta = `${file}${TEMP_SUFFIX}.ffmeta`;
  const tmp = `${file}${TEMP_SUFFIX}${ext}`;
  const isMp4 = (MP4_CONTAINER_FORMATS as readonly string[]).includes(ext);
  try {
    await fs.writeFile(meta, ffmetadataChapters(chapters), 'utf8');
    const sizeMb = (await fs.stat(file)).size / 1_048_576;
    await runTool('ffmpeg', [
      '-nostdin', '-loglevel', 'error', '-y', '-i', file, '-f', 'ffmetadata', '-i', meta,
      '-map', '0', '-map_metadata', '0', '-map_chapters', '1', '-c', 'copy',
      ...(isMp4 ? ['-f', 'mp4', ...(await movieTimescaleArgs()), '-movflags', '+faststart'] : ['-f', 'mp3', '-id3v2_version', '3', '-write_id3v1', '1']),
      tmp,
    ], Math.max(5 * 60_000, sizeMb * 2000));

    // Verify: same chapter table (within 0.1 s) and the same audio length
    const written = await probeChapters(tmp);
    const wanted = chapters.map((c) => ({ title: c.title.replace(/[\r\n\0]/g, ' '), start: c.start, end: c.end }));
    const diff = firstChapterDifference(wanted, written);
    if (diff) throw new Error(`written chapter table differs at chapter ${diff}`);
    const [before, after] = await Promise.all([probeDuration(file), probeDuration(tmp)]);
    if (Math.abs(before - after) > 1) throw new Error(`audio length changed (${before.toFixed(1)} s → ${after.toFixed(1)} s)`);

    const { mode } = await fs.stat(file);
    await fs.chmod(tmp, mode).catch(() => undefined);
    await fs.rename(tmp, file);
  } finally {
    await fs.rm(meta, { force: true });
    await fs.rm(tmp, { force: true });
  }
}

/** Replace an Audiobookshelf item's chapter list (no file change). */
export async function pushChaptersToAbs(itemId: string, chapters: Chapter[]): Promise<{ updated: boolean }> {
  const body = { chapters: chapters.map((c, id) => ({ id, title: c.title, start: c.start, end: c.end })) };
  const res = await absRequest<{ success?: boolean; updated?: boolean }>(`/items/${encodeURIComponent(itemId)}/chapters`, {
    method: 'POST',
    body,
    timeoutMs: 30_000,
  });
  return { updated: res.updated === true };
}

/** Total duration of an ABS item (seconds), used to check a list fits before pushing */
export async function absItemDuration(itemId: string): Promise<number | null> {
  const item = await absRequest<{ media?: { duration?: number } }>(`/items/${encodeURIComponent(itemId)}`, { timeoutMs: 15_000 });
  const d = item.media?.duration;
  return typeof d === 'number' && d > 0 ? d : null;
}
