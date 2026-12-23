# Development Setup

## Requirements

- **[Bun](https://bun.sh) 1.5+** (runs both the backend and the Angular 22 CLI via `bunx --bun ng`)
- **[aria2](https://aria2.github.io)** (`aria2c`) for running live download integration tests locally
- **`xmllint`** (`libxml2`) for validating the Unraid DockerMan template
- **Docker** (optional locally; required for building the image and running `scripts/container-smoke.sh`—also executed automatically on every PR in GitHub Actions)

## Quick Start

```bash
git clone https://github.com/LTY526/bro-watch.git
cd bro-watch

# Install dependencies
cd server && bun install --frozen-lockfile
cd ../web && bun install --frozen-lockfile
```

Run the backend and frontend dev servers in separate terminals:

```bash
# Terminal 1: Bun + Hono API server on http://127.0.0.1:8080
bun run dev:server

# Terminal 2: Angular 22 dev server with /api proxy -> http://127.0.0.1:8080
bun run dev:web
```

To build the Angular production bundle and serve it directly from Bun (matching the container runtime):

```bash
cd web && bunx --bun ng build
cd ../server && STATIC_DIR=../web/dist/web/browser bun run src/index.ts
```

## Workspace Structure

- `server/` — Bun + TypeScript + Hono API server, `bun:sqlite` schema/migrations, services (`cinemeta`, `aiostreams`, `filesystem`, `aria2`, `media-validator`, `downloader`, `jellyfin`, `requests`), post-commit `DomainEventBus`, SQLite `OutboxWorker`, and hardened `SseBroker`.
- `web/` — Angular 22 + Tailwind CSS v4 + Spartan UI (`web/libs/ui/` Helm primitives) SPA.
- `Dockerfile`, `docker-entrypoint.sh`, `docker-compose.yml` — Single-container packaging and POSIX dual-process supervision.
- `unraid/my-bro-watch.xml` — Unraid DockerMan XML template.
- `scripts/container-smoke.sh` — Real Docker container end-to-end smoke suite.
- `docs/` — User guide, architecture overview, ADRs (`docs/decisions/`), task specs (`docs/specs/`), icons (`docs/assets/`), and UI screenshots (`docs/screenshots/`).

See [docs/architecture/overview.md](docs/architecture/overview.md) for the full architecture and module map.

## Running Tests & Verification

```bash
# Backend unit & integration tests (includes live aria2c tests when aria2c is installed)
cd server && bun test

# Backend TypeScript typecheck
cd server && bun run typecheck

# Frontend unit tests
cd web && bun test

# Frontend spec TypeScript typecheck
cd web && bunx --bun tsc -p tsconfig.spec.json --noEmit

# Frontend production build (0 warnings expected)
cd web && bunx --bun ng build

# Shell script syntax & Unraid XML validation
sh -n docker-entrypoint.sh
sh -n scripts/container-smoke.sh
xmllint --noout unraid/my-bro-watch.xml
```

### Container Build & Smoke Test

On any host with Docker running:

```bash
docker build -t bro-watch:local .
./scripts/container-smoke.sh bro-watch:local
```

The smoke script verifies:
1. Container boot under both `PUID=99`/`PGID=100` and `PUID=1000`/`PGID=1000`.
2. `/api/ready` returning `200` when database, storage mounts, and `aria2c` are healthy, and `503` when `aria2c` is unreachable.
3. Preservation of pre-existing `/media` file ownership (no recursive `chown -R` on media roots) and `PUID:PGID` ownership on newly written files.
4. Redirected HTTP media download with custom headers -> pre-move validation -> atomic move into Jellyfin folder layout.
5. HTTP 200 HTML error-page rejection (never moved into `/media`).
6. `409 DESTINATION_EXISTS` no-clobber protection.
7. Clean `SIGTERM` (`docker stop -t 10`) shutdown with SQLite `PRAGMA integrity_check`, plus fail-fast non-zero exit if `aria2c` terminates unexpectedly.

## CI & Image Publishing

[.github/workflows/docker.yml](.github/workflows/docker.yml) runs `test-and-lint` and `docker-build-and-smoke` on every pull request and push. Pushes to `main` and `v*.*.*` tags publish multi-architecture (`linux/amd64`, `linux/arm64`) images to `ghcr.io/lty526/bro-watch` with immutable `sha-*`, semver `vX.Y.Z`, and `latest` tags.
