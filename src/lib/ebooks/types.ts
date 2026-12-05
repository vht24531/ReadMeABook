/**
 * Component: Ebook sources, shared types (fork)
 * Documentation: documentation/features/ebook-downloads.md
 */

export type EbookSourceId = 'zlibrary' | 'libgen';

export const EBOOK_SOURCE_IDS: readonly EbookSourceId[] = ['zlibrary', 'libgen'] as const;

export const EBOOK_SOURCE_LABELS: Record<EbookSourceId, string> = {
  zlibrary: 'Z-Library',
  libgen: 'Library Genesis',
};

/** Formats a user can ask for; 'any' keeps every format */
export const EBOOK_FORMATS = ['epub', 'pdf', 'mobi', 'azw3', 'fb2'] as const;
export type EbookFormat = (typeof EBOOK_FORMATS)[number];

/** Source-specific handle to fetch one file again later */
export type EbookSourceRef =
  | { id: number; hash: string }
  | { md5: string };

/** One downloadable file found by a source */
export interface EbookCandidate {
  source: EbookSourceId;
  ref: EbookSourceRef;
  title: string;
  author: string;
  /** Lower-case file extension without the dot */
  format: string;
  sizeBytes?: number;
  language?: string;
  year?: number;
  publisher?: string;
  coverUrl?: string;
  /** ISBNs (and sometimes an ASIN) the source lists for this file */
  identifiers: string[];
  /** MD5 of the file when the source tells it (used to merge duplicates across sources) */
  md5?: string;
}

export interface EbookSearchQuery {
  query: string;
  /** Wanted formats; empty = any */
  formats?: string[];
  /** Language name (e.g. 'english'); empty = any */
  language?: string;
  limit?: number;
}

/** A downloaded file in memory-light form: a stream plus what the server said about it */
export interface EbookFileResponse {
  body: ReadableStream<Uint8Array>;
  /** Content-Length when the server sent one */
  sizeBytes?: number;
  /** File name from Content-Disposition, when present */
  fileName?: string;
  contentType?: string;
}

/** Remaining downloads for sources with a daily limit */
export interface EbookQuota {
  used: number;
  limit: number;
}

export class EbookSourceError extends Error {
  constructor(
    message: string,
    /** auth: credentials refused; quota: daily limit reached; notfound: file gone; network: retry may help */
    public readonly kind: 'auth' | 'quota' | 'notfound' | 'network' | 'config' | 'other' = 'other'
  ) {
    super(message);
    this.name = 'EbookSourceError';
  }
}

export interface EbookSource {
  id: EbookSourceId;
  search(q: EbookSearchQuery, signal?: AbortSignal): Promise<EbookCandidate[]>;
  open(ref: EbookSourceRef, signal?: AbortSignal): Promise<EbookFileResponse>;
}
