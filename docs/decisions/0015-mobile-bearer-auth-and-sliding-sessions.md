# 0015: Mobile Bearer Authentication, Server Info Endpoint, and Sliding Sessions

## Decision

Extend `bro-watch`'s SQLite-backed session and authentication layer with three backwards-compatible additions so native mobile clients (starting with `bro-watch-ios`) can verify server compatibility and stay signed in safely while web browser sessions also gain sliding renewal:

1. **Unauthenticated Server Identity Endpoint (`GET /api/info` in `server/src/index.ts`):**
   - Register `GET /api/info` alongside `/api/health` and `/api/ready`, before `createCsrfGuard` and the `/api/*` 404 catch-all.
   - Return HTTP `200` with `{ app: "bro-watch", version: "<server/package.json version>", apiVersion: 1 }`, reading `version` from `server/package.json` (which `Dockerfile` copies to `/app/server/package.json` beside `src/`).
   - Leave `GET /api/health` (`{ ok: true }`) and `GET /api/auth/status` (`{ needsSetup: boolean }`, strictly asserted by `server/tests/auth.test.ts`) completely unchanged.

2. **Session Client Type Migration (`006_session_client_type` in `server/src/db.ts`):**
   - Add migration `6` (`006_session_client_type`) appending `client_type TEXT NOT NULL DEFAULT 'web' CHECK (client_type IN ('web', 'mobile'))` to `sessions` (checking `PRAGMA table_info(sessions)` first, matching migration `2`'s defensive pattern).
   - Existing `sessions` rows automatically backfill to `'web'`, and `runMigrations()` creates its standard `VACUUM INTO` pre-migration backup before upgrading existing file databases.

3. **Opt-In Mobile Bearer Auth with Strict Non-Fallback (`server/src/auth.ts`, `server/src/routes/auth.ts`, `server/src/listeners/sse.ts`):**
   - `POST /api/auth/setup` and `POST /api/auth/login` accept an optional `clientType` field (`'web' | 'mobile'`, defaulting to `'web'`). Any other value is rejected with HTTP `400`.
   - When `clientType === 'mobile'`: create a `client_type = 'mobile'` session with a 90-day TTL (`MOBILE_SESSION_TTL_MS`, or explicit `deps.sessionTtlMs` when injected), return `{ user, token, expiresAt }` (epoch ms `number`, status `201` for setup / `200` for login), set `Cache-Control: no-store`, emit **no** `Set-Cookie` header, and enforce the existing `AuthRateLimiter` checks (per-IP on `/setup`; per-IP and per-username on `/login`, returning `429` + `Retry-After`).
   - When `clientType` is omitted or `'web'`: preserve the exact `{ user }` JSON payload and `HttpOnly; SameSite=Lax; Path=/` `bw_session` cookie (now defaulting to 30-day `WEB_SESSION_TTL_MS`), while continuing to honor explicit `deps.sessionTtlMs` overrides in `createAuthRouter` for initial session creation (`expiresAt` and `Set-Cookie` `Max-Age`).
   - Add `extractSessionToken(c)` with strict transport precedence:
     - If the `Authorization` header uses the `Bearer` scheme (case-insensitive `Bearer` followed by whitespace or end-of-string), return `{ token: trimmedRemainder, transport: 'bearer' }` and **never** fall back to the `bw_session` cookie (an invalid or empty Bearer token must fail with `401`).
     - If `Authorization` is absent or uses any non-Bearer scheme (such as `Authorization: Basic ...` from a reverse proxy), ignore `Authorization` and parse `bw_session` from `Cookie` (`transport: 'cookie'`).
   - Keep `createCsrfGuard` unchanged: native clients (such as `URLSession`) do not send browser `Origin`, `Referer`, or `Sec-Fetch-Site` headers and already pass, while cross-origin browser mutations remain rejected with `403`. Do not add an `Authorization`-header CSRF bypass.
   - Update `POST /api/auth/logout` and `SseBroker.openStream()` to use `extractSessionToken(c)`. Bearer logout revokes the SQLite session row, emits `user.sessions_revoked` (disconnecting matching SSE streams immediately), and omits `Set-Cookie`.

4. **Atomic 24-Hour Throttled Sliding Renewal Without Router Signature Churn (`server/src/auth.ts`, `server/src/index.ts`, `server/src/listeners/sse.ts`):**
   - Constants: `WEB_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000` (30 days; `DEFAULT_SESSION_TTL_MS` remains exported and equals `WEB_SESSION_TTL_MS`), `MOBILE_SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000` (90 days), and `SLIDING_RENEWAL_THRESHOLD_MS = 24 * 60 * 60 * 1000` (24 hours).
   - `getSessionUser(db, rawToken, now, options)` selects `s.id, u.id, u.username, u.role, s.expires_at, s.client_type`. When `options?.slide !== false`, it computes `ttlMs` from `client_type` (`mobile` -> 90d, `web` -> 30d; unless overridden via `options`), `newExpiresAt = now + ttlMs`, and `slideCutoff = newExpiresAt - thresholdMs`. Only when `row.expires_at < slideCutoff` does it execute an atomic conditional update:
     ```sql
     UPDATE sessions SET expires_at = ? WHERE id = ? AND expires_at < ?
     ```
     Parallel requests hitting the same session contend cleanly in SQLite without redundant writes (`changes > 0` signals the winning request). Note: `deps.sessionTtlMs` governs initial session creation (`expiresAt` and initial `Set-Cookie` `Max-Age`) in `createAuthRouter`; subsequent sliding always resets toward the client-type TTL (`WEB_SESSION_TTL_MS`/`MOBILE_SESSION_TTL_MS`), so a session created with an overridden shorter TTL may legitimately slide on its first authenticated request.
   - Keep `createRequireAuth(db)`'s single-argument signature unchanged across all 15 feature routers. When a cookie-transport session actually slides (`slid === true`), `createRequireAuth` stores `{ token, maxAgeSeconds }` in `c.set('sessionSlideCookie', ...)`. One global post-response middleware `createSessionSlideMiddleware(config)` mounted on `/api/*` in `server/src/index.ts` runs after `await next()` and appends the refreshed `Set-Cookie` header (respecting `isRequestSecure(c, config)`) for non-`text/event-stream` responses.
   - `SseBroker.revalidateAll()` and `POST /api/auth/logout` call `getSessionUser(..., { slide: false })` so periodic 60-second SSE session checks and logout lookups never write SQLite.

## Why

- **Unambiguous onboarding:** `GET /api/health` (`{ ok: true }`) is too generic to distinguish `bro-watch` from other self-hosted services, and `GET /api/auth/status` has strict JSON equality tests (`{ needsSetup: boolean }`). A dedicated `GET /api/info` endpoint gives native clients a stable `app` identifier and `apiVersion` compatibility gate without breaking existing contracts.
- **Native mobile ergonomics with instant revocation:** Native iOS clients store credentials in Keychain and attach `Authorization: Bearer` without cookie jars, while keeping opaque SHA-256-hashed SQLite sessions preserves instant server-side revocation on logout, password change, role demotion, and user deletion.
- **Avoid SQLite write amplification and router churn:** Throttling sliding renewal to at most once per 24 hours via an atomic `WHERE id = ? AND expires_at < ?` update prevents write contention under parallel app-launch fetches and periodic SSE revalidations. Emitting refreshed web cookies from a single post-response middleware in `server/src/index.ts` avoids threading `AppConfig` through 16 `createRequireAuth(db)` call sites across 15 routers.
- **Defense in depth:** Strict Bearer non-fallback prevents an expired or revoked mobile token from silently succeeding via a stray cookie; ignoring non-Bearer `Authorization` schemes avoids breaking reverse-proxy Basic Auth for web users; leaving `createCsrfGuard` untouched avoids weakening browser CSRF defenses.

## Alternatives considered

- **Zero backend changes (7-day fixed cookie + heuristic probing):** Rejected — forces weekly mobile re-logins, relies on fragile cookie handling in native clients, and cannot unambiguously identify a `bro-watch` server.
- **OAuth / OIDC / JWT access + refresh tokens:** Rejected — adds token rotation and key-management complexity without improving security over SQLite-backed opaque sessions, and loses instant stateless revocation.
- **Sliding `expires_at` on every HTTP request or storing `ttl_ms` per row:** Rejected — per-request writes create unnecessary SQLite WAL contention under parallel fetches, and a `client_type` enum column (`'web' | 'mobile'`) is self-describing and automatically applies updated TTL policies without mutating existing rows.
- **Passing `AppConfig` into `createRequireAuth(db, config)` across all routers:** Rejected — churns 16 call sites across 15 feature routers and test helpers when a single middleware in `server/src/index.ts` (which already holds `config`) handles cookie refresh cleanly.

## Consequences

- `server/src/db.ts` adds `SessionClientType`, `SessionRow.client_type`, and migration `6` (`006_session_client_type`).
- `server/src/auth.ts` exports `WEB_SESSION_TTL_MS`, `MOBILE_SESSION_TTL_MS`, `SLIDING_RENEWAL_THRESHOLD_MS`, `extractSessionToken`, and `createSessionSlideMiddleware(config)`, updates `DEFAULT_SESSION_TTL_MS` from 7 days to 30 days, and extends `createSession`, `getSessionUser`, `AuthVariables`, and `createRequireAuth`.
- `server/src/routes/auth.ts` supports opt-in `clientType: 'mobile'` on `/setup` and `/login`, returns `Cache-Control: no-store` with `{ user, token, expiresAt }`, and handles Bearer logout without emitting `Set-Cookie`.
- `server/src/listeners/sse.ts` extracts tokens with `extractSessionToken(c)` and passes `{ slide: false }` in `revalidateAll()`.
- `server/src/index.ts` registers unauthenticated `GET /api/info` (reading `server/package.json`) and mounts `createSessionSlideMiddleware(config)` on `/api/*`.
- `server/tests/db.test.ts` updates the migration 005 v4-upgrade backup filename assertion (`server/tests/db.test.ts:518`) from hardcoded `'pre-v5'` to `MIGRATIONS[MIGRATIONS.length - 1]!.version` (matching the migration 004 test at `:390`) and adds v5 -> v6 upgrade coverage.
- `server/src/security/redact.ts` already scrubs `Authorization:` headers (`HEADER_LINE_PATTERN`, `JSON_HEADER_PATTERN`); auth routes must never log raw session tokens.

## References

- Source masterplan pack: `/Users/user/Documents/bro-watch-ios-plan` (`tasks/T01-server-mobile-auth-and-info-api.md`, decisions `D03` and `D08`, requirements `R01`, `R02`, `R03`, safety proofs `reviews/safety-facts.md`)
- Spec: `docs/specs/t15-mobile-bearer-auth-and-info-api.md`
- Prior ADRs: `docs/decisions/0002-sqlite-auth-settings-events.md`, `docs/decisions/0006-webui-shell-auth-admin.md`, `docs/decisions/0014-notifications-and-batched-email.md`
