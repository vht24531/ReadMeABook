/**
 * Component: Audiobookshelf upload client (fork, upload delivery)
 * Documentation: documentation/features/abs-upload-delivery.md
 *
 * Real HTTP: a local server parses the multipart body (as Audiobookshelf's upload does).
 */

import http from 'http';
import os from 'os';
import path from 'path';
import { promises as fs } from 'fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Real fetch (tests/setup.ts replaces it in beforeAll); captured at module load like abs-connection-errors
const realFetch = globalThis.fetch;
const config = vi.hoisted(() => ({ url: '' }));
vi.mock('@/lib/services/config.service', () => ({
  getConfigService: () => ({ get: async (k: string) => (k === 'audiobookshelf.server_url' ? config.url : k === 'audiobookshelf.api_token' ? 'tok-123' : null) }),
}));

const { uploadBookToAbs, absSanitize, uploadRelativeFolder, localBookFiles, AbsUploadError } = await import('@/lib/services/audiobookshelf/upload');

let server: http.Server;
let last: { headers: http.IncomingHttpHeaders; body: Buffer; url: string } | null = null;
let answer = 200;
let dir = '';

/** Minimal multipart parser: fields and files by part name */
function parseMultipart(body: Buffer, contentType: string) {
  const boundary = /boundary=(.+)$/.exec(contentType)![1];
  const parts = body.toString('latin1').split(`--${boundary}`).slice(1, -1);
  const fields: Record<string, string> = {};
  const files: Record<string, { filename: string; data: Buffer }> = {};
  for (const raw of parts) {
    const p = raw.replace(/^\r\n/, '').replace(/\r\n$/, '');
    const split = p.indexOf('\r\n\r\n');
    const head = p.slice(0, split);
    const content = Buffer.from(p.slice(split + 4), 'latin1');
    const name = /name="([^"]*)"/.exec(head)![1];
    const filename = /filename="([^"]*)"/.exec(head)?.[1];
    if (filename !== undefined) files[name] = { filename: Buffer.from(filename, 'latin1').toString('utf8'), data: content };
    else fields[name] = content.toString('utf8');
  }
  return { fields, files };
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      last = { headers: req.headers, body: Buffer.concat(chunks), url: req.url ?? '' };
      res.statusCode = answer;
      res.end(answer === 200 ? 'OK' : 'nope');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  config.url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rmab-upload-'));
});

afterAll(async () => {
  server.close();
  await fs.rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
  last = null;
  answer = 200;
  vi.stubGlobal('fetch', realFetch);
});

async function book(files: Record<string, Buffer | string>, sub = 'Author/Title') {
  const folder = path.join(dir, sub);
  await fs.mkdir(folder, { recursive: true });
  for (const [name, data] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(folder, name)), { recursive: true });
    await fs.writeFile(path.join(folder, name), data);
  }
  return folder;
}

describe('uploadBookToAbs', () => {
  it('sends every file byte-exact with the fields Audiobookshelf reads, a fixed Content-Length and the token', async () => {
    const audio = Buffer.alloc(3 * 1_048_576 + 17, 7);
    const folder = await book({ '01 - Part One.mp3': audio, 'cover.jpg': 'jpg', 'metadata.opf': '<x/>' }, 'A/Up1');
    const files = await localBookFiles(folder);
    const progress: number[] = [];
    await uploadBookToAbs({ libraryId: 'lib1', folderId: 'f1', title: 'Up1', author: 'A', series: 'S' }, files, (sent) => progress.push(sent));

    expect(last!.url).toBe('/api/upload');
    expect(last!.headers.authorization).toBe('Bearer tok-123');
    expect(Number(last!.headers['content-length'])).toBe(last!.body.length);
    expect(last!.headers['transfer-encoding']).toBeUndefined();
    const { fields, files: got } = parseMultipart(last!.body, String(last!.headers['content-type']));
    expect(fields).toEqual({ title: 'Up1', library: 'lib1', folder: 'f1', author: 'A', series: 'S' });
    const byName = Object.fromEntries(Object.values(got).map((f) => [f.filename, f.data]));
    expect(byName['01 - Part One.mp3'].equals(audio)).toBe(true);
    expect(byName['cover.jpg'].toString()).toBe('jpg');
    expect(progress.at(-1)).toBe(audio.length + 3 + 4);
    expect(progress.length).toBeGreaterThan(2);
  });

  it('keeps non-ASCII file names and escapes quotes', async () => {
    const folder = await book({ 'Kapitel ü "1".mp3': 'x' }, 'A/Up2');
    await uploadBookToAbs({ libraryId: 'l', folderId: 'f', title: 'Up2' }, await localBookFiles(folder), () => undefined);
    const { files: got, fields } = parseMultipart(last!.body, String(last!.headers['content-type']));
    expect(Object.values(got)[0].filename).toBe('Kapitel ü %221%22.mp3');
    expect(fields.author).toBeUndefined();
  });

  it('a refusal is an error with the status (403 explains the permission)', async () => {
    const folder = await book({ 'a.mp3': 'x' }, 'A/Up3');
    answer = 403;
    await expect(uploadBookToAbs({ libraryId: 'l', folderId: 'f', title: 'T' }, await localBookFiles(folder), () => undefined))
      .rejects.toMatchObject({ status: 403, message: expect.stringMatching(/Upload permission/) });
    answer = 500;
    await expect(uploadBookToAbs({ libraryId: 'l', folderId: 'f', title: 'T' }, await localBookFiles(folder), () => undefined))
      .rejects.toBeInstanceOf(AbsUploadError);
  });

  it('a file that changed size during the upload fails it', async () => {
    const folder = await book({ 'a.mp3': 'xxxx' }, 'A/Up4');
    const files = await localBookFiles(folder);
    files[0].size = 10;
    await expect(uploadBookToAbs({ libraryId: 'l', folderId: 'f', title: 'T' }, files, () => undefined)).rejects.toThrow(/changed size|interrupted/);
  });
});

describe('Audiobookshelf folder names', () => {
  it('matches its sanitizeFilename', () => {
    expect(absSanitize('Dune: Messiah')).toBe('Dune -  Messiah'.replace(/\s+/g, ' '));
    expect(absSanitize('a/b?c*d"e')).toBe('abcde');
    expect(absSanitize('Name. ')).toBe('Name');
    expect(absSanitize('x'.repeat(300) + '.mp3')).toBe('x'.repeat(123) + '.mp3');
  });

  it('builds author/series/title, skipping empty parts', () => {
    expect(uploadRelativeFolder({ author: 'Frank Herbert', series: null, title: 'Dune Messiah B002V8H660' })).toBe('Frank Herbert/Dune Messiah B002V8H660');
    expect(uploadRelativeFolder({ author: 'A', series: 'S: Two', title: 'T' })).toBe('A/S - Two/T');
    expect(uploadRelativeFolder({ author: '', title: 'Only' })).toBe('Only');
  });
});

describe('localBookFiles', () => {
  it('lists files with sizes, disc folders flattened by name, sorted naturally', async () => {
    const folder = await book({ '10.mp3': 'aa', '2.mp3': 'b', 'CD1/1.mp3': 'ccc' }, 'A/Local');
    const files = await localBookFiles(folder);
    expect(files.map((f) => [f.name, f.size])).toEqual([['2.mp3', 1], ['10.mp3', 2], ['CD1 - 1.mp3', 3]]);
  });
});
