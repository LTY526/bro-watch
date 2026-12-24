# 0014: Multi-Channel Notifications, Batched Digests & Email Providers

## Decision

Introduce immediate in-app notifications over existing SSE streams paired with a two-level extensible outbound delivery engine (`INotifier` + `IEmailProvider`) backed by SQLite `event_jobs` digests and pre-send suppression:

1. **Two-Level Channel & Provider Architecture (`server/src/services/notifiers/`):**
   - **Channel layer (`INotifier` + `NotifierRegistry`):** Every external delivery channel (`email` in v1; future `telegram`, `discord`, `ntfy`, `webhook`) implements `INotifier` (`channel`, `isEnabled(settings)`, `sendDigest(target, items, ctx)`, `sendTest(target, overrides)`) and registers in `NotifierRegistry`. Multiple channels can deliver simultaneously for the same request or admin alert.
   - **Email provider layer (`IEmailProvider` inside `EmailNotifier`):** `EmailNotifier implements INotifier` renders HTML + plain-text digests and delegates sending to a swappable `IEmailProvider`:
     - `ResendEmailProvider` — zero extra runtime dependencies via native `fetch` (`POST https://api.resend.com/emails` with `Authorization: Bearer <key>` and deterministic `Idempotency-Key`), avoiding residential ISP port 25/587 blocks and pairing cleanly with Cloudflare-managed domains.
     - `SmtpEmailProvider` — generic SMTP via `nodemailer` (`server/package.json`) supporting STARTTLS (587), implicit SMTPS (465), optional authentication (for unauthenticated local relays), timeouts, and `X-Idempotency-Key`.

2. **Channel-Agnostic Persistence (`005_notifications_and_targets` in `server/src/db.ts`):**
   - `user_notification_targets`: up to 5 saved targets per `(user_id, channel)` without verification, with `label`, `is_default`, and admin-only `receive_admin_alerts`.
   - `request_notification_targets`: 1-to-N snapshot of caller-selected saved targets validated strictly against `user_notification_targets` inside `createRequest`'s transaction.
   - `notifications`: immutable per-user in-app inbox rows (`request_created`, `request_resolved`, `download_failed`) with `read_at` tracking.
   - `notification_deliveries`: outbound delivery queue rows (`pending`, `sent`, `suppressed`) linked to `(channel, bucket_key, target, notification_id, request_id)` with `suppression_reason`.
   - All `channel` columns use `CHECK (length(trim(channel)) > 0)` rather than a hardcoded SQLite enum so adding a future channel such as `telegram` requires **zero** SQLite migrations.

3. **Terminal-Only User Alerts & Admin Triggers:**
   - User notifications fire exclusively on terminal request resolution (`counts.pending === 0 && counts.downloading === 0`) from the five authoritative rollup sites (`RequestsService.executeAtomicFulfill`, `RequestsService.cancelRequest`, and `DownloadManager.finalizeDownload`, `completeAlreadyMovedRow`, `markDownloadFailed`), covering `available`, `partial`, `failed`, `declined`, and admin-initiated `cancelled` (plus subsequent terminal state transitions). No user emails or bells fire while episodes are still `pending`, `queued`, or `downloading`.
   - Admin alerts fire on `request.created` (excluding self-requested admin actions) and optionally on `download.failed` when `notifyAdminOnDownloadFailed` is enabled (default `false`).
   - Admin outbound recipients combine opted-in saved admin targets (`receive_admin_alerts = 1`, scoped to per-admin buckets `admin:<adminUserId>:requests` / `admin:<adminUserId>:downloads`) plus optional static fallback addresses (`adminEmailRecipients`, deduplicated case-insensitively with saved admin targets taking precedence).

4. **Channel-Agnostic Outbox Digests & Pre-Send Suppression (`server/src/services/notification-digest.ts`):**
   - Outbox jobs use `event_type = 'notification.deliver_digest'` and `dedupe_key = 'notif:digest:<channel>:<bucketKey>'` so each channel retries independently without blocking or duplicating other channels.
   - Independent `adminDigest` (default debounce `10m` / max wait `60m`) and `userDigest` (default debounce `5m` / max wait `30m`) schedules support:
     - `debounce`: coalesces bursts while preserving `firstEnqueuedAt` in job payload so `next_run_at <= firstEnqueuedAt + maxWaitMinutes` (`0` sends immediately).
     - `interval`: fixed `1..24` hour cadence.
     - `daily`: `HH:MM` 24-hour time in `serverTimezone` using DST-safe local occurrence math (`getNextDailyOccurrenceMs`).
   - Saving digest or timezone changes in `PUT /api/settings` invokes `recalculatePendingJobs()` so already-queued digests reflect the updated schedule immediately.
   - Before calling `INotifier.sendDigest()`, `NotificationDigestService` marks obsolete rows `suppressed`:
     - `read_in_app` when `suppressEmailIfReadInApp === true` and the linked `notifications.read_at IS NOT NULL` (or for static fallback admin rows, when any admin read the corresponding notification).
     - `request_cancelled` / `request_acted` when an admin `request_created` delivery's request is deleted, cancelled, or no longer `pending`.
     - `download_recovered` when an admin `download_failed` delivery's download is no longer `failed`.
     - `channel_disabled` if the channel was disabled before the digest fired.
   - Remaining deliverable rows are grouped by `target`, captured by exact `deliveryId[]`, sent with a deterministic SHA-256 `idempotencyKey`, and marked `sent` per target immediately after each send succeeds so partial multi-target failures retry only unsent targets without duplicating earlier recipients.

5. **Write-Only Secret Hygiene & Live Test Endpoint:**
   - `resendApiKey` and `smtpPass` are strictly write-only in `PUT /api/settings` (never returned by `GET /api/settings`, represented only by `hasResendApiKey` and `hasSmtpPassword`, cleared exclusively via `clearResendApiKey` / `clearSmtpPassword`, and registered in `getKnownSecrets()`).
   - `POST /api/settings/test-email` accepts unsaved overrides without persisting them, redacts both saved and candidate secrets from error strings, and returns `{ ok: true | false, provider, error? }`.

## Why

- **Prevent notification fatigue:** Multi-episode requests and rapid household request bursts would otherwise trigger dozens of redundant emails; terminal-only rollups, max-wait debounce, and read-in-app suppression keep email quiet when users are actively watching the UI.
- **Future-proof for self-hosters:** Separating `INotifier` (channels) from `IEmailProvider` (mail transports) lets future contributors add Telegram, Discord, or ntfy simply by registering a new `INotifier` in `NotifierRegistry` and adding its settings fields—without touching SQLite schemas, request triggers, or the digest/suppression engine.
- **Frictionless custom-domain email:** Pairing Resend's HTTPS API with an inline Cloudflare DNS guide gives self-hosters reliable custom-domain email in minutes while keeping generic SMTP available for existing relays.

## Adding a Future Channel (Extension Guide)

To add a new channel (for example `telegram`):
1. Implement `TelegramNotifier implements INotifier` with `readonly channel = 'telegram'`, `isEnabled(settings)`, `sendDigest(target, items, ctx)`, and `sendTest(target, overrides)`.
2. Register `notifierRegistry.register(telegramNotifier)` in `server/src/index.ts`.
3. Add `'telegram'` to `SUPPORTED_NOTIFICATION_CHANNELS` and target validation in `server/src/routes/notification-targets.ts` and `server/src/routes/requests.ts`, plus channel settings in `server/src/routes/settings.ts`.
4. Add UI controls for saving Telegram chat IDs and configuring bot credentials—no SQLite migration or `NotificationDigestService` changes are required.

## Alternatives considered

- **Email-only tables and outbox events:** Rejected because introducing Telegram/Discord later would require schema migrations and duplicating debounce/suppression logic.
- **Sending email directly inside request/download handlers:** Rejected because transient upstream failures would block HTTP requests or drop notifications; durable `event_jobs` provide retries, coalescing, and startup recovery.
- **Mandatory email verification codes for household users:** Rejected (`D02`) to keep self-hosted onboarding lightweight while still preventing cross-user spoofing by validating `notifyTargets` strictly against the caller's own saved targets.

## Consequences

- `server/package.json` adds `nodemailer` (`@types/nodemailer` in devDependencies); `Dockerfile` installs it via `bun install --frozen-lockfile --production`.
- `server/src/db.ts` adds migration `5` (`005_notifications_and_targets`).
- `server/src/services/notifications.ts`, `server/src/services/notification-digest.ts`, `server/src/services/notifiers/{types,registry,email,email-providers}.ts`, and `server/src/routes/{notifications,notification-targets,email-test}.ts` implement the backend subsystem.
- `web/src/app/layout/{notification-bell,notification-inbox,account-dialog}.component.ts`, `web/src/app/core/notifications.utils.ts`, `web/src/app/features/title/request-dialog.component.ts`, `web/src/app/features/requests/requests.component.ts`, and `web/src/app/features/settings/settings.component.ts` implement the full user and admin UI.

## References

- GitHub Issues: `https://github.com/LTY526/bro-watch/issues/35`, `https://github.com/LTY526/bro-watch/issues/39`, `https://github.com/LTY526/bro-watch/issues/40`, `https://github.com/LTY526/bro-watch/issues/43`
- Spec: `docs/specs/t14-notifications-and-batched-email.md`
- Prior ADRs: `docs/decisions/0002-sqlite-auth-settings-events.md`, `docs/decisions/0005-requests-workflow-and-lifecycle.md`, `docs/decisions/0013-request-credits-ledger.md`
