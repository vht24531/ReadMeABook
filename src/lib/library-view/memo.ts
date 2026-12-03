/**
 * Component: Library view merged-entries memo (Load 2 + merge + query, reused while both versions hold)
 * Documentation: documentation/features/library-view.md
 *
 * The merged entries depend on the row snapshot and the qualifying requests only, never on the
 * viewer, so one copy serves every caller while the snapshot object and the requests version
 * (libraryRequestsVersion, read before the requests load) are unchanged. A request change moves
 * that version, so the very next call merges again. Filtered/sorted results are memoized per
 * query key on the same copy. Gating happens later, per viewer, in enrich.ts and serialize.ts.
 */

import { QUERY_MEMO_SIZE } from './constants';
import { loadDurations, loadLibraryRequests } from './loader';
import { applyDurations, mergeLibrary, requestOnlyAsins, type PreparedLibrary } from './merge';
import { computeQuery, queryKey, type LibraryFilters, type LibrarySortSpec, type QueryCore } from './query';
import type { LibraryEntry, RequestRecord } from './types';

export interface MergedLibrary {
  prepared: PreparedLibrary;
  requestsVersion: string;
  /** Multi-library (fork): whose requests were merged (null = main library's: target NULL or unknown) */
  requestsOf: RequestScope;
  entries: LibraryEntry[];
  /** Every request-only duration loaded (the duration sort needs them all). */
  allDurations: boolean;
  /** Request-only entries whose duration was already looked up. */
  durationLooked: Set<string>;
  queries: Map<string, QueryCore>;
}

/**
 * Multi-library (fork): which requests belong to the shown library. The main library takes every
 * request whose target is not one of the extra libraries (NULL, or a library removed since);
 * an extra library takes exactly its own.
 */
export interface RequestScope {
  extraId: string | null;
  extraIds: readonly string[];
}

const MAIN_SCOPE: RequestScope = { extraId: null, extraIds: [] };

export function requestInScope(request: RequestRecord, scope: RequestScope): boolean {
  const target = request.targetLibraryId ?? null;
  if (scope.extraId) return target === scope.extraId;
  return !target || !scope.extraIds.includes(target);
}

function scopeKey(scope: RequestScope): string {
  return scope.extraId ? `extra:${scope.extraId}` : `main:${[...scope.extraIds].sort().join(',')}`;
}

/** One merged copy per library (main + up to 10 extras), each reused while its inputs hold. */
const memos = new Map<string, MergedLibrary>();
const pendings = new Map<string, { prepared: PreparedLibrary; version: string; promise: Promise<MergedLibrary> }>();

/** The merged entries for this snapshot and requests version; concurrent misses share one merge. */
export async function getMergedLibrary(prepared: PreparedLibrary, requestsVersion: string, scope: RequestScope = MAIN_SCOPE): Promise<MergedLibrary> {
  const key = scopeKey(scope);
  const memo = memos.get(key);
  if (memo && memo.prepared === prepared && memo.requestsVersion === requestsVersion) return memo;
  const pending = pendings.get(key);
  if (pending && pending.prepared === prepared && pending.version === requestsVersion) return pending.promise;

  const promise: Promise<MergedLibrary> = loadLibraryRequests().then((requests) => {
    const merged: MergedLibrary = {
      prepared,
      requestsVersion,
      requestsOf: scope,
      entries: mergeLibrary(prepared, requests.filter((r) => requestInScope(r, scope))),
      allDurations: false,
      durationLooked: new Set(),
      queries: new Map(),
    };
    // A merge started later (newer version or snapshot) owns the memo; an older one finishing late does not.
    if (pendings.get(key)?.promise === promise) {
      memos.set(key, merged);
      pendings.delete(key);
    }
    return merged;
  });
  pendings.set(key, { prepared, version: requestsVersion, promise });
  promise.catch(() => {
    if (pendings.get(key)?.promise === promise) pendings.delete(key);
  });
  return promise;
}

/** Does this sort order by duration (author grouping orders by author and title instead)? */
function sortsByDuration(spec: LibrarySortSpec): boolean {
  return spec.sort === 'duration' && spec.group !== 'author';
}

/** The filtered, faceted, sorted result for one query key (LRU of QUERY_MEMO_SIZE per merged copy). */
export async function queryCoreFor(merged: MergedLibrary, filters: LibraryFilters, spec: LibrarySortSpec): Promise<QueryCore> {
  if (sortsByDuration(spec) && !merged.allDurations) {
    applyDurations(merged.entries, await loadDurations(requestOnlyAsins(merged.entries)));
    merged.allDurations = true;
  }
  const key = queryKey(filters, spec);
  const hit = merged.queries.get(key);
  if (hit) {
    merged.queries.delete(key);
    merged.queries.set(key, hit);
    return hit;
  }
  const core = computeQuery(merged.entries, filters, spec);
  merged.queries.set(key, core);
  if (merged.queries.size > QUERY_MEMO_SIZE) merged.queries.delete(merged.queries.keys().next().value!);
  return core;
}

/** Durations for the request-only books on this page that were not looked up yet. */
export async function fillPageDurations(merged: MergedLibrary, page: LibraryEntry[]): Promise<void> {
  if (merged.allDurations) return;
  const todo = page.filter((e) => !e.inLibrary && e.durationMinutes == null && !merged.durationLooked.has(e.id));
  const asins = requestOnlyAsins(todo);
  if (asins.length > 0) applyDurations(todo, await loadDurations(asins));
  for (const entry of todo) merged.durationLooked.add(entry.id);
}

/** Drop the memo (tests). */
export function resetLibraryMemo(): void {
  memos.clear();
  pendings.clear();
}
