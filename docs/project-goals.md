# Project goals

Last reviewed: 2026-12-29

## Project goals

### PG-01. Reliable, zero-corruption self-hosted media fulfillment
- **Outcome:** Requests, credits, multi-provider downloads (`aiostreams`, `openlist`, `direct_url`), subtitles, and Jellyfin library refreshes complete accurately without ever moving corrupt files into media mounts, clobbering existing media, or leaking secrets.
- **Measured by:**
  1. `cd server && bun test && bun run typecheck`
  2. `./scripts/container-smoke.sh bro-watch:local` (live `aria2c` download, HTML error-page rejection, `409` no-clobber, zero-chown preservation, clean `SIGTERM` + `PRAGMA integrity_check`)
- **Current baseline:** `unmeasured` on `v0.5.1` (`88a7597`)
- **Target:** `100%` backend test pass (including live `aria2c` tests), `0` TypeScript errors, and `100%` container smoke pass on every release.
- **Status:** active

### PG-02. Frictionless single-container home-server operation
- **Outcome:** Deploying or upgrading `bro-watch` on Docker, NAS, or Unraid requires a single container image with arbitrary `PUID`/`PGID`, zero external database/broker sidecars, safe automatic SQLite migrations, and fast recovery on container restart.
- **Measured by:**
  1. `docker build -t bro-watch:local . && ./scripts/container-smoke.sh bro-watch:local`
  2. `sh -n docker-entrypoint.sh && sh -n scripts/container-smoke.sh && xmllint --noout unraid/my-bro-watch.xml`
- **Current baseline:** `unmeasured` on `v0.5.1` (`88a7597`)
- **Target:** Clean multi-arch container build (`linux/amd64`, `linux/arm64`), `100%` smoke-test pass under both `99:100` and `1000:1000`, and zero schema-upgrade data loss.
- **Status:** active

### PG-03. Full User & Admin parity across Web and iOS with additive API stability
- **Outcome:** Both the Angular Web UI and native `bro-watch-ios` client deliver complete User & Admin workflows backed by additive `apiVersion: 1` contracts and server-driven registries so new providers and features roll out smoothly across mixed client/server versions.
- **Measured by:**
  1. `cd web && bun test && bunx --bun tsc -p tsconfig.spec.json --noEmit && bunx --bun ng build`
  2. Companion `bro-watch-ios` `./scripts/check.sh` (see `../bro-watch-ios/docs/project-goals.md`)
- **Current baseline:** `unmeasured` on `v0.5.1` (`88a7597`)
- **Target:** `100%` Web and iOS unit/UI test pass, `0` Angular build warnings, and zero breaking changes under `apiVersion: 1`.
- **Status:** active

## Subsystem goals

### Subsystem: fulfillment-and-downloader
Covers `FulfillmentProviderRegistry`, `DownloadManager`, `Aria2Adapter`, `media-validator`, `filesystem`, `episode-mapper`, `openlist`, `aiostreams`, `url-probe`, and `subtitles`.

#### SG-fulfillment-and-downloader-01. Validated, collision-safe, resumable transfers
- **Outcome:** Every staged transfer passes pre-move media validation (or raw-file checks for uncategorized downloads), preserves `.aria2` partial resume across transient drops, retries `429`/5xx/EOF gracefully, and moves atomically without clobbering existing files.
- **Measured by:** `cd server && bun test tests/downloader.test.ts tests/download-resiliency.test.ts tests/media-validator.test.ts tests/filesystem.test.ts tests/dynamic-library-roots.test.ts`
- **Current baseline:** `unmeasured` on `v0.5.1` (`88a7597`)
- **Target:** `100%` pass across staging, validation, no-clobber `409`, `.aria2` resume preservation, transient retry, and path-confinement tests.
- **Non-regression bar:** Invalid/HTML responses are never moved into media mounts; existing destination files are never silently overwritten (`409 DESTINATION_EXISTS`); path confinement always resolves symlinks/ancestors and excludes `.incomplete`.
- **Status:** active

#### SG-fulfillment-and-downloader-02. Extensible provider registry and fair per-provider scheduling
- **Outcome:** Fulfillment providers register metadata, config schemas, secret namespaces, and download limits in `FulfillmentProviderRegistry`, while the scheduler enforces global and per-provider concurrency/speed caps without starving other providers.
- **Measured by:** `cd server && bun test tests/providers.test.ts tests/provider-scheduler.test.ts tests/aiostreams.test.ts tests/openlist.test.ts tests/episode-mapper.test.ts tests/external-fulfillment.test.ts tests/url-probe.test.ts tests/url-resolver.test.ts tests/subtitles-routes.test.ts tests/subtitles-service.test.ts tests/external-subtitles.test.ts`
- **Current baseline:** `unmeasured` on `v0.5.1` (`88a7597`)
- **Target:** `100%` pass across schema-driven provider CRUD/test/list, bidirectional legacy `/api/settings` sync, `400 PROVIDER_DISABLED` enforcement, non-starving dispatch, and dynamic speed rebalancing tests.
- **Non-regression bar:** A capped provider never starves queued jobs from another provider; disabled providers reject new dispatches (`400 PROVIDER_DISABLED`) while allowing already-queued transfers to finish; `GET /api/info` stays `apiVersion: 1` with legacy settings parity.
- **Status:** active

### Subsystem: requests-credits-and-events
Covers `requests`, `request-rollup`, `credits`, `events/bus`, `events/outbox`, `jellyfin`, `notifications`, `notification-digest`, `notifiers`, and `listeners/sse`.

#### SG-requests-credits-and-events-01. Authoritative transactional rollups and reliable post-commit side effects
- **Outcome:** Request status/count rollups and credit spend/refund rows stay transactionally consistent (`BEGIN IMMEDIATE`), and external side effects (Jellyfin refreshes, email digests, live SSE events) execute post-commit with retry/dead-letter recovery.
- **Measured by:** `cd server && bun test tests/requests.test.ts tests/credits.test.ts tests/events.test.ts tests/jellyfin.test.ts tests/notifications.test.ts tests/notification-digest.test.ts tests/notification-targets.test.ts tests/notifiers.test.ts tests/sse.test.ts`
- **Current baseline:** `unmeasured` on `v0.5.1` (`88a7597`)
- **Target:** `100%` pass across optimistic locking (`expectedVersion`), `Idempotency-Key` safety, credit spend/refund uniqueness, DST-safe top-ups/digests, outbox stale-lease recovery, and role-scoped SSE delivery tests.
- **Non-regression bar:** Request item mutations and credit adjustments never run outside `BEGIN IMMEDIATE`; `DomainEventBus` listeners never fire before commit; SSE never leaks admin events or another user's notifications/credits.
- **Status:** active

### Subsystem: auth-security-and-container
Covers `auth`, `security/redact`, `db` migrations, `docker-entrypoint.sh`, `Dockerfile`, and `unraid/my-bro-watch.xml`.

#### SG-auth-security-and-container-01. Strict RBAC, secret redaction, and safe SQLite upgrades
- **Outcome:** Web cookie and mobile Bearer auth enforce strict role boundaries, all secrets stay write-only and scrubbed from logs/errors, and SQLite migrations run idempotently with automatic `VACUUM INTO` pre-migration backups.
- **Measured by:** `cd server && bun test tests/auth.test.ts tests/users.test.ts tests/settings.test.ts tests/db.test.ts tests/health.test.ts`
- **Current baseline:** `unmeasured` on `v0.5.1` (`88a7597`)
- **Target:** `100%` pass across Argon2id/Bearer/cookie auth, CSRF, rate-limiting, `getKnownSecrets` redaction, and schema migration tests.
- **Non-regression bar:** `GET /api/settings` and `GET /api/providers` never return plaintext secrets; `providerSecrets.<id>` values are automatically redacted across logs/errors; schema upgrades always take an automatic `VACUUM INTO` backup before mutating.
- **Status:** active

#### SG-auth-security-and-container-02. Single-container supervision and zero-chown media safety
- **Outcome:** Container startup honors arbitrary `PUID`/`PGID` without recursively changing ownership on media mounts, reports accurate `/api/ready` status, checkpoints WAL cleanly on `SIGTERM`, and fails fast if `aria2c` dies.
- **Measured by:** `./scripts/container-smoke.sh bro-watch:local && sh -n docker-entrypoint.sh && sh -n scripts/container-smoke.sh && xmllint --noout unraid/my-bro-watch.xml`
- **Current baseline:** `unmeasured` on `v0.5.1` (`88a7597`)
- **Target:** `100%` pass across all 7 container smoke checks and shell/XML lint checks in CI and locally.
- **Non-regression bar:** Entrypoint never runs `chown -R` on `/media/*`; `/api/ready` returns `503` when `aria2c` or DB is unhealthy; `SIGTERM` completes WAL checkpoint cleanly with `PRAGMA integrity_check` passing.
- **Status:** active

### Subsystem: web-ui
Covers `web/` Angular 22 + Spartan UI SPA (Catalog, Title, Requests, Downloads, Users, and dynamic Provider Settings).

#### SG-web-ui-01. Warning-free build and schema-driven UI parity
- **Outcome:** The Angular 22 SPA renders dynamic provider settings, source pickers, live SSE downloads (`Queuing`/progress/filtering), requests, and Dark/Light themes with strict templates and zero build warnings.
- **Measured by:** `cd web && bun test && bunx --bun tsc -p tsconfig.spec.json --noEmit && bunx --bun ng build`
- **Current baseline:** `unmeasured` on `v0.5.1` (`88a7597`)
- **Target:** `100%` frontend spec pass, `0` strict TypeScript errors, and `0` production build warnings.
- **Non-regression bar:** Write-only secret fields never prefill or accidentally clear stored secrets on unrelated saves; dynamic provider screens require no hardcoded per-provider branches; SPA static fallback always returns JSON `404` for unknown `/api/*` paths.
- **Status:** active

## Explicit non-goals

### NG-01. Built-in media playback or transcoding
- **Why not now:** `bro-watch` is a media catalog, request portal, and Jellyfin library organizer—not a media player or transcoder; Jellyfin and dedicated players already handle playback, codecs, and hardware transcoding far better.
- **Revisit when:** The owner explicitly decides to replace Jellyfin with a self-contained player inside `bro-watch`.
- **Status:** active

### NG-02. External databases, message brokers, or multi-instance clustering
- **Why not now:** `bro-watch` is built for single-container personal home-server hosting; supporting Postgres, Redis, RabbitMQ, or multi-replica HA adds deployment and operational complexity that does not fit its home-server audience.
- **Revisit when:** Single-node SQLite WAL or single-container supervision hits a proven, measured scale ceiling on real usage.
- **Status:** active
