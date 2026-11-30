# Premiumize (Cloud Torrent Client)

**Status:** ✅ Implemented (fork) | Premiumize as the torrent client, cache-aware ranking, cloud-to-local copy
**Tests:** tests/integrations/premiumize/ (api, helpers, local-copy, premiumize.service, cache-ranking, lifecycle; live.test.ts opt-in)

## Overview
Premiumize replaces a local torrent client. A grabbed release becomes a Premiumize cloud transfer (instant when cached), RMAB copies the finished files into `download_dir`, then the normal organize/import runs. Search marks and boosts releases Premiumize already has cached (Torrentio-style).

## Key Details
- **Type:** `premiumize`, protocol `torrent`, cloud client (`isCloudClient()` in `download-client.interface.ts`). One torrent client at a time, like the others.
- **Config:** `DownloadClientConfig` with `password` = API key (encrypted like every client password), `url` optional (default `https://www.premiumize.me`), `category` = cloud folder name (default `readmeabook`), `premiumize` = settings below.
- **Auth:** `Authorization: Bearer <key>` header only, never in a URL or log.
- **Download ID:** Premiumize transfer ID. `torrentHash` on DownloadHistory = v1 info hash.

### Settings (`premiumize` field, `src/lib/integrations/premiumize/settings.ts`)
| Key | Default | Meaning |
|---|---|---|
| `cachedOnly` | false | Automatic search grabs only cached torrents; none cached → request goes `awaiting_search` (retried later). Interactive search unaffected |
| `cacheBonus` | 50 | % of base score added to a cached release (0-100) |
| `lookupLimit` | 6 | Top-ranked torrents without a hash in the indexer result whose release page is fetched for it (1-20). Results with a known hash (most public trackers) are always all checked |
| `cleanupCloud` | true | Delete cloud transfer + files after a verified import |

### Cache-aware ranking (`cache-ranking.ts`, `search-hook.ts`)
- Runs after `rankTorrents` in automatic search, interactive search and admin torrent search, only when the enabled torrent client is Premiumize. Never throws: any failure → ranking unchanged.
- Hash per result: indexer `infoHash` → magnet `downloadUrl`/`guid` → follow the download link (`resolveTorrentSource`, shared fetcher, Prowlarr key scoped). AudioBook Bay gives no hash in results, so each lookup is one page fetch; concurrency 2, 15 s timeout each, results cached in memory 24 h.
- One `/cache/check` call (batched by 100), each distinct hash once: the same torrent from two indexers always gets the same state. Cached → `premiumizeCache: 'cached'` + bonus modifier `Cached on Premiumize (+N%)`, re-sorted. Others `uncached`, or `unknown` (not checked / no hash).
- UI: `PremiumizeCacheBadge` in interactive search rows (⚡ Cached / Not cached).

### Download lifecycle (`premiumize.service.ts`)
| Cloud status | RMAB status | Progress |
|---|---|---|
| queued | queued | 0 |
| running | downloading | cloud × 0.5 |
| finished/seeding, copying | downloading | 0.5 + copy × 0.5 |
| copy done | completed (`downloadPath` = local folder) | 1 |
| error, or copy failed 5× | failed (`errorMessage`) | — |

- **Add:** resolve source → reuse a live transfer RMAB made for the same hash (retry-safe) → else `transfer/create` into the category folder (created once at cloud root).
- **Copy (`local-copy.ts`, `copy-jobs.ts`):** started by the monitor poll once the cloud transfer finishes; runs in the background. Single-file (`file_id` → `item/details`) or folder walk (`folder_id`, depth ≤ 10). Each file → `<name>.partial`, HTTP Range resume, 120 s idle timeout, size check, rename. Complete files skipped on restart. Names sanitized (`paths.ts`), every target must stay inside the transfer folder.
- **Local folder:** `<download_dir>/<transfer name>`; taken → `<name> [<id8>]`.
- **State (`state.ts`):** `<download_dir>/.rmab-premiumize/<transferId>.json` (hash, local folder, done, bytes); atomic writes. A finished copy still reports `completed` after the cloud transfer is gone.
- **After import:** organize cleanup always plans removal of the local copy for cloud clients (`planDownloadCleanup`, no remove-after-processing switch needed; path + verified-evidence guards unchanged), then `postProcess` deletes the cloud transfer when `cleanupCloud`.
- **Seeding cleanup:** skips cloud clients (soft-deleted requests are hard-deleted at once).
- **Cancel / request delete:** cloud downloads are removed finished or not (never kept "for seeding").
- **Pause/resume, categories:** no-ops (Premiumize has neither).

### Errors (`api.ts`)
- Every endpoint answers HTTP 200; `status:"error"` + `code` → `PremiumizeApiError` with `kind`: `transient` (`transient_error`, `link_generation_failed`, `service_down`, `rate_limit_reached`; carries `code: ETIMEDOUT` so Bull retries), `quota` (`account_limit_reached`, `service_limit_reached`, `semi_permanent_error`), else `permanent`.
- `not_found` on delete is ignored.

## API Used
| Endpoint | Use |
|---|---|
| GET /api/account/info | Test connection (premium until, fair use %) |
| POST /api/cache/check `items[]` | Cache status (hash or magnet) |
| POST /api/transfer/create `src`, `folder_id` | Magnet/URL, or .torrent multipart |
| GET /api/transfer/list | Status polling, probe |
| POST /api/transfer/delete `id` | Removes transfer and its cloud files |
| GET /api/folder/list, POST /api/folder/create | Category folder, folder walk |
| GET /api/item/details | Link + size of a single-file transfer |

## Critical Issues
- Uncached transfers spend fair-use quota (shown by Test Connection); `cachedOnly` avoids that.
- Path helper lists no Premiumize entry: RMAB writes the files itself, no second container.
- Live test: `PREMIUMIZE_LIVE_KEY_FILE=<file> npx vitest run tests/integrations/premiumize/live.test.ts` (skipped otherwise).

## Related: [phase3/download-clients.md](../phase3/download-clients.md), [phase3/ranking-algorithm.md](../phase3/ranking-algorithm.md), [phase3/file-organization.md](../phase3/file-organization.md)
