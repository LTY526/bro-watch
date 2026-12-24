# 0013: Ledger-Backed Request Credits & Toggleable Allowance System

## Decision

Implement a fair-use request quota system backed by an append-only SQLite ledger, lazy DST-safe daily top-ups, single-transaction spend/refund semantics, and an instant global on/off feature switch:

1. **Cost Model & Roles:**
   - `1 credit = 1 request` regardless of whether the request is a movie or a multi-episode TV series request.
   - Requests where every selected item is skipped as already requested or already present in Jellyfin (`netNewItems.length === 0`) cost `0` credits.
   - Administrators always have unlimited (`∞`) credits and bypass balance checks.

2. **Schema & Append-Only Ledger (`004_request_credits_ledger` in `server/src/db.ts`):**
   - `user_credits` stores the current `balance` (`CHECK (balance >= 0)`), optional per-user `daily_allowance_override` (`NULL` or `>= 0`), and `last_refill_day` (`'YYYY-MM-DD'` in `serverTimezone`).
   - `credit_ledger` records every non-zero mutation (`CHECK (delta != 0)`) with `balance_after`, `reason` (`initial_grant`, `daily_refill`, `request_spend`, `request_refund`, `admin_adjust`), optional `request_id`, `actor_user_id`, redacted `note`, and `created_at`.
   - Unique partial indexes (`idx_credit_ledger_spend_once` and `idx_credit_ledger_refund_once`) enforce at the database layer that a request can never be charged or refunded more than once.

3. **Lazy DST-Safe Daily Top-Up (`server/src/services/credits.ts`, `server/src/services/timezone.ts`):**
   - Refills evaluate lazily inside `BEGIN IMMEDIATE` transactions whenever credits are inspected or spent on a new local calendar day (`last_refill_day < today`) in the configured IANA `serverTimezone` (default `UTC`).
   - Top-up adds `Math.max(0, effectiveDailyAllowance - balance)` so users reset up to their allowance each day while preserving any extra credits previously granted by an admin above the daily allowance.
   - When `effectiveDailyAllowance === 0` or `balance >= effectiveDailyAllowance`, `last_refill_day` advances without inserting a `0`-delta ledger entry.
   - Mid-day increases to `defaultDailyCredits` or clearing a user override apply on the next calendar day; `nextRefillAt` computes the exact next local midnight using `Intl.DateTimeFormat` (supported in Alpine via `tzdata`).

4. **Atomic Spend, `409 Conflict`, and Auto-Refund:**
   - `RequestsService.createRequest` checks `idempotency_keys`, deduplicates items, and invokes `CreditsService.spendForRequestInTx()` inside the same `withImmediateTx` transaction so concurrent requests cannot race below zero.
   - Insufficient balance throws `CreditError('INSUFFICIENT_CREDITS', ..., 409, { balance, required, dailyAllowance, nextRefillAt })`, serialized at the top level of the `409 Conflict` JSON body by `handleRequestError` in `server/src/routes/requests.ts`.
   - `refundForRequestInTx()` credits `+1` (`request_refund`) once per previously charged request when a requester cancels a pending request, an admin declines an entire request (`status = 'declined'`), or an admin cancels a request with `counts.available === 0`. Requests that only enter `failed` do not auto-refund because admins may retry downloads; partially fulfilled requests never auto-refund.

5. **Clean Feature Toggle (`creditsEnabled`):**
   - `creditsEnabled` (default `true`) is exposed via `GET /api/settings` (admin) and `GET /api/credits/me` (`enabled: boolean` for all authenticated users).
   - Turning `creditsEnabled` off skips balance checks and writes no `request_spend` rows while preserving all existing `user_credits` and `credit_ledger` history. Because disabled-era requests have no `request_spend` entry, cancelling or declining them later never mints a phantom refund.
   - Flipping `creditsEnabled` in `PUT /api/settings` emits `credits.config_updated` (`{ enabled }`) across all connected SSE streams so every open tab immediately hides or restores the credit pill, request dialog credit banner/block, Account dialog Credit History tab, and Admin Users Credits column.

## Why

- **Append-only auditability:** A ledger makes daily refills, spends, refunds, and manual admin adjustments transparent to both users and administrators without risking silent balance drift.
- **Zero background cron complexity:** Lazy day-key evaluation inside SQLite transactions avoids missed midnight cron ticks across container restarts and cleanly handles DST transitions.
- **Household flexibility:** Allowing admins to disable `creditsEnabled` completely (or customize per-user overrides down to `0`) supports both tightly rationed shared instances and unrestricted family deployments without throwing away history.

## Alternatives considered

- **Per-episode credit cost:** Rejected because requesting a 24-episode TV season would punish series fans compared to movie requests; `1 credit = 1 request` is predictable and easy to communicate.
- **Midnight timer job for refills:** Rejected because container downtime or timezone changes would require catch-up scheduling and bulk writes for inactive accounts; lazy top-up computes exact state on demand.
- **HTTP `402 Payment Required` or `429 Too Many Requests` for zero balance:** Rejected in favor of `409 Conflict` with structured `code: 'INSUFFICIENT_CREDITS'` to distinguish business-state quota exhaustion from HTTP auth/rate-limit throttling.

## Consequences

- `server/src/db.ts` adds migration `4` (`004_request_credits_ledger`).
- `server/src/services/timezone.ts`, `server/src/services/credits.ts`, and `server/src/routes/credits.ts` provide timezone math, ledger operations, and `/api/credits/me`.
- `server/src/routes/users.ts` enriches `UserDTO` with `credits` and adds admin credit inspection/adjustment/override endpoints.
- `server/src/listeners/sse.ts` adds user-scoped `credits.updated` and broadcast `credits.config_updated` events.
- `web/src/app/core/credits.utils.ts`, `web/src/app/layout/credit-history-dialog.component.ts`, `web/src/app/features/title/request-dialog.component.ts`, `web/src/app/features/users/users.component.ts`, and `web/src/app/features/settings/settings.component.ts` implement the full credit UX.

## References

- GitHub Issues: `https://github.com/LTY526/bro-watch/issues/33`, `https://github.com/LTY526/bro-watch/issues/36`
- Spec: `docs/specs/t13-request-credits-ledger.md`
- Prior ADRs: `docs/decisions/0002-sqlite-auth-settings-events.md`, `docs/decisions/0005-requests-workflow-and-lifecycle.md`
