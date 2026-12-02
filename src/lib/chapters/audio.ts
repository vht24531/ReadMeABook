/**
 * Component: Chapter generation audio probes (fork)
 * Documentation: documentation/features/chapter-generation.md
 *
 * ffmpeg/ffprobe runs for chapter generation: the book's audio files and durations, the
 * existing chapter table, silences (silencedetect) and 16 kHz mono clips for speech-to-text.
 * Every run is spawn with an argv list (no shell), single-threaded (sized for a 1-vCPU host),
 * niced, with a timeout.
 */

import { spawn } from 'child_process';
import os from 'os';
import { promises as fs } from 'fs';
import path from 'path';
import { probeChapters } from '@/lib/utils/chapter-guard';
import { naturalCompare } from '@/lib/utils/disc-layout';
import { CHAPTER_MERGE_FORMATS } from '@/lib/constants/audio-formats';
import type { Chapter, Silence } from './types';

/** silencedetect: below -40 dB for at least 1.5 s */
export const SILENCE_NOISE_DB = -40;
export const SILENCE_MIN_S = 1.5;

export interface BookFile {
  path: string;
  /** Seconds from the start of the book */
  offset: number;
  duration: number;
}

interface RunResult { stdout: string; stderr: string }

/** Run a media tool: argv list, lowest CPU priority, killed after `timeoutMs` or on `signal`. */
export function runTool(bin: string, args: string[], timeoutMs: number, onStderrLine?: (line: string) => void, signal?: AbortSignal): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    try { if (child.pid) os.setPriority(child.pid, 19); } catch { /* not permitted: keep default */ }
    let stdout = '';
    let stderr = '';
    let pending = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    const abort = () => child.kill('SIGKILL');
    signal?.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    child.stderr.on('data', (d: Buffer) => {
      const text = d.toString();
      if (stderr.length < 4_000_000) stderr += text;
      if (onStderrLine) {
        pending += text;
        const lines = pending.split(/\r?\n|\r/);
        pending = lines.pop() ?? '';
        lines.forEach(onStderrLine);
      }
    });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (pending && onStderrLine) onStderrLine(pending);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${path.basename(bin)} exited with ${code}: ${stderr.trim().split('\n').slice(-3).join(' | ').slice(0, 500)}`));
    });
  });
}

/** Seconds of audio in a file (format duration) */
export async function probeDuration(file: string): Promise<number> {
  const { stdout } = await runTool('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], 60_000);
  const d = Number.parseFloat(stdout.trim());
  if (!Number.isFinite(d) || d <= 0) throw new Error(`no duration for ${path.basename(file)}`);
  return d;
}

/** The book's audio files in play order with their offsets. Only formats the chapter tools can read. */
export async function listBookFiles(folder: string): Promise<BookFile[]> {
  const stat = await fs.stat(folder);
  const names = stat.isFile()
    ? [path.basename(folder)]
    : (await fs.readdir(folder)).filter((n) => (CHAPTER_MERGE_FORMATS as readonly string[]).includes(path.extname(n).toLowerCase()));
  const dir = stat.isFile() ? path.dirname(folder) : folder;
  names.sort(naturalCompare);
  const files: BookFile[] = [];
  let offset = 0;
  for (const name of names) {
    const file = path.join(dir, name);
    const duration = await probeDuration(file);
    files.push({ path: file, offset, duration });
    offset += duration;
  }
  return files;
}

/** Named chapters already in a single file; [] when none or only generic ones ("Chapter 1", "001", "Track 3") */
export async function existingChapters(file: string): Promise<{ chapters: Chapter[]; generic: boolean }> {
  const probed = await probeChapters(file).catch(() => []);
  const chapters = probed
    .filter((c) => Number.isFinite(c.start) && Number.isFinite(c.end))
    .map((c) => ({ title: c.title.trim(), start: c.start, end: c.end }));
  if (chapters.length < 2) return { chapters: [], generic: false };
  const generic = chapters.every((c) => !c.title || /^(chapter|track|part|ch\.?)?\s*\d+$/i.test(c.title) || /^\d+[\s._-]*$/.test(c.title));
  return { chapters, generic };
}

/**
 * Silences of one file (seconds within the file). `onProgress` gets 0-1 from ffmpeg's time= lines.
 * One thread: the decode is the cost (about 100 s for 16 h of MP3 on one core).
 */
export async function detectSilences(file: string, duration: number, onProgress?: (fraction: number) => void, signal?: AbortSignal): Promise<Silence[]> {
  const silences: Silence[] = [];
  let lastStart: number | null = null;
  await runTool('ffmpeg', [
    '-nostdin', '-hide_banner', '-threads', '1', '-i', file, '-map', '0:a:0', '-vn', '-sn', '-dn',
    '-af', `silencedetect=noise=${SILENCE_NOISE_DB}dB:d=${SILENCE_MIN_S}`, '-f', 'null', '-',
  ], Math.max(10 * 60_000, duration * 1000), (line) => {
    const start = /silence_start: (-?[\d.]+)/.exec(line);
    if (start) lastStart = Number.parseFloat(start[1]);
    const end = /silence_end: ([\d.]+) \| silence_duration: ([\d.]+)/.exec(line);
    if (end) {
      const e = Number.parseFloat(end[1]);
      const d = Number.parseFloat(end[2]);
      silences.push({ start: lastStart ?? e - d, end: e, duration: d });
      lastStart = null;
    }
    const time = /time=(\d+):(\d+):([\d.]+)/.exec(line);
    if (time && onProgress && duration > 0) {
      onProgress(Math.min(1, (Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3])) / duration));
    }
  }, signal);
  return silences;
}

/** 16 kHz mono 16-bit WAV of `length` seconds from `start` in `file`, written to `out` */
export async function extractClip(file: string, start: number, length: number, out: string): Promise<void> {
  await runTool('ffmpeg', [
    '-nostdin', '-loglevel', 'error', '-y', '-threads', '1', '-ss', String(Math.max(0, start)), '-t', String(length),
    '-i', file, '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', out,
  ], 60_000);
}
