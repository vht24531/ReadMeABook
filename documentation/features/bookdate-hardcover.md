# BookDate + Hardcover reading history (fork)

**Status:** ✅ Implemented (fork) | Per user, off by default
**Tests:** tests/bookdate/hardcover-history.test.ts, tests/api/bookdate-hardcover.routes.test.ts, tests/components/bookdate/HardcoverSection.test.tsx, tests/api/bookdate.routes.test.ts (generate filter), tests/bookdate/helpers.test.ts (prompt)

## Overview
BookDate's prompt otherwise sees at most 40 books of this server's library and the last 10 swipes (Audiobookshelf has no ratings). With this on, it also uses the user's whole Hardcover library: what they read, how they rated it, what they gave up on and what they want to read.

## Key Details
- **Setting:** BookDate → Preferences → *Use my Hardcover reading history*. Token: the user's own (pasted there, checked against Hardcover before it is saved, stored encrypted in `users.bookdate_hardcover_token`), else the token of their newest Hardcover shelf (Shelves page). The token is never returned by the API.
- **Fetch:** `src/lib/bookdate/hardcover-history.ts`, GraphQL `me { user_books { status_id rating last_read_date date_added book { title contributions(limit:1){author{name}} } } }`, 500 per page, up to 10,000 books. Hardcover statuses: 1 want to read, 2 reading, 3 read, 4 paused, 5 did not finish, 6 ignored; rating 0.5–5 (0/null = unrated). Needs the token scope `read:library`.
- **Cache:** `users.bookdate_hardcover_history` (JSON `{ books, counts }`) + `bookdate_hardcover_synced_at`. Refreshed before a generation when older than 24 h; *Refresh now* fetches at once. A failed refresh uses the stale copy (or none); generation never fails because of Hardcover. Hardcover's free limit is 60 requests/min, 5,000/day; one refresh is one request per 500 books.
- **Prompt** (`selectForPrompt`, at most 150 books): `reading_history` = `loved` (≥4★, best first, 60), `disliked` (≤2★ or DNF, newest, 25), `recently_read` (40), `currently_reading` (10), `want_to_read_sample` (15), `totals`. Each book appears once. The instructions call it the strongest taste signal and forbid recommending anything in it.
- **Filter** (`knownBooks`): every book in the history, any status (want to read included), is dropped from the AI's answer, before and after the Audible match. Match: normalized title (no subtitle, brackets, leading article, punctuation, accents) + author's last name; an entry without an author matches on the title.
- **Changes drop cached cards:** turning it on/off, a new token, or *Refresh now* delete the user's unswiped cached recommendations, so the next batch uses the new history.

## API
| Endpoint | Use |
|---|---|
| `GET /api/bookdate/preferences` | adds `hardcover: { enabled, tokenSource: 'own'\|'shelf'\|null, counts, syncedAt }` |
| `PUT /api/bookdate/preferences` | `hardcoverEnabled` (boolean), `hardcoverToken` (string; `''`/null removes). A token Hardcover refuses → 400, nothing saved. Turning on with no token anywhere → 400. Turning on with a shelf token fetches at once; a failure is returned as `hardcover.error`, the setting stays |
| `POST /api/bookdate/hardcover/refresh` | fetch now → `{ counts, syncedAt }`; 429 on Hardcover's rate limit, 400 otherwise |

`HARDCOVER_API_URL` (env) overrides the GraphQL endpoint (tests).

## Related
[bookdate.md](bookdate.md), [../backend/services/hardcover-sync.md](../backend/services/hardcover-sync.md)
