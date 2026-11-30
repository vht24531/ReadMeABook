/**
 * Component: Premiumize Local Paths
 * Documentation: documentation/integrations/premiumize.md
 *
 * Safe local names for cloud transfers and the files inside them. Cloud names are
 * untrusted: every segment is sanitized and a result must stay inside its root.
 */

import path from 'path';

const UNSAFE = /[<>:"/\\|?*\u0000-\u001f\u007f]/g;
const MAX_SEGMENT = 180;

/** One path segment: unsafe characters replaced, no leading/trailing dots or spaces, never `.`/`..` */
export function safeSegment(name: string, fallback: string): string {
  const cleaned = name.replace(UNSAFE, '_').replace(/\s+/g, ' ').trim().replace(/^[.\s]+|[.\s]+$/g, '');
  const cut = cleaned.length > MAX_SEGMENT ? cleaned.slice(0, MAX_SEGMENT).trim() : cleaned;
  return cut && cut !== '.' && cut !== '..' ? cut : fallback;
}

/** A relative cloud path (`Folder/Disc 1/01.mp3`) as safe segments; empty segments dropped */
export function safeRelativePath(relative: string, fallback: string): string {
  const parts = relative.split(/[\\/]+/).filter(Boolean).map((p, i) => safeSegment(p, `${fallback}-${i}`));
  return parts.length > 0 ? path.join(...parts) : fallback;
}

/** `root/relative`, or null when the result would leave `root` */
export function joinInside(root: string, relative: string): string | null {
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(resolvedRoot, relative);
  return target === resolvedRoot || target.startsWith(resolvedRoot + path.sep) ? target : null;
}
