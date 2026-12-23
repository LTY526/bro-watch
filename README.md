# bro-watch

Self-hosted, single-container media catalog, request portal, and Jellyfin library organizer for Unraid.

## Features

- **Media Catalog & Metadata:** Search and browse movies and TV series via standard catalog addon manifests.
- **Role-Based Request Portal:** Users can request titles or specific seasons/episodes and track status updates in real time.
- **Configurable HTTP Media Transfers & Organization:** Connect user-configured HTTP stream manifest endpoints, organize completed files into Jellyfin-ready mounted directories, and trigger Jellyfin library refreshes automatically.
- **Single-Container Deployment:** Built for Unraid with embedded SQLite storage, multiple mount roots, and reverse-proxy support.

## Stack

- **Backend:** Bun + TypeScript + Hono + Zod + `bun:sqlite` + bundled `aria2c`
- **Frontend:** Angular 22 + Spartan UI + Tailwind CSS v4 (Midnight Slate dark / Light mode, Ocean Teal accent)
- **Deployment:** Single Docker container (`ghcr.io/lty526/bro-watch`) with Unraid template

## Workspace Layout

- `server/` — Bun + Hono API server and static SPA host
- `web/` — Angular 22 + Tailwind CSS v4 + Spartan UI frontend (`web/libs/ui/` Helm primitives)
- `unraid/` — Unraid DockerMan template assets
- `docs/` — Architecture Decision Records (`docs/decisions/`) and task specifications (`docs/specs/`)

## Local Development

Prerequisites: Bun (`>=1.3`). On hosts where system Node is older than Angular 22's requirement (`>=22.22.3`), `web/` scripts run the Angular CLI through `bunx --bun ng`.

```bash
# Install dependencies
bun --cwd server install
bun --cwd web install

# Run backend tests
bun run test

# Start backend dev server (default http://127.0.0.1:8080)
bun run dev:server

# Start Angular dev server with /api proxy -> http://127.0.0.1:8080
bun run dev:web

# Build Angular production bundle (outputs web/dist/web/browser)
bun run build

# Serve compiled Angular bundle from Bun
cd server && STATIC_DIR=../web/dist/web/browser bun run src/index.ts
```

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `8080` | HTTP listen port |
| `CONFIG_DIR` | `./data/config` | Directory for SQLite database and configuration files |
| `MEDIA_ROOTS` | *(optional)* | Comma-separated list of mounted media root paths |
| `MEDIA_DIR` | `./data/media` | Fallback media root when `MEDIA_ROOTS` is unset |
| `STATIC_DIR` | *(optional)* | Path to built Angular browser bundle (`web/dist/web/browser`) |
| `COOKIE_SECURE` | `auto` | Session cookie `Secure` flag mode (`auto`, `true`, `false`) |
| `TRUST_PROXY` | `true` | Trust reverse-proxy headers (`X-Forwarded-Proto`, etc.) |
| `ADMIN_USERNAME` | *(optional)* | Optional first-run admin username seed |
| `ADMIN_PASSWORD` | *(optional)* | Optional first-run admin password seed |
| `ARIA2_RPC_URL` | *(optional)* | Optional `aria2c` JSON-RPC URL |
| `ARIA2_RPC_SECRET` | *(optional)* | Optional `aria2c` JSON-RPC secret |
