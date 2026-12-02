/**
 * Component: Chapter generation settings (fork)
 * Documentation: documentation/features/chapter-generation.md
 */

import { prisma } from '@/lib/db';

export type ChapterMode = 'off' | 'audible' | 'full';

export interface ChapterSettings {
  /** off; audible = Audible list + silence fit (no speech model); full = plus local speech-to-text */
  mode: ChapterMode;
  /** Lists at or above this confidence are applied automatically; below it they wait for review */
  minConfidence: number;
  /** Write the list into single-file books (stream copy) on import */
  writeFile: boolean;
  /** Push the list to the Audiobookshelf item (no file change) */
  pushAbs: boolean;
}

export const CHAPTER_SETTING_KEYS = {
  mode: 'chapters.mode',
  minConfidence: 'chapters.min_confidence',
  writeFile: 'chapters.write_file',
  pushAbs: 'chapters.push_abs',
} as const;

export const DEFAULT_CHAPTER_SETTINGS: ChapterSettings = { mode: 'off', minConfidence: 0.8, writeFile: true, pushAbs: true };

export function normalizeChapterSettings(raw: Partial<Record<keyof ChapterSettings, unknown>>): ChapterSettings {
  const mode = raw.mode === 'audible' || raw.mode === 'full' ? raw.mode : 'off';
  const n = Number(raw.minConfidence);
  const minConfidence = Number.isFinite(n) ? Math.min(1, Math.max(0.5, n)) : DEFAULT_CHAPTER_SETTINGS.minConfidence;
  const bool = (v: unknown, d: boolean) => (v === undefined || v === null ? d : v === true || v === 'true');
  return {
    mode,
    minConfidence,
    writeFile: bool(raw.writeFile, DEFAULT_CHAPTER_SETTINGS.writeFile),
    pushAbs: bool(raw.pushAbs, DEFAULT_CHAPTER_SETTINGS.pushAbs),
  };
}

export async function getChapterSettings(): Promise<ChapterSettings> {
  const rows = await prisma.configuration.findMany({ where: { key: { in: Object.values(CHAPTER_SETTING_KEYS) } } }).catch(() => []);
  const get = (key: string) => rows.find((r) => r.key === key)?.value;
  return normalizeChapterSettings({
    mode: get(CHAPTER_SETTING_KEYS.mode),
    minConfidence: get(CHAPTER_SETTING_KEYS.minConfidence),
    writeFile: get(CHAPTER_SETTING_KEYS.writeFile),
    pushAbs: get(CHAPTER_SETTING_KEYS.pushAbs),
  });
}

export async function saveChapterSettings(settings: ChapterSettings): Promise<void> {
  const values: Record<string, string> = {
    [CHAPTER_SETTING_KEYS.mode]: settings.mode,
    [CHAPTER_SETTING_KEYS.minConfidence]: String(settings.minConfidence),
    [CHAPTER_SETTING_KEYS.writeFile]: String(settings.writeFile),
    [CHAPTER_SETTING_KEYS.pushAbs]: String(settings.pushAbs),
  };
  await prisma.$transaction(Object.entries(values).map(([key, value]) =>
    prisma.configuration.upsert({ where: { key }, update: { value }, create: { key, value } })));
}
