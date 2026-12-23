# t02-database-auth-settings-events

- **Source task:** `/Users/user/Documents/bro-watch-plan/tasks/T02-database-auth-settings-events.md`
- **ADR:** `docs/decisions/0002-sqlite-auth-settings-events.md`
- **Requirements:** `R02`, `R03`, `R04`, `R13`, `R15`
- **Depends on:** `T01` (`docs/specs/t01-repo-and-toolchain-bootstrap.md`)

## Goal

Deliver the persistent SQLite database layer and migrations, centralized secret redaction, hardened local authentication and two-role RBAC, admin user management, write-only settings management, and post-commit typed domain event bus with durable SQLite outbox (`D03`), wired cleanly into `server/src/index.ts`.

## Acceptance criteria

- [ ] `server/src/db.ts` exports `openDatabase(dbPath, options?)`, `withImmediateTx(db, fn)`, `backupDatabase(db, targetPath)`, `runMigrations(db, options?)`, and `checkDatabaseHealth(db)`. It sets `PRAGMA journal_mode = WAL`, `PRAGMA foreign_keys = ON`, and `PRAGMA busy_timeout = 5000`, creates a `VACUUM INTO` pre-migration backup in `<configDir>/backups/` before applying pending migrations to an existing non-empty file DB, and runs versioned idempotent migrations creating `schema_migrations`, `users`, `sessions`, `settings`, `requests`, `request_items` (with `UNIQUE(request_id, season_key, episode_key)` and movie sentinel `-1, -1`), `downloads`, `idempotency_keys`, and `event_jobs` with integer Unix epoch-ms timestamps (`R02`).
- [ ] `server/src/security/redact.ts` exports `redactSecrets(input, knownSecrets?)`, `sanitizeErrorMessage(input, knownSecrets?)`, and `maskManifestHost(url)` that scrub addon manifest URLs, signed HTTP stream URLs/tokens, proxy headers, Jellyfin API keys, `X-Emby-Token`, `Authorization`, `Cookie`, `Set-Cookie`, URL credentials, and sensitive query parameters from strings and `Error` objects (`R04`).
- [ ] `server/src/auth.ts` and `server/src/routes/auth.ts` implement Argon2id password hashing (`>= 8` char minimum), CSPRNG opaque session tokens stored strictly as `SHA-256` hex digests in `sessions.token_hash`, `HttpOnly; SameSite=Lax; Path=/` cookies with `Secure` derived from `COOKIE_SECURE=auto|true|false` + `TRUST_PROXY`, `GET /api/auth/status`, atomic `BEGIN IMMEDIATE` `POST /api/auth/setup` (rejecting concurrent/duplicate setup with `403`/`409`, plus optional startup env seed via `ADMIN_USERNAME`/`ADMIN_PASSWORD`), `POST /api/auth/login` with generic failure messaging and per-IP + per-username rate limiting (`429`), `POST /api/auth/logout`, `GET /api/auth/me`, Origin/`Sec-Fetch-Site`/Referer CSRF protection across all mutating `/api/*` routes supporting trusted reverse proxy and local LAN HTTP concurrently (`D07`), expired session cleanup, `revokeUserSessions()`, and `requireAuth`/`requireAdmin` middleware (`R03`, `R04`).
- [ ] `server/src/routes/users.ts` implements admin-only `GET /api/users`, `POST /api/users`, `PATCH /api/users/:id`, and `DELETE /api/users/:id`, returning `401` for unauthenticated callers and `403` for normal users, rejecting self-deletion (`400`) and deleting or demoting the sole remaining admin (`409`), and immediately revoking active sessions when a user's password changes, role changes, or account is deleted (`R03`, `R04`).
- [ ] `server/src/routes/settings.ts` implements admin-only `GET /api/settings` and `PUT /api/settings` with Zod validation for `aiostreamsManifestUrl`, `jellyfinEnabled`, `jellyfinUrl`, `jellyfinApiKey`, `jellyfinNamingEnabled`, `libraryRoots`, `maxConcurrentDownloads`, `downloadSplit`, `downloadSpeedLimit`, and `cachedOnlyDefault`. `GET` and `PUT` never return raw `aiostreamsManifestUrl` or `jellyfinApiKey` (only `hasAIOStreamsUrl`, `aiostreamsHostHint`, and `hasJellyfinApiKey`), omitted/blank secret fields preserve existing values, `clearAIOStreamsUrl`/`clearJellyfinApiKey` explicitly clear them, and `getRawSettings(db)` is exported for internal server services (`R04`).
- [ ] `server/src/events/bus.ts`, `server/src/events/outbox.ts`, and `server/src/routes/outbox.ts` implement typed `AppEventMap` + `DomainEventBus` (isolating sync/async listener failures with redacted logging), same-transaction `enqueueOutboxJob()` with pending `dedupe_key` coalescing, `OutboxWorker` with startup stale-`running` lease recovery, exponential backoff retries, `'dead'` transition after `max_attempts`, redacted `last_error`, and admin-only `GET /api/outbox` + `POST /api/outbox/:id/retry` (`R13`).
- [ ] `server/src/index.ts` wires DB initialization, CSRF guard, feature routers, and a default writable-database readiness check into `createApp()` / `createAppRuntime()` without breaking `server/tests/health.test.ts` (`R02`).
- [ ] Comprehensive tests in `server/tests/db.test.ts`, `server/tests/auth.test.ts`, `server/tests/users.test.ts`, `server/tests/settings.test.ts`, and `server/tests/events.test.ts` pass alongside `server/tests/health.test.ts`; `cd server && bun test`, `cd server && bun run typecheck`, and `cd web && bunx --bun ng build` all exit `0` (`R15`).

## Scope-out

- External HTTP requests to Cinemeta, HTTP stream addons, or Jellyfin (`T03`, `T04`).
- Media filesystem browsing, `aria2c` RPC client, completion validation, and SSE broker (`T04`).
- Request submission, deduplication, and atomic fulfillment workflow endpoints (`T05`).
- Angular setup, login, user management, settings, and outbox UI views (`T06`, `T07`).
