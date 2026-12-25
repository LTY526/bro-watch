# 0016: Per-User Request Hiding, Outbound Email Gate Propagation, and Per-Admin Source Picker Preferences

## Decision

Extend `bro-watch`'s SQLite schema, request lifecycle, settings propagation, and preference routes with three backwards-compatible backend capabilities consumed by both the Angular Web UI (`T03`) and `bro-watch-ios` (`T05`):

1. **Migration `007_request_hiding_and_source_prefs` (`server/src/db.ts`):**
   - Add migration `7` (`007_request_hiding_and_source_prefs`) creating:
     - `user_hidden_requests (user_id, request_id, hidden_at)` with composite `PRIMARY KEY (user_id, request_id)`, `ON DELETE CASCADE` on both `users(id)` and `requests(id)`, and indexes on `(user_id, hidden_at DESC)` and `(request_id)`.
     - `user_source_picker_preferences (user_id, resolution, sort_order, cached_only, updated_at)` with `PRIMARY KEY (user_id)` referencing `users(id) ON DELETE CASCADE` and strict `CHECK` constraints (`resolution IN ('all', '2160p', '1080p', '720p', '480p')`, `sort_order IN ('addon', 'size_desc', 'size_asc')`, `cached_only IN (0, 1)`).

2. **Per-User Request Hiding, Centralized Auto-Unhide, and Visibility SSE (`server/src/services/request-rollup.ts`, `server/src/services/requests.ts`, `server/src/services/downloader.ts`, `server/src/routes/requests.ts`, `server/src/events/bus.ts`, `server/src/listeners/sse.ts`):**
   - Hide eligibility (`canHideRequest`): requires `counts.pending === 0 && counts.downloading === 0`. This blocks hiding active/pending items as well as `partial` TV series requests that still have `pending` episodes (`D01`).
   - Add idempotent `POST /api/requests/:id/hide` and `DELETE /api/requests/:id/hide`. Regular users may hide/restore only their own requests (`403` otherwise); admins may hide/restore any request. Neither endpoint mutates `requests.version` or `requests.updated_at`, and neither affects any other user's visibility.
   - Centralize auto-unhide in `recomputeRequestSummary()`: whenever `!canHideRequest(calculated.counts)`, delete all `user_hidden_requests` rows for `requestId` inside the active transaction (before any `onlyIfChanged` early return) and return `unhiddenUserIds: number[]` on `RequestRollup`. Callers emit user-scoped `request.visibility_updated` post-commit via `emitAutoUnhideEvents()`, covering reopen, download retry, overlapping request auto-link, fulfill (`download` and `pending`), download cancel, and external aria2 removal (`pollOnce`).
   - Extend `GET /api/requests` with `visibility=active|hidden` (default `'active'`, `400` otherwise):
     - Always returns `statusCounts` computed over active (non-hidden) rows plus `hiddenCount`.
     - `visibility=hidden` bypasses status filter tabs and orders by `uhr.hidden_at DESC, r.id DESC`.
     - Every `RequestDTO` includes `hidden: boolean`, and `GET /api/requests/:id` remains readable when hidden so deep links keep working.
   - Add `'request.visibility_updated'` (`{ userId, requestId, hidden, hiddenCount }`) to `USER_SCOPED_EVENTS` in `SseBroker`.

3. **Outbound Email Gate Propagation and Stale `notifyTargets` Stripping (`server/src/routes/auth.ts`, `server/src/routes/notification-targets.ts`, `server/src/routes/settings.ts`, `server/src/services/requests.ts`, `server/src/events/bus.ts`, `server/src/listeners/sse.ts`, `server/src/index.ts`):**
   - Include `emailEnabled: getRawSettings(db).emailEnabled` on `GET /api/auth/me`, `POST /api/auth/login`, `POST /api/auth/setup`, and `GET /api/me/notification-targets`.
   - Add `onEmailConfigChanged` on `createSettingsRouter` and broadcast `'email.config_updated'` (`{ enabled }`) via `BROADCAST_EVENTS` whenever `emailEnabled` changes in `PUT /api/settings`.
   - In `RequestsService.createRequest()`, when `getRawSettings(this.db).emailEnabled === false`, skip both `validateSavedNotificationTargetsInTx()` and `persistRequestNotificationTargetsInTx()` so stale clients submitting `notifyTargets` never fail with `400` and persist zero email targets. Keep `/api/me/notification-targets` CRUD routes valid on the server while UI enforces read-only/delete-only mode (`D05`).

4. **Per-Admin Source Picker Preferences API (`server/src/services/source-picker-preferences.ts`, `server/src/routes/source-picker-preferences.ts`, `server/src/index.ts`):**
   - Register admin-only `GET /api/me/source-picker-preferences` and `PUT /api/me/source-picker-preferences` (non-admins receive `403`).
   - Return `{ preferences: { resolution, sortOrder, cachedOnly, isDefault, updatedAt } }` matching the `/api/catalog/preferences` response wrapper convention.
   - When no row exists for the admin, return defaults `{ resolution: 'all', sortOrder: 'addon', cachedOnly: getRawSettings(db).cachedOnlyDefault, isDefault: true, updatedAt: null }` without writing to SQLite (`D06`).

## Why

- **Single source of truth for auto-unhide:** Putting auto-unhide in `recomputeRequestSummary()` eliminates drift across the six distinct transition paths (reopen, retry, overlapping auto-link, fulfill, cancel, and external removal) and ensures `partial` requests that stay `'partial'` after reopening a declined episode still auto-unhide.
- **Per-user isolation without version churn:** Storing hidden state in `user_hidden_requests` keeps `requests.version` optimistic concurrency tokens unaffected when users tidy their own views.
- **Graceful email toggle transitions:** Returning `emailEnabled` on auth and target bootstrap endpoints, broadcasting `email.config_updated` over SSE, and ignoring stale `notifyTargets` during request creation prevent race-condition `400` errors while allowing admins to pre-configure notification targets before turning email on.
- **Cross-device admin ergonomics:** Storing `{ resolution, sortOrder, cachedOnly }` per admin on the server keeps Web UI and iOS Source Picker preferences synchronized without sharing one global override across multiple admins.

## Alternatives considered

- **Checking only top-level `request.status` for hide eligibility:** Rejected (`D01`) because `calculateRequestRollup()` returns `status = 'partial'` both for finished mixed outcomes and for series with remaining `pending` episodes.
- **Rejecting `POST /api/requests` with `400` when `emailEnabled === false` and `notifyTargets` is supplied:** Rejected (`D05`) because a client tab open while an admin disables email would fail request creation unexpectedly.
- **Storing Source Picker preferences in global `settings` or client-only storage:** Rejected (`D06`) because multiple admins have distinct preferences and admins switch between Web UI and iOS.

## Consequences

- `server/src/db.ts` advances schema version to `v7` (`007_request_hiding_and_source_prefs`).
- `GET /api/auth/me`, `POST /api/auth/login`, `POST /api/auth/setup`, and `GET /api/me/notification-targets` gain additive `emailEnabled: boolean`.
- `GET /api/requests` gains additive `hiddenCount: number` and `RequestDTO.hidden: boolean`, plus `visibility=active|hidden` query filtering.
- `server/tests/auth.test.ts`, `server/tests/db.test.ts`, `server/tests/requests.test.ts`, and `server/tests/notifications.test.ts` are updated for the new schema tables, additive `emailEnabled` auth payload, and `emailEnabled === false` `notifyTargets` stripping behavior.

## References

- Issue: https://github.com/LTY526/bro-watch/issues/47
- Spec: `docs/specs/t16-request-hiding-email-gate-and-source-prefs.md`
- Prior ADRs: `docs/decisions/0005-requests-workflow-and-lifecycle.md`, `docs/decisions/0014-notifications-and-batched-email.md`, `docs/decisions/0015-mobile-bearer-auth-and-sliding-sessions.md`
