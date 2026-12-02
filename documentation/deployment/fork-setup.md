# Setting up the fork (Premiumize, multiple libraries, chapters)

Image: `ghcr.io/vht24531/readmeabook` (public, amd64). Same container as upstream ReadMeABook
(PostgreSQL + Redis + app in one), plus three features. Everything else in upstream's docs applies.

**What runs where** — everything RMAB needs is in **one container**:

| Inside the `readmeabook` container | Port |
|---|---|
| ReadMeABook (web UI) | 3030 |
| Prowlarr (indexer search: AudioBook Bay, Knaben, TPB…) | 9696 |
| PostgreSQL, Redis, speech-to-text | internal only |

Outside: your existing **Audiobookshelf**, and **Premiumize** (cloud, API key only). qBittorrent is not needed: Premiumize downloads in the cloud and RMAB copies the files.

Prefer Prowlarr in its own container (e.g. you already run one)? Set `BUNDLED_PROWLARR=false` and see *Appendix: separate Prowlarr*.

---

## 1. Before you start

| You need | Notes |
|---|---|
| Audiobookshelf | Already running. Create an **API key** (Audiobookshelf → Settings → API Keys → Add API Key) for a user that can **update** items — chapters and tags are written through it. |
| Premiumize | Premium account, API key from https://www.premiumize.me/account |
| Disk layout | One folder per Audiobookshelf library that RMAB should fill, plus a downloads folder. All on the same filesystem if you can (hard links instead of copies). |
| Resources | 1 vCPU, 2 GB RAM, 8 GB disk for the container itself. Chapter generation runs one book at a time at the lowest CPU priority. |

Example host layout (used below):

```
/tank/audiobooks/main      ← Audiobookshelf library "Audiobooks"
/tank/audiobooks/kids      ← Audiobookshelf library "Kids" (optional, any number)
/tank/downloads            ← downloads (Premiumize copies land here first)
/tank/appdata/rmab/{config,cache,pgdata,redis}
```

---

---

## 2. Run ReadMeABook — pick ONE

### Option A: Proxmox LXC from the image (no Docker) — recommended for you

Needs Proxmox VE 9.1+. Proxmox calls this an *application container* and marks it a tech preview; it runs the image's own entrypoint, no Docker involved.

**2A.1 Pull the image** — Datacenter → your node → `local` storage → **CT Templates** → **Pull from OCI Registry**:

```
ghcr.io/vht24531/readmeabook:sha-63a2394
```

Use a `sha-…` tag, not `latest`: the template is a snapshot, so the tag tells you which version you run. Shell alternative:

```bash
pvesh create /nodes/<node>/storage/local/oci-registry-pull --reference ghcr.io/vht24531/readmeabook:sha-63a2394
pveam list local     # note the template name, e.g. local:vztmpl/readmeabook_sha-63a2394.tar
```

**2A.2 Create the container** (CTID 120 as example):

```bash
pct create 120 local:vztmpl/readmeabook_sha-63a2394.tar \
  --hostname readmeabook --unprivileged 1 \
  --cores 1 --memory 2048 --swap 1024 \
  --rootfs local-lvm:8 \
  --net0 name=eth0,bridge=vmbr0,ip=dhcp
```

**2A.3 Storage: data on mount points, never on the rootfs** (upgrading = recreating the container):

```bash
pct set 120 --mp0 /tank/appdata/rmab/config,mp=/app/config
pct set 120 --mp1 /tank/appdata/rmab/cache,mp=/app/cache
pct set 120 --mp2 /tank/appdata/rmab/pgdata,mp=/var/lib/postgresql/data
pct set 120 --mp3 /tank/appdata/rmab/redis,mp=/var/lib/redis
pct set 120 --mp4 /tank/downloads,mp=/downloads
pct set 120 --mp5 /tank/audiobooks,mp=/media
```

Mounting the parent `/tank/audiobooks` at `/media` gives RMAB `/media/main`, `/media/kids`, … in one mount. Audiobookshelf can see the same folders under any paths of its own; that's fine.

**2A.4 Ownership (unprivileged LXC).** Container UID N is host UID 100000+N. The app runs as 1000 and PostgreSQL as 102:

```bash
chown -R 101000:101000 /tank/appdata/rmab/{config,cache,redis} /tank/downloads
chown -R 100102:100106 /tank/appdata/rmab/pgdata
# media: RMAB (101000) must be able to write; Audiobookshelf must be able to read.
# Easiest: a shared group. Example if Audiobookshelf runs as host uid/gid 101000 too:
chown -R 101000:101000 /tank/audiobooks && chmod -R g+rwX /tank/audiobooks
```

If Audiobookshelf runs as another user, give both the same group (`chgrp -R` + `chmod g+rwX`, then set `PGID` below to that group's container GID). Upstream's idmap alternative: `documentation/deployment/unified.md` → *LXC Configuration*.

**2A.5 Environment** — container → **Options → Environment** (or `pct set 120 --env …`):

```
PUBLIC_URL=http://<container-ip>:3030
```

Optional: `PUID`/`PGID` to run the app as another user (see 2A.4); `BUNDLED_PROWLARR=false` to use an external Prowlarr.

Prowlarr's data (indexers, settings) lives in `/app/config/prowlarr`, so it is on the config mount and survives updates. Its version is pinned in the image and updates with it.

**2A.6 Start and check:**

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
      PUID: 1000
      PGID: 1000
    volumes:
      - ./config:/app/config
      - ./cache:/app/cache
      - ./pgdata:/var/lib/postgresql/data
      - ./redis:/var/lib/redis
      - /tank/downloads:/downloads
      - /tank/audiobooks:/media
```

`docker compose up -d`, then open `http://<host>:3030`.

---

## 3. First-run setup wizard

Open `http://<ip>:3030`:

1. **Backend:** Audiobookshelf.
2. **Audiobookshelf** — server URL (as RMAB reaches it, e.g. `http://192.168.1.20:13378`) and the API key, **Test**, then **Audiobook library** = your main library (e.g. "Audiobooks").
3. **Authentication** (local accounts is fine) → **admin account**.
4. **Prowlarr** — the bundled one is detected: URL (`http://127.0.0.1:9696`) and API key are filled in (green note). Before continuing:
   - open `http://<ip>:9696` in another tab, set a login (Settings → General → Authentication),
   - **Indexers → Add Indexer**: AudioBook Bay, Knaben, The Pirate Bay… (AudioBook Bay changes domains often; if it fails, set a working mirror as its **Base URL**),
   - back in RMAB press **Fetch Indexers** and enable them.
5. **Download client: Premiumize** — card "Torrent · Cloud". Paste the API key, **Test** (expect "premium until …"). Keep the defaults for now.
6. **Paths:**
   - Download dir: `/downloads`
   - Media dir: `/media/main` ← the main library's folder **as RMAB sees it**
   - Leave the path template as is unless you have a convention.
7. **BookDate** (optional) → **Review** → **Finish**.

---

## 4. Feature settings (Admin → Settings)

Tabs: **Audiobookshelf** (library, extra libraries, chapters), **Download Client**, **Paths**, …

### Premiumize (Download Client tab → Premiumize → edit)

| Setting | Suggested | What it does |
|---|---|---|
| Only cached releases | on | Skip releases Premiumize doesn't already have → instant downloads. Off = uncached ones are allowed (Premiumize fetches them first). |
| Cached release bonus | 50–80 % | How much a cached release is preferred in ranking. |
| Releases checked per search | 6 | Release pages fetched to find a hash (releases whose hash the indexer sends are always checked). |
| Remove from Premiumize after import | on | Deletes the cloud transfer after the files are in your library. |

Search results show a ⚡ **Cached** badge. Files are copied from Premiumize to `/downloads`, organized into the library, then the download copy is removed.

### Extra libraries (Audiobookshelf tab → Extra libraries)

For each extra Audiobookshelf library (e.g. Kids):

1. Create it in Audiobookshelf first (book type), on its own folder.
2. **Add library** → pick it, **Folder in this container** = `/media/kids` (the same folder, as RMAB sees it) → **Save libraries**.
3. Optional: **Main library display name** (e.g. "Adults").

The folder must exist and be writable, and must not be inside the main library or downloads — the form tells you if not.

Users then get **Add to: Adults / Kids** when requesting (only shown once there are 2+ libraries); request cards show where each book went.

### Chapters (Audiobookshelf tab → Chapters)

| Setting | Suggested |
|---|---|
| Mode | **Audible + speech-to-text** (downloads a 44 MB speech model on first use) — or **Audible chapters** for no model |
| Write chapters into the file on import | on (new books only; stream copy, verified before replacing) |
| Set the chapters in Audiobookshelf | on (no file change — safe for books someone is listening to) |
| Apply automatically from | 80 % |

What happens per imported book (~2–4 min for a long book on 1 core):
- matches Audible's release → exact Audible chapters
- otherwise announced chapters ("Chapter twelve…") → chapters from speech
- not sure → **"Chapters need review"** on the request card: **Show list** / **Apply** / **Regenerate**

For books already in your library: open the request → **Generate chapters** (pushes to Audiobookshelf only, never rewrites the file).

### Audiobookshelf side

- Leave Audiobookshelf's **folder watcher on**, and RMAB's **Trigger library scan after import** **off**. Both at once can make Audiobookshelf add the same book twice.

---

## 5. Check it works

1. Search a book → **Request** (pick the library if you have several).
2. The request goes *Searching → Downloading (cloud, then local copy) → Processing → Downloaded → Available*.
3. The book appears in the right Audiobookshelf library.
4. Request card: **Chapters ✓ …** (or *need review*).

If something is stuck: **Admin → Logs** (per-job logs), or the container console (`pct console 120` / `docker logs readmeabook`).

---

## 6. Updating

**LXC:** pull the new `sha-…` tag (2A.1) → stop the container → create a new one from the new template with the same mount points and environment (or restore the old config and change only the template) → start → delete the old one. Data lives on the mount points, so nothing is lost.

**Docker:** `docker compose pull && docker compose up -d`.

The image is rebuilt on every push to `main` of github.com/vht24531/ReadMeABook; tags: `latest`, `sha-<commit>`.

---

## 7. Backups

Back up `/tank/appdata/rmab` (config incl. `.secrets`, pgdata). The secrets file encrypts stored API keys — without it they can't be read.

---

## Appendix: separate Prowlarr (optional)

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
