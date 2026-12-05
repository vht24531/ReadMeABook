# Ebook downloads (fork)

Search ebooks on **Z-Library** and **Library Genesis**, download them into ReadMeABook, and save them
on any device. Separate from the upstream *E-book Sidecar* (which adds an ebook next to an
audiobook in the library): these files are not linked to an audiobook and are not sent to
Audiobookshelf.

## Setup (Admin → Settings → Ebooks)

| Setting | Default | Notes |
|---|---|---|
| Z-Library account | none (**required**) | Sign in with e-mail + password (used once; only the account id and key are stored, the key encrypted) or paste the `remix_userid` / `remix_userkey` cookies from a signed-in browser. A free account works; create one at z-library.sk. |
| Ebook downloads | off | Can only be turned on with a Z-Library account. |
| Keep files for (days) | 30 | Counted from when the download finished. `0` = keep until deleted by hand. |
| Preferred format | EPUB | Users can choose another format per search (EPUB, PDF, MOBI, AZW3, FB2, any). |
| Preferred language | any | e.g. `english`: ranked first, other languages ranked down. |
| Library Genesis | on | No account, no daily limit. |
| Mirrors (advanced) | built-in lists | Tried in order; a mirror that doesn't answer, answers 5xx/403/429, redirects, or shows a bot-check page is skipped. |

**Test sources** checks the account (and shows *Downloads today: N of 10*) and runs a search on each
source.

## Use (Ebooks page)

The **Ebooks** link appears in the header when the feature is on and the user may download files
(the same *download access* permission as audiobook downloads).

1. Search by title, author or ISBN; pick the format.
2. Results from both sources are merged: the same file (same MD5) on both is one result; ranking =
   title/author match, then preferred format and language, then a plausible size.
3. **Download** queues the file. *My ebooks* shows *Waiting* → *Downloading N%* → *Ready*.
4. **Save to device** downloads it through the browser (a short-lived link bound to that ebook).
5. **Delete** removes the file at once; otherwise it is removed after the retention period
   (*Expires in N days* on the item). Failed downloads can be retried and are removed after 7 days.

Admins see everyone's downloads (with the user's name); users see their own.

## How a download runs

Job `ebook_download`, one at a time, in the background:

- Sources are tried in this order: Library Genesis copy of the chosen file (no daily limit), then the
  Z-Library copy, then up to three other files of the same title/author/format from the results.
- The file streams to `/app/config/ebooks/<id>/<Author - Title>.<ext>` (via a `.part` file); the
  first bytes must match the format (ZIP for EPUB, `%PDF`, `BOOKMOBI`, …), so a source that sends an
  HTML page instead of the book is rejected and the next one is tried.
- Limit 300 MB per file, 10 active downloads per user.
- Each Z-Library download uses one of the account's daily downloads (10 on a free account); search
  does not.

Job `ebook_cleanup` (*Remove Expired Ebooks*, daily 03:30, Admin → Jobs) deletes expired and old
failed downloads and any leftover folders.

## Storage and backups

Files are inside the container (`/app/config/ebooks`), not in the media folder, and are **not** in
the System → backup file (database only). A Proxmox `vzdump` of the container includes them.

## Notes

- No browser is used: both sources answer plain HTTPS (Z-Library's app API with the `source: android`
  header; Library Genesis HTML pages + `get.php`).
- Z-Library and Library Genesis domains change from time to time; add the current ones under
  *Mirrors*.
- Downloading copyrighted books may be illegal where you live; the admin decides whether to turn this
  on.

## API

| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | `/api/ebooks/status` | signed in | enabled, canDownload, retentionDays, format |
| GET | `/api/ebooks/search?q=&format=` | download access | merged results + per-source status |
| GET/POST | `/api/ebooks/downloads` | signed in / download access | list; create `{ result, alternatives? }` |
| DELETE / POST | `/api/ebooks/downloads/:id` | owner or admin | delete; `{ action: 'retry' }` |
| POST / GET | `/api/ebooks/downloads/:id/file` | owner or admin with download access | short-lived link; the file |
| GET/PUT/POST | `/api/admin/settings/ebooks` | admin | settings; `login` / `session` / `logout` / `test` |

Code: `src/lib/ebooks/` (sources, search, download, settings), `src/app/ebooks/page.tsx`,
`src/components/ebooks/`, `src/app/admin/settings/tabs/EbooksTab/`.
