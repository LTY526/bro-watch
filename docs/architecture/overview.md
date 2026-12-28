# bro-watch Architecture Overview

`bro-watch` is a single-container self-hosted web application pairing a **Bun + TypeScript + Hono** backend with an embedded **SQLite** database (`bun:sqlite`), bundled **`aria2c`** download engine, and a static **Angular 22 + Spartan UI + Tailwind CSS v4** frontend.

## System Topology

```mermaid
flowchart LR
  Browser["Browser (Angular 22 SPA)"]
  Proxy["Optional Reverse Proxy / LAN"]
  Entry["PID 1: docker-entrypoint.sh"]
  Bun["Bun + Hono Server (:8080)"]
  Aria2["aria2c JSON-RPC (127.0.0.1:6800)"]
  DB[("SQLite WAL (/config/bro-watch.db)")]
  Media["Mounted Media Roots (/media/*)"]
  Catalog["Catalog Metadata API"]
  Streams["Configured HTTP Stream Manifest"]
  Jellyfin["Jellyfin Server"]
  Email["Outbound Email (Resend HTTPS / SMTP)"]

  Browser --> Proxy --> Bun
  Entry --> Bun
  Entry --> Aria2
  Bun --> DB
  Bun --> Aria2
  Aria2 --> Media
  Bun --> Media
  Bun --> Catalog
  Bun --> Streams
  Bun --> Jellyfin
  Bun --> Email
```

## Single-Container Process Supervision

`docker-entrypoint.sh` acts as PID 1 inside the Alpine-based runtime image (`oven/bun:1-alpine`):

1. Maps or creates a runtime group and user for any numeric `PUID`/`PGID` (defaults `99:100`), applies `UMASK`, and sets `HOME=/config`.
2. Ensures `/config` is owned by `PUID:PGID` (`0700`) and validates that every configured media root (`MEDIA_ROOTS` or `MEDIA_DIR`) exists and is writable without ever running recursive `chown -R` on media libraries. Only `<root>/.incomplete` is created/owned for per-mount atomic staging.
3. Persists a `0600` random `ARIA2_RPC_SECRET` in `/config/aria2-rpc-secret` unless explicitly supplied via environment variable.
4. Launches `aria2c` under `su-exec` bound strictly to `127.0.0.1:6800` **without** `--save-session` or `--input-file` (SQLite is the single source of truth), waits for JSON-RPC readiness, and launches `bun run /app/server/src/index.ts`.
5. Traps `SIGTERM` and `SIGINT` to stop Bun (which checkpoints SQLite WAL via `PRAGMA wal_checkpoint(TRUNCATE)`) and `aria2c` within 10 seconds, and actively monitors both child PIDs so unexpected termination of either process stops the sibling and exits non-zero immediately.

Health and discovery endpoints distinguish liveness, readiness, and server identity:
- `GET /api/health` — minimal `200 { ok: true }` liveness probe.
- `GET /api/info` — unauthenticated `200 { app: "bro-watch", version, apiVersion: 1 }` server-identity probe (version sourced from `server/package.json`) used by native mobile clients during onboarding and compatibility checks.
- `GET /api/ready` — verifies SQLite write readiness, `aria2c` JSON-RPC connectivity, and `/config` + `MEDIA_ROOTS` directory writability, returning `503` if any check fails (used by Docker `HEALTHCHECK`).

## Backend Module Map (`server/src/`)

| Path | Responsibility |
| --- | --- |
| [index.ts](../../server/src/index.ts) | Composition root: opens SQLite, seeds optional initial admin, reconciles requests/downloads, exposes unauthenticated `/api/health`, `/api/info`, and `/api/ready`, mounts CSRF + post-response sliding-cookie middleware on `/api/*`, registers feature routers, and serves static Angular SPA with traversal/symlink protection and JSON `404` on unknown `/api/*` routes. |
| [config.ts](../../server/src/config.ts) | Zod-validated environment configuration (`PORT`, `CONFIG_DIR`, `MEDIA_ROOTS`, `MEDIA_DIR`, `STATIC_DIR`, `COOKIE_SECURE`, `TRUST_PROXY`, `ADMIN_*`, `ARIA2_*`). |
| [db.ts](../../server/src/db.ts) | `bun:sqlite` bootstrap (`WAL`, `foreign_keys = ON`, `busy_timeout = 5000`), `withImmediateTx()` (`BEGIN IMMEDIATE` + nested savepoints), idempotent migrations (up to `010_download_source_provider` adding indexed `downloads.source_provider`) with automatic `VACUUM INTO` pre-migration backups. |
| [auth.ts](../../server/src/auth.ts) | Argon2id password hashing (`Bun.password`), SHA-256 hashed SQLite sessions for web cookies (30-day TTL) and opt-in mobile `Authorization: Bearer` tokens (90-day TTL, strict non-fallback when `Bearer` is present, non-Bearer proxy headers ignored), atomic 24-hour-throttled sliding renewal + post-response cookie refresh middleware, `COOKIE_SECURE=auto|true|false` with `TRUST_PROXY`, per-IP/per-username rate limiter, `Origin`/`Sec-Fetch-Site` CSRF guard, RBAC middleware, and session revocation. |
| [security/redact.ts](../../server/src/security/redact.ts) | Central secret scrubber removing manifest URLs, OpenList `sign` and Quark/OSS signed query parameters (`auth_key`, `x-oss-*`), tokens, headers, and API keys from logs, errors, and persisted messages. |
| [events/bus.ts](../../server/src/events/bus.ts) & [events/outbox.ts](../../server/src/events/outbox.ts) | Post-commit typed `DomainEventBus` (with listener error isolation) and durable SQLite `event_jobs` outbox supporting same-transaction insertion, dedupe coalescing, startup stale-lease recovery, exponential backoff, and dead-letter retry. |
| [services/cinemeta.ts](../../server/src/services/cinemeta.ts) | Catalog search and title metadata client with 10-minute bounded TTL cache, IMDb ID validation (`^tt\d+$`), `Season 00` Specials, air-date flags, and episode deduplication. |
| [services/aiostreams.ts](../../server/src/services/aiostreams.ts) | Manifest normalizer, structured stream metadata parser (`streamData` → `behaviorHints` → text fallbacks), HTTP(S)-only playable filter, header sanitizer, and per-season corroborated batch matcher. |
| `services/providers/*.ts` | Unified `FulfillmentProviderRegistry` (`types.ts`, `registry.ts`, `aiostreams-provider.ts`, `openlist-provider.ts`, `direct-url-provider.ts`) owning provider metadata, schema-driven config validation, `providerSecrets.<id>` secret storage, connection testing, download/subtitle resolution, retry hooks, and per-provider speed-limit math (`computeTaskSpeedLimitBytes`). |
| [services/openlist.ts](../../server/src/services/openlist.ts), [services/episode-mapper.ts](../../server/src/services/episode-mapper.ts), [services/url-probe.ts](../../server/src/services/url-probe.ts), & [services/download-provenance.ts](../../server/src/services/download-provenance.ts) | Read-only OpenList client (connection test, canonical directory listing without `raw_url`/`sign`, proxy/direct lazy download URL resolution with `allowWhenDisabled` drain support), canonical CJK/anime/J-drama Episode Mapper with `JellyfinAvailabilityCache` and video-only duplicate checks, explicit bounded Direct URL metadata prober, and open-provider provenance helpers. |
| [services/filesystem.ts](../../server/src/services/filesystem.ts) | Multi-mount canonical path confinement (`realpath` ancestor resolution), `.incomplete` exclusion, shared deterministic Jellyfin filename sanitizer with explicit extension precedence, smart-naming-aware uncategorized directory path builder, no-clobber collision checks, and same-mount atomic move with `EXDEV` fallback. |
| [services/media-validator.ts](../../server/src/services/media-validator.ts) | Pre-move completion validators: `validateStagedMedia` (allowed media extensions, binary container magic bytes, minimum size, expected-size ratio) and `validateStagedRawFile` (unrestricted file types for uncategorized raw downloads enforcing staging safety and non-empty size). |
| [services/aria2.ts](../../server/src/services/aria2.ts) & [services/downloader.ts](../../server/src/services/downloader.ts) | `DownloaderAdapter` + `Aria2Adapter` JSON-RPC client (supporting explicit `'max-download-limit': '0'` overrides) and `DownloadManager` orchestrating staging, lazy `sourceRef` dispatch via `FulfillmentProviderRegistry`, fair non-starving per-provider + global concurrency scheduling (including `resumeDownload()` queueing and pause-only `syncEngineSettings()` trimming), live `aria2.changeOption` per-provider aggregate speed rebalancing bounded by global `max-overall-download-limit`, indexed `?sourceProvider=` pagination, unified `validateStagedForRow` checks, atomic moves, DB-authoritative startup reconciliation, uncategorized request isolation, and in-transaction linked request rollups. |
| `services/subtitles/*.ts` | OpenSubtitles provider, paired and standalone external subtitle installer (`subtitles/external.ts` with SHA-256 `providerFileId` staging), atomic no-clobber sidecar writers, and video-only subtitle target discovery (`subtitles/targets.ts`). |
| [services/request-rollup.ts](../../server/src/services/request-rollup.ts) & [services/requests.ts](../../server/src/services/requests.ts) | Deterministic parent request status/count rollups, graceful duplicate & Jellyfin-library deduplication, in-tx credit spend/refund integration, per-request `notifyTargets` validation, terminal `request.resolved` emission, and single-transaction atomic fulfillment (`download`, `external`, `decline`, `pending`) with `Idempotency-Key` and optimistic `expectedVersion` locking. |
| [services/credits.ts](../../server/src/services/credits.ts) & [services/timezone.ts](../../server/src/services/timezone.ts) | Append-only request credits ledger (`user_credits`, `credit_ledger`), DST-safe local day/midnight calculations in `serverTimezone`, lazy daily top-ups, atomic spend/refund, admin adjustments, per-user overrides, and `creditsEnabled` toggle support. |
| [services/notifications.ts](../../server/src/services/notifications.ts) & [services/notification-digest.ts](../../server/src/services/notification-digest.ts) | User saved notification targets (max 5/channel), in-app inbox CRUD, event listeners recording `notifications` and channel-gated `notification_deliveries`, and channel-agnostic outbox digest scheduling (`debounce` with max-wait cap, `interval`, DST-safe `daily`) with pre-send read/status suppression and per-target delivery commits. |
| `services/notifiers/*.ts` | Two-level extensible delivery abstraction: `INotifier` + `NotifierRegistry` (`types.ts`, `registry.ts`) and `EmailNotifier` (`email.ts`) delegating to swappable `IEmailProvider` adapters (`ResendEmailProvider` via native `fetch` and `SmtpEmailProvider` via `nodemailer` in `email-providers.ts`). |
| [services/jellyfin.ts](../../server/src/services/jellyfin.ts) & [listeners/jellyfin.ts](../../server/src/listeners/jellyfin.ts) | Cached Jellyfin IMDb library availability lookups, path-segment prefix mapping, and debounced per-root `/Library/Media/Updated` refresh worker (falling back to `/Library/Refresh` on transport/HTTP errors). |
| [listeners/sse.ts](../../server/src/listeners/sse.ts) | Role-scoped per-user SSE broker (`/api/downloads/events` for admins, `/api/requests/events` for normal users) accepting both cookie and `Authorization: Bearer` sessions, with strict user-scoped delivery (`credits.updated`, `notification.created`, `notification.read`), global config broadcasts (`credits.config_updated`), 25s heartbeats, proxy buffering headers, 60s non-sliding session/role revalidation, and immediate disconnect on session revocation. |
| `routes/*.ts` | Thin Hono feature routers (`auth`, `users`, `credits`, `notifications`, `notification-targets`, `settings`, `providers`, `email-test`, `opensubtitles-test`, `openlist-test`, `openlist`, `external-sources`, `catalog`, `aiostreams`, `jellyfin`, `files`, `downloads`, `subtitles`, `requests`, `outbox`). |

## Frontend Module Map (`web/src/`)

| Path | Responsibility |
| --- | --- |
| [app.routes.ts](../../web/src/app/app.routes.ts) | Lazy-loaded routes protected by functional guards (`noSetupGuard`, `guestGuard`, `authGuard`, `adminGuard`). |
| `app/core/` | Typed API models (`models.ts`), write-only settings payload builders & validators (`settings-payload.ts`), credit & notification helpers (`credits.utils.ts`, `notifications.utils.ts`), HTTP client (`api.service.ts`), signal-based auth store (`auth.service.ts`), dark/light theme manager (`theme.service.ts`), live SSE + reconnect snapshot store (`downloads-store.service.ts`), and shell queue badge state (`queue-state.service.ts`). |
| `app/layout/` | Responsive desktop collapsible sidebar & sticky topbar (`shell.component.ts`), live unread `NotificationBellComponent` + `NotificationInboxComponent`, `AccountDialogComponent` (saved email targets + credit history), and reusable `CreditHistoryDialogComponent`. |
| `app/features/` | Lazy-loaded views for `auth` (`setup`, `login`), `search`, `title` (`title`, `source-picker`, `folder-browser`, `request-dialog`), `requests`, `downloads`, `users`, and `settings` (including **Request Credits** and **Notifications & Email** tabs). |
| `web/libs/ui/` | Spartan UI Helm primitives styled with Tailwind CSS v4 (Midnight Slate dark palette, neutral light surfaces, Ocean Teal accent). |

## Data Integrity & Transaction Contracts

1. **Authoritative in-transaction rollups:** Every request item or linked download mutation runs inside `BEGIN IMMEDIATE` SQLite transactions that synchronously recompute `requests.status`, `requests.fulfillment_mode`, `requests.version`, and credit spend/refund rows (`idx_credit_ledger_spend_once`, `idx_credit_ledger_refund_once`). On boot, `reconcileRequestsOnStartup` repairs any drifted parent summary.
2. **Post-commit side effects:** In-memory `DomainEventBus` listeners fire strictly after transaction commit, while durable external side effects (Jellyfin refreshes and `notification.deliver_digest` channel digests) are enqueued into `event_jobs` with startup stale-lease recovery and dead-letter retry.
3. **Write-only secret hygiene:** `GET /api/settings` returns only boolean flags (`hasAIOStreamsUrl`, `hasJellyfinApiKey`, `hasResendApiKey`, `hasSmtpPassword`) and a masked host hint (`aiostreamsHostHint`). All logs, error responses, test-email errors, and persisted failure strings pass through `redactSecrets()` / `sanitizeErrorMessage()`.
