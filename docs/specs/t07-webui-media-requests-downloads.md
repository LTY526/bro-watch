# t07-webui-media-requests-downloads

- **Source task:** `/Users/user/Documents/bro-watch-plan/tasks/T07-webui-media-requests-downloads.md`
- **ADR:** `docs/decisions/0007-webui-media-requests-downloads.md`
- **Requirements:** `R04`, `R05`, `R06`, `R07`, `R08`, `R09`, `R10`, `R12`, `R14`, `R15`
- **Depends on:** `T03` (`docs/specs/t03-cinemeta-aiostreams-batch-matcher.md`), `T04` (`docs/specs/t04-filesystem-downloader-jellyfin.md`), `T05` (`docs/specs/t05-requests-workflow-and-lifecycle.md`), `T06` (`docs/specs/t06-webui-shell-auth-admin.md`)

## Goal

Deliver the responsive Angular 22 + Spartan UI media discovery, title detail, interactive multi-mount folder browser, admin stream source picker & per-season batch matcher, atomic request fulfillment & user request tracking, and live SSE downloads queue views with 100% backend API contract parity.

## Acceptance criteria

- [ ] `web/src/app/core/models.ts` and `web/src/app/core/downloads-store.service.ts` provide typed DTOs matching `server/src/routes/{catalog,aiostreams,files,downloads,jellyfin,requests}.ts`, connect Admins to `/api/downloads/events` and Normal Users to `/api/requests/events`, fetch fresh REST snapshots on initial connect and SSE reconnect, synchronize `QueueStateService` for the shell badges and Quick Queue sheet, and tear down cleanly on logout (`R04`, `R09`, `R12`).
- [ ] `/search` (`SearchComponent`) provides debounced Cinemeta search (`GET /api/catalog/search?q=&type=all|movie|series`), `All` / `Movies` / `TV Series` filter chips, responsive poster cards with lazy images and fallback placeholders, loading skeletons, and subtle **`In Jellyfin`** availability badges (`R05`, `D08`, `R14`).
- [ ] `/title/:type/:id` (`TitleComponent`) renders a mobile-first backdrop/poster hero with full-width touch CTAs on `<sm`, loads metadata and library availability in parallel, supports series season tabs (including `Season 00` Specials), unreleased air-date badges, per-episode **`In Jellyfin`** badges, and episode multi-select with **Select Season** (skipping already-in-Jellyfin episodes for normal users) and **Clear** (`R05`, `R14`, `D08`).
- [ ] Normal Users see disabled *"Already in Jellyfin"* state on owned movies, submit requests via `RequestDialogComponent` (`POST /api/requests` with `Idempotency-Key`), and receive friendly deduplication toast summaries from `{ addedCount, skippedDuplicateCount, skippedLibraryCount }` without duplicate errors (`R12`, `D08`).
- [ ] Admins can open `FolderBrowserComponent` to browse multi-mount roots (`GET /api/files/roots`, `GET /api/files/browse`, excluding `.incomplete`) and create folders (`POST /api/files/mkdir`), and can open `SourcePickerComponent` for both direct downloads (`POST /api/downloads`) and atomic request fulfillment (`POST /api/requests/:id/fulfill` with `Idempotency-Key` + `expectedVersion`) (`R06`, `R07`, `R08`, `R10`, `R12`).
- [ ] `SourcePickerComponent` escapes all untrusted stream names/descriptions strictly via `{{ }}` (zero `[innerHTML]`), distinguishes `Cached` / `Uncached` / `Unknown` / `Unsupported` rows, applies client-side signal filters (resolution, **Cached only** defaulting to `cachedOnlyDefault` / `true`, text search, sort), requires explicit confirmation before queueing `uncached` streams, previews destination paths (`POST /api/files/preview-path`), handles `409 DESTINATION_EXISTS` collisions interactively (`suffix`, `overwrite`, or repick folder), supports per-season batch matching (`POST /api/streams/batch-match`) with selectable anchor episode and editable per-episode dispositions (**Download** + swap alternative, **Keep Pending** default for unmatched request items, **Fulfill Externally**, **Reject**), and shows 0-source fallback actions during request fulfillment (`R06`, `R07`, `R08`, `R10`, `R14`, `D04`, `D06`).
- [ ] `/requests` (`RequestsComponent`) renders *My Requests* for Normal Users (itemized counts like `4/5 Available · 1 Rejected`, progress bar, expandable episode pills with rejection reasons / notes, Cancel on `pending`, zero admin controls) and *All Requests* for Admins (status tabs, requester, note, cross-user overlap badge, `External`/`Mixed` badges, Fulfill, External Fulfillment modal, Reject modal, Reopen on declined items/requests, and Cancel) (`R04`, `R12`, `C08`, `C09`, `D08`).
- [ ] `/downloads` (`DownloadsComponent`, admin-only) renders live Active Queue and History tabs with SSE progress bars, speed (`MB/s`), ETA, destination path, Pause / Resume / Cancel controls, **Retry (Re-fetch URL)** (`POST /api/downloads/:id/retry` backed by `resolveFreshStreamUrl`), and **Remove from History** (`DELETE /api/downloads/:id`) clearly labeled as preserving downloaded media files (`R09`).
- [ ] `web/src/app/app.routes.ts` lazy-loads all feature views and removes the placeholder components; `cd web && bun test`, `cd web && bunx --bun tsc -p tsconfig.spec.json --noEmit`, `cd web && bunx --bun ng build`, `cd server && bun test`, and a live smoke test with `STATIC_DIR=../web/dist/web/browser` all pass cleanly (`R14`, `R15`).
- [ ] Zero forbidden external-UI or piracy-adjacent references appear anywhere in code, comments, UI copy, docs, or PR metadata (`C10`).

## Scope-out

- Docker image packaging, showcase README/screenshots, and Unraid DockerMan XML template (`T08`).
