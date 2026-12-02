# Upload delivery to Audiobookshelf (fork)

**Status:** ✅ Implemented (fork) | Audiobookshelf mode only

RMAB delivers finished books to Audiobookshelf over the network, through Audiobookshelf's own upload
API, instead of writing into a folder that both containers share. RMAB and Audiobookshelf can then
run on different machines or containers with no shared storage.

## Setting

Settings → Audiobookshelf → **How books reach Audiobookshelf**

| Mode | What happens |
|---|---|
| Shared folder (default) | Upstream behaviour: RMAB writes into the library folder, which Audiobookshelf also mounts. |
| Upload over the network | RMAB organizes the book into its own local folder (`media_dir`), uploads it, checks it arrived, deletes its copy. |

Option: **Keep RMAB's copy after the upload** (off by default).

Config keys: `audiobookshelf.delivery_mode` (`folder` / `upload`), `audiobookshelf.delivery_keep_local`.

The API key's Audiobookshelf user needs **Upload** (and **Delete**, so deleting a request can remove
the book again). Saving upload mode is refused when the key has no Upload permission.

## Flow (job `deliver_to_abs`, one at a time)

1. Import as usual into `media_dir` (or the extra library's local folder): tags, cover, OPF, merge.
2. Chapters (if on) run next and write into the local file; the upload is queued when that job ends.
   With chapters off the upload is queued right after the import.
3. Target: the library's first folder in Audiobookshelf, path `<folder>/<author>/[<series>/]<title>`,
   names cleaned like Audiobookshelf's `sanitizeFilename`. The layout follows RMAB's local path
   (path template), so `{author}/{title} {asin}` gives `Author/Title ASIN`.
4. If that folder already exists in Audiobookshelf the upload is refused (never overwrites), unless it
   is this request's own earlier unconfirmed upload.
5. `POST /api/upload` as one streamed multipart request (fixed Content-Length, constant memory),
   progress saved on the request every 3 s.
6. Verify: Audiobookshelf answers 200 even if a file failed to save, and adds the item only when its
   watcher (~10-15 s) or a scan sees it. RMAB polls the library's newest items for the item at that
   path and accepts it only when **every uploaded file is there with the same size**. After 1 minute
   without the item it asks for one library scan; it gives up after 10 minutes.
7. Done: the book is linked to the item (`absItemId`), the request goes `downloaded → available`
   (one notification), requester tag / Explicit flag are written, then the uploaded files are deleted
   from the local folder (files that were not uploaded stay) along with emptied folders up to the
   library root.

Failures keep the local copy and leave the request `downloaded` with the reason on its card.
Connection problems and 5xx answers retry automatically 3 times (2 min apart); refusals (403, 404,
existing folder) don't. Admins have **Retry** on the card.

## Stored data

- `audiobooks.abs_upload` (JSON): `{ itemId, libraryId, path, files: [{ name, size }] }` — what RMAB
  uploaded. Left out of every query by default (Prisma `omit`), like `library_asin`.
- `requests.delivery_job` (JSON): state (`queued` / `uploading` / `verifying` / `done` / `failed`),
  step, progress, bytes, Audiobookshelf path, message. Shown on the request card.

## Delete, replace, library changes

- **Delete request:** removes the uploaded files through Audiobookshelf, only while they are still
  what RMAB uploaded (item at the recorded path, each file at the recorded size). Nothing else in that
  item: the whole item is deleted (`?hard=1`). Files added later by someone else: only RMAB's files go
  (`DELETE /api/items/:id/file/:ino`). A changed file, a moved item, no Delete permission or no
  answer: nothing is removed and the reason is reported. A kept local copy is removed too.
- **Replace (reported issue):** the same removal before the new download.
- **Item removed in Audiobookshelf:** the library scan clears `abs_upload` with the link.
- **Chapters:** a list in review can still be applied (pushed to Audiobookshelf); regenerating needs
  the files, so it is offered only while RMAB has a local copy.

## Extra libraries

In upload mode an extra library needs no folder: RMAB stages its books in
`/app/cache/staging/<library id>` (env `UPLOAD_STAGING_DIR`) and uploads them to that library.

## Files

- `src/lib/services/audiobookshelf/upload.ts` — upload client, name cleaning, local file list
- `src/lib/services/audiobookshelf/upload-verify.ts` — item lookup and file comparison
- `src/lib/services/audiobookshelf/upload-delete.ts` — removal for delete/replace
- `src/lib/services/audiobookshelf/delivery-settings.ts`, `delivery-queue.ts`
- `src/lib/processors/deliver-to-abs.processor.ts`, `deliver-to-abs-finish.ts`
- `src/app/api/admin/settings/audiobookshelf/delivery/route.ts`, `src/app/api/admin/requests/[id]/delivery/route.ts`
- `src/app/admin/settings/tabs/LibraryTab/DeliveryModeSection.tsx`, `src/components/requests/DeliveryStatus.tsx`
- Tests: `tests/abs-upload/*`
