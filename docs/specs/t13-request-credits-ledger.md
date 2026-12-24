# t13-request-credits-ledger

- **GitHub Issues:** `https://github.com/LTY526/bro-watch/issues/33` (backend), `https://github.com/LTY526/bro-watch/issues/36` (UI)
- **ADR:** `docs/decisions/0013-request-credits-ledger.md`
- **Depends on:** `T05` (`docs/specs/t05-requests-workflow-and-lifecycle.md`), `T12` (`docs/specs/t12-list-pagination-and-infinite-scroll.md`)

## Goal

Introduce a ledger-backed daily request credits system (`1 credit = 1 request`, default daily top-up of `5` credits in a configurable IANA `serverTimezone`, unlimited `∞` for admins, automatic one-time refund on cancel or full decline) with a global `creditsEnabled` toggle that cleanly disables enforcement and hides credit UI while preserving ledger history.

## Acceptance criteria

- [x] SQLite migration `004_request_credits_ledger` adds `user_credits` (`user_id`, `balance >= 0`, `daily_allowance_override`, `last_refill_day`, `updated_at`) and append-only `credit_ledger` (`delta != 0`, `balance_after >= 0`, `reason` in `'initial_grant' | 'daily_refill' | 'request_spend' | 'request_refund' | 'admin_adjust'`, `request_id`, `actor_user_id`, `note`, `created_at`) with unique partial indexes ensuring at most one `request_spend` and one `request_refund` per `request_id`.
- [x] `CreditsService` (`server/src/services/credits.ts`) performs DST-safe local calendar-day calculations (`server/src/services/timezone.ts`), lazily initializes new non-admin balances and tops up `balance` to `dailyAllowance` once per new calendar day in `serverTimezone` without erasing admin-granted credits above the allowance, and skips `0`-delta ledger inserts when allowance is `0`.
- [x] `POST /api/requests` spends `1` credit atomically inside the request creation `BEGIN IMMEDIATE` transaction when `creditsEnabled === true`, caller is non-admin, and `netNewItems.length > 0` (requests where every item is already requested or in Jellyfin cost `0` credits). Insufficient balance returns HTTP `409 Conflict` with top-level `{ error, code: 'INSUFFICIENT_CREDITS', balance, required, dailyAllowance, nextRefillAt }`.
- [x] Cancelling a pending request as the requester, declining all items (`status = 'declined'`), or cancelling a request as admin with `counts.available === 0` automatically credits `+1` (`request_refund`) at most once per paid request. Partial fulfillments and `failed` requests do not auto-refund.
- [x] When `creditsEnabled === false`, `POST /api/requests` bypasses credit enforcement and writes no `request_spend` rows (preventing phantom refunds if later cancelled/declined), existing `user_credits` and `credit_ledger` rows remain intact, and flipping `creditsEnabled` in `PUT /api/settings` broadcasts `credits.config_updated` over SSE to all connected clients.
- [x] API endpoints:
  - `GET /api/credits/me` returns `{ enabled, unlimited, balance, dailyAllowance, dailyAllowanceOverride, defaultDailyCredits, serverTimezone, lastRefillDay, nextRefillAt, entries, pagination }`.
  - `GET`, `POST`, and `PATCH /api/users` include role-aware `credits: CreditSummaryDTO`.
  - Admin endpoints `GET /api/users/:id/credits`, `POST /api/users/:id/credits/adjust`, and `PATCH /api/users/:id/credits` support paginated ledger inspection, positive/negative adjustments (clamped at `balance >= 0` with secret-redacted notes), and per-user `dailyAllowanceOverride` (`null` or integer `0..1000`).
  - `GET` / `PUT /api/settings` expose and validate `creditsEnabled` (default `true`), `defaultDailyCredits` (`0..1000`, default `5`), and `serverTimezone` (valid IANA timezone, default `'UTC'`).
- [x] `SseBroker` delivers user-scoped `credits.updated` events strictly to `payload.userId === client.userId` and broadcasts `credits.config_updated` to all connected clients on both admin and user streams.
- [x] Frontend (`web/src/app/`) displays a live topbar credit pill and `CreditHistoryDialogComponent`, shows credit cost / remaining balance / `409` block inside `RequestDialogComponent`, adds a Credits column + Adjust/Override/History dialogs in `UsersComponent`, adds the **Request Credits** tab in `SettingsComponent`, and hides all credit surfaces cleanly across open sessions when `creditsEnabled === false`.
- [x] Backend tests (`server/tests/credits.test.ts`, `server/tests/users.test.ts`, `server/tests/settings.test.ts`, `server/tests/db.test.ts`) and frontend tests (`web/src/app/core/credits.utils.spec.ts`, `web/src/app/core/downloads-store.service.spec.ts`, `web/src/app/core/settings-payload.spec.ts`) pass with zero typecheck or build errors.

## Scope-out

- Paid billing, external payment processors, or variable per-episode credit pricing (`1 credit = 1 request` for both movies and multi-episode TV series requests).
- Hard-deleting historical `credit_ledger` rows when `creditsEnabled` is turned off.
