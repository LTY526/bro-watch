<h1 align="center">
  <br>
  <a href="https://github.com/LTY526/bro-watch">
    <img src="docs/assets/bro-watch.png" alt="bro-watch" width="180">
  </a>
  <br>
  bro-watch
  <br>
</h1>

<h4 align="center">A self-hosted single-container media catalog, request portal, and Jellyfin library organizer for Docker.</h4>

<p align="center">
  <a href="#key-features">Key Features</a> •
  <a href="#screenshots">Screenshots</a> •
  <a href="#deployment">Deployment</a> •
  <a href="#documentation">Documentation</a> •
  <a href="#how-to-contribute">Contributing</a> •
  <a href="#credits">Credits</a>
</p>

<div align="center">

  [![GHCR](https://img.shields.io/badge/GHCR-ghcr.io%2Flty526%2Fbro--watch-0891B2?logo=github&logoColor=white)](https://github.com/LTY526/bro-watch/pkgs/container/bro-watch)
  [![Docker](https://img.shields.io/badge/Docker-Single%20Container-2496ED?logo=docker&logoColor=white)](#deployment)
  [![Bun](https://img.shields.io/badge/Bun-1.5%2B-FBF0DF?logo=bun&logoColor=14151A)](https://bun.sh)
  [![Angular](https://img.shields.io/badge/Angular-22-DD0031?logo=angular&logoColor=white)](https://angular.dev)
  [![Self-Hosted](https://img.shields.io/badge/Self--Hosted-SQLite%20%2B%20aria2c-0E7490)](docs/architecture/overview.md)

</div>

## Key Features

* **Single-container deployment anywhere Docker runs** – Bundles the Bun + Hono backend, compiled Angular 22 SPA, embedded SQLite (`bun:sqlite` in WAL mode), and `aria2c` in one Alpine image that runs on Linux servers, NAS devices, VPS hosts, macOS, or Unraid with arbitrary `PUID`/`PGID` support and zero recursive `chown` on media mounts
* **Media catalog discovery & Jellyfin library awareness** – Search movies and TV series (including `Season 00` Specials and unreleased air-date indicators) with live **`In Jellyfin`** badges across search cards, title headers, and individual episodes
* **Two-role request portal** – Normal users browse the catalog, request movies or specific seasons/episodes with graceful duplicate and existing-library deduplication, and track live itemized status (`4/5 Available · 1 Rejected`); admins manage fulfillment, direct downloads, users, and settings without ever exposing stream URLs or host paths to normal users
* **Flexible atomic fulfillment & per-season batch matching** – Resolve whole requests or individual episodes in one atomic action via **Download**, **External Fulfillment** (manual library addition), **Reject with Reason**, or **Keep Pending**, backed by a per-season anchor matcher with confidence scoring (`High`, `Medium`, `No Match`) and an editable Batch Review Table
* **Multi-mount library organization & Jellyfin auto-refresh** – Bind-mount multiple independent media roots (such as `/media/movies` and `/media/tv`), browse folders interactively, toggle Jellyfin naming conventions globally or per transfer, protect existing files with `409` no-clobber collision checks, and trigger coalesced per-library Jellyfin refreshes via a durable SQLite outbox
* **Validated high-speed transfers & real-time queue** – Multi-connection `aria2c` transfers stage inside `<mountRoot>/.incomplete/<id>/` for instant same-filesystem atomic moves, run mandatory pre-move media validation (magic bytes, size, and error-page rejection) so broken files never enter your library, and stream live progress/speed/ETA over hardened SSE
* **Reverse-proxy ready & secure by default** – First-run transactional Setup Wizard, Argon2id passwords, SHA-256 hashed sessions, `COOKIE_SECURE=auto` + `TRUST_PROXY=true` for simultaneous HTTPS reverse proxy and local LAN HTTP access, write-only secret storage with log redaction, and Midnight Slate dark / crisp light themes

## Screenshots

<details open>
  <summary>Dark Mode</summary>
  <br>
  <table>
    <tr>
      <td align="center"><img src="docs/screenshots/dark-search.png" alt="Catalog Search (Dark)" width="420"><br><sub>Catalog Search &amp; Library Badges</sub></td>
      <td align="center"><img src="docs/screenshots/dark-title.png" alt="Title Detail (Dark)" width="420"><br><sub>Title Detail &amp; Season Episodes</sub></td>
    </tr>
    <tr>
      <td align="center"><img src="docs/screenshots/dark-requests.png" alt="Requests Board (Dark)" width="420"><br><sub>Requests &amp; Partial Fulfillment</sub></td>
      <td align="center"><img src="docs/screenshots/dark-downloads.png" alt="Downloads Queue (Dark)" width="420"><br><sub>Live Downloads Queue</sub></td>
    </tr>
    <tr>
      <td align="center" colspan="2"><img src="docs/screenshots/dark-settings.png" alt="Admin Settings (Dark)" width="420"><br><sub>Write-Only Settings &amp; Library Roots</sub></td>
    </tr>
  </table>
</details>

<details>
  <summary>Light Mode</summary>
  <br>
  <table>
    <tr>
      <td align="center"><img src="docs/screenshots/light-search.png" alt="Catalog Search (Light)" width="420"><br><sub>Catalog Search &amp; Library Badges</sub></td>
      <td align="center"><img src="docs/screenshots/light-title.png" alt="Title Detail (Light)" width="420"><br><sub>Title Detail &amp; Season Episodes</sub></td>
    </tr>
    <tr>
      <td align="center"><img src="docs/screenshots/light-requests.png" alt="Requests Board (Light)" width="420"><br><sub>Requests &amp; Partial Fulfillment</sub></td>
      <td align="center"><img src="docs/screenshots/light-downloads.png" alt="Downloads Queue (Light)" width="420"><br><sub>Live Downloads Queue</sub></td>
    </tr>
    <tr>
      <td align="center" colspan="2"><img src="docs/screenshots/light-settings.png" alt="Admin Settings (Light)" width="420"><br><sub>Write-Only Settings &amp; Library Roots</sub></td>
    </tr>
  </table>
</details>

## Deployment

`bro-watch` runs anywhere Docker runs—Linux servers, NAS appliances, VPS instances, macOS, or Unraid.

### Docker Compose (Recommended)

Save [docker-compose.yml](docker-compose.yml) (or clone this repository), adjust your host paths and `PUID`/`PGID`, and start the container:

```yaml
services:
  bro-watch:
    image: ghcr.io/lty526/bro-watch:latest
    container_name: bro-watch
    restart: unless-stopped
    ports:
      - "8080:8080"
    environment:
      - PUID=1000 # Use 99 on Unraid
      - PGID=1000 # Use 100 on Unraid
      - UMASK=022
      - TZ=UTC
      - MEDIA_ROOTS=/media/movies,/media/tv
      - COOKIE_SECURE=auto
      - TRUST_PROXY=true
    volumes:
      - ./data/config:/config
      - ./data/media/movies:/media/movies
      - ./data/media/tv:/media/tv
```

```bash
docker compose up -d
```

Open `http://<host-ip>:8080` to complete the first-run **Setup Wizard**.

### `docker run`

```bash
docker run -d \
  --name bro-watch \
  --restart unless-stopped \
  -p 8080:8080 \
  -e PUID=1000 \
  -e PGID=1000 \
  -e UMASK=022 \
  -e TZ=UTC \
  -e MEDIA_ROOTS=/media/movies,/media/tv \
  -e COOKIE_SECURE=auto \
  -e TRUST_PROXY=true \
  -v /path/to/config:/config \
  -v /path/to/movies:/media/movies \
  -v /path/to/tv:/media/tv \
  ghcr.io/lty526/bro-watch:latest
```

### Unraid DockerMan Template

An Unraid template is included at [unraid/my-bro-watch.xml](unraid/my-bro-watch.xml) pre-configured with `PUID=99`, `PGID=100`, `/config` appdata mapping, multiple Jellyfin-style media path slots, and `--restart=unless-stopped`. See [INSTALL.md](INSTALL.md#unraid-dockerman-template) for step-by-step instructions.

### Build from Source

```bash
git clone https://github.com/LTY526/bro-watch.git
cd bro-watch
docker build -t bro-watch:local .
```

*Detailed deployment, Jellyfin path mapping, reverse-proxy configuration, and WAL-safe backup instructions are documented in [INSTALL.md](INSTALL.md).*

> [!NOTE]
> Store `/config` on a local SSD or cache drive rather than an NFS/SMB network share so SQLite WAL operates reliably. Back up your database online using SQLite `VACUUM INTO` as shown in [INSTALL.md](INSTALL.md#wal-safe-backups-and-rollback).

## Documentation

| Document | Description |
| --- | --- |
| [User Guide](docs/user-guide.md) | First-run setup, roles, catalog search, requests, batch matching, downloads queue, and settings |
| [Installation Guide](INSTALL.md) | Docker Compose, `docker run`, Unraid template, multi-mount Jellyfin path mapping, reverse proxy, and WAL-safe backups |
| [Development Setup](DEVELOPMENT.md) | Local Bun + Angular 22 + Spartan UI development, test suites, live `aria2c` tests, and container smoke testing |
| [Architecture Overview](docs/architecture/overview.md) | System diagram, backend/frontend module map, SQLite transactions, outbox worker, and container supervision |
| [Architecture Decisions](docs/decisions/) | ADRs covering every engineering milestone (`0001`–`0008`) |
| [Task Specifications](docs/specs/) | Acceptance criteria and verified scopes for `T01`–`T08` |

## How to Contribute

Interested in contributing? Here are a couple of ways you can help:

### 🐛 Reporting Bugs
- Check existing issues before opening a new one.
- Include your container tag (or commit SHA), host OS/Docker version, and clear steps to reproduce (scrubbing any manifest URLs or API keys).

### 🚀 Submitting Pull Requests
- Keep pull requests focused on a single feature or fix.
- Run the backend tests, frontend tests, typechecks, and production build before opening a PR.
- See [CONTRIBUTING.md](CONTRIBUTING.md) and [DEVELOPMENT.md](DEVELOPMENT.md) for project conventions.

## Credits

bro-watch is built with:
- [Bun](https://bun.sh) & [Hono](https://hono.dev)
- [Angular](https://angular.dev) & [Spartan UI](https://www.spartan.ng)
- [Tailwind CSS](https://tailwindcss.com) & [Lucide Icons](https://lucide.dev)
- [aria2](https://aria2.github.io)
