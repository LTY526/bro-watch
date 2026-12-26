# 0021: Request sorting, bulk hide/unhide, and direct-download request tracking

## Decision

Extend the `bro-watch` Requests and Downloads backend with server-side request sorting, bulk hide/unhide endpoints, and unified request tracking for admin direct downloads:

1. **SQLite migration `009_request_origin` (`server/src/db.ts`):**
   - Add `origin TEXT NOT NULL DEFAULT 'request' CHECK (origin IN ('request', 'direct'))` to `requests` idempotently when the column is absent.
   - Add `RequestOrigin = 'request' | 'direct'` and expose `origin` and `fulfilledAt: number | null` on `RequestDTO` across list, detail, and mutation responses.

2. **Pagination-safe server-side sorting on `GET /api/requests` (`server/src/services/requests.ts`, `server/src/routes/requests.ts`):**
   - Default both `visibility=active` and `visibility=hidden` to `sortBy=createdAt` and `sortDir=desc`.
   - Allowlist `sortBy` values `createdAt`, `fulfilledAt`, `updatedAt`, `title`, `status`, `username`, and `hiddenAt`, and `sortDir` values `asc` and `desc`. Reject unknown values with `400`.
   - Reject `sortBy=username` for non-admin users with `403`. Reject `sortBy=hiddenAt` when `visibility=active` with `400`.
   - Compute `fulfilledAt` with a pre-aggregated subquery `LEFT JOIN (SELECT request_id, MAX(resolved_at) AS fulfilled_at FROM request_items WHERE status = 'available' GROUP BY request_id) fa ON fa.request_id = r.id` so multi-episode series never duplicate parent rows. Sort `fulfilledAt` with `NULLS LAST` in both directions.
   - Apply `COLLATE NOCASE` for `title` and `username`, explicit workflow-rank `CASE` ordering for `status` (`pending`, `downloading`, `partial`, `failed`, `available`, `declined`, `cancelled`), and `, r.id DESC` as a deterministic tie-breaker on every sort.
   - Compute `fulfilledAt` in `buildRequestDTO` as the maximum `resolved_at` among `available` items, or `null` when no item is `available`.

3. **Bulk hide and unhide endpoints (`server/src/services/requests.ts`, `server/src/routes/requests.ts`, `server/src/events/bus.ts`):**
   - Register `POST /api/requests/bulk-hide` and `POST /api/requests/bulk-unhide` before `/:id`.
   - Validate `{ requestIds: number[] }` as 1 to 200 positive integers and deduplicate while preserving order.
   - Execute updates inside `withImmediateTx`. Always return `200`: `bulk-hide` inserts authorized hideable rows (`pending === 0 && downloading === 0`) via `INSERT OR IGNORE` and returns `{ hiddenIds, skippedIds, hiddenCount }`, placing missing, unauthorized, or active IDs in `skippedIds` without revealing other users' IDs. `bulk-unhide` deletes matching authorized rows and returns `{ unhiddenIds, hiddenCount }` for rows deleted.
   - Extend `request.visibility_updated` with optional `requestIds?: number[]` and emit it only when at least one row changed. Keep single hide/unhide payloads unchanged.

4. **Admin direct-download request tracking (`server/src/services/downloader.ts`, `server/src/routes/downloads.ts`, `server/src/index.ts`, `server/src/services/request-rollup.ts`, `server/src/services/notifications.ts`):**
   - Inject `requestsService?: RequestsService` into `DownloadsRouterDeps` and wire it in `server/src/index.ts`.
   - Accept optional `posterUrl` (validated `http://` or `https://` URL or empty) on single and batch `POST /api/downloads` items.
   - Scope `findMatchingActionableRequestItemsInTx` to `AND r.origin = 'request'` so new direct downloads fulfill pending or failed user requests instead of unrelated failed direct downloads.
   - For unmatched items with `createdBy != null`, create admin-owned `requests` rows with `origin = 'direct'` and `status = 'downloading'` inside the same `withImmediateTx`, grouping items by `(mediaType, LOWER(imdbId))` and tracking used `(seasonKey, episodeKey)` keys per group so duplicate tuples spill into a separate direct request without violating `UNIQUE(request_id, season_key, episode_key)`. Insert `request_items` directly in `'queued'` status linked to `download_id`, deducting 0 credits.
   - Emit `request.updated` (never `request.created` or `request.fulfilled`) for newly created direct requests. Suppress `request.resolved` centrally in `buildRequestResolvedEventInTx` and guard both `handleRequestCreated` and `handleRequestResolved` in `NotificationsService` when `origin === 'direct'`, covering completion, failure, and multi-admin cancellation.
   - On download cancellation (`cancelDownload` and `pollOnce` `removed`), transition linked `origin = 'direct'` items from `queued`/`downloading` to `cancelled` instead of `pending`. On `retryDownload`, re-transition `cancelled` items belonging to `origin = 'direct'` requests back to `queued` and recompute parent rollups and auto-unhide.
   - Return additive `request` (single) and deduplicated `requests` (batch) DTOs on `POST /api/downloads`.

## Why

- Sorting on the server keeps pagination stable across pages and avoids client-side reordering bugs on large lists.
- Bulk hide and unhide via `POST` avoids HTTP proxy stripping of `DELETE` bodies, prevents ID enumeration by merging unauthorized and missing IDs into `skippedIds`, and handles partial eligibility when one item becomes active mid-flight.
- Tracking admin direct downloads as `origin = 'direct'` requests unifies download visibility on the Requests page without charging credits, polluting the Pending tab on cancellation, or generating self-notification spam.

## Alternatives considered

- **Using `DELETE /api/requests/hide` with a JSON body and failing the whole batch on one ineligible ID:** Rejected because proxies and clients often strip `DELETE` bodies, and a single mid-flight status change would abort an otherwise valid batch.
- **Reverting cancelled direct-download items to `pending`:** Rejected because admins did not submit a pending request and cancelled direct downloads would clutter the Pending queue.
- **Joining `request_items` directly in `listRequestsPaginated`:** Rejected because an ungrouped join multiplies rows for multi-episode series and breaks `LIMIT`/`OFFSET` pagination and `COUNT(*)`.

## Consequences

- SQLite schema advances from `v8` to `v9` with automatic `VACUUM INTO` pre-migration backup on existing file databases.
- Existing `GET /api/requests?visibility=hidden` default order changes from `hidden_at DESC` to `created_at DESC`; callers wanting hidden-date order pass `sortBy=hiddenAt&sortDir=desc`.
- All new response fields (`origin`, `fulfilledAt`, `requestIds`, `request`, `requests`) are additive and backwards compatible with existing clients.

## References

- Issue: https://github.com/LTY526/bro-watch/issues/59
- Spec: `docs/specs/t21-requests-sorting-bulk-hide-and-direct-downloads.md`
- Prior ADRs: `docs/decisions/0005-requests-workflow-and-lifecycle.md`, `docs/decisions/0012-list-pagination-and-infinite-scroll.md`, `docs/decisions/0014-notifications-and-batched-email.md`, `docs/decisions/0016-request-hiding-email-gate-and-source-prefs.md`
