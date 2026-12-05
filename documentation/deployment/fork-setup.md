# ReadMeABook fork: installation and setup

This fork of [ReadMeABook](https://github.com/kikootwo/ReadMeABook) adds:

- **Premiumize** as a download client (cached-release detection, cloud downloads)
- **Upload delivery**: books are sent to Audiobookshelf over its API; no shared folder or mount needed
- **Multiple Audiobookshelf libraries** (e.g. "Adults" and "Kids"), chosen per request
- **Chapter generation** (Audible chapter lists, optional local speech-to-text)
- **Bundled Prowlarr** inside the same container
- **In-place updates, rollback, backup and restore** (Admin → Settings → System)

Image: `ghcr.io/vht24531/readmeabook` (public, amd64). It is the upstream all-in-one container
(app + PostgreSQL + Redis) plus the features above. Upstream documentation applies to everything else.

Placeholders used below:

| Placeholder | Meaning |
|---|---|
| `<ctid>` | Proxmox container ID chosen for ReadMeABook |
| `<rmab-ip>` | ReadMeABook container's IP address |
| `<abs-url>` | Audiobookshelf URL as reachable from the ReadMeABook container, e.g. `http://<abs-ip>:13378` |
| `<cidr>`, `<gateway>`, `<dns>` | Network settings of the target LAN |
| `<node>` | Proxmox node name |

---

## 1. Architecture

| Inside the ReadMeABook container | Port |
|---|---|
| ReadMeABook web UI | 3030 |
| Prowlarr (indexer search) | 9696 |
| PostgreSQL, Redis, speech-to-text | internal only |

External: an existing **Audiobookshelf** (no changes, no new mounts) and **Premiumize** (API key).

Flow of a request: Premiumize downloads the release in the cloud → ReadMeABook copies it to its own
disk → organizes, tags and adds chapters → **uploads it to Audiobookshelf** through Audiobookshelf's
upload API → verifies that every file arrived → deletes its local copy. The container's disk only
holds books in progress.

Alternatives: Prowlarr in its own container (*Appendix B*); a shared folder instead of uploads
(*Appendix A*).

---

## 2. Requirements

| Item | Notes |
|---|---|
| Audiobookshelf | Running and reachable from the ReadMeABook container. |
| Audiobookshelf API key | Its user needs **Upload**, **Update** and **Delete** permissions (see below). |
| Premiumize | Premium account; API key from https://www.premiumize.me/account |
| Resources | 1 vCPU, 2 GB RAM, 24 GB disk. |
| Proxmox (option A) | Proxmox VE 9.1 or newer (OCI application containers). |

**Audiobookshelf API key** (Audiobookshelf → Settings):

1. **Users → Add user** (e.g. `rmab`, type *User*), or use an admin. Permissions: **Can Download**,
   **Can Update**, **Can Delete**, **Can Upload**; access to the libraries ReadMeABook fills.
   - Upload: delivery of books.
   - Update: chapters, requester tags, Explicit flag.
   - Delete: deleting a request also removes the book (only files ReadMeABook uploaded, and only while unchanged).
2. **API Keys → Add API Key** for that user.

---

## 3. Installation

### Option A: Proxmox LXC from the OCI image

Proxmox runs the image as an *application container* (tech preview in Proxmox), without Docker.

**3A.1 Pull the image.** Node → `local` storage → **CT Templates** → **Pull from OCI Registry**:

```
ghcr.io/vht24531/readmeabook:sha-662b479
```

Or from the Proxmox shell:

```bash
pvesh create /nodes/<node>/storage/local/oci-registry-pull --reference ghcr.io/vht24531/readmeabook:sha-662b479
pveam list local     # shows the template's exact name
```

Pin a `sha-…` tag rather than `latest`, so the template name records the version. Newer versions are
installed in place (section 7); the template is only used once.

**3A.2 Create the container.** Use a static IP so `PUBLIC_URL` can be set before the first start:

```bash
systemd-run --unit=create-ct<ctid> --collect --wait \
  pct create <ctid> local:vztmpl/readmeabook_sha-662b479.tar \
  --hostname readmeabook --unprivileged 1 \
  --cores 1 --memory 2048 --swap 1024 \
  --rootfs local-lvm:24 \
  --net0 name=eth0,bridge=vmbr0,ip=<rmab-ip>/<cidr>,gw=<gateway> \
  --nameserver <dns>
```

- `systemd-run` keeps the task alive if the browser shell closes. A plain `pct create` started from the
  web console is killed when the console session ends and leaves the container locked
  (`CT is locked (create)`); clean up with `pct unlock <ctid>; pct destroy <ctid>`.
- `--nameserver` gives the container working DNS (needed for metadata, indexers, Premiumize and updates).
- **Unprivileged** must stay on: Proxmox cannot create privileged containers from OCI images.
- The web UI's **Create CT** wizard works too (template: the pulled image).

Data lives on the container's own disk; no mount points are needed:

| Path in the container | Contents |
|---|---|
| `/app/config` | settings, `.secrets` (key that encrypts stored API keys), Prowlarr data, speech model |
| `/var/lib/postgresql/data` | database (users, requests) |
| `/var/lib/redis` | job queue |
| `/app/cache` | covers, staging for uploads |
| `/downloads` | downloads in progress |
| `/media/audiobooks` | organized books waiting for upload |

Disk sizing: largest expected book × 2 (download + organized copy) × parallel downloads, plus ~5 GB.
Grow later with `pct resize <ctid> rootfs +10G`.

**3A.3 Environment.** Before the first start:

```bash
pct set <ctid> --env PUBLIC_URL=http://<rmab-ip>:3030
```

(or container → **Options → Environment**). Read at start; restart the container after changing it.
Optional: `BUNDLED_PROWLARR=false` for an external Prowlarr. Several variables are separated by
commas: `--env PUBLIC_URL=…,BUNDLED_PROWLARR=false`.

**3A.4 Start and check:**

```bash
pct start <ctid>
pct console <ctid>                                   # live log (the app logs to the console)
curl -s http://<rmab-ip>:3030/api/health             # {"status":"healthy",…}
pct exec <ctid> -- getent hosts github.com           # prints an address when DNS works
```

The first start takes about a minute (database init, secrets generated into `/app/config/.secrets`).

### Option B: Docker

```yaml
services:
  readmeabook:
    image: ghcr.io/vht24531/readmeabook:latest
    container_name: readmeabook
    restart: unless-stopped
    stop_grace_period: 90s
    ports: ["3030:3030", "9696:9696"]   # 9696 = bundled Prowlarr UI
    environment:
      PUBLIC_URL: http://<host>:3030
    volumes:
      - ./config:/app/config
      - ./cache:/app/cache
      - ./pgdata:/var/lib/postgresql/data
      - ./redis:/var/lib/redis
      - ./downloads:/downloads
      - ./media:/media          # ReadMeABook's working folder, not the Audiobookshelf library
```

`docker compose up -d`, then open `http://<host>:3030`.

---

## 4. First-run setup wizard

Open `http://<rmab-ip>:3030`.

1. **Backend:** Audiobookshelf.
2. **Audiobookshelf:** `<abs-url>` and the API key → **Test** → **Audiobook library** = the main
   library. Leave **Trigger library scan after import** off.
3. **Authentication** (local accounts) → **admin account**.
4. **Prowlarr:** the bundled instance is detected and its URL and API key are filled in. In a second
   tab, open `http://<rmab-ip>:9696`:
   - set a login (Settings → General → Authentication);
   - **Indexers → Add Indexer**: public indexers such as Knaben, The Pirate Bay, TorrentDownload;
     AudioBook Bay needs a custom definition (section 6);
   - back in the wizard: **Fetch Indexers**, enable them.
5. **Download client: Premiumize** ("Torrent · Cloud"): API key → **Test** (shows "premium until …").
6. **Paths:** `/downloads` and `/media/audiobooks` (defaults). This is ReadMeABook's working folder.
7. **BookDate** (optional) → **Review** → **Finish**.

**Check the delivery mode:** Admin → Settings → **Audiobookshelf** → **How books reach
Audiobookshelf** should be **Upload over the network** (the default for new installs). The page shows
the target path (e.g. *Books go to `/audiobooks/Author/Title` in Audiobookshelf*) and refuses to save
if the API key lacks the Upload permission.

Installs set up before this default (older images) start in *Shared folder* mode: without a shared
folder, books then stay in ReadMeABook and never reach Audiobookshelf (the request card says
*Not in Audiobookshelf yet*). Switch to **Upload over the network** and save; books already
downloaded are uploaded right away.

---

## 5. Features and settings (Admin → Settings)

### 5.1 Delivery to Audiobookshelf

Audiobookshelf tab → **How books reach Audiobookshelf**.

| Setting | Recommended |
|---|---|
| Mode | **Upload over the network** |
| Keep ReadMeABook's copy after the upload | off |

A request is finished only when the book is in Audiobookshelf. Until then the card shows
*Downloaded …* (not *Completed*) and the delivery line: *Not in Audiobookshelf yet: uploads once the
chapters are done* → *Uploading to Audiobookshelf: 45% (380 MB of 840 MB)* → *waiting for
Audiobookshelf to add it* → **In Audiobookshelf ✓**, and the request becomes **Available**.

Behaviour:
- Target folder: `<library folder>/<Author>/<Title ASIN>` (from the path template).
- **No overwrites.** If the folder already exists in Audiobookshelf the upload stops with a message;
  rename or remove the folder there, then press **Retry upload** on the card.
- An upload counts as done only when Audiobookshelf lists **every file at the right size**; until then
  the local copy is kept.
- Audiobookshelf unreachable: 3 automatic retries 2 minutes apart, then **Retry upload** (admins).
- **Deleting a request** removes the uploaded files from Audiobookshelf if they are unchanged; other
  files in that folder are left alone.

### 5.2 Premiumize

Download Client tab → Premiumize → edit.

| Setting | Recommended | Effect |
|---|---|---|
| Only cached releases | on | Only releases Premiumize already holds (instant). Off: uncached releases are fetched by Premiumize first. |
| Cached release bonus | 50–80 % | Ranking preference for cached releases. |
| Releases checked per search | 6 | Release pages fetched to find a hash (releases with a known hash are always checked). |
| Remove from Premiumize after import | on | Deletes the cloud transfer once imported. |

Search results mark cached releases with ⚡ **Cached**.

### 5.3 Multiple libraries

Audiobookshelf tab → **Extra libraries**.

1. Create the library in Audiobookshelf (type *Books*) with its own folder.
2. ReadMeABook: **Add library** → select it → **Save libraries**. With upload delivery no folder is needed.
3. Optional: **Main library display name** (e.g. "Adults").

With two or more libraries:

| Where | What changes |
|---|---|
| Book details (Request) | **Add to: Adults / Kids** above the buttons. The choice applies to both **Request** and **interactive search**. |
| Library page | Tabs at the top switch between libraries. Each tab lists that Audiobookshelf library's books plus the requests aimed at it. The choice is kept in the URL (`?library=…`). |
| Request cards | Show the library each book went to. |

Requests made before a library existed, or aimed at a library that was later removed, appear under the
main library.

### 5.4 Chapters

Audiobookshelf tab → **Chapters**.

| Setting | Recommended |
|---|---|
| Mode | **Audible + speech-to-text** (downloads a 44 MB speech model on first use) or **Audible chapters** (no model) |
| Write chapters into the file on import | on |
| Set the chapters in Audiobookshelf | on |
| Apply automatically from | 80 % |

**When it runs.**

| Mode | Behaviour |
|---|---|
| *Audible chapters* or *Audible + speech-to-text* | Automatically for every imported book. |
| *Off* (default) | Only for requests where an admin ticked **Generate chapters** in the request window (shown next to **Add to** / **Explicit**; applies to **Request** and **interactive search**). The speech-to-text step is skipped in this case (Audible lists and existing chapters only). |

Either way it runs after the download and **before the upload**, so the book reaches Audiobookshelf
with its chapters. One book at a time, one CPU thread, lowest priority; about 2–4 minutes for a long
book on one core. **Generate chapters** / **Regenerate** on a request card runs it later on demand
(only while ReadMeABook still has a copy of the files).

**What it does**, in order:

| Book as imported | Result |
|---|---|
| Single file with **named** chapters | Kept as they are (nothing written). |
| Single file with **generic** chapters ("Chapter 1", "Track 03", "001") | Audible's titles placed on the file's own chapter times when the counts match; otherwise as below. |
| Audible's chapter list fits the audio's pauses | Audible's chapters. |
| Spoken headings ("Chapter twelve…", "Prologue") | Chapters from speech-to-text (mode *Audible + speech-to-text*). |
| Confidence below the threshold | **Chapters need review** on the request card: **Show list** / **Apply**. |

**Interaction with "Auto-merge chapters to M4B"** (Settings → Paths → Library files, an upstream
option): merging runs first, during organizing; chapter generation then works on the merged file.

| Merge setting | Download | Then chapter generation |
|---|---|---|
| on | one file per chapter | Merged into one M4B with one chapter per file, named from the files' tags or names. Real names are kept; generic ones ("Chapter 1", "01", "Track 1") are replaced by Audible's titles on the merged times when the counts match. |
| on/off | already one file | Works on that file (table above). |
| off | several files | Files stay separate. Chapters are computed across all files (each file join counts as a break) and set in Audiobookshelf only; the files are not rewritten. |

Recommended: merge **on** for upload delivery (one file per book uploads faster and plays better on
most clients).

After the upload ReadMeABook no longer has the files, so **Regenerate** is only offered while a local
copy exists.

### 5.5 Ebooks

Settings → **Ebooks**. Standalone ebook downloads from Z-Library and Library Genesis, saved to a
device from the **Ebooks** page; not sent to Audiobookshelf.

1. Create a free account at z-library.sk (needed; about 10 downloads a day).
2. **Sign in** with its e-mail and password (stored as account id + encrypted key, not the password).
   If the sign-in is refused, use **Account id and key** with the `remix_userid` / `remix_userkey`
   cookies from a browser signed in to Z-Library.
3. Tick **Ebook downloads → On**, set **Keep files for (days)** (default 30; 0 = until deleted), save.
4. **Test sources** should show both sources working.

Library Genesis (no account, no limit) is searched together with Z-Library and tried first when it has
the same file. Files live in the container under `/app/config/ebooks`; they are not part of the
System backup file. Details: `documentation/features/ebook-downloads.md`.

---

## 6. Indexers: AudioBook Bay

AudioBook Bay is not in Prowlarr's built-in list (removed at the site's request). A community
definition adds it: https://github.com/jpdexter101-lang/abb-torznab (`prowlarr/audiobook-bay.yml`,
third-party; review before use).

Bundled Prowlarr, from the Proxmox shell:

```bash
pct exec <ctid> -- sh -c 'mkdir -p /app/config/prowlarr/Definitions/Custom && \
  curl -fsSL -o /app/config/prowlarr/Definitions/Custom/audiobook-bay.yml \
  https://raw.githubusercontent.com/jpdexter101-lang/abb-torznab/main/prowlarr/audiobook-bay.yml && \
  chown -R 1000:1000 /app/config/prowlarr/Definitions'
pct exec <ctid> -- supervisorctl -c /etc/supervisor/conf.d/supervisord.conf restart prowlarr
```

Docker: `docker exec readmeabook sh -c '…same commands…'`, then `docker exec readmeabook supervisorctl -c /etc/supervisor/conf.d/supervisord.conf restart prowlarr`.

Then Prowlarr → **Add Indexer** → search "audiobook" → **AudioBook Bay** → Save, and in ReadMeABook
**Fetch Indexers**.

Notes: the site moves domains occasionally (edit `links:` in the file); it blocks many VPN and
data-centre IPs; results carry no seeder counts.

Private trackers in Prowlarr's list (ABtorrents, Bibliotik, MyAnonamouse) need an account and expect
seeding, which a cloud client such as Premiumize does not do.

---

## 7. Check the installation

1. Search a book → **Request** (choose the library when there are several).
2. The request goes *Searching → Downloading → Processing → Downloaded*, the card shows the upload,
   and the request becomes **Available** with **In Audiobookshelf ✓**.
3. The book appears in the chosen Audiobookshelf library.

Troubleshooting: **Admin → Logs** (per-job logs), or the container log (`pct console <ctid>` /
`docker logs readmeabook`).

---

## 8. Updating

**LXC: Admin → Settings → System → Update.** Shows the installed build and the newest release.
**Update** downloads the new version (checksum-verified), backs up the database, replaces the program
files inside the container and restarts the services (about a minute; data is kept). If the new
version does not start, the previous one is restored automatically. **Go back to the previous
version** undoes the last update.

Shell equivalents:

```bash
pct exec <ctid> -- rmab-maint status
pct exec <ctid> -- rmab-maint update
pct exec <ctid> -- rmab-maint rollback
```

Optional safety net: `pct snapshot <ctid> before-update`.

Do not recreate the container from a newer template to update; the data lives on its disk.

**Releases that cannot be installed in place** (they need a newer Debian, Node.js or PostgreSQL; the
System tab says so) require a move to a new container:

1. System → **Download backup** in the old container.
2. Pull the new image and create a new container (section 3A) with the same IP or `PUBLIC_URL`.
3. Skip its setup wizard and restore the backup:
   ```bash
   pct push <new-ctid> readmeabook-backup.tar.gz /tmp/backup.tar.gz
   pct exec <new-ctid> -- rmab-maint restore /tmp/backup.tar.gz
   ```
   Settings, users, requests, stored API keys and Prowlarr indexers are restored.
4. Stop the old container; remove it once satisfied.

**Docker:** `docker compose pull && docker compose up -d`. The System tab's Update button is not for
Docker (changes are lost when Docker recreates the container).

Builds are published on every push to `main` of github.com/vht24531/ReadMeABook: image tags `latest`
and `sha-<commit>`, plus a GitHub release `build-<date>-<commit>` used by the Update button.

**From `sha-f67d3c0` or older** (no updater yet): move once by copying the data folders (same
PostgreSQL version):

1. Create the new container (section 3A), start it once, stop it.
2. With both containers stopped:
   ```bash
   pct mount <old-ctid>; pct mount <new-ctid>
   rsync -aHAX --numeric-ids --delete /var/lib/lxc/<old-ctid>/rootfs/app/config/ /var/lib/lxc/<new-ctid>/rootfs/app/config/
   rsync -aHAX --numeric-ids --delete /var/lib/lxc/<old-ctid>/rootfs/var/lib/postgresql/data/ /var/lib/lxc/<new-ctid>/rootfs/var/lib/postgresql/data/
   pct unmount <old-ctid>; pct unmount <new-ctid>
   pct start <new-ctid>
   ```
3. Log in to the new container, give it the old IP or `PUBLIC_URL`, remove the old one.

---

## 9. Backups

**System → Download backup**: one file containing the database, `.secrets` (needed to decrypt stored
API keys) and Prowlarr's settings and indexers. No books or downloads. Contains secrets; store it
privately. **Restore backup** replaces all current data (the replaced data is kept in
`/app/.update/before-restore.tar.gz`).

Shell:

```bash
pct exec <ctid> -- rmab-maint backup /root/rmab.tar.gz
pct pull <ctid> /root/rmab.tar.gz ./rmab.tar.gz
```

A regular Proxmox backup of the container (`vzdump <ctid> --mode snapshot`) also covers everything.
Books live in Audiobookshelf and are backed up there.

Docker: back up `config`, `pgdata` and `redis`.

---

## 10. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `pct create` ends with "unexpected status"; then `CT is locked (create)` | The web console closed during creation. `pct unlock <ctid>; pct destroy <ctid>`, recreate with `systemd-run` (3A.2). |
| Log repeats `exec: "node": executable file not found in $PATH` | Image older than `sha-d6ea48d` under Proxmox (`--env` replaces the image's PATH). Use `sha-d6ea48d` or newer. |
| Prowlarr: `Resource temporarily unavailable (…:443)` | No DNS in the container. Set `--nameserver <dns>` (`pct set <ctid> --nameserver <dns>`), restart. |
| Upload: "Audiobookshelf already has a folder at …" | Intended: no overwrites. Rename/remove that folder in Audiobookshelf, then **Retry upload**. |
| Upload settings refuse to save | The API key's user lacks **Can Upload**. |
| Ebooks: "No mirror answered" / a source shows an error on the Ebooks page | The source's domains changed or are blocked by the network. Add current domains under Settings → Ebooks → Mirrors, then **Test sources**. |
| Ebooks: "daily download limit reached" | Z-Library's free quota (about 10 a day) is used up; Library Genesis copies still download. |

---

## Appendix A: shared folder instead of uploads

Upstream's approach: ReadMeABook writes directly into Audiobookshelf's library folder, which must be
mounted into both containers.

1. LXC: `pct set <ctid> --mp0 <host-path>,mp=/media`. The app runs as UID 1000; in an unprivileged
   container that is host UID 101000: `chown -R 101000:101000 <host-path>`.
2. Paths: media dir = the main library's folder as seen in the container (e.g. `/media/main`).
3. Audiobookshelf tab → **How books reach Audiobookshelf** → **Shared folder**.
4. Extra libraries need **Folder in this container** (e.g. `/media/kids`), the folder that library watches.

An Audiobookshelf library stored on that container's own disk cannot be shared this way; use uploads.

## Appendix B: separate Prowlarr

Set `BUNDLED_PROWLARR=false` on the ReadMeABook container, then:

1. Create a container from the **Debian 13** template: unprivileged, 1 core, 512 MB RAM, 4 GB disk.
2. As root inside it:
   ```bash
   apt-get update && apt-get install -y curl
   curl -fsSL https://raw.githubusercontent.com/vht24531/ReadMeABook/main/deploy/proxmox/prowlarr-install.sh | bash
   ```
   Installs the official Prowlarr release (checksum-verified) as a systemd service and prints its URL
   and API key. Re-running the command updates to the version pinned in the script; data in
   `/var/lib/prowlarr` is kept.
3. Set a login, add indexers (section 6 for AudioBook Bay), give each the **Audio → Audiobook**
   category (ReadMeABook searches category 3030).
4. Enter the URL and API key in ReadMeABook's Prowlarr step.
