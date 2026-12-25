# t16-request-hiding-email-gate-and-source-prefs

- **ADR:** `docs/decisions/0016-request-hiding-email-gate-and-source-prefs.md`
- **Issue:** https://github.com/LTY526/bro-watch/issues/47
- **Depends on:** None (blocks downstream Web `T03` and iOS `T05`)

## Goal

Add SQLite migration `v7` (`007_request_hiding_and_source_prefs`), per-user request hide/restore endpoints with centralized auto-unhide and user-scoped SSE `request.visibility_updated`, `emailEnabled` propagation across auth/notification-target endpoints with broadcast SSE `email.config_updated` and `notifyTargets` stripping when disabled, and admin-only `/api/me/source-picker-preferences`.

## API Contracts

### Request Visibility

- `POST /api/requests/:id/hide` (authenticated; own requests for users, any request for admins):
  - Returns `409` (`code: "REQUEST_NOT_HIDEABLE"`) when `counts.pending > 0 || counts.downloading > 0`.
  - Returns `200` with `{ requestId, hidden: true, hiddenCount }` (idempotent; does not bump `requests.version`).
  - Emits user-scoped SSE `request.visibility_updated` (`{ userId, requestId, hidden: true, hiddenCount }`) when state changes.
- `DELETE /api/requests/:id/hide` (authenticated; own requests for users, any request for admins):
  - Returns `200` with `{ requestId, hidden: false, hiddenCount }` (idempotent; does not bump `requests.version`).
  - Emits user-scoped SSE `request.visibility_updated` (`{ userId, requestId, hidden: false, hiddenCount }`) when state changes.
- `GET /api/requests?visibility=active|hidden`:
  - Defaults to `visibility=active`; invalid values return `400`.
  - Always returns `{ requests, pagination, statusCounts, hiddenCount }` where `statusCounts` reflects active (non-hidden) requests.
  - When `visibility=hidden`, bypasses `status` filters and orders by `hidden_at DESC, id DESC`.
  - Every `RequestDTO` includes `hidden: boolean`.
- `GET /api/requests/:id`:
  - Remains readable (`200`) when hidden by the caller and sets `request.hidden` for the caller.

### Outbound Email Gate

- `GET /api/auth/me`, `POST /api/auth/login` (web and mobile), `POST /api/auth/setup` (web and mobile), and `GET /api/me/notification-targets` include `emailEnabled: boolean`.
- `PUT /api/settings` broadcasts SSE `email.config_updated` (`{ enabled: boolean }`) when `emailEnabled` changes.
- `POST /api/requests` skips validation and persistence of `notifyTargets` when `emailEnabled === false`.
- `/api/me/notification-targets` `POST`/`PATCH`/`DELETE` routes remain valid regardless of `emailEnabled`.

### Per-Admin Source Picker Preferences

- `GET /api/me/source-picker-preferences` (admin-only; `401` unauthenticated, `403` non-admin):
  - Returns `200` with `{ preferences: { resolution, sortOrder, cachedOnly, isDefault, updatedAt } }`.
  - Defaults when no row exists: `resolution: "all"`, `sortOrder: "addon"`, `cachedOnly: getRawSettings(db).cachedOnlyDefault`, `isDefault: true`, `updatedAt: null`.
- `PUT /api/me/source-picker-preferences` (admin-only; `401` unauthenticated, `403` non-admin):
  - Strict Zod payload: `{ resolution: "all" | "2160p" | "1080p" | "720p" | "480p", sortOrder: "addon" | "size_desc" | "size_asc", cachedOnly: boolean }`.
  - Returns `200` with `{ preferences: { resolution, sortOrder, cachedOnly, isDefault: false, updatedAt } }`.

## Acceptance Criteria

- [x] Regular users can hide and restore their own requests and admins can hide and restore any request without affecting other users or bumping `requests.version`.
- [x] `POST /api/requests/:id/hide` returns `409` whenever `counts.pending > 0 || counts.downloading > 0`, including partial TV series requests with pending items.
- [x] Reopening declined items, retrying a failed download, auto-linking an overlapping failed request, fulfilling back to active/pending, cancelling a download, or external aria2 removal deletes `user_hidden_requests` rows inside `recomputeRequestSummary()` and emits `request.visibility_updated` post-commit.
- [x] `GET /api/requests` defaults to `visibility=active`, supports `visibility=hidden` bypassing status tabs while returning active `statusCounts`, returns `hiddenCount`, sets `RequestDTO.hidden`, keeps `GET /api/requests/:id` readable when hidden, and emits user-scoped SSE `request.visibility_updated`.
- [x] Authenticated users receive `emailEnabled` from `/api/auth/{me,login,setup}` and `/api/me/notification-targets`, receive broadcast SSE `email.config_updated` on toggle, and `POST /api/requests` skips validation and persistence of `notifyTargets` when `emailEnabled === false`.
- [x] Admins can read and update per-user `{ resolution, sortOrder, cachedOnly }` via `/api/me/source-picker-preferences`, while non-admins receive `403`.

## Scope-out

- OpenSubtitles integration and subtitle staging (`T02`).
- Web UI (`T03`) and iOS (`T05`) client changes.
