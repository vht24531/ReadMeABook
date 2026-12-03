# Chapter generation (fork)

**Status:** ✅ Implemented (fork, branch `feat/chapters`) | Proper chapter lists after import, without an LLM
**Tests:** tests/chapters/ (alignment, headings, planner, processor, writers)

## Overview
After an import, RMAB plans a chapter list for the book and applies it when the evidence is strong enough. No language model: Audible's list (Audnexus) is fitted to the audio's pauses, and a small local speech model (whisper.cpp tiny.en) reads the first seconds after each long pause when needed. Sized for a 1-vCPU host: one job at a time, one thread, nice 19.

## Pipeline (`src/lib/chapters/planner.ts`), cheapest evidence first
| Step | When | Result |
|---|---|---|
| 1. Existing | single file already has named chapters | kept, nothing written (skipped) |
| 2. Audible exact | Audible runtime within 1.5 s of the files | Audible's list as is (100%) |
| 3. Audible titles | file has generic chapters ("Chapter 1..N") with Audible's count | file's times, Audible's titles (95%) |
| 4. Audible fit | runtime within ±3% | silencedetect (−40 dB, ≥1.5 s); fit `file = a·audible + b` (offset ≤90 s, speed ±3%) from early/late break pairs, least-squares refine, snap each break to its pause. Confidence = breaks on a pause |
| 5. Speech | mode "full", fit < 90% or no Audible list | transcribe 14 s after each pause ≥2 s and each file join (max 160 clips); match Audible titles in order (fuzzy, window of 3) or spoken headings ("Chapter twelve", "Part two", "Prologue", credits) |

Audible chapters shorter than 4 s ("Chapter 1" + "Log Entry: Sol 6") are merged with the next one: they cannot have their own pause. Chapter starts sit 0.5 s before the speech so the first word is never clipped.

## Applying (`generate-chapters.processor.ts`, job `generate_chapters`, concurrency 1)
- Confidence ≥ setting (default 80%) → applied; below → `review` on the request (admin: Show list / Apply / Regenerate).
- **File** (on import only, or on Apply): single-file M4B/M4A/MP3, stream copy into a temp file, ffprobe must read back the same table (±0.1 s) and the same duration, then atomic rename. Other tags and the cover are kept.
- **Audiobookshelf**: `POST /api/items/:id/chapters` (ABS chapter editor). No file change → listening progress kept. Waits up to 15 × 2 min for the scan to link the item; refuses when the ABS item length differs from the files by > 5 s. Needs an API key with update permission.
- Admin "Regenerate" on a library book pushes to ABS only (never rewrites a file someone may be listening to).
- State on `requests.chapter_job` (JSON): state, step, progress, source, count, confidence, applied, chapters, notes, duration, message.

## Per-request choice (mode off)
- With `chapters.mode` = `off`, admins see **Generate chapters** in the request window (Request and interactive search). `POST /api/requests` / `POST /api/audiobooks/request-with-torrent` `generateChapters: true` (ignored for non-admins) stores `chapter_job = { wanted: true, state: 'queued' }` on the new request.
- `queueChapterGeneration` queues the import run for such requests; the processor skips the mode-off check when `wanted`. Speech-to-text is not used in this case (`full` only). Upload delivery follows the chapter job as usual.
- `/api/auth/providers` `chaptersAutomatic` tells pages whether the box is shown.

## Settings (Settings → Library, "Chapters")
| Key | Values |
|---|---|
| `chapters.mode` | `off` (default) / `audible` / `full` |
| `chapters.min_confidence` | 0.5–1 (default 0.8) |
| `chapters.write_file` | default true |
| `chapters.push_abs` | default true |

API: `GET/PUT /api/admin/settings/chapters`, `GET/POST /api/admin/requests/:id/chapters` (`{action: 'generate'|'apply'}`).

## Speech-to-text
- `whisper-cli` from whisper.cpp v1.9.6 (pinned commit), built in the image's `whisper` stage: static, no OpenMP, generic CPU. ~3.3 MB.
- Model `ggml-tiny.en-q8_0.bin` (44 MB, sha256 pinned) downloaded on first use to `/app/config/models` (`WHISPER_MODEL_DIR`). Nothing is downloaded while mode ≠ full.
- Measured, 1 core: 1.0–1.1 s per 14 s clip, 115 MB RAM. base.en: ~2.7 s/clip, same headings.

## Measured on real books (1 core)
| Book | Files | Result | Time |
|---|---|---|---|
| Project Hail Mary (16.2 h) | 30 MP3 | Audible fit, 32/32 breaks on a pause, 100% → pushed to ABS, files untouched | 120–211 s |
| Project Hail Mary, no Audible list | 30 MP3 | speech only: Chapter 1–30 + credits | 339 s |
| The Martian (10.9 h, non-Audible recording, −354 s) | 1 MP3 | fit 17%; speech: spoken headings, chapters 2–26 (19/25), 76% → review | 367 s |
| The Graveyard Book (7.7 h, −2470 s vs Audible) | 1 MP3 | speech 38% → review (only 5 spoken headings) | 195 s |

## Critical Issues
- Decode is the cost: silencedetect ≈ 100 s per 16 h of MP3 on one core.
- The Martian's Audible list has 144 log entries but the recording has pauses only at real chapters: the fit scores low and the list goes to review instead of being applied wrong.
- Audible titles are matched only when their numbers agree with the speech ("Sol 10" never matches "Sol seven"); when Audible's titles fit worse than the spoken headings, the spoken headings win.
- Books whose chapters are not announced (no "Chapter N" spoken) end up in review: there is no evidence to name them.

## Related: [chapter-merging.md](chapter-merging.md), [phase3/file-organization.md](../phase3/file-organization.md), [multi-library.md](multi-library.md)
