# Multi-library (Audiobookshelf, fork)

**Status:** ✅ Implemented (fork, branch `feat/multi-library`) | Requests go to the main library or an extra Audiobookshelf library
**Tests:** tests/multi-library/ (target-libraries, guards, post-import-scan, create-request.route, request-with-torrent.route), tests/lib/library-view/multi-library.test.ts

## Overview
Upstream RMAB delivers every book to one Audiobookshelf library (`audiobookshelf.library_id` + `media_dir`). The fork adds extra libraries (e.g. Kids, Shared): the requester picks one, RMAB writes the book into that library's folder and scans that library.

## Key Details
- **Config:** `audiobookshelf.extra_libraries` = JSON `[{ id, name, mediaDir }]` (max 10); `audiobookshelf.library_name` = main library display name. Parsed by `parseExtraLibraries` (malformed entries dropped, never throws).
- **Resolver:** `src/lib/services/library/target-libraries.ts` (`getTargetLibraries`, `resolveTargetLibrary`, `mediaDirForLibrary`, `allMediaDirs`). Primary first. Plex mode: the one library, extras ignored.
- **Request field:** `requests.target_library_id` (nullable). NULL = main library; existing rows unchanged. An id no longer configured falls back to the main library (logged). A re-request keeps the replaced request's target unless a new one is sent.
- **Folders:** `mediaDir` is the library's folder as mounted in the RMAB container; Audiobookshelf may see it under another path (path linking is relative to each library's folder).

| Step | Behavior |
|---|---|
| Request | `POST /api/requests` and `POST /api/audiobooks/request-with-torrent` (interactive search) take `targetLibraryId` (validated; unknown → 400). UI picker in the details window, only with 2+ libraries; it applies to Request and interactive search |
| Library page | `GET /api/library?library=<id>` (absent/'' = main). Lists that ABS library's rows plus requests with that target; the main library also shows NULL targets and targets no longer configured. Response `libraries` (2+ only, main id `''`) drives the tab switcher; the choice is in the page URL. Snapshot and merge are cached per library |
| Organize | `getFileOrganizer(request.targetLibraryId)` writes into that folder |
| Scan after import | Audiobook → the target library; ebooks unchanged (ebook/main library) |
| Scheduled scan | Without an explicit library: one scan job per extra library plus the main one |
| Recently added | Every library |
| Request ↔ item link | Per library, relative to that library's folder |
| Delete / cleanup / hard links / bulk import | Extra library folders are media roots; a book is bounded by its own library folder (`SafeLibraryDelete.libraryDir`) |

## API
| Endpoint | Who | Use |
|---|---|---|
| `GET /api/libraries` | signed in (API tokens allowed) | `{ libraries: [{ id, name, primary }] }`; main library id is `''` |
| `GET/PUT /api/admin/settings/audiobookshelf/extra-libraries` | admin | Read / replace `{ primaryName, libraries }` |
| `GET /api/auth/providers` | public | `hasExtraLibraries` (pages skip `/api/libraries` when false) |

PUT refuses: no main library chosen, non-Audiobookshelf mode, duplicate/main id, missing or unwritable folder, folder overlapping the main library, the download folder or another extra library, filesystem root.

## Setup
1. Create the library in Audiobookshelf (book type) on its own folder.
2. Mount that folder into the RMAB container (e.g. host `/srv/kids` → `/media/kids`).
3. Settings → Library → Extra libraries → Add library: pick it, enter `/media/kids`, Save libraries.

## Critical Issues
- Leave **Trigger library scan after import** off while the Audiobookshelf watcher is on: both firing at once can make ABS add the same folder twice (seen in testing; upstream ABS race).
- Ebooks always use the main/ebook library.

## Related: [phase3/file-organization.md](../phase3/file-organization.md), [settings-pages.md](../settings-pages.md), [integrations/premiumize.md](../integrations/premiumize.md)
