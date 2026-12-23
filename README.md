# bro-watch

Self-hosted, single-container media catalog, request portal, and Jellyfin library organizer for Unraid.

## Features

- **Media Catalog & Metadata:** Search and browse movies and TV series via standard catalog addon manifests.
- **Role-Based Request Portal:** Users can request titles or specific seasons/episodes and track status updates in real time.
- **Configurable HTTP Media Transfers & Organization:** Connect user-configured HTTP stream manifest endpoints, organize completed files into Jellyfin-ready mounted directories, and trigger Jellyfin library refreshes automatically.
- **Single-Container Deployment:** Built for Unraid with embedded SQLite storage, multiple mount roots, and reverse-proxy support.

## Stack

- **Backend:** Bun + TypeScript + Hono + `bun:sqlite` + bundled `aria2c`
- **Frontend:** Angular 22 + Spartan UI + Tailwind CSS v4 (Midnight Slate dark / Light mode, Ocean Teal accent)
- **Deployment:** Single Docker container (`ghcr.io/lty526/bro-watch`) with Unraid template
