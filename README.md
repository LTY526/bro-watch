# bro-watch

Self-hosted, single-container Unraid web application for searching movies and TV shows via Cinemeta, choosing sources from AIOStreams (TorBox), downloading directly into Jellyfin-ready mounted directories, and managing role-based user media requests.

## Stack

- **Backend:** Bun + TypeScript + Hono + `bun:sqlite` + bundled `aria2c`
- **Frontend:** Angular 22 + Spartan UI + Tailwind CSS v4 (Midnight Slate dark / Light mode, Ocean Teal accent)
- **Deployment:** Single Docker container (`ghcr.io/lty526/bro-watch`) with Unraid DockerMan template
