/**
 * Component: Local speech-to-text (fork)
 * Documentation: documentation/features/chapter-generation.md
 *
 * Runs whisper.cpp's CLI (bundled at /usr/local/bin/whisper-cli) on short clips, one thread.
 * The model (ggml tiny.en q8_0, ~44 MB) is downloaded on first use into the config volume and
 * checked against its SHA-256; nothing is downloaded while the feature is off.
 * Measured on one core: ~1 s per 14 s clip, ~115 MB RAM.
 */

import { createHash } from 'crypto';
import { createWriteStream, promises as fs } from 'fs';
import path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { runTool } from './audio';

export const WHISPER_BIN = process.env.WHISPER_CLI_PATH || '/usr/local/bin/whisper-cli';
export const MODEL_DIR = process.env.WHISPER_MODEL_DIR || '/app/config/models';

export interface WhisperModelInfo { file: string; url: string; sha256: string; bytes: number }

/** Pinned models. tiny.en q8_0 is the default: same headings as base.en at half the time. */
export const WHISPER_MODELS: Record<string, WhisperModelInfo> = {
  'tiny.en': {
    file: 'ggml-tiny.en-q8_0.bin',
    url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.en-q8_0.bin',
    sha256: '5bc2b3860aa151a4c6e7bb095e1fcce7cf12c7b020ca08dcec0c6d018bb7dd94',
    bytes: 43_550_795,
  },
};

let downloading: Promise<string> | null = null;

async function sha256(file: string): Promise<string> {
  const hash = createHash('sha256');
  const handle = await fs.open(file, 'r');
  try {
    for await (const chunk of handle.createReadStream()) hash.update(chunk as Buffer);
  } finally {
    await handle.close();
  }
  return hash.digest('hex');
}

/** Path of the verified model, downloading it once if missing. Throws when the download or check fails. */
export async function ensureWhisperModel(name = 'tiny.en', fetchImpl: typeof fetch = fetch): Promise<string> {
  const info = WHISPER_MODELS[name];
  if (!info) throw new Error(`unknown speech model ${name}`);
  const target = path.join(MODEL_DIR, info.file);
  const stat = await fs.stat(target).catch(() => null);
  if (stat?.size === info.bytes) return target;
  downloading ??= (async () => {
    await fs.mkdir(MODEL_DIR, { recursive: true });
    const tmp = `${target}.part`;
    const res = await fetchImpl(info.url, { redirect: 'follow', signal: AbortSignal.timeout(10 * 60_000) });
    if (!res.ok || !res.body) throw new Error(`model download failed: HTTP ${res.status}`);
    await pipeline(Readable.fromWeb(res.body as never), createWriteStream(tmp));
    const got = await sha256(tmp);
    if (got !== info.sha256) {
      await fs.rm(tmp, { force: true });
      throw new Error('model download failed its checksum');
    }
    await fs.rename(tmp, target);
    return target;
  })().finally(() => { downloading = null; });
  return downloading;
}

/** Whether the whisper.cpp binary is installed */
export async function whisperAvailable(): Promise<boolean> {
  return fs.access(WHISPER_BIN).then(() => true, () => false);
}

/** Text of a 16 kHz mono WAV clip (English, greedy, one thread, no timestamps) */
export async function transcribeClip(model: string, wav: string): Promise<string> {
  const { stdout } = await runTool(WHISPER_BIN, [
    '-m', model, '-f', wav, '-t', '1', '-l', 'en', '-nt', '-np', '-bs', '1', '-bo', '1', '-mc', '0',
  ], 120_000);
  return stdout.replace(/\s+/g, ' ').trim();
}
