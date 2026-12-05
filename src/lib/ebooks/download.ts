/**
 * Component: Ebook downloads, file download + retention (fork)
 * Documentation: documentation/features/ebook-downloads.md
 *
 * Job `ebook_download` (one at a time): streams the file from the first source that works into
 * <store>/<downloadId>/<Author - Title>.<ext> (via a .part file), checks the first bytes really
 * are that format, then marks the download ready. A failed source moves on to the next source of
 * the same file, then to the alternatives saved with the download (other files of the same book).
 * Job `ebook_cleanup` (scheduled) deletes finished downloads older than the retention period.
 */

import { promises as fs, createWriteStream } from 'fs';
import path from 'path';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { prisma } from '@/lib/db';
import { RMABLogger } from '@/lib/utils/logger';
import { ebookFileDir, ebookStoreDir, getEbookSettings, getSource } from './settings';
import { EbookSourceError, type EbookSourceId, type EbookSourceRef } from './types';

const logger = RMABLogger.create('Ebooks.Download');

export const MAX_EBOOK_BYTES = 300 * 1024 * 1024;

export interface EbookAttempt {
  source: EbookSourceId;
  ref: EbookSourceRef;
  format: string;
  sizeBytes?: number;
}

/** The first bytes of each format (null = no reliable signature, accept) */
export function looksLike(format: string, head: Buffer): boolean {
  const f = format.toLowerCase();
  const ascii = head.toString('latin1');
  if (f === 'epub' || f === 'cbz') return head[0] === 0x50 && head[1] === 0x4b; // PK zip
  if (f === 'pdf') return ascii.slice(0, 1024).includes('%PDF');
  if (f === 'mobi' || f === 'azw' || f === 'azw3') return ascii.slice(60, 68) === 'BOOKMOBI' || ascii.slice(60, 68) === 'TEXtREAd';
  if (f === 'fb2') return /<\?xml|<FictionBook/i.test(ascii.slice(0, 512)) || (head[0] === 0x50 && head[1] === 0x4b);
  if (f === 'djvu') return ascii.slice(0, 8) === 'AT&TFORM';
  return !/^\s*<(!doctype|html)/i.test(ascii.slice(0, 64));
}

/** "Author - Title.ext", safe on every filesystem, ≤ 150 bytes before the extension */
export function ebookFileName(title: string, author: string, format: string): string {
  const clean = (s: string) =>
    s
      .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  let base = [clean(author), clean(title)].filter(Boolean).join(' - ') || 'ebook';
  while (Buffer.byteLength(base, 'utf8') > 150) base = base.slice(0, -1);
  base = base.replace(/[. ]+$/, '') || 'ebook';
  const ext = format.toLowerCase().replace(/[^a-z0-9]/g, '') || 'bin';
  return `${base}.${ext}`;
}

function attemptsFor(dl: { source: string; sourceRef: unknown; format: string; sizeBytes: number | null; alternatives: unknown }): EbookAttempt[] {
  const first: EbookAttempt = { source: dl.source as EbookSourceId, ref: dl.sourceRef as EbookSourceRef, format: dl.format, sizeBytes: dl.sizeBytes ?? undefined };
  const alts = Array.isArray(dl.alternatives) ? (dl.alternatives as EbookAttempt[]) : [];
  return [first, ...alts.filter((a) => a && a.source && a.ref && a.format)].slice(0, 6);
}

async function setProgress(id: string, data: Record<string, unknown>): Promise<void> {
  try {
    await prisma.ebookDownload.update({ where: { id }, data });
  } catch {
    /* the download was deleted meanwhile */
  }
}

/** Streams one attempt into `dir`; returns the final file name */
async function fetchOne(id: string, dir: string, title: string, author: string, a: EbookAttempt): Promise<string> {
  const source = await getSource(a.source);
  if (!source) throw new EbookSourceError(`${a.source} is not set up or is turned off`, 'config');
  const file = await source.open(a.ref);
  const total = file.sizeBytes ?? a.sizeBytes;
  if (total && total > MAX_EBOOK_BYTES) {
    await file.body.cancel();
    throw new EbookSourceError('The file is too large for an ebook', 'other');
  }
  const name = ebookFileName(title, author, a.format);
  const part = path.join(dir, `${name}.part`);
  let done = 0;
  let head = Buffer.alloc(0);
  let lastSave = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      done += chunk.length;
      if (done > MAX_EBOOK_BYTES) return cb(new EbookSourceError('The file is too large for an ebook'));
      if (head.length < 1024) head = Buffer.concat([head, chunk.subarray(0, 1024 - head.length)]);
      const now = Date.now();
      if (total && now - lastSave > 1500) {
        lastSave = now;
        void setProgress(id, { progress: Math.min(99, Math.floor((done / total) * 100)) });
      }
      cb(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(file.body as unknown as import('stream/web').ReadableStream), meter, createWriteStream(part));
    if (done === 0) throw new EbookSourceError('The source sent an empty file', 'network');
    if (!looksLike(a.format, head)) throw new EbookSourceError(`The file is not a real ${a.format.toUpperCase()}`, 'other');
    await fs.rename(part, path.join(dir, name));
    return name;
  } catch (error) {
    await fs.rm(part, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function processEbookDownload(payload: { downloadId: string }): Promise<void> {
  const dl = await prisma.ebookDownload.findUnique({ where: { id: payload.downloadId } });
  if (!dl || dl.status === 'ready') return;
  const dir = ebookFileDir(dl.id);
  await fs.mkdir(dir, { recursive: true });
  await setProgress(dl.id, { status: 'downloading', progress: 0, errorMessage: null });

  const errors: string[] = [];
  for (const a of attemptsFor(dl)) {
    try {
      logger.info('Downloading ebook', { id: dl.id, source: a.source, format: a.format });
      const name = await fetchOne(dl.id, dir, dl.title, dl.author, a);
      const stat = await fs.stat(path.join(dir, name));
      // Still wanted? (deleted while downloading → remove the file again)
      const still = await prisma.ebookDownload.findUnique({ where: { id: dl.id }, select: { id: true } });
      if (!still) {
        await fs.rm(dir, { recursive: true, force: true });
        return;
      }
      await prisma.ebookDownload.update({
        where: { id: dl.id },
        data: { status: 'ready', progress: 100, fileName: name, sizeBytes: stat.size, source: a.source, sourceRef: a.ref as object, format: a.format, completedAt: new Date(), errorMessage: null },
      });
      logger.info('Ebook ready', { id: dl.id, source: a.source, bytes: stat.size });
      return;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      errors.push(msg);
      logger.warn('Ebook source failed, trying the next one', { id: dl.id, source: a.source, error: msg });
    }
  }
  await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  await setProgress(dl.id, { status: 'failed', progress: 0, errorMessage: [...new Set(errors)].join(' · ').slice(0, 1000) || 'No source could deliver the file' });
}

/** Removes a download's files (the folder is named after the id, inside the store only) */
export async function removeEbookFiles(id: string): Promise<void> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return;
  const dir = ebookFileDir(id);
  if (path.dirname(dir) !== path.resolve(ebookStoreDir())) return;
  await fs.rm(dir, { recursive: true, force: true });
}

/** The path of a ready download's file, or null when it is gone */
export async function readyFilePath(dl: { id: string; fileName: string | null }): Promise<string | null> {
  if (!dl.fileName || dl.fileName.includes('/') || dl.fileName.includes('\\')) return null;
  const p = path.join(ebookFileDir(dl.id), dl.fileName);
  try {
    const st = await fs.lstat(p);
    return st.isFile() ? p : null;
  } catch {
    return null;
  }
}

/** Deletes finished downloads older than the retention period, and stuck/failed ones after a week */
export async function processEbookCleanup(now = new Date()): Promise<{ removed: number }> {
  const s = await getEbookSettings();
  const conds: object[] = [
    { status: 'failed', updatedAt: { lt: new Date(now.getTime() - 7 * 86_400_000) } },
  ];
  if (s.retentionDays > 0) {
    conds.push({ status: 'ready', completedAt: { lt: new Date(now.getTime() - s.retentionDays * 86_400_000) } });
  }
  const old = await prisma.ebookDownload.findMany({ where: { OR: conds }, select: { id: true }, take: 500 });
  for (const d of old) {
    await removeEbookFiles(d.id).catch(() => undefined);
    await prisma.ebookDownload.delete({ where: { id: d.id } }).catch(() => undefined);
  }
  // Folders with no download row left behind (e.g. a crash between steps)
  try {
    const dirs = await fs.readdir(ebookStoreDir());
    const ids = dirs.filter((d) => /^[0-9a-f-]{36}$/i.test(d));
    if (ids.length) {
      const known = new Set((await prisma.ebookDownload.findMany({ where: { id: { in: ids } }, select: { id: true } })).map((r) => r.id));
      for (const d of ids) if (!known.has(d)) await removeEbookFiles(d).catch(() => undefined);
    }
  } catch {
    /* no store folder yet */
  }
  if (old.length) logger.info('Removed expired ebooks', { count: old.length, retentionDays: s.retentionDays });
  return { removed: old.length };
}

/** When a ready download will be removed (null = kept until deleted by hand) */
export function expiresAt(completedAt: Date | null, retentionDays: number): Date | null {
  if (!completedAt || retentionDays <= 0) return null;
  return new Date(completedAt.getTime() + retentionDays * 86_400_000);
}
