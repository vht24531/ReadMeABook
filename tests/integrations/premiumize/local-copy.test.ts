/**
 * Component: Premiumize Cloud-to-Local Copy Tests (real local HTTP server)
 * Documentation: documentation/integrations/premiumize.md
 */

import os from 'os';
import fs from 'fs/promises';
import path from 'path';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { bytesOnDisk, copyFilesToLocal, listTransferFiles, type CloudFile } from '@/lib/integrations/premiumize/local-copy';

const BODY_A = Buffer.alloc(64 * 1024, 'a');
const BODY_B = Buffer.from('second file body');

let server: Server;
let base = '';
let honourRange = true;
const requests: Array<{ url: string; range?: string }> = [];

function handler(req: IncomingMessage, res: ServerResponse) {
  requests.push({ url: req.url ?? '', range: req.headers.range });
  const body = req.url?.startsWith('/a') ? BODY_A : req.url?.startsWith('/b') ? BODY_B : null;
  if (!body) return void res.writeHead(404).end();
  const m = /^bytes=(\d+)-$/.exec(req.headers.range ?? '');
  if (m && honourRange) {
    const from = Number(m[1]);
    res.writeHead(206, { 'Content-Length': body.length - from }).end(body.subarray(from));
  } else {
    res.writeHead(200, { 'Content-Length': body.length }).end(body);
  }
}

beforeAll(async () => {
  server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});
afterAll(async () => { await new Promise((r) => server.close(r)); });

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-copy-'));
  requests.length = 0;
  honourRange = true;
});
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

const files = (): CloudFile[] => [
  { relativePath: 'a.mp3', size: BODY_A.length, link: `${base}/a` },
  { relativePath: path.join('Disc 2', 'b.mp3'), size: BODY_B.length, link: `${base}/b` },
];

describe('copyFilesToLocal', () => {
  it('copies every file, reports progress, leaves no .partial', async () => {
    const progress = vi.fn();
    const total = await copyFilesToLocal(files(), dir, progress);
    expect(total).toBe(BODY_A.length + BODY_B.length);
    expect(await fs.readFile(path.join(dir, 'a.mp3'))).toEqual(BODY_A);
    expect(await fs.readFile(path.join(dir, 'Disc 2', 'b.mp3'))).toEqual(BODY_B);
    expect(progress).toHaveBeenLastCalledWith({ totalBytes: total, doneBytes: total });
    const all = await fs.readdir(dir, { recursive: true });
    expect(all.some((f) => String(f).endsWith('.partial'))).toBe(false);
  });

  it('resumes a partial with a Range request', async () => {
    await fs.writeFile(path.join(dir, 'a.mp3.partial'), BODY_A.subarray(0, 1000));
    await copyFilesToLocal(files().slice(0, 1), dir, () => {});
    expect(requests[0].range).toBe('bytes=1000-');
    expect(await fs.readFile(path.join(dir, 'a.mp3'))).toEqual(BODY_A);
  });

  it('starts over when the server ignores Range', async () => {
    honourRange = false;
    await fs.writeFile(path.join(dir, 'a.mp3.partial'), BODY_A.subarray(0, 1000));
    await copyFilesToLocal(files().slice(0, 1), dir, () => {});
    expect(await fs.readFile(path.join(dir, 'a.mp3'))).toEqual(BODY_A);
  });

  it('skips files already complete on disk', async () => {
    await fs.writeFile(path.join(dir, 'a.mp3'), BODY_A);
    await copyFilesToLocal(files(), dir, () => {});
    expect(requests.map((r) => r.url)).toEqual(['/b']);
  });

  it('fails on a size mismatch and keeps the partial for the next try', async () => {
    const wrong = [{ ...files()[1], size: BODY_B.length + 5 }];
    await expect(copyFilesToLocal(wrong, dir, () => {})).rejects.toThrow('Size mismatch');
    expect(await fs.readFile(path.join(dir, 'Disc 2', 'b.mp3.partial'))).toEqual(BODY_B);
  });

  it('refuses a path outside the folder', async () => {
    await expect(copyFilesToLocal([{ relativePath: '../escape', size: 1, link: `${base}/b` }], dir, () => {}))
      .rejects.toThrow('Unsafe cloud file path');
  });

  it('counts bytes already on disk', async () => {
    await fs.writeFile(path.join(dir, 'a.mp3'), BODY_A);
    await fs.mkdir(path.join(dir, 'Disc 2'));
    await fs.writeFile(path.join(dir, 'Disc 2', 'b.mp3.partial'), BODY_B.subarray(0, 4));
    expect(await bytesOnDisk(dir, files())).toBe(BODY_A.length + 4);
  });
});

describe('listTransferFiles', () => {
  it('lists a single-file transfer via item details', async () => {
    const api = { itemDetails: vi.fn().mockResolvedValue({ id: 'f', name: 'Book.m4b', size: 10, link: 'L' }) };
    const out = await listTransferFiles(api as never, { id: 't', name: 'Book', status: 'finished', progress: 1, message: null, folder_id: null, file_id: 'f' });
    expect(out).toEqual([{ relativePath: 'Book.m4b', size: 10, link: 'L' }]);
  });

  it('walks a folder transfer recursively with sanitized names', async () => {
    const api = {
      listFolder: vi.fn(async (id: string) => id === 'root'
        ? { content: [{ id: 'sub', name: 'Disc 1', type: 'folder' }, { id: 'x', name: 'cover?.jpg', type: 'file', size: 3, link: 'L1' }] }
        : { content: [{ id: 'y', name: '01.mp3', type: 'file', size: 5, link: 'L2' }] }),
    };
    const out = await listTransferFiles(api as never, { id: 't', name: 'Book', status: 'finished', progress: 1, message: null, folder_id: 'root', file_id: null });
    expect(out).toEqual([
      { relativePath: path.join('Disc 1', '01.mp3'), size: 5, link: 'L2' },
      { relativePath: 'cover_.jpg', size: 3, link: 'L1' },
    ]);
  });

  it('throws when a finished transfer has no cloud files', async () => {
    await expect(listTransferFiles({} as never, { id: 't', name: 'B', status: 'finished', progress: 1, message: null, folder_id: null, file_id: null }))
      .rejects.toThrow('has no files in the cloud');
  });
});
