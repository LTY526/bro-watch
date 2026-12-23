# t12-list-pagination-and-infinite-scroll

- **GitHub Issue:** `https://github.com/LTY526/bro-watch/issues/22`
- **ADR:** `docs/decisions/0012-list-pagination-and-infinite-scroll.md`
- **Depends on:** `T10` (`docs/specs/t10-title-credits-people-and-search-persistence.md`), `T11` (`docs/specs/t11-request-card-timeline-and-layout.md`)

## Goal

Add scalable pagination across every list view that can grow large: infinite scroll with persisted batch count on Search (`/search`), server-side classic page controls with accurate global tab counts on Requests (`/requests`), server-side classic page controls on Downloads History (`/downloads`) while keeping the Active Queue live and unpaginated, and progressive 25-item batching in the Source Picker.

## Acceptance criteria

- [x] `GET /api/requests` supports `page` (default `1`, integer `>= 1`), `pageSize` (default `20`, integer `1..100`), plus legacy `limit` (`1..500`) and `offset` (`>= 0`), returning `400` on invalid values.
- [x] `GET /api/requests` executes SQLite `COUNT(*)`, `LIMIT ? OFFSET ?`, and RBAC-scoped `GROUP BY status`, returning backwards-compatible `{ requests, pagination: { page, pageSize, total, totalPages }, statusCounts }` with strict `user_id` isolation for non-admin callers on `requests`, `pagination.total`, and `statusCounts`.
- [x] `GET /api/downloads` supports `page`, `pageSize`, `limit`, and `offset` with identical `400` validation and returns backwards-compatible `{ downloads, pagination: { page, pageSize, total, totalPages } }`.
- [x] Reusable `PaginationComponent` (`web/src/app/shared/pagination.component.ts`) and pure helpers (`pagination.utils.ts`) render mobile-friendly Spartan UI + Tailwind v4 `Prev` / numbered pages with `…` ellipsis / `Next` controls and `Showing X–Y of Z` summary with zero external dependencies.
- [x] Requests page (`/requests`) fetches paginated pages directly from `GET /api/requests?status=...&page=<n>&pageSize=20` for both Admin and Normal User views, resets to page `1` on tab switch, renders accurate global `statusCounts` on tab badges, refreshes cleanly on live SSE updates without duplicating rows, and clamps back to `totalPages` when mutations leave `page > 1` empty.
- [x] Downloads page (`/downloads`) keeps the **Active Queue** tab unpaginated and live via SSE, paginates the **History** tab server-side (`status=completed,failed,cancelled`, `pageSize = 20`) with `PaginationComponent`, displays global history total on the tab badge, and refreshes/clamps cleanly on terminal SSE transitions, cancel, retry, and history deletion.
- [x] Search page (`/search`) reveals results in batches of `20` (`SEARCH_BATCH_SIZE = 20`) using an `IntersectionObserver` sentinel (properly disconnected on destroy) plus an accessible **"Load more results"** fallback button and `"Showing X of Y"` indicator, triggers `/api/library/availability/:imdbId` lookups only for currently revealed cards, and persists `visibleCount` alongside `scrollY` in `SearchStateService` for exact Back-navigation restoration.
- [x] Source Picker (`source-picker.component.ts`) slices filtered streams in batches of `25` (`SOURCE_PICKER_BATCH_SIZE = 25`) with a **"Show more streams (X remaining)"** button and resets visible count to `25` whenever resolution, cached-only, query, sort, anchor episode, or season changes.
- [x] Backend tests (`server/tests/requests.test.ts`, `server/tests/downloader.test.ts`) and frontend unit tests (`web/src/app/shared/pagination.spec.ts`, `web/src/app/core/search-state.service.spec.ts`, `web/src/app/features/title/source-picker.spec.ts`) cover all pagination, clamping, user-isolation, validation, ellipsis, `visibleCount` restore, and batch-slicing behaviors.
- [x] `cd server && bun test`, `cd server && bun run typecheck`, `cd web && bun test`, `cd web && bunx --bun tsc -p tsconfig.spec.json --noEmit`, and `cd web && bunx --bun ng build` all exit `0`.
- [x] Zero forbidden external-UI or piracy-adjacent references appear anywhere in code, comments, UI copy, docs, commits, or PR metadata (`C10`).

## Scope-out

- Changing SQLite schema or adding database migrations (existing indexes on `requests` and `downloads` already support filtered paginated queries).
- Server-side Cinemeta search pagination (Cinemeta returns a single catalog response per query; client-side infinite scroll handles incremental rendering and availability hydration).
- Altering existing Request lifecycle state transitions or Download validation/move semantics.
