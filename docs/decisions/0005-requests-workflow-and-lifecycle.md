# 0005: Role-Based Requests Workflow, Atomic Fulfillment Lifecycle, and Authoritative Rollups

## Decision

Implement the media request workflow, deterministic in-transaction rollup engine, and unified atomic fulfillment lifecycle in `server/src/` across three cohesive modules:

1. **Single Authoritative In-Transaction Rollup (`server/src/services/request-rollup.ts`):**
   - Provide one shared `recomputeRequestSummary(db, requestId, now, options)` function used by both `RequestsService` and `DownloadManager` (replacing duplicated rollup logic in `services/downloader.ts`) so parent `requests` rows can never drift across code paths (`C07`).
   - Enforce the deterministic parent status priority order from `request_items`:
     1. `cancelled` — explicitly cancelled request or all items `cancelled`.
     2. `downloading` — at least one item is `queued` or `downloading`.
     3. `available` — all non-cancelled items are `available` (count > 0).
     4. `declined` — all non-cancelled items are `declined` (count > 0).
     5. `failed` — all non-cancelled, non-declined items are `failed` (with zero `available`, `pending`, `queued`, or `downloading` items).
     6. `pending` — all non-cancelled items are `pending` (count > 0).
     7. `partial` — any mixed resolution state (such as `4 available + 1 declined` or `2 available + 3 pending`).
   - Compute `requests.fulfillment_mode` (`download`, `external`, `mixed`, or `null`) from `available` items' `fulfillment_method` values, increment `requests.version` inside the same `BEGIN IMMEDIATE` transaction, and run `reconcileRequestsOnStartup(db)` on server boot to repair any drifted parent summary rows.

2. **Authoritative Request Service (`server/src/services/requests.ts`):**
   - **Graceful Deduplication and Library Availability Check (`D08`):** On `POST /api/requests`, evaluate requested movie or episode items against cached `checkJellyfinAvailability(db, imdbId)` (which merges Jellyfin library state with local `available` items) and the requester's own active/available items (`pending`, `queued`, `downloading`, `available`). Never fail with `409` on duplicate or already-in-library items: count items already in the library strictly under `skippedLibraryCount` (no double counting), count same-user duplicates under `skippedDuplicateCount`, create a request only for net-new items inside one `withImmediateTx` (`201`), or return `200` with `{ request: null, addedCount: 0, skippedDuplicateCount, skippedLibraryCount }` when no net-new items remain. Direct admin downloads via `/api/downloads` remain unrestricted.
   - **Unified Atomic Fulfillment (`POST /api/requests/:id/fulfill`, Admin-only):** Inside a single `BEGIN IMMEDIATE` transaction (`withImmediateTx`), enforce `Idempotency-Key` replay and payload-hash conflict detection (`409`), optimistic concurrency via `expectedVersion` (`409` `VERSION_CONFLICT`), and strict item state transition guards (`409` `CONFLICTING_TRANSITION` when modifying `cancelled`, `available`, or actively `queued`/`downloading` items). Apply per-item dispositions atomically:
     - `download`: stage `downloads` rows via `DownloadManager.createDownloadRecordInTx(..., { skipRequestRollup: true })` (rolling back the entire transaction on any collision or path confinement failure so zero orphan downloads remain), link `request_items.download_id`, and mark items `queued`.
     - `external` (`C08`): transition items directly to `available` with `fulfillment_method = 'external'`, per-item `fulfillment_note`, `resolved_by`, and `resolved_at`, optionally inserting a coalesced `jellyfin.refresh` outbox job in the same transaction (`D03`).
     - `decline` (`C09`): transition items to `declined` with required `decline_reason`, `resolved_by`, and `resolved_at`.
     - `pending`: keep or return eligible items to `pending`.
     Recompute parent summary, bump `requests.version` once, and store the idempotency record inside the same transaction. Only **after commit**, dispatch prepared downloads via `DownloadManager.dispatchPreparedDownload(...)` (gracefully handling per-item engine dispatch errors) and emit post-commit `DomainEventBus` events (`request.fulfilled`, `request.declined`, `request.updated`).
   - **Convenience Admin Actions & Cancellation:** Delegate `POST /api/requests/:id/fulfill-external` and `POST /api/requests/:id/decline` to the same atomic fulfillment path. Provide `POST /api/requests/:id/reopen` to transition `declined` items back to `pending` while clearing `decline_reason`. Enforce role-scoped `DELETE /api/requests/:id` cancellation: normal users may cancel only their own `pending` requests (`403` for non-owners, `409` for non-pending); admins may cancel any non-terminal request by first stopping linked active downloads via `DownloadManager.cancelDownload(...)` (cleaning `.incomplete` staging while never deleting finished files in media roots) before marking remaining non-available items and the parent request `cancelled`.
   - **Strict Role Isolation and Cross-User Overlap Visibility (`C05`, `D08`):** Return strictly sanitized `RequestDTO` payloads to normal users containing only their own requests, itemized counts, aggregate progress percentage, and per-item status/fulfillment/rejection metadata—never upstream stream URLs, tokens, internal download IDs, or server filesystem paths. Provide admins with all requests, requester usernames, internal download links, and cross-user overlap indicators (`hasOverlap`, `overlappingRequests`) whenever another user holds an active or pending request for the same IMDb ID and overlapping movie/episodes.

3. **Request HTTP Router and Sanitized SSE Integration (`server/src/routes/requests.ts`, `server/src/index.ts`, `server/src/listeners/sse.ts`):**
   - Mount `createRequestsRouter` at `/api/requests` with `GET /api/requests/events` wired ahead of `GET /api/requests/:id` so SSE streaming never collides with numeric request ID lookup.
   - Verify `SseBroker` delivers only user-scoped, strictly whitelisted `request.*` event payloads on `/api/requests/events` with zero upstream URLs, tokens, or filesystem paths.

## Why

- **Single-pass partial resolution without torn state (`R12`, `R13`, `C09`):** Allowing an admin to queue four episodes for download and decline one unavailable episode in one `BEGIN IMMEDIATE` transaction guarantees all-or-nothing persistence across `requests`, `request_items`, `downloads`, `event_jobs`, and `idempotency_keys`.
- **Zero rollup drift (`R12`, `R13`, `C07`):** Sharing one pure synchronous rollup implementation between `RequestsService` and `DownloadManager`—reinforced by a startup integrity repair pass—eliminates race conditions and async projection lag.
- **Frictionless requesting with clear feedback (`R11`, `R12`, `D08`):** Silently skipping already-requested and already-in-Jellyfin items while reporting exact counts avoids frustrating error walls for normal users while preserving full control for admins.
- **Least-privilege user experience (`R04`, `C05`):** Enforcing ownership checks, admin RBAC middleware, and explicit DTO/SSE field allowlists ensures infrastructure paths and upstream source metadata never leak to non-admin users.

## Alternatives considered

- **Async event-listener parent status rollup** — Rejected per `C07`: introduces read-after-write inconsistency, partial failure drift on crash, and conflicting concurrent transitions.
- **Returning `409 Conflict` on duplicate or already-owned request submissions** — Rejected per `D08`: degrades multi-episode season requests where a subset of episodes is already requested or available in Jellyfin.
- **Keeping separate rollup functions in `downloader.ts` and `requests.ts`** — Rejected: risks status priority divergence between download completion and admin fulfillment transitions.

## Consequences

- `server/src/services/downloader.ts` delegates `recomputeLinkedRequestInTx` to `recomputeRequestSummary` and adds optional `skipRequestRollup` on `createDownloadRecordInTx` and `skipRequestItemUpdate` on `cancelDownload` for clean atomic composition with `RequestsService`.
- `server/src/listeners/jellyfin.ts` honors `jellyfinRefreshQueuedInTx` on `request.fulfilled` events so external fulfillments that enqueue coalesced refreshes inside the domain transaction do not enqueue duplicate post-commit jobs.
- `server/src/index.ts` mounts `createRequestsRouter`, exposes `requestsService` on `AppRuntimeContext`, and executes `reconcileRequestsOnStartup(db)` on startup.
- Downstream frontend task `T07` can consume `/api/requests`, `/api/requests/:id`, `/api/requests/:id/fulfill`, `/api/requests/:id/fulfill-external`, `/api/requests/:id/decline`, `/api/requests/:id/reopen`, `DELETE /api/requests/:id`, and `/api/requests/events` directly.

## References

- Source task: `/Users/user/Documents/bro-watch-plan/tasks/T05-requests-workflow-and-lifecycle.md`
- Architecture & decisions: `/Users/user/Documents/bro-watch-plan/implementation-guide.md`, `/Users/user/Documents/bro-watch-plan/decisions.md` (`C05`, `C07`, `C08`, `C09`, `D03`, `D05`, `D08`)
- Requirements: `R04`, `R11`, `R12`, `R13`, `R15`
