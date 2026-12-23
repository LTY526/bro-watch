# t08-docker-unraid-packaging-and-e2e

- **Source task:** `/Users/user/Documents/bro-watch-plan/tasks/T08-docker-unraid-packaging-and-e2e.md`
- **ADR:** `docs/decisions/0008-docker-unraid-packaging.md`
- **Requirements:** `R01`, `R02`, `R09`, `R10`, `R11`, `R15`
- **Depends on:** `T04` (`docs/specs/t04-filesystem-downloader-jellyfin.md`), `T05` (`docs/specs/t05-requests-workflow-and-lifecycle.md`), `T07` (`docs/specs/t07-webui-media-requests-downloads.md`)

## Goal

Package `bro-watch` into a lean, platform-agnostic single-container Docker image (Bun + compiled Angular 22 SPA + bundled `aria2c`), deliver an Unraid DockerMan XML template and automated GitHub Actions CI/GHCR release pipeline with real container E2E smoke testing, and publish the complete Bro Apps showcase README, screenshots, and operational documentation suite.

## Acceptance criteria

- [ ] Multi-stage `Dockerfile` and `.dockerignore` build cleanly (`docker build -t bro-watch:local .`) using pinned `oven/bun:1-alpine`, installing `aria2`, `su-exec`, `shadow`, `tzdata`, `ca-certificates`, and `curl`, bundling compiled `web/dist/web/browser` at `/app/public`, and defining `HEALTHCHECK` against `http://127.0.0.1:8080/api/ready` (`R01`, `R02`).
- [ ] `docker-entrypoint.sh` passes `sh -n`, maps/creates arbitrary `PUID`/`PGID` (defaults `99:100`, verified with `99:100` and `1000:1000`), applies `UMASK` (`022`), verifies `CONFIG_DIR` and configured media roots exist and are writable without ever running recursive `chown -R` on media roots, persists a `0600` `ARIA2_RPC_SECRET`, launches `aria2c` bound strictly to `127.0.0.1:6800` without session-file restore plus Bun under `su-exec`, traps `SIGTERM`/`SIGINT` cleanly within 10s, and exits non-zero if either child process exits unexpectedly (`R01`, `R09`).
- [ ] Live `/api/ready` checks database writability, `aria2c` RPC connectivity, and `CONFIG_DIR` + `MEDIA_ROOTS` directory writability, returning `200` when healthy and `503` when any dependency fails (`R01`).
- [ ] `docker-compose.yml` provides a platform-agnostic production Compose configuration supporting port `8080`, `/config`, multiple Jellyfin-style media mounts (`/media/movies`, `/media/tv`), `MEDIA_ROOTS`, `PUID`, `PGID`, `UMASK`, `TZ`, `COOKIE_SECURE=auto`, `TRUST_PROXY=true`, and `restart: unless-stopped` (`R01`, `R11`).
- [ ] `unraid/my-bro-watch.xml` validates cleanly with `xmllint --noout`, targets `ghcr.io/lty526/bro-watch:latest`, references `https://raw.githubusercontent.com/LTY526/bro-watch/main/docs/assets/bro-watch.png`, and exposes all container ports, mounts, environment variables, and `--restart=unless-stopped` (`R01`).
- [ ] `scripts/container-smoke.sh` (verified locally via `sh -n` and executed live in GitHub Actions CI) exercises container boot under both `99:100` and `1000:1000`, `/api/ready`, existing `/media` ownership preservation, redirected HTTP media download with custom headers -> pre-move validation -> atomic move into Jellyfin path owned by `PUID:PGID`, HTTP 200 HTML error page rejection (never moved into `/media`), `409` no-clobber collision, and clean `docker stop` (`SIGTERM`) (`R01`, `R09`, `R10`, `R15`).
- [ ] `.github/workflows/docker.yml` runs backend/frontend tests, typechecks, Angular production build, shell syntax checks, XML validation, Docker image build, and `scripts/container-smoke.sh` on PRs and pushes, publishing immutable `sha-*`, semver `vX.Y.Z`, and `latest` tags to `ghcr.io/lty526/bro-watch` on `main` and `v*.*.*` tags (`R01`, `R15`).
- [ ] Bro Apps showcase `README.md`, real Dark Mode & Light Mode screenshots in `docs/screenshots/`, and companion docs (`INSTALL.md`, `DEVELOPMENT.md`, `CONTRIBUTING.md`, `docs/user-guide.md`, `docs/architecture/overview.md`) position `bro-watch` as a platform-agnostic self-hosted Docker app with strictly neutral terminology and zero forbidden third-party or non-neutral references (`C10`, `C11`, `R11`).
- [ ] Local end-to-end verification passes all server tests (`cd server && bun test`), server typecheck, frontend tests (`cd web && bun test`), frontend spec typecheck, Angular production build, shell syntax checks, XML validation, and a live local Bun + `aria2c` + compiled SPA E2E smoke test (`R15`).

## Scope-out

- Unraid Community Applications PR submission (optional follow-up after real server soak testing).
- Notification channels (email/Discord/Telegram/ntfy) and alternative download engine adapters (v1.1+ follow-ups).
