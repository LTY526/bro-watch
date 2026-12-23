# 0012: Scalable List Pagination, Infinite Scroll & Progressive Stream Batching

## Decision

Introduce scalable, mobile-friendly pagination across every view in `bro-watch` that can grow into large lists, choosing the interaction pattern best suited to each surface while preserving full REST backwards compatibility, live SSE updates, and RBAC isolation:

1. **Backend Server-Side Pagination (`GET /api/requests`, `GET /api/downloads`):**
   - Extract shared pagination query parsing and validation in `server/src/routes/pagination.ts`:
     - Supports `page` (default `1`, integer `1..1_000_000`) and `pageSize` (default `20`, integer `1..100`).
     - Preserves backwards-compatible legacy `limit` (`1..500`) and optional `offset` (`0..100_000_000`) query parameters so existing API callers and tests continue working unchanged.
     - Returns `400` on invalid, non-integer, negative, zero (`page`/`pageSize`/`limit`), or out-of-range values.
     - Computes `totalPages = Math.max(1, Math.ceil(total / pageSize))` so `totalPages` is always a valid 1-based page bound even when `total === 0`. Requests for a `page > totalPages` return an empty list alongside accurate `pagination` metadata so callers can clamp cleanly.
   - **`GET /api/requests` (`server/src/routes/requests.ts`, `server/src/services/requests.ts`):**
     - Executes `COUNT(*)` for the active filter and `LIMIT ? OFFSET ?` over `requests` ordered by `created_at DESC, id DESC`, strictly scoped to `user_id = ?` for normal users and unscoped for admins.
     - Executes a single RBAC-scoped `SELECT status, COUNT(*) FROM requests ... GROUP BY status` query to compute global `statusCounts` (`{ all, pending, active, partialFailed, completed, declined }`) across all pages, independent of the currently selected status tab.
     - Returns `{ requests, pagination: { page, pageSize, total, totalPages }, statusCounts }`, preserving top-level `requests: RequestDTO[]`.
   - **`GET /api/downloads` (`server/src/routes/downloads.ts`, `server/src/services/downloader.ts`):**
     - Admin-only as before. Executes `COUNT(*)` + `LIMIT ? OFFSET ?` over `downloads` ordered by `created_at DESC, id DESC` with optional `status` filtering.
     - Returns `{ downloads, pagination: { page, pageSize, total, totalPages } }`, preserving top-level `downloads: DownloadDTO[]`.

2. **Reusable Signal-Based Pagination Bar (`web/src/app/shared/pagination.component.ts`, `pagination.utils.ts`):**
   - Provide a zero-dependency Spartan UI + Tailwind v4 pagination bar displaying `Showing X–Y of Z`, `Prev`, smart numbered page buttons with `…` ellipses (never replacing a single page gap with an ellipsis), and `Next`.
   - Hide navigation buttons when `totalPages <= 1` so short lists stay uncluttered on mobile and desktop.

3. **Requests Page Server-Side Pagination + Live SSE Sync (`web/src/app/features/requests/requests.component.ts`):**
   - Query `GET /api/requests?status=...&page=<n>&pageSize=20` directly for both Admin (*All Requests*) and Normal User (*My Requests*) views.
   - Switching status tabs resets to `page = 1` and passes the matching `status` filter (`pending`, `downloading`, `partial,failed`, `available`, `declined,cancelled`, or omitted for `All`).
   - Display server-returned `statusCounts` on tab badges so counts stay accurate across all pages.
   - Subscribe to debounced SSE revision signals exposed by `DownloadsStoreService` (`requestsRevision`) so `request.created`, `request.updated`, `request.fulfilled`, `request.declined`, download lifecycle changes, and SSE reconnects reload the active page and `statusCounts` without duplicating rows across pages.
   - Automatically clamp back to `totalPages` when a mutation (cancel, reject, external fulfillment, reopen) or live update leaves the current page empty while `page > 1`.

4. **Downloads History Server-Side Pagination + Live Active Queue (`web/src/app/features/downloads/downloads.component.ts`):**
   - Keep the **Active Queue** tab unpaginated and live via `DownloadsStoreService` SSE, scoping `DownloadsStoreService.refreshDownloads()` to active statuses (`queued,downloading,paused,validating,moving`, `limit = 500`) so large download history never crowds out active transfers.
   - Paginate the **History** tab (`status=completed,failed,cancelled`, `pageSize = 20`) server-side with `PaginationComponent`, showing the global `pagination.total` on the History tab badge.
   - Reload the active history page cleanly on terminal SSE transitions (`downloadsHistoryRevision`), retries, cancellations, and history removals, clamping back to `totalPages` if the current page becomes empty while `page > 1`.

5. **Search Infinite Scroll & Back-Navigation Restoration (`web/src/app/features/search/search.component.ts`, `web/src/app/core/search-state.service.ts`):**
   - Reveal catalog search results progressively in batches of `20` (`SEARCH_BATCH_SIZE = 20`) using an `IntersectionObserver` sentinel at the bottom of the poster grid (disconnected cleanly in `ngOnDestroy` and when all results are revealed) alongside an accessible **"Load more results"** fallback button and `"Showing X of Y"` indicator.
   - Trigger `/api/library/availability/:imdbId` lookups incrementally only for currently revealed cards (deduped against `SearchStateService` availability cache and in-flight requests), avoiding unnecessary burst lookups for off-screen cards.
   - Persist `visibleCount` alongside `query`, `type`, `person`, `results`, and `scrollY` in `SearchStateService` so clicking a card in batch 2 or 3 and hitting **Back** restores the exact revealed batch count before restoring `scrollY`.

6. **Source Picker Progressive Stream Batching (`web/src/app/features/title/source-picker.component.ts`, `source-picker.utils.ts`):**
   - Slice filtered/sorted streams in batches of `25` (`SOURCE_PICKER_BATCH_SIZE = 25`), showing a **"Show more streams (X remaining)"** button when more than 25 streams match.
   - Reset the visible stream limit back to `25` whenever resolution, cached-only, text query, sort order, anchor episode, or season changes.

## Why

- **Prevent unbounded DOM & API growth:** As household request history and download logs accumulate over months, fetching and rendering hundreds of cards or rows degrades mobile responsiveness and wastes SQLite I/O.
- **Avoid availability request bursts on Search:** Cinemeta searches can return 50–80+ titles; lazy-revealing 20 cards at a time and checking Jellyfin availability only for revealed cards cuts initial API traffic dramatically while preserving seamless browsing and Back-button continuity.
- **Keep Active Queue immediate and accurate:** Active transfers require real-time byte-level SSE progress and are bounded by download concurrency, whereas terminal download history grows monotonically and benefits from classic page controls.
- **Preserve strict RBAC & compatibility (`R04`, `R14`):** SQLite `COUNT(*)` and `GROUP BY status` queries enforce `user_id` isolation for non-admin callers, and preserving top-level `requests`/`downloads` arrays plus legacy `limit`/`offset` avoids breaking any existing consumer.

## Alternatives considered

- **Client-side pagination for Requests and Downloads History:** Rejected because fetching all historical rows into memory does not scale and breaks once row counts exceed fixed fetch limits.
- **Cursor-based pagination for Requests and Downloads History:** Rejected because classic numbered pages with `Prev` / `Next` and `Showing X–Y of Z` give admins direct jump access and predictable counts alongside SQLite `OFFSET` over indexed `created_at` / `status` columns.
- **Virtual scrolling (`@angular/cdk/scrolling`) for Search and Source Picker:** Rejected because responsive multi-column poster grids with variable height cards and browser window scroll restoration work more reliably and with less complexity using progressive batching + `IntersectionObserver`.

## Consequences

- `server/src/routes/pagination.ts` adds reusable pagination parameter parsing and `PaginationMeta`.
- `server/src/routes/requests.ts` and `server/src/services/requests.ts` add `listRequestsPaginated` returning `{ requests, pagination, statusCounts }`.
- `server/src/routes/downloads.ts` and `server/src/services/downloader.ts` add `listDownloadsPaginated` returning `{ downloads, pagination }`.
- `web/src/app/shared/pagination.utils.ts` and `web/src/app/shared/pagination.component.ts` provide the reusable pagination bar.
- `web/src/app/core/downloads-store.service.ts` exposes `requestsRevision` and `downloadsHistoryRevision` signals for clean paginated SSE refreshes while keeping active queue fetches focused on active statuses.
- `web/src/app/core/search-state.service.ts` persists `visibleCount` per cached search entry.
- `web/src/app/features/requests/requests.component.ts`, `web/src/app/features/downloads/downloads.component.ts`, `web/src/app/features/search/search.component.ts`, and `web/src/app/features/title/source-picker.component.ts` adopt their respective pagination patterns.
- Backend and frontend unit tests cover pagination validation, SQLite user isolation, empty-page clamping, page-window ellipses, `SearchStateService` `visibleCount` restoration, and Source Picker batch slicing.

## References

- GitHub Issue: `https://github.com/LTY526/bro-watch/issues/22`
- Prior ADRs: `docs/decisions/0005-requests-workflow-and-lifecycle.md`, `docs/decisions/0010-title-credits-people-and-search-persistence.md`, `docs/decisions/0011-request-card-timeline-and-layout.md`
- Spec: `docs/specs/t12-list-pagination-and-infinite-scroll.md`
