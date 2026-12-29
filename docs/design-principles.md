# Design principles

Last reviewed: 2026-12-29

## Conflict priority

When two principles pull in opposite directions, resolve in this order:
1. Media library safety, transactional integrity, and secret/RBAC isolation (`DP-01`, `DP-02`)
2. Single-container home-server simplicity (`DP-03`)
3. Additive API compatibility and server-driven extensibility (`DP-04`)
4. Resilient, fair, observable fulfillment (`DP-05`)

If two principles in the same tier conflict, or a proposed change requires breaking a principle outside its escape hatch, stop and escalate to the user as an explicit decision.

## Principles

### DP-01. Protect media libraries and database state over transfer speed or shortcut writes
- **Tradeoff:** Prefer mandatory pre-move media validation, `409` no-clobber collision checks, per-mount `.incomplete` atomic staging, zero recursive `chown -R` on media roots, `BEGIN IMMEDIATE` transactional rollups, and automatic `VACUUM INTO` pre-migration backups over unvalidated moves, destructive overwrites, or loose multi-step updates.
- **Why:** `bro-watch` writes directly into live Jellyfin media libraries and tracks requests/credits in SQLite; moving an HTML error page into `/media`, clobbering an existing file, or mutating host media permissions breaks a user's entire home library.
- **Except when:** A user explicitly queues an uncategorized raw download (`validateStagedRawFile`, which still enforces staging confinement and non-empty size) or explicitly chooses an overwrite/delete admin action.
- **Anti-example:** Moving a completed `aria2c` file straight into `/media` without magic-byte/size validation, running `chown -R` across `/media/*` on container boot, or updating request item status outside the `BEGIN IMMEDIATE` rollup transaction.
- **Status:** active

### DP-02. Enforce write-only secrets and strict role isolation over debugging convenience
- **Tradeoff:** Prefer write-only secret storage (`providerSecrets.<id>` and boolean `has*` flags), central `redactSecrets()` scrubbing across logs/errors/DB rows, and strict user/admin RBAC boundaries over returning raw credentials/URLs or loosening endpoint checks.
- **Why:** Self-hosted servers often run behind reverse proxies with multiple household users; leaking upstream manifest URLs, signed download tokens, host filesystem paths, or admin fields exposes credentials and breaks trust.
- **Except when:** A server-side internal call resolves an upstream URL transiently in memory during dispatch or connection testing (still scrubbed before logging or persisting any error).
- **Anti-example:** Returning raw manifest URLs, OpenList `sign`/OSS tokens, or SMTP passwords from `GET /api/settings` or `GET /api/providers`, exposing stream URLs or host paths to normal users, or letting non-admin users pass admin-only fields like `receiveAdminAlerts`.
- **Status:** active

### DP-03. Keep deployment single-container and home-server simple over distributed infrastructure
- **Tradeoff:** Prefer one self-contained Alpine Docker image bundling Bun + Hono, compiled Angular SPA, embedded SQLite (`bun:sqlite` WAL + durable `event_jobs` outbox), and `aria2c` under arbitrary `PUID`/`PGID` over external databases, message brokers, or multi-instance orchestration.
- **Why:** `bro-watch` is designed for personal home servers (Docker, NAS, Unraid); adding Postgres, Redis, or multi-container coordination complicates setup, backups, and upgrades for zero benefit at home-server scale.
- **Except when:** SQLite WAL or single-process supervision hits a proven, measured operational bottleneck on real home-server workloads and the user explicitly approves adding external infrastructure.
- **Anti-example:** Requiring a Redis sidecar for SSE or job queues instead of the SQLite `event_jobs` outbox, relying on `aria2c --save-session` instead of SQLite as the single source of truth, or hardcoding `root` ownership instead of honoring `PUID`/`PGID`.
- **Status:** active

### DP-04. Evolve APIs additively and drive providers from the server over breaking client-coupled changes
- **Tradeoff:** Prefer strictly additive `apiVersion: 1` contracts, bidirectional legacy compatibility when restructuring settings, and server-owned registries (`FulfillmentProviderRegistry`, `NotifierRegistry`) with schema-driven UI descriptors over breaking API bumps or hardcoded per-provider branches across Web and iOS clients.
- **Why:** Web and iOS clients ship across sibling repositories and users upgrade servers and sideloaded mobile apps on different schedules; server-driven registries let new fulfillment or notification providers work without forcing coordinated breaking releases.
- **Except when:** A security fix requires rejecting an unsafe legacy payload, or the user explicitly approves a versioned `apiVersion: 2` cutover with a migration window.
- **Anti-example:** Removing legacy flat `/api/settings` keys while `apiVersion` stays `1`, hardcoding a fourth provider's config form across Web and iOS instead of extending `FulfillmentProviderRegistry`, or rejecting unknown future provider IDs in download provenance.
- **Status:** active

### DP-05. Keep fulfillment resilient, fair, and observable over naive fire-and-forget dispatching
- **Tradeoff:** Prefer DB-authoritative startup reconciliation, fair non-starving per-provider + global concurrency/speed scheduling, resumable `.aria2` partial transfers, transient `429`/5xx/EOF auto-retries, and post-commit SSE + durable outbox delivery over fire-and-forget downloads or best-effort in-memory state.
- **Why:** Upstream media links expire, throttle, or drop mid-transfer, and containers restart; durable scheduling and honest live status (`Queuing`, progress, speed, ETA, dead-letter retries) keep fulfillment reliable without manual babysitting.
- **Except when:** An admin explicitly cancels a transfer or requests immediate deletion of partial staging files.
- **Anti-example:** Letting one capped provider block another provider's queued transfers from starting, discarding resumable `.aria2` partials on transient 5xx/EOF drops, or firing Jellyfin refreshes / email digests inside a DB transaction before commit.
- **Status:** active
