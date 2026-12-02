/**
 * Component: Audiobookshelf upload client (fork, upload delivery)
 * Documentation: documentation/features/abs-upload-delivery.md
 *
 * Streams a book's files to Audiobookshelf's own upload endpoint (POST /api/upload, the one its
 * Upload page uses) as one multipart request with a known Content-Length, reporting bytes sent.
 * Audiobookshelf writes them to `<library folder>/<author>/<series>/<title>/` (each part cleaned
 * with its sanitizeFilename) and answers 200 even when a file could not be moved, so the caller
 * must verify the result (verifyUploadedItem / findUploadedFiles).
 */

import { createReadStream, promises as fs } from 'fs';
import path from 'path';
import { randomBytes } from 'crypto';
import { Readable } from 'stream';
import { getConfigService } from '@/lib/services/config.service';

export interface UploadFile {
  /** Absolute local path */
  path: string;
  /** Name in the book folder on the Audiobookshelf side (no folders) */
  name: string;
  size: number;
}

export interface UploadTarget {
  libraryId: string;
  folderId: string;
  title: string;
  author?: string | null;
  series?: string | null;
}

export interface AbsLibraryFolder {
  id: string;
  fullPath: string;
}

export interface AbsLibraryInfo {
  id: string;
  name: string;
  mediaType: string;
  folders: AbsLibraryFolder[];
}

/** An Audiobookshelf answer the upload can't continue past (status 0 = no answer) */
export class AbsUploadError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function absConnection(): Promise<{ base: string; token: string }> {
  const config = getConfigService();
  const [serverUrl, token] = await Promise.all([config.get('audiobookshelf.server_url'), config.get('audiobookshelf.api_token')]);
  if (!serverUrl || !token) throw new AbsUploadError('Audiobookshelf is not configured', 0);
  return { base: `${serverUrl.replace(/\/$/, '')}/api`, token };
}

async function absJson<T>(endpoint: string, init: RequestInit = {}, timeoutMs = 30_000): Promise<T> {
  const { base, token } = await absConnection();
  let res: Response;
  try {
    res = await fetch(`${base}${endpoint}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...init.headers },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new AbsUploadError(`Audiobookshelf did not answer (${error instanceof Error ? error.message : String(error)})`, 0);
  }
  if (!res.ok) throw new AbsUploadError(`Audiobookshelf answered ${res.status} ${res.statusText} for ${endpoint.split('?')[0]}`, res.status);
  return (await res.json()) as T;
}

/** A library with its folders (paths as Audiobookshelf sees them) */
export async function getAbsLibrary(libraryId: string): Promise<AbsLibraryInfo> {
  const data = await absJson<{ library?: AbsLibraryInfo } & AbsLibraryInfo>(`/libraries/${encodeURIComponent(libraryId)}`);
  const lib = data.library ?? data;
  return { id: lib.id, name: lib.name, mediaType: lib.mediaType, folders: (lib.folders ?? []).map((f) => ({ id: f.id, fullPath: f.fullPath })) };
}

/** What the API key's user may do (upload needs `upload`; replacing/removing needs `delete`) */
export async function getAbsKeyPermissions(): Promise<{ upload: boolean; delete: boolean; admin: boolean }> {
  const me = await absJson<{ type?: string; permissions?: Record<string, boolean> }>('/me');
  const admin = me.type === 'root' || me.type === 'admin';
  return { upload: !!me.permissions?.upload, delete: !!me.permissions?.delete, admin };
}

/** Does `directory` (relative, e.g. "Author/Title") exist in that library folder? */
export async function absPathExists(folderPath: string, directory: string): Promise<boolean> {
  const res = await absJson<{ exists?: boolean }>('/filesystem/pathexists', { method: 'POST', body: JSON.stringify({ directory, folderPath }) });
  return !!res.exists;
}

/**
 * Audiobookshelf's sanitizeFilename (server/utils/fileUtils.js), so RMAB knows the folder the upload
 * lands in: first ':' becomes ' - ', illegal and control characters go, trailing dots/spaces go,
 * whitespace runs collapse, names longer than 255 UTF-16 bytes are trimmed (extension kept).
 */
export function absSanitize(name: string): string {
  let s = name.normalize('NFC')
    .replace(':', ' - ')
    .replace(/[/?<>\\:*|"]/g, '')
    .replace(/[\x00-\x1f\x80-\x9f]/g, '')
    .replace(/^\.+$/, '')
    .replace(/[\n\r]/g, '')
    .replace(/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i, '')
    .replace(/[. ]+$/, '')
    .replace(/\s+/g, ' ');
  const ext = path.extname(s);
  const base = path.basename(s, ext);
  const max = 255 - Buffer.byteLength(ext, 'utf16le');
  if (Buffer.byteLength(base, 'utf16le') + Buffer.byteLength(ext, 'utf16le') > 255) {
    let bytes = 0;
    let trimmed = '';
    for (const ch of base) {
      bytes += Buffer.byteLength(ch, 'utf16le');
      if (bytes > max) break;
      trimmed += ch;
    }
    s = trimmed.trim() + ext;
  }
  return s;
}

/** The folder (relative to the library folder) Audiobookshelf puts an upload into */
export function uploadRelativeFolder(target: Pick<UploadTarget, 'title' | 'author' | 'series'>): string {
  return [target.author, target.series, target.title]
    .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    .map((p) => absSanitize(p))
    .filter(Boolean)
    .join('/');
}

function quoted(value: string): string {
  // Multipart names: quotes and line breaks would break the header; RFC 7578 percent-escapes them
  return value.replace(/"/g, '%22').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

/**
 * Upload the files in one request. `onBytes(sent, total)` follows the file bytes as they leave
 * (at most every 1 MB). Throws AbsUploadError on a non-200 answer or a broken connection.
 */
export async function uploadBookToAbs(
  target: UploadTarget,
  files: UploadFile[],
  onBytes: (sent: number, total: number) => void,
  opts: { signal?: AbortSignal } = {},
): Promise<void> {
  if (files.length === 0) throw new AbsUploadError('nothing to upload', 0);
  const { base, token } = await absConnection();
  const boundary = `----rmab${randomBytes(12).toString('hex')}`;
  const fields: Record<string, string> = { title: target.title, library: target.libraryId, folder: target.folderId };
  if (target.author) fields.author = target.author;
  if (target.series) fields.series = target.series;

  const head = (s: string) => Buffer.from(s, 'utf8');
  const fieldParts = Object.entries(fields).map(([k, v]) =>
    head(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  const fileHeads = files.map((f, i) =>
    head(`--${boundary}\r\nContent-Disposition: form-data; name="${i}"; filename="${quoted(f.name)}"\r\nContent-Type: application/octet-stream\r\n\r\n`));
  const tail = head(`--${boundary}--\r\n`);
  const fileBytes = files.reduce((n, f) => n + f.size, 0);
  const length = fieldParts.reduce((n, b) => n + b.length, 0) + fileHeads.reduce((n, b) => n + b.length, 0)
    + fileBytes + files.length * 2 + tail.length;

  let sent = 0;
  let reported = 0;
  async function* body() {
    for (const part of fieldParts) yield part;
    for (const [i, file] of files.entries()) {
      yield fileHeads[i];
      let seen = 0;
      for await (const chunk of createReadStream(file.path, { highWaterMark: 256 * 1024 })) {
        const buf = chunk as Buffer;
        seen += buf.length;
        sent += buf.length;
        if (sent - reported >= 1_048_576 || sent === fileBytes) {
          reported = sent;
          onBytes(sent, fileBytes);
        }
        yield buf;
      }
      if (seen !== file.size) throw new AbsUploadError(`${file.name} changed size while uploading (${seen} of ${file.size} bytes)`, 0);
      yield head('\r\n');
    }
    yield tail;
  }

  let res: Response;
  try {
    res = await fetch(`${base}/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': String(length) },
      body: Readable.toWeb(Readable.from(body())) as unknown as BodyInit,
      // @ts-expect-error Node fetch needs duplex for a streamed body
      duplex: 'half',
      signal: opts.signal,
    });
  } catch (error) {
    const cause = (error as { cause?: unknown }).cause;
    const why = cause instanceof Error ? cause.message : error instanceof Error ? error.message : String(error);
    throw new AbsUploadError(`upload interrupted: ${why}`, 0);
  }
  const text = await res.text().catch(() => '');
  if (res.status === 403) throw new AbsUploadError("Audiobookshelf refused the upload (403): the API key's user needs the Upload permission and access to the library", 403);
  if (!res.ok) throw new AbsUploadError(`Audiobookshelf refused the upload (${res.status}${text ? `: ${text.slice(0, 120)}` : ''})`, res.status);
}

/** Local files of a book folder (audio, cover, metadata, ebook), sorted, with sizes; subfolders flattened by name */
export async function localBookFiles(folder: string): Promise<UploadFile[]> {
  const out: UploadFile[] = [];
  async function walk(dir: string, prefix: string) {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await walk(full, `${prefix}${e.name} - `);
      else if (e.isFile()) out.push({ path: full, name: `${prefix}${e.name}`, size: (await fs.stat(full)).size });
    }
  }
  await walk(folder, '');
  return out.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}
