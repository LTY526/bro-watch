# t21-requests-sorting-bulk-hide-and-direct-downloads

- **ADR:** `docs/decisions/0021-requests-sorting-bulk-hide-and-direct-downloads.md`
- **Issue:** https://github.com/LTY526/bro-watch/issues/59
- **Depends on:** `t20-dynamic-library-roots-and-safe-browse` (schema upgrades `v8` to `v9`)
- **Consumed by:** Web UI Requests controls (`T04`) and `bro-watch-ios` Requests controls (`T06`)

## Goal

Add pagination-safe server-side sorting on `GET /api/requests` for both Active and Hidden views, add atomic `POST /api/requests/bulk-hide` and `POST /api/requests/bulk-unhide` endpoints with SSE updates, add SQLite migration `009_request_origin`, and track single and batch admin direct downloads (`POST /api/downloads`) in the Requests system.

## Database migration `009_request_origin`

In `server/src/db.ts`, add migration version `9` (`009_request_origin`):

```sql
ALTER TABLE requests
ADD COLUMN origin TEXT NOT NULL DEFAULT 'request' CHECK (origin IN ('request', 'direct'));
```

- Pre-existing rows backfill to `'request'`.
- Existing file databases receive a `VACUUM INTO` pre-v9 backup before applying the migration.

## API contracts

### 1. `GET /api/requests` (Authenticated)

Query parameters added alongside `status`, `visibility`, `page`, `pageSize`, `limit`, and `offset`:

- `sortBy`: `'createdAt'` (default for both `active` and `hidden`) | `'fulfilledAt'` | `'updatedAt'` | `'title'` | `'status'` | `'username'` | `'hiddenAt'`
- `sortDir`: `'desc'` (default) | `'asc'`

Validation rules:

- Unknown `sortBy` or `sortDir` returns `400`.
- `sortBy=username` for a non-admin user returns `403`.
- `sortBy=hiddenAt` when `visibility=active` returns `400`.

Ordering rules:

- `createdAt`: `r.created_at <DIR>, r.id DESC`
- `fulfilledAt`: pre-aggregated `LEFT JOIN (SELECT request_id, MAX(resolved_at) AS fulfilled_at FROM request_items WHERE status = 'available' GROUP BY request_id) fa ON fa.request_id = r.id`, ordered by `fa.fulfilled_at <DIR> NULLS LAST, r.id DESC`
- `updatedAt`: `r.updated_at <DIR>, r.id DESC`
- `title`: `r.title COLLATE NOCASE <DIR>, r.id DESC`
- `username`: `u.username COLLATE NOCASE <DIR>, r.id DESC`
- `hiddenAt`: `uhr.hidden_at <DIR>, r.id DESC`
- `status`: explicit workflow rank (`pending` = 1, `downloading` = 2, `partial` = 3, `failed` = 4, `available` = 5, `declined` = 6, `cancelled` = 7) `<DIR>, r.id DESC`

Additive fields on every `RequestDTO` (list, detail, and mutations):

- `origin: 'request' | 'direct'`
- `fulfilledAt: number | null` (maximum `resolved_at` among `available` items, or `null`)

### 2. `POST /api/requests/bulk-hide` (Authenticated)

Registered before `/:id`. Request body:

```json
{ "requestIds": [12, 15, 19] }
```

- Validates 1 to 200 positive integers and deduplicates preserving order; invalid payloads return `400`.
- Always returns `200`:

```json
{ "hiddenIds": [12, 15], "skippedIds": [19], "hiddenCount": 7 }
```

- Authorized hideable requests (`counts.pending === 0 && counts.downloading === 0`) are inserted with `INSERT OR IGNORE INTO user_hidden_requests` and placed in `hiddenIds`.
- Missing, unauthorized (other users' requests for non-admins), or active requests are placed in `skippedIds`.
- Emits SSE `request.visibility_updated` (`{ userId, requestId: changedIds[0], requestIds: changedIds, hidden: true, hiddenCount }`) only when at least one row was newly inserted.

### 3. `POST /api/requests/bulk-unhide` (Authenticated)

Registered before `/:id`. Request body:

```json
{ "requestIds": [12, 15] }
```

- Validates 1 to 200 positive integers and deduplicates preserving order; invalid payloads return `400`.
- Deletes matching authorized rows from `user_hidden_requests` and returns `200`:

```json
{ "unhiddenIds": [12, 15], "hiddenCount": 5 }
```

- Emits SSE `request.visibility_updated` (`{ userId, requestId: unhiddenIds[0], requestIds: unhiddenIds, hidden: false, hiddenCount }`) only when at least one row was deleted.

### 4. `POST /api/downloads` (Admin)

- Single and batch item schemas accept optional `posterUrl?: string | null` (validated `http://` or `https://` URL or empty).
- Auto-links matching pending or failed `origin = 'request'` items as before.
- For remaining unmatched items with `createdBy != null`, creates admin-owned `requests` rows (`origin = 'direct'`, `status = 'downloading'`, `version = 1`) grouped by `(mediaType, LOWER(imdbId))` within the transaction. Tracks used `(seasonKey, episodeKey)` keys per group so duplicate tuples spill into a new direct request row instead of failing the `UNIQUE(request_id, season_key, episode_key)` constraint.
- Inserts `request_items` directly in `'queued'` status linked to `download_id`. Deducts 0 credits.
- Emits `request.updated` only (no `request.created`, no `request.fulfilled`, and no `request.resolved` notifications on completion, failure, or multi-admin cancellation).
- Cancelling a direct download marks its `queued`/`downloading` direct items `'cancelled'`. Retrying a cancelled direct download via `retryDownload` re-transitions those `'cancelled'` direct items back to `'queued'` and recomputes parent rollup and auto-unhide.
- Returns additive `request` (single) or deduplicated `requests` (batch) DTOs alongside `download` / `downloads`.

## Acceptance criteria

- [x] `GET /api/requests` defaults to `createdAt DESC` for both Active and Hidden views, supports all seven `sortBy` keys and both `sortDir` directions with deterministic `, r.id DESC` pagination, places `NULL` `fulfilledAt` rows last in both directions, rejects non-admin `sortBy=username` with `403`, and rejects active `sortBy=hiddenAt` with `400`.
- [x] `RequestDTO` includes `origin` and `fulfilledAt` consistently across list, detail, and mutation responses.
- [x] `POST /api/requests/bulk-hide` and `POST /api/requests/bulk-unhide` validate 1 to 200 positive integer IDs, enforce ownership and hideability, return accurate `hiddenIds`, `skippedIds`, `unhiddenIds`, and `hiddenCount`, and emit SSE `request.visibility_updated` only when at least one row changed.
- [x] Single and batch `POST /api/downloads` accept optional `posterUrl`, auto-link pending/failed `origin = 'request'` items, group unmatched items into admin-owned `origin = 'direct'` requests starting in `'downloading'`/`'queued'` (spilling duplicate keys cleanly), deduct 0 credits, and return `request`/`requests` DTOs.
- [x] Direct-download requests are invisible to normal users, suppress `request.created` and `request.resolved` notifications (including multi-admin cancellation), transition to `'cancelled'` on download cancel, and re-transition `'cancelled'` to `'queued'` on `retryDownload`.
- [x] Migration `009_request_origin` upgrades `v8` databases cleanly with a pre-v9 backup and keeps all server tests and `tsc --noEmit` passing.

## Scope-out

- Web UI sort, multi-select bulk hide/unhide, and direct-download badge changes (`T04`).
- iOS UI sort, multi-select bulk hide/unhide, and direct-download badge changes (`T06`).
- Bulk decline, bulk cancel, or bulk fulfill endpoints.
