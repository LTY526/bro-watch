# 0008: Single-Container Docker Packaging, Unraid Template, CI/GHCR & Bro Apps Documentation

## Decision

Package `bro-watch` as a platform-agnostic, single-container Docker image suitable for any Docker host (Linux server, NAS, VPS, macOS, or Unraid), backed by a dual-process POSIX entrypoint, an Unraid DockerMan XML template, an automated GitHub Actions build/smoke/GHCR workflow, and a complete Bro Apps showcase documentation suite:

1. **Multi-Stage `Dockerfile` & `.dockerignore`:**
   - **Stage 1 (`web-builder`, pinned `oven/bun:1-alpine`):** Installs `web/` dependencies via `bun install --frozen-lockfile` and builds the Angular 22 production bundle (`bunx --bun ng build`), producing `/build/web/dist/web/browser`.
   - **Stage 2 (`runtime`, pinned `oven/bun:1-alpine`):** Installs `aria2`, `su-exec`, `shadow`, `tzdata`, `ca-certificates`, and `curl`; installs `server/` production dependencies (`bun install --frozen-lockfile --production`); copies `server/` source, compiled SPA assets to `/app/public`, and `/usr/local/bin/docker-entrypoint.sh`; exposes `8080`; sets default environment variables (`PORT=8080`, `CONFIG_DIR=/config`, `MEDIA_DIR=/media`, `STATIC_DIR=/app/public`, `COOKIE_SECURE=auto`, `TRUST_PROXY=true`, `PUID=99`, `PGID=100`, `UMASK=022`, `TZ=UTC`); declares `HEALTHCHECK` against `GET http://127.0.0.1:8080/api/ready`.
   - **Storage readiness in `/api/ready`:** Extend live server readiness in `server/src/index.ts` with a `storage` check (`checkStorageReadiness`) verifying `CONFIG_DIR` and every configured media root (`MEDIA_ROOTS` / `MEDIA_DIR`) exist as writable directories alongside the `database` and `aria2` checks, and flush SQLite WAL cleanly (`PRAGMA wal_checkpoint(TRUNCATE)`) on graceful `SIGTERM`/`SIGINT` shutdown.

2. **Dual-Process Entrypoint (`docker-entrypoint.sh`, POSIX `/bin/sh`):**
   - Resolves or creates a runtime group and user matching **arbitrary** `PUID`/`PGID` values (defaulting to `99:100` for Unraid compatibility while seamlessly supporting `1000:1000` or any other numeric ID on standard Linux/NAS hosts), applies `UMASK` (`022`), and sets `HOME=/config`.
   - Validates `CONFIG_DIR` and every configured media root (`MEDIA_ROOTS` or fallback `MEDIA_DIR`) exist and are writable by the target `PUID:PGID`. **Never** executes recursive `chown -R` across media roots; only ensures ownership/permissions on `CONFIG_DIR` (`0700`) and each mount's `<root>/.incomplete` staging directory.
   - Loads or generates a persistent `0600` `ARIA2_RPC_SECRET` stored at `${CONFIG_DIR}/aria2-rpc-secret` unless explicitly overridden via environment variable.
   - Launches `aria2c` as `PUID:PGID` via `su-exec`, bound strictly to `127.0.0.1:6800` (`--rpc-listen-all=false`) **without** `--save-session` or `--input-file` (SQLite remains the single source of truth), and launches `bun run src/index.ts` with `ARIA2_RPC_URL=http://127.0.0.1:6800/jsonrpc`.
   - Traps `SIGTERM` and `SIGINT` to stop Bun and `aria2c` cleanly within 10 seconds without corrupting SQLite WAL, and actively monitors both child PIDs so unexpected termination of either process terminates the sibling and exits non-zero immediately (pairing cleanly with `--restart=unless-stopped`).

3. **Platform-Agnostic Deployment, Unraid Template & CI/GHCR Release Pipeline:**
   - `docker-compose.yml`: Production-ready Compose configuration usable on any Docker host, mounting `/config` and multiple Jellyfin-style media roots (`/media/movies`, `/media/tv`) with `MEDIA_ROOTS`, `PUID`, `PGID`, `UMASK`, `TZ`, `COOKIE_SECURE=auto`, `TRUST_PROXY=true`, and `restart: unless-stopped`.
   - `unraid/my-bro-watch.xml`: Well-formed Unraid DockerMan template pointing to `ghcr.io/lty526/bro-watch:latest` and `https://raw.githubusercontent.com/LTY526/bro-watch/main/docs/assets/bro-watch.png`, exposing port `8080`, `/config`, multiple media mounts (`/media/movies`, `/media/tv`), `MEDIA_ROOTS`, `PUID`, `PGID`, `UMASK`, `TZ`, `COOKIE_SECURE`, `TRUST_PROXY`, optional `ADMIN_USERNAME`/`ADMIN_PASSWORD`, and `--restart=unless-stopped`.
   - `scripts/container-smoke.sh`: Executable container E2E smoke test runnable on any Docker host and invoked directly by GitHub Actions CI, verifying `99:100` and `1000:1000` boot, `/api/ready` (`200` healthy / `503` when `aria2c` is killed), pre-existing `/media` file ownership preservation (no `chown -R`), redirected HTTP media download with custom headers into Jellyfin path, HTTP 200 HTML error-page rejection (never moved into `/media`), `409` no-clobber destination collision, and clean `docker stop` (`SIGTERM`) within 10 seconds.
   - `.github/workflows/docker.yml`: Runs backend/frontend tests, typechecks, Angular build, shell syntax checks, and XML validation (`test-and-lint`), followed by `docker build` + `scripts/container-smoke.sh` (`docker-build-and-smoke`), and on `main` / `v*.*.*` pushes immutable `sha-*`, semver `vX.Y.Z`, and `latest` images to `ghcr.io/lty526/bro-watch`.

4. **Bro Apps Showcase Documentation Suite (`C11`):**
   - Capture live Dark Mode and Light Mode screenshots of `bro-watch` into `docs/screenshots/`.
   - Deliver `README.md` matching sibling Bro Apps layout with neutral, platform-agnostic self-hosted copy (leading Deployment with Docker Compose and `docker run`, followed by the Unraid template and Build from Source), alongside `INSTALL.md`, `DEVELOPMENT.md`, `CONTRIBUTING.md`, `docs/user-guide.md`, and `docs/architecture/overview.md`.

## Why

- **Run anywhere with zero host runtime dependencies (`R01`, `R02`):** Bundling Bun, compiled Angular static assets, and `aria2c` in a single Alpine-based image eliminates external downloader containers, VM hops, and runtime drift across Linux servers, NAS appliances, VPS hosts, macOS Docker Desktop, and Unraid.
- **Safe permissions on large media libraries (`R01`, `R09`):** Avoiding recursive `chown -R` on media mounts prevents multi-minute startups and unintended ownership mutations on existing media shares while supporting arbitrary host `PUID:PGID` values.
- **Fail-fast process supervision (`R01`, `R11`):** Supervising both Bun and `aria2c` in PID 1 ensures Docker restarts the container if `aria2c` crashes and cleanly checkpoints SQLite WAL on `SIGTERM`.
- **Verified container quality in CI (`R15`):** Running `scripts/container-smoke.sh` inside GitHub Actions catches packaging regressions on every PR even on developer hosts without a local Docker daemon.

## Alternatives considered

- **Running `s6-overlay` or `supervisord` for dual-process supervision** — Rejected: adds image weight and complexity for just two tightly coupled processes (`aria2c` and Bun) when a clean, auditable POSIX `/bin/sh` supervisor with explicit signal trapping and PID monitoring satisfies all liveness/shutdown requirements.
- **Using Node 24 for Stage 1 Angular build and Bun for Stage 2 runtime** — Rejected: `web/` already builds cleanly with zero warnings on `oven/bun:1-alpine` via `bunx --bun ng build`, keeping both build and runtime stages on a single base image layer cache.
- **Using `aria2.session` for download persistence** — Rejected: introduces GID drift across restarts and writes signed stream URLs to disk in plaintext; SQLite remains the single source of truth with startup reconciliation.

## Consequences

- `Dockerfile`, `.dockerignore`, `docker-entrypoint.sh`, `docker-compose.yml`, `scripts/container-smoke.sh`, `unraid/my-bro-watch.xml`, and `.github/workflows/docker.yml` are added at the repository root and respective directories.
- `server/src/index.ts` adds `checkStorageReadiness(config)` wired into live startup readiness checks and runs a best-effort `PRAGMA wal_checkpoint(TRUNCATE)` during `runtime.close()`.
- Public documentation (`README.md`, `INSTALL.md`, `DEVELOPMENT.md`, `CONTRIBUTING.md`, `docs/user-guide.md`, `docs/architecture/overview.md`) and `docs/screenshots/` provide a complete self-hosted reference using strictly neutral, platform-agnostic terminology.

## References

- Source task: `/Users/user/Documents/bro-watch-plan/tasks/T08-docker-unraid-packaging-and-e2e.md`
- Architecture & decisions: `/Users/user/Documents/bro-watch-plan/decisions.md` (`C01`–`C11`, `D01`–`D08`), `/Users/user/Documents/bro-watch-plan/implementation-guide.md`
- Requirements: `R01`, `R02`, `R09`, `R10`, `R11`, `R15`
