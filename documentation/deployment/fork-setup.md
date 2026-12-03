# Setting up the fork (Premiumize, uploads to Audiobookshelf, multiple libraries, chapters)

Image: `ghcr.io/vht24531/readmeabook` (public, amd64). Same container as upstream ReadMeABook
(PostgreSQL + Redis + app in one), plus the fork's features. Everything else in upstream's docs applies.

**What runs where** — everything RMAB needs is in **one container**, and it shares **nothing** with
Audiobookshelf except the network:

| Inside the `readmeabook` container | Port |
|---|---|
| ReadMeABook (web UI) | 3030 |
| Prowlarr (indexer search: AudioBook Bay, Knaben, TPB…) | 9696 |
| PostgreSQL, Redis, speech-to-text | internal only |

Outside: your existing **Audiobookshelf** (unchanged, no new mounts) and **Premiumize** (cloud, API key only).

How a book travels: Premiumize downloads it in the cloud → RMAB copies it into its own disk →
organizes, tags, adds chapters → **uploads it to Audiobookshelf over the LAN** (Audiobookshelf's own
upload API, like its Upload page) → checks every file arrived → deletes its own copy. RMAB's disk only
holds books that are in progress.

Prefer Prowlarr in its own container? Set `BUNDLED_PROWLARR=false` and see *Appendix B*.
Prefer a shared folder instead of uploads (RMAB writes straight into the library)? See *Appendix A*.

---

## 1. Before you start

| You need | Notes |
|---|---|
| Audiobookshelf | Already running, reachable from the RMAB container over the network. |
| An Audiobookshelf API key | See below: its user needs **Upload**, **Update** and **Delete** permissions. |
| Premiumize | Premium account, API key from https://www.premiumize.me/account |
| Resources | 1 vCPU, 2 GB RAM, ~24 GB container disk (room for books in progress: download + organized copy). Chapter generation runs one book at a time at the lowest CPU priority. |

**API key for RMAB** (Audiobookshelf → Settings):

1. **Users → Add user**, e.g. `rmab`, type *User* (or use an admin). Permissions: **Can Download**,
   **Can Update**, **Can Delete**, **Can Upload**, access to all libraries (or the ones RMAB fills).
   - Upload: RMAB delivers books through it.
   - Update: chapters, requester tags, Explicit flag.
   - Delete: deleting a request in RMAB removes the book again (only the files RMAB uploaded, and only while unchanged).
2. **API Keys → Add API Key** for that user. Keep the key for RMAB's setup.

---

## 2. Run ReadMeABook — pick ONE

### Option A: Proxmox LXC from the image (no Docker) — recommended for you

Needs Proxmox VE 9.1+. Proxmox calls this an *application container* and marks it a tech preview; it
runs the image's own entrypoint, no Docker involved.

**2A.1 Pull the image** — Datacenter → your node → `local` storage → **CT Templates** → **Pull from OCI Registry**:

```
ghcr.io/vht24531/readmeabook:sha-d6ea48d
```

Current version: `sha-d6ea48d` (Dec 3, 2026, Proxmox PATH fix; same as `latest`). Use a `sha-…` tag, not `latest`: the template is a snapshot, so the tag tells you which version you started with. Later versions come in through the Update button (section 6). Shell alternative:

```bash
pvesh create /nodes/<node>/storage/local/oci-registry-pull --reference ghcr.io/vht24531/readmeabook:sha-d6ea48d
pveam list local     # note the template's exact name
```

**2A.2 Create the container** (CTID 120 as example; use the template name `pveam list local` showed).
Give it a fixed IP (your own address and gateway), so `PUBLIC_URL` can be set before the first start:

```bash
systemd-run --unit=create-ct120 --collect --wait \
  pct create 120 local:vztmpl/readmeabook_sha-d6ea48d.tar \
  --hostname readmeabook --unprivileged 1 \
  --cores 1 --memory 2048 --swap 1024 \
  --rootfs local-lvm:24 \
  --net0 name=eth0,bridge=vmbr0,ip=192.168.1.50/24,gw=192.168.1.1
```

Unpacking takes a minute or two and ends with `TASK OK`. `systemd-run` keeps it running even if the
browser shell closes; a plain `pct create` in the web console is killed when that console session ends,
leaving a half-made container locked with "CT is locked (create)" (fix: `pct unlock 120; pct destroy 120`).
The web UI's **Create CT** wizard (Template: the pulled image, Unprivileged on) also works.
Keep **Unprivileged** on: Proxmox can't create privileged containers from OCI images.

No mount points: everything lives **inside the container's own disk** (rootfs):

| Inside the container | What |
|---|---|
| `/app/config` | settings, `.secrets` (encrypts stored API keys), Prowlarr data (`/app/config/prowlarr`), speech model |
| `/var/lib/postgresql/data` | database (requests, users) |
| `/var/lib/redis` | job queue |
| `/app/cache` | covers; staging folders for extra libraries |
| `/downloads` | downloads in progress (removed after import when the indexer's cleanup is on) |
| `/media/audiobooks` | organized books waiting for their upload (removed once Audiobookshelf has them) |

Size: the biggest book you expect × 2 (download + organized copy) × downloads running at once, plus
~5 GB. 24 GB is comfortable; grow it later with `pct resize 120 rootfs +10G`.

**2A.3 Environment** — container → **Options → Environment** (or `pct set 120 --env …`):

```
PUBLIC_URL=http://192.168.1.50:3030
```

Set it before the first start (`pct set 120 --env PUBLIC_URL=http://192.168.1.50:3030`). It's read at
start: if you change it later, restart the container.

Optional: `BUNDLED_PROWLARR=false` to use an external Prowlarr.

**2A.4 Start and check:**

```bash
pct start 120
pct console 120          # live log; the app logs to the console, not to files
curl -s -o /dev/null -w '%{http_code}\n' http://<container-ip>:3030/api/health
```

First start takes ~1 minute (database init, secrets generated into `/app/config/.secrets` — back that file up).

### Option B: Docker (any host, or a VM)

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
      - ./media:/media          # RMAB's own working folder; NOT Audiobookshelf's library
```

`docker compose up -d`, then open `http://<host>:3030`.

---

## 3. First-run setup wizard

Open `http://<ip>:3030`:

1. **Backend:** Audiobookshelf.
2. **Audiobookshelf** — server URL as RMAB reaches it (e.g. `http://192.168.1.20:13378`) and the API key from step 1, **Test**, then **Audiobook library** = your main library (e.g. "Audiobooks"). Leave **Trigger library scan after import** off.
3. **Authentication** (local accounts is fine) → **admin account**.
4. **Prowlarr** — the bundled one is detected: URL (`http://127.0.0.1:9696`) and API key are filled in (green note). Before continuing:
   - open `http://<ip>:9696` in another tab, set a login (Settings → General → Authentication),
   - **Indexers → Add Indexer**: Knaben, The Pirate Bay, TorrentDownload (public, no account),
   - AudioBook Bay is not in Prowlarr's list (Prowlarr removed it at the site's request). Add it as a
     custom definition, see *AudioBook Bay* below,
   - back in RMAB press **Fetch Indexers** and enable them.
5. **Download client: Premiumize** — card "Torrent · Cloud". Paste the API key, **Test** (expect "premium until …"). Keep the defaults for now.
6. **Paths:** download dir `/downloads`, media dir `/media/audiobooks` (the defaults). This is RMAB's own working folder; the books end up in Audiobookshelf.
7. **BookDate** (optional) → **Review** → **Finish**.

**Then switch on uploads** (the wizard starts in shared-folder mode): Admin → Settings → **Audiobookshelf**
→ **How books reach Audiobookshelf** → **Upload over the network** → **Save delivery setting**.
It shows where books will go, e.g. *Books go to `/audiobooks/Author/Title` in Audiobookshelf*, and refuses
to save if the API key has no Upload permission. Keep **Keep RMAB's copy after the upload** off.

---

## 4. Feature settings (Admin → Settings)

Tabs: **Audiobookshelf** (library, delivery, extra libraries, chapters), **Download Client**, **Paths**, …

### Delivery to Audiobookshelf (Audiobookshelf tab → How books reach Audiobookshelf)

| Setting | Value |
|---|---|
| Mode | **Upload over the network** |
| Keep RMAB's copy after the upload | off |

On the request card you see: *Uploading to Audiobookshelf: 45% (380 MB of 840 MB)* → *waiting for
Audiobookshelf to add it* → **In Audiobookshelf ✓**. On the LAN a 1 GB book takes a few seconds; the
check takes ~15 s (Audiobookshelf's folder watcher).

Rules it follows:
- The book goes to `<library folder>/<Author>/<Title ASIN>` (your RMAB path template; series folders too if the template has them).
- **Never overwrites:** if that folder already exists in Audiobookshelf, the upload stops with a message; rename or remove it there, then **Retry** on the card.
- Audiobookshelf answers "OK" even when a file failed to save, so RMAB accepts the upload only when the
  item shows **every file with the right size**. Until then its own copy stays.
- Audiobookshelf unreachable: retried automatically 3 times, 2 minutes apart; after that **Retry** on the card (admins).
- **Deleting a request** removes the book from Audiobookshelf too, but only the files RMAB uploaded and only
  if they're unchanged. Files you added to that folder yourself stay.

### Premiumize (Download Client tab → Premiumize → edit)

| Setting | Suggested | What it does |
|---|---|---|
| Only cached releases | on | Skip releases Premiumize doesn't already have → instant downloads. Off = uncached ones are allowed (Premiumize fetches them first). |
| Cached release bonus | 50–80 % | How much a cached release is preferred in ranking. |
| Releases checked per search | 6 | Release pages fetched to find a hash (releases whose hash the indexer sends are always checked). |
| Remove from Premiumize after import | on | Deletes the cloud transfer after the files are in your library. |

Search results show a ⚡ **Cached** badge.

### Extra libraries (Audiobookshelf tab → Extra libraries)

1. Create the library in Audiobookshelf first (book type), with its own folder.
2. In RMAB: **Add library** → pick it → **Save libraries**. In upload mode there is no folder to set.
3. Optional: **Main library display name** (e.g. "Adults").

Users then get **Add to: Adults / Kids** when requesting (only shown once there are 2+ libraries);
request cards show where each book went.

### Chapters (Audiobookshelf tab → Chapters)

| Setting | Suggested |
|---|---|
| Mode | **Audible + speech-to-text** (downloads a 44 MB speech model on first use) — or **Audible chapters** for no model |
| Write chapters into the file on import | on (new books only; stream copy, verified before replacing; happens before the upload) |
| Set the chapters in Audiobookshelf | on (no file change — safe for books someone is listening to) |
| Apply automatically from | 80 % |

What happens per imported book (~2–4 min for a long book on 1 core), before the upload:
- matches Audible's release → exact Audible chapters
- otherwise announced chapters ("Chapter twelve…") → chapters from speech
- not sure → **"Chapters need review"** on the request card: **Show list** / **Apply** (Apply pushes the list to Audiobookshelf)

After the upload RMAB no longer has the files, so **Regenerate** is only offered while it still has a copy.

---

## 5. Check it works

1. Search a book → **Request** (pick the library if you have several).
2. The request goes *Searching → Downloading → Processing → Downloaded*, then the card shows the upload,
   and the request becomes **Available** with **In Audiobookshelf ✓**.
3. The book is in the right Audiobookshelf library.

If something is stuck: **Admin → Logs** (per-job logs), or the container console (`pct console 120` / `docker logs readmeabook`).

---

## 6. Updating

**LXC: Admin → Settings → System → Update.** It shows the installed build and the newest release on
GitHub. **Update** downloads the new version (checksum-checked), backs up the database, replaces the
program files inside the container and restarts ReadMeABook: about a minute, your data stays. If the
new version doesn't start, the old one is put back automatically. **Go back to the previous version**
undoes the last update. From the Proxmox shell instead: `pct exec 120 -- rmab-maint update`
(`rmab-maint status`, `rmab-maint rollback`).

Take a Proxmox snapshot before updating if you like (`pct snapshot 120 before-update`); it's not required.

Never recreate the container from a newer template to update: the data lives on its disk.

If the tab says a release **can't be installed in place** (it needs a newer Debian, Node.js or
PostgreSQL), move to a new container once, as below.

**Moving to a new container** (only for such releases):
1. System → **Download backup** in the old container.
2. Pull the new image and create a new container (section 2A) with the same IP or `PUBLIC_URL`.
3. Don't run its setup wizard. Restore the backup from the Proxmox shell:
   ```bash
   pct push 121 readmeabook-backup-2026-12-03.tar.gz /tmp/backup.tar.gz
   pct exec 121 -- rmab-maint restore /tmp/backup.tar.gz
   ```
   Everything comes back: settings, users, requests, stored API keys, Prowlarr indexers.
4. Stop the old container; remove it when you're happy.

**Docker:** `docker compose pull && docker compose up -d` (the System tab's button isn't for Docker:
an update made there is lost when Docker recreates the container).

Releases are built on every push to `main` of github.com/vht24531/ReadMeABook: image tags `latest` and
`sha-<commit>`, and a GitHub release `build-<date>-<commit>` that the Update button installs.

**Coming from `sha-f67d3c0` or older** (no System tab yet): those images have no updater, so move
to a new container once by copying the data folders (same PostgreSQL version, so the database files
can be copied as they are):
1. Pull the new image and create the new container (section 2A), e.g. CT 121, and start it once so it
   initializes, then stop it.
2. Copy the old data over, with both containers stopped:
   ```bash
   pct stop 120; pct stop 121
   pct mount 120; pct mount 121
   rsync -aHAX --numeric-ids --delete /var/lib/lxc/120/rootfs/app/config/ /var/lib/lxc/121/rootfs/app/config/
   rsync -aHAX --numeric-ids --delete /var/lib/lxc/120/rootfs/var/lib/postgresql/data/ /var/lib/lxc/121/rootfs/var/lib/postgresql/data/
   pct unmount 120; pct unmount 121
   pct start 121
   ```
3. Log in on 121 (same user, same requests), then give it 120's IP or `PUBLIC_URL` and remove 120.
From then on, updates are the button.

## 7. Backups

**System → Download backup**: one file with the database, the keys that unlock the stored API keys
(`.secrets`) and Prowlarr's settings and indexers. No books or downloads. Keep it private (it contains
secrets). **Restore backup** puts it back (replaces all current data; the data it replaces is kept in
`/app/.update/before-restore.tar.gz`). Shell: `pct exec 120 -- rmab-maint backup /root/rmab.tar.gz`,
then `pct pull 120 /root/rmab.tar.gz ./rmab.tar.gz`.

**LXC:** a normal Proxmox backup of CT 120 also covers everything (Datacenter → Backup, or
`vzdump 120 --mode snapshot`). The books themselves are in Audiobookshelf; back those up there.

**Docker:** back up the `config`, `pgdata` and `redis` folders.

### AudioBook Bay

Prowlarr no longer ships it. A community definition works (tested Dec 2026: search + grab give
magnet links): https://github.com/jpdexter101-lang/abb-torznab (`prowlarr/audiobook-bay.yml`).
Bundled Prowlarr, from the Proxmox shell:

```bash
pct exec 120 -- sh -c 'mkdir -p /app/config/prowlarr/Definitions/Custom && \
  curl -fsSL -o /app/config/prowlarr/Definitions/Custom/audiobook-bay.yml \
  https://raw.githubusercontent.com/jpdexter101-lang/abb-torznab/main/prowlarr/audiobook-bay.yml && \
  chown -R 1000:1000 /app/config/prowlarr/Definitions'
pct exec 120 -- supervisorctl -c /etc/supervisor/conf.d/supervisord.conf restart prowlarr
```

Then Prowlarr → **Add Indexer** → search "audiobook" → **AudioBook Bay** → Save, and in RMAB
**Fetch Indexers**. Notes: it's a third-party file (read it before use); the site changes its domain
from time to time (edit `links:` in the file, currently `audiobookbay.lu`) and blocks many VPN/data
centre IPs; results have no seeder counts (shown as 1). With Premiumize, its releases usually
show as cached, since ABB books are popular.

---

## Appendix A: shared folder instead of uploads (optional)

Upstream's way: RMAB writes straight into Audiobookshelf's library folder. Needs that folder mounted into
both containers.

1. Mount it into RMAB (LXC): `pct set 120 --mp0 /tank/audiobooks,mp=/media`, and give RMAB write access
   (unprivileged LXC: container UID N = host UID 100000+N; the app runs as 1000 →
   `chown -R 101000:101000 /tank/audiobooks`, or a shared group plus `PGID`).
2. Paths: media dir = the main library's folder as RMAB sees it (e.g. `/media/main`).
3. Audiobookshelf tab → **How books reach Audiobookshelf** → **Shared folder**.
4. Extra libraries need **Folder in this container** (e.g. `/media/kids`), the same folder that library watches.

Audiobookshelf mounts on a container's own LVM disk can't be shared this way; use uploads instead.

## Appendix B: separate Prowlarr (optional)

Only if you don't want the bundled one. Set `BUNDLED_PROWLARR=false` on the RMAB container, then:

1. Create a container from the standard **Debian 13** template (CT Templates → Templates → `debian-13-standard`): unprivileged, **1 core, 512 MB RAM, 4 GB disk**, network on the same bridge.
2. In its console, as root:

   ```bash
   apt-get update && apt-get install -y curl
   curl -fsSL https://raw.githubusercontent.com/vht24531/ReadMeABook/main/deploy/proxmox/prowlarr-install.sh | bash
   ```

   It installs the official Prowlarr release (checksum-verified) as a systemd service and prints the **URL** (`http://<ip>:9696`) and **API key**. Run the same command again later to reinstall/update to the version pinned in the script; data in `/var/lib/prowlarr` is kept.
3. Open the URL, set a login (Settings → General → Authentication), then **Indexers → Add Indexer**:
   - AudioBook Bay, Knaben, The Pirate Bay (any public torrent indexers you like).
   - Note: AudioBook Bay changes domains often; if it fails, edit the indexer's **Base URL** to a working mirror.
   - Give each indexer the **Audio → Audiobook** category (RMAB searches category 3030).
4. Keep the URL and API key for RMAB's setup.

Prowlarr's own in-app updater is disabled (the script manages the version), so updating is just re-running the script.
