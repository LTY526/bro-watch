# t18-web-request-hiding-email-gate-and-source-prefs

- **Issue:** https://github.com/LTY526/bro-watch/issues/50
- **Backend Spec:** `docs/specs/t16-request-hiding-email-gate-and-source-prefs.md`
- **Depends on:** `T01` (`f780628`)

## Goal

Deliver Web UI support for per-user request hiding and restoring with Undo toasts and a bottom **Hidden (N)** toggle, live `emailEnabled` gating across Request Media and Account Notification Emails, and per-admin persisted Source Picker preferences (`resolution` including `480p`, `sortOrder`, `cachedOnly`).

## Implemented Behavior

### Core State & SSE Sync (`web/src/app/core/`)
- `models.ts`: Added `hidden` on `RequestDTO`, `hiddenCount` on `RequestsListResponse`, `RequestVisibilityResponse`, `emailEnabled` on `AuthUserResponse` and `NotificationTargetsListResponse`, `SourcePickerPreferencesDTO` / `SourcePickerPreferencesResponse` / `UpdateSourcePickerPreferencesPayload`, and `ToastAction` on `ToastMessage`.
- `auth.service.ts`: Hydrates `emailEnabled` across `/api/auth/me`, `/api/auth/setup`, and `/api/auth/login`, resets on logout/session clear, and exposes `setEmailEnabled()`.
- `downloads-store.service.ts`: Tracks `emailEnabled` and `hiddenRequestCount`, rehydrates `emailEnabled` on `refreshAll()` reconnect via `/api/auth/me`, handles SSE `email.config_updated` and user-scoped `request.visibility_updated`, exposes `hideRequest()` / `unhideRequest()`, and prevents `upsertRequest()` from injecting `hidden: true` items into the active cache.
- `toast.service.ts` & `shared/toaster.component.ts`: Supports optional single-fire action buttons (such as **Undo**) that dismiss before invoking their callback.

### Requests Page Hide/Restore (`web/src/app/features/requests/`)
- `requests.utils.ts`: Added `canHideRequest()` (`counts.pending === 0 && counts.downloading === 0`), `buildRequestsListParams()` (omits `status` in `hidden` mode), and `shouldReturnToActiveAfterHiddenLoad()`.
- `requests.component.ts`:
  - Renamed series expand/collapse button label from `"Hide"` to `"Hide Episodes"` to avoid colliding with the request `"Hide"` button.
  - Added uniform `size="sm"` **Hide** button (with 6-second **Undo** toast) on eligible active cards and **Restore** button + `HIDDEN` badge on hidden cards (including `?requestId=<id>` deep-linked hidden cards pinned in Active view).
  - Added bottom **Hidden (N)** / **Back to Active** toggle bar below pagination, bypassing top status filter tabs, resetting `page = 1`, and returning automatically to Active view when the last hidden request is restored or unhidden via SSE.

### Disabled Email UX (`web/src/app/features/title/request-dialog.component.ts`, `web/src/app/layout/account-dialog.component.ts`)
- `notifications.utils.ts`: Extended `buildCreateRequestNotifyTargets(..., emailEnabled)` to omit `notifyTargets` when `emailEnabled === false`, and added `isRequestSubmitBlockedByEmail()`.
- `RequestDialogComponent`: Hides the email notification card when `!emailEnabled()`, resets `notifyByEmail` reactively if disabled mid-dialog, avoids blocking submission, and never sends `notifyTargets` when disabled.
- `AccountDialogComponent`: Renders an informational disabled-email banner above existing saved emails, disables add/edit/toggle controls while preserving Delete, and guards mutations in TypeScript.
- Both dialogs adopt the mobile PWA safe-area modal max-height (`max-h-[min(92dvh,calc(100dvh-env(safe-area-inset-top,0px)-1rem))]`).

### Persisted Source Picker Preferences (`web/src/app/features/title/source-picker.*`)
- Added `'480p'` to `SOURCE_PICKER_RESOLUTIONS` (`['all', '2160p', '1080p', '720p', '480p']`).
- Seeded `{ resolution, sortOrder, cachedOnly }` optimistically from user-scoped `localStorage` (`bro-watch:source-picker-prefs:<userId>`), reconciled with `GET /api/me/source-picker-preferences` without letting `settings.cachedOnlyDefault` clobber saved state or in-flight GETs overwrite fresh user clicks, and persisted changes quietly via `PUT /api/me/source-picker-preferences`.
- Kept `streamQuery` ephemeral on reopen.

## Verification

- `cd web && bun test`
- `cd web && bun run build`
