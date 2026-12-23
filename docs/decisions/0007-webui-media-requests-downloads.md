# 0007: WebUI Catalog Search, Title Detail, Source Picker, Per-Season Batch Matcher, Requests & Live SSE Downloads Queue

## Decision

Implement the complete responsive Angular 22 + Spartan UI + Tailwind CSS v4 media workflow in `web/` replacing the `T06` placeholder routes with lazy-loaded feature views, backed by a role-aware live SSE store:

1. **Typed DTOs, Idempotent API Client & Role-Aware Live SSE Store (`web/src/app/core/`):**
   - Extend `models.ts` to match `server/src/routes/{catalog,aiostreams,files,downloads,jellyfin,requests}.ts` 1:1 (`CatalogSearchCard`, `CatalogMetaDTO`, `LibraryAvailabilityResult`, `ParsedStreamDTO`, `BatchMatchEpisodeResult`, `BrowseMediaResult`, `PreviewPathResponse`, `DownloadDTO`, `RequestDTO`, `RequestItemDTO`, `CreateRequestResponse`, `FulfillRequestPayload`).
   - Extend `ApiService` with optional per-request headers (for `Idempotency-Key` on request creation and fulfillment mutations) and preserve structured error details (`code`, `details`) on `ApiError` so `409 DESTINATION_EXISTS` and `409 VERSION_CONFLICT` responses can be handled interactively.
   - Implement `DownloadsStoreService` with role-aware `EventSource` subscriptions:
     - **Admin:** connects to `/api/downloads/events` (receiving live download progress/state and request updates) and refreshes `/api/downloads` + `/api/requests`.
     - **Normal User:** connects to `/api/requests/events` (receiving own request updates only) and refreshes `/api/requests`.
     - Performs a fresh REST snapshot on initial connect **and** on every SSE reconnect after a drop so UI state never drifts (`R09`, `R12`).
     - Synchronizes active download counts and summary cards into `QueueStateService.setSnapshot(...)` so `ShellComponent`'s sidebar badge, mobile tab badge, and slide-over Quick Queue sheet update live across every view.
     - Tears down the `EventSource` and clears state cleanly on logout or session loss.

2. **Catalog Search & Title Detail (`web/src/app/features/search/`, `web/src/app/features/title/`):**
   - `SearchComponent` (`/search`): Debounced Cinemeta search (`GET /api/catalog/search?q=&type=all|movie|series`) with `All` / `Movies` / `TV Series` filter chips, responsive 2-to-5-column poster card grid with lazy-loaded artwork and graceful fallback, skeleton loaders, subtle **`In Jellyfin`** badges from cached `GET /api/library/availability/:imdbId` lookups, and `Requested` indicators (`R05`, `D08`).
   - `TitleComponent` (`/title/:type/:id`): Parallel metadata (`GET /api/catalog/meta/:type/:id`) and library availability (`GET /api/library/availability/:imdbId`) loading; mobile-first full-width backdrop/poster hero and touch-friendly full-width CTAs on `<sm`; series season tabs including `Season 00` (Specials), unreleased air-date badges, per-episode **`In Jellyfin`** badges, multi-episode selection with **Select Season** (auto-skipping episodes already in Jellyfin for normal users) and **Clear** controls (`R05`, `R14`, `D08`).
   - Normal users request movies (disabled with *"Already in Jellyfin"* when already owned) or selected episodes via `RequestDialogComponent`, which submits `POST /api/requests` with `Idempotency-Key` and formats `{ addedCount, skippedDuplicateCount, skippedLibraryCount }` as a friendly deduplication toast (`D08`).
   - Admins remain unrestricted from selecting and downloading titles already in Jellyfin (for upgrades or replacements), protected by `409` no-clobber destination checks (`R08`, `D08`).

3. **Admin Interactive Folder Browser, Source Picker & Per-Season Batch Matcher (`web/src/app/features/title/`):**
   - `FolderBrowserComponent`: Responsive bottom-sheet / modal browsing configured multi-mount media roots (`GET /api/files/roots`, `GET /api/files/browse?path=...`), excluding `.incomplete` everywhere, with breadcrumbs and inline **New Folder** creation (`POST /api/files/mkdir`) (`R08`, `D05`).
   - `SourcePickerComponent`: Supports both direct admin downloads (`POST /api/downloads`) and atomic request fulfillment (`POST /api/requests/:id/fulfill` with `Idempotency-Key` and `expectedVersion`).
     - Renders parsed stream badges (`2160p`/`1080p`, codec, HDR, audio, file size, `Cached` / `Uncached` / `Unknown`, and distinct `Unsupported` / `Error` rows for non-HTTP entries) with raw stream names and descriptions escaped strictly via Angular `{{ }}` interpolation — zero `[innerHTML]` (`R06`, `R14`).
     - Signal-computed client-side filtering (resolution chips, **Cached only** toggle defaulting to settings `cachedOnlyDefault` / `true` per `D06`, text search, and `Addon Order` / `Size Desc` / `Size Asc` sorting) plus an explicit confirmation gate before queueing any `uncached` stream (`D06`).
     - Per-season batch flow (`D04`, `C08`, `C09`): groups multi-episode selections per season with a selectable anchor episode per season, calls `POST /api/streams/batch-match`, and renders an editable **Batch Review Table** displaying confidence (`High · Same Release`, `Medium · Similar`, `No Match`) and per-episode dispositions (**Download** with candidate source swapping, **Keep Pending** as default for unmatched request items, **Fulfill Externally** + optional note, **Reject** + required reason). Applying submits ONE atomic `POST /api/requests/:id/fulfill` (or `POST /api/downloads` for direct admin downloads).
     - When 0 playable sources exist during request fulfillment, exposes direct **Mark Fulfilled Externally** and **Reject with Reason** fallback controls.
     - Destination & no-clobber controls: library root preset chips, **Browse Folder** integration, per-download **Jellyfin Naming** toggle, live destination path preview (`POST /api/files/preview-path`), and an interactive **`409 DESTINATION_EXISTS`** collision dialog offering **Keep Both (Suffix)**, **Overwrite Existing**, or **Pick Another Folder** (`R08`, `R10`).

4. **Requests & Admin Live Downloads Queue (`web/src/app/features/requests/`, `web/src/app/features/downloads/`):**
   - `RequestsComponent` (`/requests`):
     - Normal Users (*My Requests*): itemized progress summary (`4/5 Available · 1 Rejected`), live progress bar while downloading, expandable per-episode status pills with `declineReason` / `fulfillmentNote`, and **Cancel** on `pending` requests with zero admin controls (`R04`, `R12`).
     - Admins (*All Requests*): status tabs (`All`, `Pending`, `Active`, `Partial / Failed`, `Completed`, `Declined`), requester name, note, cross-user **Overlap** warning badge (`hasOverlap` / `overlappingRequests`), `External` / `Mixed` fulfillment badges, **Fulfill** (launching pre-loaded `SourcePickerComponent`), **Mark Fulfilled (External)** modal (whole request or episode subset + note + optional Jellyfin refresh), **Reject** modal (whole request or episode subset + reason), **Reopen** on declined items/requests (`POST /api/requests/:id/reopen`), and **Cancel** (`R12`, `C08`, `C09`, `D08`).
   - `DownloadsComponent` (`/downloads`, admin-only): Active Queue and History tabs driven live by `DownloadsStoreService`, showing progress bars, speed (`MB/s`), ETA, destination path, Pause / Resume / Cancel controls, **Retry (Re-fetch URL)** (`POST /api/downloads/:id/retry`) on failed/cancelled items, and **Remove from History** (`DELETE /api/downloads/:id`) explicitly labeled as preserving downloaded media files (`R09`).
   - Wire `DownloadManager`'s `resolveFreshStreamUrl` hook in `server/src/index.ts` to `aiostreamsService.matchSourceForRetry` so `POST /api/downloads/:id/retry` without a manual URL automatically re-fetches a fresh stream URL matching the persisted `sourceFingerprint` (`R09`).

## Why

- **End-to-end contract parity:** Reading all backend routes and schemas directly ensures zero payload drift (strict Zod schemas, `Idempotency-Key` headers, `expectedVersion` optimistic locking, and `409` conflict recovery).
- **XSS & secret safety (`R04`, `R14`):** Untrusted stream addon text is rendered solely through Angular text interpolation (`{{ }}`), normal users only connect to `/api/requests/events` and never receive stream URLs or server paths, and lazy-loaded feature chunks keep the initial bundle comfortably under Angular's production budget.
- **Resilient live UX (`R09`, `R12`):** Re-fetching REST snapshots on SSE reconnect prevents missed transitions during network interruptions or container restarts, while pushing active queue summaries into `QueueStateService` keeps the persistent shell badge and Quick Queue sheet synchronized on every route.

## Alternatives considered

- **Polling REST endpoints on fixed timers instead of SSE** — Rejected: introduces UI lag during active downloads and unnecessary server load when `SseBroker` already streams role-scoped events with heartbeats.
- **Issuing separate API calls per episode in the Batch Review Table** — Rejected per `C09`: violates atomic fulfillment semantics and risks partial inconsistent request states; all per-episode dispositions submit in one atomic `POST /api/requests/:id/fulfill` command.
- **Treating duplicate user requests as `409` errors** — Rejected per `D08`: graceful server-side deduplication with a clear client toast summary provides a smoother multi-episode UX.

## Consequences

- `web/src/app/app.routes.ts` replaces all four placeholder components with lazy-loaded `SearchComponent`, `TitleComponent`, `RequestsComponent`, and `DownloadsComponent`, and `web/src/app/features/placeholders/placeholders.component.ts` is removed.
- `ShellComponent` initializes and disposes `DownloadsStoreService` reactively based on authentication state.
- `server/src/index.ts` connects `DownloadManager`'s optional `resolveFreshStreamUrl` callback to `aiostreamsService.matchSourceForRetry` when a stream addon manifest URL is configured.
- Unit tests verify `DownloadsStoreService` (role-scoped SSE endpoints, reconnect snapshot fetch, `QueueStateService` sync, logout teardown), source picker filters & uncached gate, per-season batch payload assembly, and graceful deduplication toast formatting.

## References

- Source task: `/Users/user/Documents/bro-watch-plan/tasks/T07-webui-media-requests-downloads.md`
- Architecture & decisions: `/Users/user/Documents/bro-watch-plan/decisions.md` (`C04`–`C10`, `D04`–`D06`, `D08`), `/Users/user/Documents/bro-watch-plan/implementation-guide.md`
- Requirements: `R04`, `R05`, `R06`, `R07`, `R08`, `R09`, `R10`, `R12`, `R14`, `R15`
