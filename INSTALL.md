# Installation Guide

`bro-watch` is distributed as a self-hosted single-container Docker image (`ghcr.io/lty526/bro-watch`) that runs on **any Docker host**—Linux servers, NAS devices, VPS instances, macOS, or Unraid.

- [Docker Compose (Recommended)](#docker-compose-recommended)
- [Docker CLI (`docker run`)](#docker-cli-docker-run)
- [Unraid DockerMan Template](#unraid-dockerman-template)
- [Build from Source](#build-from-source)
- [Storage, Permissions & `PUID`/`PGID`](#storage-permissions--puidpgid)
- [Multi-Mount Jellyfin Path Mapping](#multi-mount-jellyfin-path-mapping)
- [Reverse Proxy & Simultaneous Local LAN Access](#reverse-proxy--simultaneous-local-lan-access)
- [Environment Variables Reference](#environment-variables-reference)
- [WAL-Safe Backups and Rollback](#wal-safe-backups-and-rollback)

## Docker Compose (Recommended)

1. Create host directories for configuration and your media libraries:
   ```bash
   mkdir -p ./data/config ./data/media/movies ./data/media/tv
   ```
2. Use the included [docker-compose.yml](docker-compose.yml) (adjusting `PUID`/`PGID` to match your host user via `id -u` and `id -g`):
   ```yaml
   services:
     bro-watch:
       image: ghcr.io/lty526/bro-watch:latest
       container_name: bro-watch
       restart: unless-stopped
       ports:
         - "8080:8080"
       environment:
         - PUID=1000
         - PGID=1000
         - UMASK=022
         - TZ=UTC
         # Optional: leave unset to pick mounted Library Roots dynamically in Settings
         # - MEDIA_ROOTS=/media/movies,/media/tv
         - COOKIE_SECURE=auto
         - TRUST_PROXY=true
       volumes:
         - ./data/config:/config
         - ./data/media/movies:/media/movies
         - ./data/media/tv:/media/tv
   ```
3. Start the service:
   ```bash
   docker compose up -d
   ```
4. Verify container readiness:
   ```bash
   curl -fsS http://127.0.0.1:8080/api/ready
   ```
5. Open `http://<host-ip>:8080` in your browser and create the initial administrator account in the **Setup Wizard**.

## Docker CLI (`docker run`)

```bash
docker run -d \
  --name bro-watch \
  --restart unless-stopped \
  -p 8080:8080 \
  -e PUID=$(id -u) \
  -e PGID=$(id -g) \
  -e UMASK=022 \
  -e TZ=UTC \
  -e COOKIE_SECURE=auto \
  -e TRUST_PROXY=true \
  -v /srv/bro-watch/config:/config \
  -v /srv/media/movies:/media/movies \
  -v /srv/media/tv:/media/tv \
  ghcr.io/lty526/bro-watch:latest
```

## Unraid DockerMan Template

`bro-watch` includes a ready-to-use Unraid template at [unraid/my-bro-watch.xml](unraid/my-bro-watch.xml).

1. Download `unraid/my-bro-watch.xml` to your Unraid flash drive at:
   ```text
   /boot/config/plugins/dockerMan/templates-user/my-bro-watch.xml
   ```
2. In the Unraid WebUI, navigate to **Docker → Add Container** and select **bro-watch** under **User templates**.
3. Verify the default mappings:
   - **WebUI Port:** `8080`
   - **AppData Config (`/config`):** `/mnt/user/appdata/bro-watch` (ensure the `appdata` share lives on an SSD/cache pool)
   - **Movies Media Path (`/media/movies`):** `/mnt/user/data/media/movies`
   - **TV Shows Media Path (`/media/tv`):** `/mnt/user/data/media/tv`
   - **Media Roots (`MEDIA_ROOTS`, Advanced / Optional):** leave blank to browse mounted folders inside **Settings → Library Roots**, or set an explicit comma-separated allowlist to restrict browsing and downloads
   - **PUID / PGID / UMASK:** `99` / `100` / `022`
   - **Extra Parameters:** `--restart=unless-stopped`
4. To add more libraries (for example `/media/anime` or `/mnt/rclone/tv`), add another **Path** entry in Unraid, apply the container update, and select the folder in **Settings → Library Roots** (only update `MEDIA_ROOTS` if you explicitly set it for lock-down mode).
5. Click **Apply** and open `http://<unraid-ip>:8080`.

## Build from Source

```bash
git clone https://github.com/LTY526/bro-watch.git
cd bro-watch
docker build -t bro-watch:local .
```

To verify the built image end-to-end on a Docker host:

```bash
./scripts/container-smoke.sh bro-watch:local
```

## Storage, Permissions & `PUID`/`PGID`

- **Keep `/config` on local SSD storage:** SQLite runs in WAL mode (`PRAGMA journal_mode = WAL`). Placing `/config` on an NFS or SMB network mount can cause database locking or corruption. Use a local disk or SSD cache pool.
- **Arbitrary `PUID`/`PGID` support:** The container entrypoint dynamically maps or creates a runtime user and group matching any numeric `PUID` and `PGID` (defaults `99:100` in the image; set `1000:1000` or your host user IDs on standard Linux/NAS hosts).
- **Safe media permissions (no recursive `chown`):** At startup, the entrypoint verifies that `/config` exists and is writable by `PUID:PGID` (`0700`) and **never** runs `chown -R` across your existing media library. When `MEDIA_ROOTS` is unset (dynamic Library Roots mode), the container starts cleanly without media-root warnings and lets admins select mounted Library Roots in Settings; `/api/ready` checks `/config` plus any configured Library Roots. When `MEDIA_ROOTS` is explicitly set, the entrypoint verifies each listed root, creates `<root>/.incomplete` as `PUID:PGID` (skipping `chown` when already writable and ignoring `chown` errors on FUSE/network mounts), and logs a warning without crash-looping if a mount is temporarily unavailable.
- **rclone / FUSE cloud mounts (including Unraid `/mnt/disks/...`):** Set the container path Access Mode to **Read/Write - Slave** (`rw,slave`) so FUSE mount propagation works reliably inside Docker. Mount rclone with `--allow-other`, permissions readable/writable by `PUID`/`PGID` (for example `--uid 99 --gid 100 --umask 002` on Unraid), and `--vfs-cache-mode writes` (or `full`) so multi-connection `aria2c` staging and renames succeed.
- **Same-mount atomic staging:** Active downloads and download-attached subtitles stage inside `<chosenLibraryRoot>/.incomplete/<downloadId>/` (or `<destinationMountRoot>/.incomplete/<downloadId>/` in explicit `MEDIA_ROOTS` mode) so completed files move into their final library path via an instant same-filesystem atomic rename without writing to `docker.img`. `.incomplete` is hidden from folder browsing.

## Multi-Mount Jellyfin Path Mapping

Just like Jellyfin, `bro-watch` supports multiple independent media mounts:

1. Bind-mount each media share into `bro-watch` (for example `/media/movies`, `/media/tv`, or `/mnt/rclone/gdrive/tv`). Leaving `MEDIA_ROOTS` unset lets you browse mounted folders directly from `/` (excluding container system directories and `/config`) inside Settings; setting `MEDIA_ROOTS` locks browsing and downloads to that explicit list.
2. In **Settings → Library Roots**, create a preset for each root and optionally set **Jellyfin Path** to the path Jellyfin sees inside its own container:

| Library Label | `bro-watch` Container Path | Jellyfin Container Path |
| --- | --- | --- |
| Movies | `/media/movies` | `/data/movies` |
| TV Shows | `/media/tv` | `/data/tv` |

When a download finishes, `bro-watch` translates the destination path on clean path-segment boundaries and calls Jellyfin's `POST /Library/Media/Updated` endpoint (coalescing multi-episode batches into a single scan).

> [!IMPORTANT]
> **Jellyfin `204 No Content` Caveat:** Jellyfin's `/Library/Media/Updated` API returns HTTP `204 No Content` even when the supplied path does not match a configured Jellyfin library folder. Double-check that each preset's **Jellyfin Path** exactly matches the container path configured inside Jellyfin's Dashboard → Libraries.

## Reverse Proxy & Simultaneous Local LAN Access

`bro-watch` defaults to `COOKIE_SECURE=auto` and `TRUST_PROXY=true`:

- Requests arriving over HTTPS via a reverse proxy sending `X-Forwarded-Proto: https` receive `Secure` session cookies.
- Direct local LAN HTTP requests (e.g., `http://192.168.1.50:8080`) simultaneously receive non-`Secure` session cookies, so both external HTTPS and local LAN access work without fighting over cookie flags.
- State-changing API requests validate `Origin` / `Sec-Fetch-Site` against the effective request or forwarded host.

### Reverse Proxy Notes (Nginx / Caddy / Traefik)

Ensure your proxy passes standard forwarding headers and disables response buffering for Server-Sent Events (`/api/downloads/events` and `/api/requests/events`):

```nginx
location / {
    proxy_pass http://bro-watch:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_buffering off;
    proxy_read_timeout 3600s;
}
```

## Environment Variables Reference

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `8080` | HTTP listen port inside the container |
| `CONFIG_DIR` | `/config` | Directory for SQLite DB (`bro-watch.db`), pre-migration backups, and `aria2-rpc-secret` |
| `MEDIA_ROOTS` | *(unset)* | Optional comma-separated allowlist of media mount roots (for example `/media/movies,/media/tv`). Leave unset to browse mounted folders dynamically and pick Library Roots in Settings. |
| `MEDIA_DIR` | `/media` | Fallback media root when `MEDIA_ROOTS` is unset and no Library Roots are configured yet (used only if it exists and is writable) |
| `STATIC_DIR` | `/app/public` | Path to compiled Angular browser assets |
| `PUID` | `99` | Runtime user ID (`1000` on typical Linux/NAS hosts; `99` on Unraid) |
| `PGID` | `100` | Runtime group ID (`1000` on typical Linux/NAS hosts; `100` on Unraid) |
| `UMASK` | `022` | File creation mask for new media files and directories |
| `TZ` | `UTC` | IANA timezone name |
| `COOKIE_SECURE` | `auto` | `auto`, `true`, or `false` |
| `TRUST_PROXY` | `true` | Trust `X-Forwarded-Proto` and `X-Forwarded-Host` from a reverse proxy |
| `ADMIN_USERNAME` | *(unset)* | Optional first-run admin username seed (used only when the database has zero users) |
| `ADMIN_PASSWORD` | *(unset)* | Optional first-run admin password seed (minimum 8 characters) |
| `ARIA2_RPC_URL` | `http://127.0.0.1:6800/jsonrpc` | Internal `aria2c` JSON-RPC endpoint |
| `ARIA2_RPC_SECRET` | *(auto-generated)* | Persisted in `${CONFIG_DIR}/aria2-rpc-secret` (`0600`) when not provided |

## WAL-Safe Backups and Rollback

### Online Backup (Recommended, Zero Downtime)

Never copy `bro-watch.db` alone while the container is running without its WAL journal. Create a consistent point-in-time snapshot using SQLite `VACUUM INTO`:

```bash
docker exec bro-watch bun -e '
  const { Database } = require("bun:sqlite");
  const db = new Database("/config/bro-watch.db");
  db.run("VACUUM INTO '\''/config/backups/manual-backup.db'\''");
  db.close();
'
```

`bro-watch` also creates automatic pre-migration snapshots in `/config/backups/` before applying any future schema migration.

### Cold Backup

Stop the container cleanly (`docker stop bro-watch` flushes WAL via `PRAGMA wal_checkpoint(TRUNCATE)` on `SIGTERM`), then archive the entire `/config` directory.

### Rolling Back to a Previous Image Tag

Every release on `ghcr.io/lty526/bro-watch` publishes immutable tags (`vX.Y.Z` and `sha-<commit>`) alongside `latest`:

1. Stop the container (`docker compose down` or `docker stop bro-watch`).
2. Restore your `/config/bro-watch.db` backup if a schema upgrade occurred (removing any stale `-wal` and `-shm` files before replacing `bro-watch.db`).
3. Pin the previous immutable image tag (for example `ghcr.io/lty526/bro-watch:v0.1.0` or `ghcr.io/lty526/bro-watch:sha-<shortsha>`) and start the container again.
