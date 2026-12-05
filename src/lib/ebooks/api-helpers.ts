/**
 * Component: Ebook downloads, API helpers (fork)
 * Documentation: documentation/features/ebook-downloads.md
 */

import { prisma } from '@/lib/db';
import { resolveDownloadAccess } from '@/lib/utils/permissions';
import { expiresAt } from './download';
import { EBOOK_SOURCE_LABELS, type EbookSourceId } from './types';

export interface EbookDownloadView {
  id: string;
  title: string;
  author: string;
  format: string;
  sizeBytes: number | null;
  language: string | null;
  year: number | null;
  coverUrl: string | null;
  source: string;
  sourceLabel: string;
  status: string;
  progress: number;
  errorMessage: string | null;
  createdAt: string;
  completedAt: string | null;
  expiresAt: string | null;
  user?: { id: string; name: string };
}

type Row = {
  id: string;
  title: string;
  author: string;
  format: string;
  sizeBytes: number | null;
  language: string | null;
  year: number | null;
  coverUrl: string | null;
  source: string;
  status: string;
  progress: number;
  errorMessage: string | null;
  createdAt: Date;
  completedAt: Date | null;
  user?: { id: string; plexUsername: string } | null;
};

export function toView(r: Row, retentionDays: number): EbookDownloadView {
  const exp = r.status === 'ready' ? expiresAt(r.completedAt, retentionDays) : null;
  return {
    id: r.id,
    title: r.title,
    author: r.author,
    format: r.format,
    sizeBytes: r.sizeBytes,
    language: r.language,
    year: r.year,
    coverUrl: r.coverUrl,
    source: r.source,
    sourceLabel: EBOOK_SOURCE_LABELS[r.source as EbookSourceId] ?? r.source,
    status: r.status,
    progress: r.progress,
    errorMessage: r.errorMessage,
    createdAt: r.createdAt.toISOString(),
    completedAt: r.completedAt ? r.completedAt.toISOString() : null,
    expiresAt: exp ? exp.toISOString() : null,
    ...(r.user ? { user: { id: r.user.id, name: r.user.plexUsername } } : {}),
  };
}

/** Whether the user may download files to their device (same rule as audiobook downloads) */
export async function userHasDownloadAccess(userId: string): Promise<boolean> {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { role: true, downloadAccess: true } });
  if (!u) return false;
  return resolveDownloadAccess(u.role ?? 'user', u.downloadAccess ?? null);
}

/** Admins see every download; users only their own */
export function ownerFilter(user: { id: string; role: string }, id?: string): Record<string, unknown> {
  return { ...(id ? { id } : {}), ...(user.role === 'admin' ? {} : { userId: user.id }) };
}
