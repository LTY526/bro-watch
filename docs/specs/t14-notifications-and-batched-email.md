# t14-notifications-and-batched-email

- **GitHub Issues:** `https://github.com/LTY526/bro-watch/issues/35` (in-app & targets backend), `https://github.com/LTY526/bro-watch/issues/39` (notifiers & digest worker), `https://github.com/LTY526/bro-watch/issues/40` (bell & targets UI), `https://github.com/LTY526/bro-watch/issues/43` (admin settings UI, guide, docs & E2E)
- **ADR:** `docs/decisions/0014-notifications-and-batched-email.md`
- **Depends on:** `T05` (`docs/specs/t05-requests-workflow-and-lifecycle.md`), `T13` (`docs/specs/t13-request-credits-ledger.md`)

## Goal

Provide immediate in-app bell notifications over live SSE alongside an extensible multi-channel batched delivery architecture (`INotifier` + `NotifierRegistry` + `IEmailProvider`) supporting Resend HTTPS API (with Cloudflare domain setup guidance) and generic SMTP, per-user saved targets (up to 5 per channel without verification), per-request 1-to-N target selection, terminal-only user resolution alerts, configurable debounced/interval/daily digests, and in-app read / status suppression.

## Acceptance criteria

- [x] SQLite migration `005_notifications_and_targets` adds channel-agnostic `user_notification_targets`, `request_notification_targets`, `notifications`, and `notification_deliveries` tables using `CHECK (length(trim(channel)) > 0)` so future channels (`telegram`, `discord`, `ntfy`, webhooks) require zero schema migrations.
- [x] `GET`/`POST`/`PATCH`/`DELETE /api/me/notification-targets` let any authenticated user manage up to `5` saved targets per channel without ownership verification (`isDefault`, optional `label`, and admin-only `receiveAdminAlerts`).
- [x] `POST /api/requests` validates optional `notifyTargets: Array<{ channel: 'email', target: string }>` strictly against the caller's own `user_notification_targets` inside the creation transaction and persists them in `request_notification_targets`.
- [x] Authoritative terminal rollup transitions across `RequestsService` (`executeAtomicFulfill`, `cancelRequest`) and `DownloadManager` (`finalizeDownload`, `completeAlreadyMovedRow`, `markDownloadFailed`) emit `request.resolved` strictly when `counts.pending === 0 && counts.downloading === 0` (excluding requester self-cancel). Zero user outcome notifications are emitted while any episode remains `pending`, `queued`, or `downloading`.
- [x] `GET /api/notifications`, `POST /api/notifications/:id/read`, and `POST /api/notifications/read-all` provide user-scoped inbox pagination, unread counts, and read transitions; `SseBroker` delivers `notification.created` and `notification.read` strictly to `payload.userId === client.userId` on both `/api/downloads/events` and `/api/requests/events`.
- [x] Two-level notifier architecture (`server/src/services/notifiers/`):
  - `INotifier` + `NotifierRegistry` manage outbound channels (`channel`, `isEnabled(settings)`, `sendDigest(target, items, ctx)`, `sendTest(target, overrides)`).
  - `EmailNotifier implements INotifier` renders HTML + plain-text digests and delegates transport to `IEmailProvider` (`ResendEmailProvider` via native `fetch` with `Idempotency-Key`, or `SmtpEmailProvider` via `nodemailer` with `X-Idempotency-Key`).
  - All provider errors and logs scrub saved and candidate write-only secrets via `sanitizeErrorMessage()`.
- [x] Channel-agnostic `NotificationDigestService` (`server/src/services/notification-digest.ts`) schedules outbox jobs (`event_type = 'notification.deliver_digest'`, `dedupe_key = 'notif:digest:<channel>:<bucketKey>'`) supporting independent `adminDigest` and `userDigest` schedules (`debounce` with `firstEnqueuedAt + maxWaitMinutes` cap, fixed `interval` hours, and DST-safe `daily` `HH:MM` in `serverTimezone`), recalculates pending job schedules when settings change, evaluates pre-send suppression (`read_in_app`, `request_cancelled`, `request_acted`, `download_recovered`, `channel_disabled`), and commits `status = 'sent'` per target by captured `deliveryId[]` so partial multi-target failures retry only unsent targets.
- [x] `GET`/`PUT /api/settings` (strict Zod schema) and `POST /api/settings/test-email` (mounted before `/api/settings`, supporting unsaved overrides without persisting) enforce write-only secret handling (`hasResendApiKey`, `clearResendApiKey`, `hasSmtpPassword`, `clearSmtpPassword`, XOR with `resendApiKey`/`smtpPass`), require valid `emailFromAddress` when `emailEnabled === true`, and expose `adminEmailRecipients`, `adminDigest`, `userDigest`, `suppressEmailIfReadInApp` (default `true`), and `notifyAdminOnDownloadFailed` (default `false`).
- [x] Frontend (`web/src/app/`) delivers:
  - Topbar `NotificationBellComponent` + `NotificationInboxComponent` with live SSE unread badge, relative/full timestamps, deep links to `/requests?requestId=<id>` (and `/downloads` for admin download failures), and mark-read / mark-all-read actions.
  - `AccountDialogComponent` with Saved Email Targets manager (max 5, default & admin-alert toggles) and Credit History tab.
  - Per-request email opt-in, 1-to-N saved email chips (pre-selecting defaults), and inline `+ Add email` inside `RequestDialogComponent`.
  - Admin **Notifications & Email** tab in `SettingsComponent` with provider selector (`Resend API` with inline expandable Cloudflare DNS setup guide vs `Generic SMTP`), write-only secret inputs with `Configured` badge & `Clear` checkbox, **Send Test Email** with inline feedback, **Admin Alert Recipients** (logged-in admin's saved targets with inline `receiveAdminAlerts` toggle + static fallback list), independent Admin and User digest schedule cards with client-side validation (`HH:MM`, `maxWaitMinutes >= debounceMinutes`, valid emails), and suppression/download-failed toggles.
- [x] End-to-end verification, unit/integration suites (`server` and `web`), and documentation (`docs/specs/`, `docs/decisions/`, `docs/architecture/overview.md`, `docs/user-guide.md`) match the shipped implementation.

## Scope-out

- Concrete UI and provider adapters for non-email channels such as Telegram, Discord, ntfy, or generic webhooks (designed as zero-migration extensions on `INotifier` + `NotifierRegistry`).
- Email ownership verification links/tokens (`D02`: household self-hosted users save up to 5 targets directly without email verification).
