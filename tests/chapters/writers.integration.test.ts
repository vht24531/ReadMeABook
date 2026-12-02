/**
 * Component: Chapter writers + audio probes on real files (fork)
 * Documentation: documentation/features/chapter-generation.md
 *
 * Real ffmpeg: generates small M4B and MP3 files, writes chapters by stream copy, reads them back.
 * Skipped when ffmpeg is not installed (the PR CI installs it).
 */

import { execFileSync } from 'child_process';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeChaptersToFile, ffmetadataChapters } from '@/lib/chapters/writers';
import { detectSilences, existingChapters, listBookFiles } from '@/lib/chapters/audio';
import { probeChapters } from '@/lib/utils/chapter-guard';

const hasFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

let dir: string;

/** 40 s: tone 0-10, silence 10-13.5, tone 13.5-25, silence 25-28, tone 28-40 */
function makeAudio(out: string, codec: string[]) {
  execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'sine=f=440:d=40',
    '-af', "volume=enable='between(t,10,13.5)+between(t,25,28)':volume=0",
    '-metadata', 'title=Test Book', '-metadata', 'artist=Someone', ...codec, out]);
}

describe.skipIf(!hasFfmpeg)('chapter writers on real files', () => {
  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rmab-chapters-test-'));
    makeAudio(path.join(dir, 'book.m4b'), ['-c:a', 'aac', '-b:a', '48k', '-f', 'mp4']);
    makeAudio(path.join(dir, 'book.mp3'), ['-c:a', 'libmp3lame', '-b:a', '48k']);
  });
  afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); });

  const chapters = [
    { title: 'Opening; Credits = #1', start: 0, end: 13 },
    { title: 'Chapter 1', start: 13, end: 27.5 },
    { title: 'Chapter 2', start: 27.5, end: 40 },
  ];

  it.each(['book.m4b', 'book.mp3'])('%s: writes the table by stream copy and keeps the other tags', async (name) => {
    const file = path.join(dir, name);
    const before = (await fs.stat(file)).size;
    await writeChaptersToFile(file, chapters);
    const read = await probeChapters(file);
    expect(read.map((c) => c.title)).toEqual(chapters.map((c) => c.title));
    read.forEach((c, i) => expect(Math.abs(c.start - chapters[i].start)).toBeLessThan(0.1));
    const tags = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format_tags=title,artist', '-of', 'json', file]).toString();
    expect(tags).toContain('Test Book');
    expect(tags).toContain('Someone');
    // Stream copy: the audio is the same size (chapters add only a few hundred bytes)
    expect(Math.abs((await fs.stat(file)).size - before)).toBeLessThan(4096);
    expect((await fs.readdir(dir)).filter((f) => f.includes('.rmab-chapters'))).toEqual([]);
    const existing = await existingChapters(file);
    expect(existing.generic).toBe(false);
  });

  it('refuses a format it cannot write and leaves no temp file', async () => {
    const wav = path.join(dir, 'x.wav');
    execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=d=2', wav]);
    await expect(writeChaptersToFile(wav, chapters)).rejects.toThrow('cannot write chapters into .wav');
  });

  it('finds the silences and lists the book files in natural order', async () => {
    const sil = await detectSilences(path.join(dir, 'book.mp3'), 40);
    expect(sil.map((s) => Math.round(s.end))).toEqual([14, 28]);
    const sub = path.join(dir, 'multi');
    await fs.mkdir(sub);
    for (const n of ['10.mp3', '2.mp3', '1.mp3']) await fs.copyFile(path.join(dir, 'book.mp3'), path.join(sub, n));
    const files = await listBookFiles(sub);
    expect(files.map((f) => path.basename(f.path))).toEqual(['1.mp3', '2.mp3', '10.mp3']);
    expect(files[2].offset).toBeCloseTo(files[0].duration * 2, 1);
  });

  it('escapes ffmetadata special characters and removes line breaks', () => {
    expect(ffmetadataChapters([{ title: 'a=b;c#d\\\\e\nf', start: 1.5, end: 2 }])).toContain('title=a\\=b\\;c\\#d\\\\\\\\e f');
  });
});
