# t23-web-request-sorting-bulk-hide-and-direct-downloads

- **Issue:** https://github.com/LTY526/bro-watch/issues/63
- **Depends on:** `docs/specs/t21-requests-sorting-bulk-hide-and-direct-downloads.md` (`T02`)
- **Scope:** Web UI (`web/`) only

## Goal

Add server-side sorting controls to both Active and Hidden views on the Web UI Requests page, add multi-select bulk hide and restore actions, display a subtle `Direct` badge on admin direct-download requests, sync bulk visibility SSE updates in `DownloadsStoreService`, and forward `posterUrl` with accurate toast and store updates from `SourcePickerComponent`.

## Behavior and contracts

### 1. Models (`web/src/app/core/models.ts`)

Add request sorting, origin, bulk visibility, and direct-download response fields matching the `T02` backend contract:

- `RequestOrigin = 'request' | 'direct'`
- `RequestSortBy = 'createdAt' | 'fulfilledAt' | 'updatedAt' | 'title' | 'status' | 'username' | 'hiddenAt'`
- `RequestSortDir = 'asc' | 'desc'`
- `RequestDTO`: optional `origin?: RequestOrigin` and `fulfilledAt?: number | null`
- `BulkRequestVisibilityPayload`: `{ requestIds: number[] }`
- `BulkHideResponse`: `{ hiddenIds: number[]; skippedIds: number[]; hiddenCount: number }`
- `BulkUnhideResponse`: `{ unhiddenIds: number[]; hiddenCount: number }`
- `EnqueueDownloadPayload`: optional `posterUrl?: string | null`
- `DownloadResponse`: optional `request?: RequestDTO`
- `BatchDownloadResponse`: optional `requests?: RequestDTO[]`

### 2. Request utilities (`web/src/app/features/requests/requests.utils.ts`)

- Export `DEFAULT_REQUEST_SORT_BY = 'createdAt'` and `DEFAULT_REQUEST_SORT_DIR = 'desc'`.
- `getAvailableSortOptions({ isAdmin, visibility })` returns `createdAt`, `fulfilledAt`, `updatedAt`, `title`, and `status` for all users, appends `username` (`User`) for admins, and appends `hiddenAt` (`Hidden Date`) in Hidden view.
- `normalizeSortByForContext(sortBy, { isAdmin, visibility })` resets `hiddenAt` to `createdAt` outside Hidden view and resets `username` to `createdAt` for non-admin users.
- `buildRequestsListParams` always includes normalized `sortBy` and `sortDir` query parameters for both Active and Hidden views.
- Export `isDirectDownloadRequest`, `canSelectRequestForBulkAction`, `getEligibleBulkRequestIds`, `pruneSelectedRequestIds`, `formatBulkHideSummary`, and `formatBulkUnhideSummary`.

### 3. `DownloadsStoreService` (`web/src/app/core/downloads-store.service.ts`)

- Add `bulkHideRequests(requestIds)` calling `POST /api/requests/bulk-hide`, removing `hiddenIds` from the active cache, updating `hiddenRequestCount`, and incrementing `requestsRevision`.
- Add `bulkUnhideRequests(requestIds)` calling `POST /api/requests/bulk-unhide`, updating `hiddenRequestCount`, incrementing `requestsRevision`, and refreshing active requests when any row was restored.
- Update `handleRequestVisibilityUpdated` to process both bulk `requestIds` arrays and singular `requestId` values on `request.visibility_updated` SSE events.

### 4. `RequestsComponent` (`web/src/app/features/requests/requests.component.ts`)

- Render sort field `<select>` and ascending/descending direction toggle on both Active and Hidden views, defaulting to `createdAt` descending on both.
- Hide `User` from non-admin users, show `Hidden Date` only in Hidden view, and reset `hiddenAt` to `createdAt` whenever leaving Hidden view (including auto-return to Active when the last hidden request is restored).
- Reset pagination to page 1 and clear multi-select selection when changing sort field, sort direction, tab, page, or visibility view.
- Add `Select` / `Done` multi-select toggle, per-card `hlm-checkbox` controls (disabled on non-hideable cards in Active view), `Select All` (eligible items on current page), `Clear`, and bulk `Hide` / `Restore` toolbar calling `POST /api/requests/bulk-hide` and `POST /api/requests/bulk-unhide`.
- Show summary toasts reporting hidden/restored counts and any skipped active items, with an Undo action on bulk hide when at least one request was hidden.
- Render a subtle `Direct` badge and `Direct download by` attribution on cards where `req.origin === 'direct'`.

### 5. `SourcePickerComponent` and `source-picker.utils.ts`

- Forward `ctx.posterUrl` on single `POST /api/downloads` payloads and in `buildDirectDownloadPayloads` for batch direct downloads.
- Upsert returned `request` / `requests` into `DownloadsStoreService` and refresh requests when present.
- Format success toasts via `formatSingleDirectDownloadToast` and `formatBatchDirectDownloadToast` so `origin === 'direct'` requests toast `Tracked in Requests` instead of falsely reporting `Linked to pending request`, while still reporting user-request auto-links and mixed batches accurately.

## Acceptance criteria

- [x] Requests page renders sort controls on both Active and Hidden views, defaults to `createdAt` descending on both, passes `sortBy` and `sortDir` to `GET /api/requests`, resets to page 1 on sort change, hides `User` sort from normal users, and shows `Hidden Date` only in Hidden view.
- [x] Multi-select mode allows selecting multiple hideable cards in Active view or hidden cards in Hidden view, supports `Select All` on the current page, calls `POST /api/requests/bulk-hide` or `POST /api/requests/bulk-unhide`, updates `hiddenCount` and the visible list, and reports skipped active items clearly.
- [x] Direct-download requests display a subtle `Direct` badge and poster thumbnail; submitting a single or batch direct download forwards `posterUrl`, updates `DownloadsStoreService`, and does not falsely toast `Linked to pending request` for `origin === 'direct'`.
- [x] `cd web && bun test && bunx --bun tsc -p tsconfig.spec.json --noEmit && bunx --bun ng build` pass, and full GitHub Actions CI passes on the PR.

## Out of scope

- Backend `/api/requests` and `/api/downloads` changes (completed in `T02`).
- iOS Requests sorting, bulk hide/unhide, and direct-download UI (`T06`).
