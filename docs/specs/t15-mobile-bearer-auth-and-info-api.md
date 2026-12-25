# t15-mobile-bearer-auth-and-info-api

- **ADR:** `docs/decisions/0015-mobile-bearer-auth-and-sliding-sessions.md`
- **Source masterplan pack:** `/Users/user/Documents/bro-watch-ios-plan` — Task `T01` (`tasks/T01-server-mobile-auth-and-info-api.md`), Decisions `D03`, `D08`, Requirements `R01`, `R02`, `R03`
- **Depends on:** None (blocks downstream `bro-watch-ios` `T03`)

## Goal

Add an unauthenticated server-identity endpoint (`GET /api/info`), SQLite-backed opt-in mobile `Authorization: Bearer <token>` authentication (90-day sliding TTL), and atomic 24-hour-throttled sliding session renewal for both web `HttpOnly` cookies (30-day TTL) and mobile Bearer tokens—preserving full backwards compatibility for existing web clients, feature routers, and tests.

## Acceptance criteria

- [ ] **Server info endpoint (`R01`):** `GET /api/info` is registered in `server/src/index.ts` before `createCsrfGuard` and the `/api/*` 404 catch-all, requires no authentication, and returns HTTP `200` with `{ app: "bro-watch", version, apiVersion: 1 }` where `version` matches `server/package.json`'s `version` field.
- [ ] **Existing health and auth-status compatibility (`R01`):** `GET /api/health` returns exact `{ ok: true }` and `GET /api/auth/status` returns exact `{ needsSetup: boolean }` with zero extra fields; all existing `server/tests/auth.test.ts` assertions continue to pass unmodified.
- [ ] **Migration `006_session_client_type` (`R02`, `R03`):** `server/src/db.ts` adds `SessionClientType = 'web' | 'mobile'`, adds `client_type: SessionClientType` to `SessionRow`, and adds migration `6` (`006_session_client_type`) adding `client_type TEXT NOT NULL DEFAULT 'web' CHECK (client_type IN ('web', 'mobile'))` to `sessions`. Upgrading a v5 file DB creates a `VACUUM INTO` pre-v6 backup, backfills pre-existing rows to `client_type = 'web'`, and rejects invalid `client_type` values via the `CHECK` constraint. Update the existing migration-005 v4-upgrade backup assertion at `server/tests/db.test.ts:518` (which currently hardcodes `'pre-v5'`) to check `MIGRATIONS[MIGRATIONS.length - 1]!.version` (matching the migration-004 test at `server/tests/db.test.ts:390`).
- [ ] **Opt-in mobile setup and login (`R02`):** `POST /api/auth/setup` and `POST /api/auth/login` accept optional `clientType: "web" | "mobile"` (default `"web"`):
  - Supplying any other `clientType` value returns HTTP `400` on both `/setup` and `/login` (while missing/empty `username` or `password` on `/login` retains HTTP `401 { error: "Invalid username or password" }`).
  - When `clientType === "mobile"`, `/setup` (`201`) and `/login` (`200`) persist `client_type = 'mobile'` with a 90-day TTL (`MOBILE_SESSION_TTL_MS`, or explicit `deps.sessionTtlMs` when injected), return JSON `{ user: { id, username, role }, token, expiresAt }` (`expiresAt` in epoch milliseconds), set `Cache-Control: no-store`, emit **no** `Set-Cookie` header, and preserve existing `AuthRateLimiter` enforcement (per-IP on `/setup`; per-IP and per-username on `/login`, returning `429` + `Retry-After`).
  - When `clientType` is omitted or `"web"`, `/setup` (`201`) and `/login` (`200`) return exact `{ user: { id, username, role } }` JSON and set the `HttpOnly; SameSite=Lax; Path=/` `bw_session` cookie with `WEB_SESSION_TTL_MS` (30 days, `Max-Age=2592000`, `DEFAULT_SESSION_TTL_MS === WEB_SESSION_TTL_MS`), while honoring explicit `deps.sessionTtlMs` overrides in `createAuthRouter` for initial session creation (`expiresAt` and `Set-Cookie` `Max-Age`).
- [ ] **Strict `Authorization: Bearer` token extraction and CSRF preservation (`R03`):** `extractSessionToken(c)` in `server/src/auth.ts` is used by `createRequireAuth`, `POST /api/auth/logout`, and `SseBroker.openStream`:
  - Matches the `Bearer` scheme case-insensitively (`Authorization: Bearer <token>`) and returns `{ token, transport: "bearer" }`.
  - When a `Bearer` scheme header is present—including with an invalid, revoked, expired, or empty token—authentication **never** falls back to the `bw_session` cookie and returns `401 { error: "Authentication required" }`.
  - Non-Bearer `Authorization` schemes (such as `Authorization: Basic ...` from a reverse proxy) are ignored so cookie authentication continues to work normally.
  - `createCsrfGuard` remains unchanged (headerless native Bearer mutations succeed; cross-origin browser `Origin`/`Referer`/`Sec-Fetch-Site` mutations remain rejected with `403` even if `Authorization: Bearer` is attached).
- [ ] **Bearer logout and SSE support (`R03`):**
  - Authenticated REST routes (including `GET /api/auth/me` and feature routers) and both SSE streams (`/api/downloads/events`, `/api/requests/events`) accept valid `Authorization: Bearer <token>` sessions with existing RBAC (`admin` vs `user`).
  - `POST /api/auth/logout` with `Authorization: Bearer <token>` revokes the session row in SQLite, emits `user.sessions_revoked` (scoped to `sessionId`), returns `200 { ok: true }`, omits `Set-Cookie`, and immediately disconnects open SSE streams for that session (while password change, role demotion, or user deletion still disconnects all sessions for that user).
  - `POST /api/auth/logout` with a web cookie (or without a Bearer header) continues to revoke any cookie session and emit `Set-Cookie` with `Max-Age=0`.
- [ ] **Atomic 24-hour-throttled sliding renewal (`R03`):**
  - `getSessionUser(db, rawToken, now, options)` selects `s.expires_at, s.client_type` and, when `options?.slide !== false`, computes `ttlMs` (`WEB_SESSION_TTL_MS` for `'web'`, `MOBILE_SESSION_TTL_MS` for `'mobile'`, unless overridden via `options`) and `slideCutoff = now + ttlMs - SLIDING_RENEWAL_THRESHOLD_MS` (`24h`). Only when `row.expires_at < slideCutoff` does it execute `UPDATE sessions SET expires_at = ? WHERE id = ? AND expires_at < ?` and report `slid: result.changes > 0`. (`deps.sessionTtlMs` governs initial session creation TTL/`Max-Age` in `createAuthRouter`, while sliding always resets toward the client-type TTL, so a session created with an overridden shorter TTL may legitimately slide on its first authenticated request.)
  - For sessions created with the default client-type TTL (or any session whose `expires_at >= now + ttlMs - 24h`), requests within 24 hours of creation or the last slide perform zero SQLite writes and emit no `Set-Cookie` header.
  - Concurrent requests eligible to slide result in at most one winning update (`slid: true`), preventing redundant writes and duplicate `Set-Cookie` refreshes.
  - `createRequireAuth(db)` keeps its existing single-argument signature across all 15 feature routers. When a cookie-transport session slides (`slid === true`), `createRequireAuth` stores the refreshed cookie parameters on Hono context (`c.set('sessionSlideCookie', ...)`), and a single post-response middleware `createSessionSlideMiddleware(config)` mounted on `/api/*` in `server/src/index.ts` appends `Set-Cookie` (using `isRequestSecure(c, config)`) after `await next()` for non-`text/event-stream` responses. Mobile Bearer sessions never emit `Set-Cookie` when sliding.
  - `SseBroker.revalidateAll()` and `POST /api/auth/logout` call `getSessionUser(..., { slide: false })` so periodic 60-second SSE revalidations and logout never update `sessions.expires_at`.
- [ ] **Secret redaction and logging hygiene (`R03`):** Auth routes and middleware never log raw Bearer or cookie tokens, and `redactSecrets` continues to scrub `Authorization: Bearer <token>` headers.
- [ ] **Automated verification and docs:**
  - New tests in `server/tests/db.test.ts`, `server/tests/auth.test.ts`, and `server/tests/sse.test.ts` cover `/api/info`, migration `006_session_client_type` (including v5 -> v6 backup and backfill), mobile setup/login (`Cache-Control: no-store`, no `Set-Cookie`, `429` rate limiting, invalid `clientType` `400`, explicit `deps.sessionTtlMs` override), strict Bearer non-fallback, proxy `Basic` header non-interference, CSRF guard preservation, Bearer logout + immediate SSE disconnect, SSE `{ slide: false }` non-write revalidation, and 24h-throttled web + mobile sliding renewal (including `Set-Cookie` refresh on non-SSE routes and omission on SSE and Bearer requests).
  - `docs/architecture/overview.md` documents `GET /api/info`, mobile Bearer auth, and sliding sessions accurately.
  - `cd server && bun test && bun run typecheck` and `cd web && bun run test && bun run build` exit `0`.

## Scope-out

- OAuth 2.0, OIDC, JWT access tokens, or separate refresh tokens.
- Any changes to the Angular web frontend (`web/`), `GET /api/health`, or `GET /api/auth/status`.
- Per-device session management UI (listing or revoking individual sessions from settings).
- Multi-URL failover or client-side iOS networking (`bro-watch-ios` `T03`).
