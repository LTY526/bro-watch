# 0002: SQLite Schema, Hardened Auth/RBAC, Write-Only Settings, and Domain Event Outbox

## Decision

Establish the persistent backend foundation in `server/src/` on top of `bun:sqlite`, Hono, and Zod with five cohesive subsystems:

1. **SQLite Durability, Transactions, and Versioned Migrations (`server/src/db.ts`):**
   - Open SQLite with `PRAGMA journal_mode = WAL`, `PRAGMA foreign_keys = ON`, `PRAGMA busy_timeout = 5000`, and `PRAGMA synchronous = NORMAL`.
   - Enforce all schema timestamps as integer Unix epoch milliseconds (`INTEGER NOT NULL`).
   - Provide `withImmediateTx(db, fn)` using `BEGIN IMMEDIATE` (with nested savepoint support, compile-time `PromiseLike` return rejection, and runtime `AsyncFunction`/thenable guards) so every write transaction acquires the write lock upfront without mid-transaction upgrade deadlocks.
   - Automatically take an online pre-migration backup via `VACUUM INTO` into `<configDir>/backups/` whenever pending migrations apply to an existing non-empty database file.
   - Provision all core tables in versioned idempotent migrations (`schema_migrations`, `users`, `sessions`, `settings`, `requests`, `request_items`, `downloads`, `idempotency_keys`, `event_jobs`) with indexes ready for catalog/download/request workflows (`T03`–`T05`).

2. **Centralized Secret Redaction (`server/src/security/redact.ts`):**
   - Provide `redactSecrets(input, knownSecrets?)`, `sanitizeErrorMessage(err, knownSecrets?)`, and `maskManifestHost(url)` to scrub configured HTTP stream addon manifest URLs, signed stream URL tokens, proxy auth headers, Jellyfin API keys, `X-Emby-Token`, `Authorization`, `Cookie`, `Set-Cookie`, URL credentials, and sensitive query parameters (`apikey`, `token`, `key`, `secret`, `sig`, `password`, etc.) before persisting errors or writing logs.

3. **Hardened Local Authentication, Sessions, CSRF, Rate Limiting, and RBAC (`server/src/auth.ts`, `server/src/routes/auth.ts`, `server/src/routes/users.ts`):**
   - Hash passwords with Argon2id via `Bun.password`, enforcing minimum password length of 8 characters and generic authentication failure responses (`Invalid username or password`).
   - Generate CSPRNG opaque session tokens and store only their `SHA-256` hex digest in `sessions.token_hash`.
   - Set `HttpOnly; SameSite=Lax; Path=/` session cookies with `Secure` controlled by `COOKIE_SECURE=auto|true|false` and `TRUST_PROXY` so HTTPS reverse-proxy access and direct LAN HTTP access work concurrently (`D07`).
   - Guard first-run `POST /api/auth/setup` inside `BEGIN IMMEDIATE` so concurrent bootstrap requests can never create duplicate admins; optionally seed the first admin from `ADMIN_USERNAME` + `ADMIN_PASSWORD` when the database is empty and the password meets the minimum length.
   - Apply per-IP rate limiting (`429`) to `/api/auth/setup` and per-IP + per-username rate limiting (`429`) to `/api/auth/login`, and enforce an `Origin` / `Sec-Fetch-Site` / `Referer` CSRF guard across all state-changing `/api/*` routes (`POST`, `PUT`, `PATCH`, `DELETE`).
   - Protect admin user CRUD (`/api/users`) against self-deletion and deleting or demoting the sole remaining admin, and immediately revoke all active sessions whenever a user's password changes, role changes, or account is deleted.

4. **Admin Write-Only Settings (`server/src/routes/settings.ts`):**
   - Expose Zod-validated admin-only `GET /api/settings` and `PUT /api/settings` supporting addon manifest URL, Jellyfin integration flags/URL/API key, Jellyfin naming toggle, multi-mount library root presets (`{ id, label, containerPath, jellyfinPath? }` per `D05`), download concurrency/split/speed limit, and cached-only default.
   - Never return raw `aiostreamsManifestUrl` or `jellyfinApiKey` over HTTP: `GET` and `PUT` responses return only `{ hasAIOStreamsUrl, aiostreamsHostHint, hasJellyfinApiKey }` plus non-secret settings. Omitted or blank secret fields on `PUT` preserve existing stored values; explicit `clearAIOStreamsUrl` and `clearJellyfinApiKey` booleans allow clearing them.
   - Export internal `getRawSettings(db)` and `getKnownSecrets(db, config?)` helpers exclusively for server-side services.

5. **Post-Commit Typed Domain Event Bus and Durable SQLite Outbox (`server/src/events/bus.ts`, `server/src/events/outbox.ts`, `server/src/routes/outbox.ts`):**
   - Provide `DomainEventBus` typed with `AppEventMap` for post-commit ephemeral notifications (such as live UI updates and session revocation fan-out), isolating synchronous and asynchronous listener failures via `try/catch` and redacted error logging.
   - Provide a same-transaction SQLite `event_jobs` outbox (`enqueueOutboxJob`, `OutboxWorker`, and admin dead-letter inspection/retry at `/api/outbox`) per `D03` with startup stale-`running` lease recovery, `dedupe_key` coalescing for pending jobs, exponential backoff retries, dead-letter transitions after `max_attempts`, and redacted `last_error` persistence.

## Why

- **Single-writer SQLite correctness (`R02`, `R13`):** WAL mode with `busy_timeout = 5000` and `BEGIN IMMEDIATE` eliminates race conditions in first-run setup, sole-admin protection, atomic request fulfillment, and same-transaction outbox persistence.
- **Defense-in-depth for self-hosted deployments (`R03`, `R04`, `D07`):** Self-hosted home servers frequently run simultaneously behind an HTTPS reverse proxy and over local LAN HTTP. Hashing session tokens with SHA-256, isolating write-only secrets, scrubbing error outputs centrally, and validating `Origin`/`Sec-Fetch-Site` against effective proxy/LAN hosts protect both deployment paths without breaking local access.
- **Durable external side effects (`R13`, `D03`):** Recording side-effect jobs in `event_jobs` inside the domain transaction guarantees that external integrations (such as coalesced Jellyfin library refreshes or future notification adapters) survive crashes and transient outages without blocking or failing core media requests.

## Alternatives considered

- **Storing plaintext session tokens or JWTs** — Rejected: plaintext DB tokens enlarge blast radius on backup leaks, and stateless JWTs complicate immediate revocation on password reset, role demotion, or user deletion.
- **Returning masked secret prefixes in `GET /api/settings`** — Rejected: addon manifest URLs and API keys should remain strictly write-only over HTTP; host-only hints (`aiostreamsHostHint`) and presence booleans provide clear admin UX with zero secret exposure.
- **In-memory-only event bus without SQLite outbox** — Rejected per `D03`: transient outages of Jellyfin or future notification targets would silently drop refreshes on restart without durable retry and dead-letter visibility.

## Consequences

- `createApp()` and `createAppRuntime()` in `server/src/index.ts` wire the SQLite database, CSRF middleware, auth/users/settings/outbox routers, and a default writable-database readiness check while preserving full backwards compatibility with `T01` tests and options.
- Downstream tasks (`T03`, `T04`, `T05`) build directly on exported database helpers, `withImmediateTx`, `requireAuth(db)`/`requireAdmin`, `getRawSettings`, `redactSecrets`, `DomainEventBus`, and `enqueueOutboxJob`/`OutboxWorker`.
- Any future schema changes must be appended as monotonic migrations in `server/src/db.ts` so pre-migration `VACUUM INTO` backups run automatically on existing installations.

## References

- Source task: `/Users/user/Documents/bro-watch-plan/tasks/T02-database-auth-settings-events.md`
- Architecture & decisions: `/Users/user/Documents/bro-watch-plan/implementation-guide.md`, `/Users/user/Documents/bro-watch-plan/decisions.md` (`C02`, `C05`, `C07`, `C08`, `C09`, `C10`, `D03`, `D05`, `D07`, `D08`)
- Requirements: `R02`, `R03`, `R04`, `R13`, `R15`
