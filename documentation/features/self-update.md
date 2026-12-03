# In-place updates, backup and restore (fork)

**Status:** ✅ Implemented (fork). Admin → Settings → **System**.

## What it does

- **Update:** installs the fork's newest release build into the running container (no new container,
  no image pull). Settings, users, requests, the `.secrets` file, Prowlarr's data, downloads and books
  are kept. Meant for the Proxmox LXC, where a container can't be recreated from a new image without
  losing its data. In Docker, pull the new image instead (the tab says so); an in-place update is lost
  when Docker recreates the container.
- **Go back to the previous version:** puts the files and the database from right before the last
  update back.
- **Download backup / Restore backup:** one `.tar.gz` with the database dump, `.secrets` (the keys that
  decrypt the stored API keys) and the bundled Prowlarr's `config.xml` + `prowlarr.db` (indexers).
  No books, downloads or covers. Restore replaces all current data; it also works in a new container
  created from a newer image (the schema is updated after the restore).

CLI inside the container (as root, e.g. `pct exec 120 -- rmab-maint status`):
`rmab-maint status | update | rollback | backup <file> | restore <file>`.

## How it works

The app runs as an unprivileged user and can't replace its own files. A root helper
(`/usr/local/bin/rmab-maint`, from `docker/unified/maintenance.js`, supervisord program
`maintenance`) does the work.

- **Request:** the admin API writes `/app/config/maintenance/request.json` (`{ action }` only:
  `update`, `rollback`, `backup`, `restore`). The helper reads it without following symlinks and takes
  nothing else from it: an update always installs the latest release, never a chosen one.
- **Status:** `/app/.update/status.json` (root-owned, world-readable): state, step, download progress,
  log, last error, whether a rollback is possible, heartbeat (every minute; the app treats the helper as
  missing after 3 minutes without one).
- **Releases:** every push to the fork's `main` publishes a GitHub release `build-YYYYMMDD-<commit>`
  (workflow `fork-image.yml`, job `release`) with:
  - `manifest.json`: commit, build date, what the build needs (`requires`: arch, Debian codename,
    Node major, PostgreSQL major, helper version, list of Debian packages), sha256 + size of each asset,
    versions of the big components
  - `app.tar.gz`: `/app` (without `config`, `cache`, `.update`), `/entrypoint.sh`, supervisord config,
    `whisper-cli`, `rmab-maint`
  - `prowlarr.tar.gz`, `ffmpeg.tar.gz`: installed only when their version changed
  Built by `dockerfile.unified --target release` from the same stages as the image.

### Update steps

1. Fetch the latest release; stop if it's the installed commit or not newer (build date).
2. Compatibility: everything in `requires` must match this container (same arch, Debian release, Node
   major, PostgreSQL major, every Debian package present, helper version not newer). Otherwise it refuses
   ("Use Backup → new container → restore"): system libraries can't be updated in place.
3. Disk check, download with curl, size + sha256 against the manifest.
4. Unpack into `/app/.update/stage`, check the unpacked build is the release's commit.
5. Stop the app (and Prowlarr if it changes), `pg_dump` the database to `/app/.update/rollback/db.dump`.
6. Swap: each top-level entry of `/app` (and each system file) is moved to `/app/.update/rollback/files`
   and the new one moved in, one rename per entry. Every step is written to a journal first.
7. `db-migrate.sh` strict (schema push + data migrations; a failure rolls back).
8. Start, then wait until `/api/version` reports the new commit. A version that crash-loops is detected
   from new `app-start.sh` processes (3 restarts) in about 5 s; otherwise the timeout is 4 minutes.
9. Any failure in 6–8: files back from the journal, database restored from the dump, old version
   started. The status says "Rolled back to <commit>; nothing was lost."

An update interrupted by a container stop or power loss (journal says `installing`) is undone by the
entrypoint on the next start, before the schema step, while the temporary PostgreSQL runs.

The app reads its version from `/app/build-manifest.json` (`app-start.sh` exports `APP_VERSION`,
`GIT_COMMIT`, `BUILD_DATE` from it), since the image's environment keeps the original version.

### Backup / restore

- Backup: `pg_dump -Fc`, `.secrets`, Prowlarr's `config.xml` and `prowlarr.db` (Prowlarr stopped for
  the copy so its SQLite file is whole). Built in the root-only `/app/.update`, then renamed to
  `/app/config/maintenance/backup.tar.gz` for the download.
- Restore checks the archive listing: only the known files, regular files only, no duplicates, at most
  4 GB. `.secrets` values must look like base64 keys. Before restoring, the current data is saved to
  `/app/.update/before-restore.tar.gz`. The database is replaced (`DROP SCHEMA public CASCADE` +
  `pg_restore --single-transaction`), the backup's JWT and encryption keys replace this container's
  (its database password is kept), Prowlarr's files are replaced, then the schema is updated and the
  app restarted.

## API (admin only)

| Route | |
|---|---|
| `GET /api/admin/system/update[?check=0]` | installed build, latest release, `updateAvailable`, helper status |
| `POST /api/admin/system/update` `{action:'update'\|'rollback'}` | 202, queued |
| `POST /api/admin/system/backup` | 202, backup started |
| `GET /api/admin/system/backup?download=1` | the backup file |
| `PUT /api/admin/system/backup` (body = archive) | 202, restore started (gzip only, ≤ 4 GB) |

## Files

- `docker/unified/maintenance.js` (helper), `docker/unified/db-migrate.sh`, `entrypoint.sh`
  (interrupted-update recovery), `app-start.sh` (version), `supervisord.conf` (program + socket)
- `src/lib/services/maintenance/maintenance.service.ts`, `src/app/api/admin/system/*`
- `src/app/admin/settings/tabs/SystemTab/SystemTab.tsx`
- Tests: `tests/docker/maintenance-helper.test.ts`, `tests/api/admin-system-update.routes.test.ts`

## Limits

- Containers created from images before this feature have no helper: move to a new container once
  (backup isn't available there either, see the setup guide's "Moving to a new container").
- A release that needs other system packages (new Debian, Node or PostgreSQL major) can't be installed
  in place; the tab says so. Then: Backup → new container from the new image → Restore.
- One rollback step (the version right before the last update).
