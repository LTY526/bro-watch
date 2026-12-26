# 0020: Optional MEDIA_ROOTS, safe root browsing, and per-Library-Root staging

## Decision

Make `MEDIA_ROOTS` optional in `bro-watch` so administrators can browse mounted container directories from `/` (excluding OS and container internal paths) inside Settings and pick Library Roots dynamically, while staging active downloads and subtitles inside each chosen Library Root:

1. **Explicit vs. dynamic mode tracking (`server/src/config.ts`):**
   - Add `mediaRootsExplicit: boolean` to `AppConfig`.
   - Set `mediaRootsExplicit` to `true` only when `MEDIA_ROOTS` contains at least one non-empty comma-separated path, and `false` when unset or blank.
   - Preserve the existing `mediaRoots` fallback to `[MEDIA_DIR]` for backwards compatibility with existing configuration callers.

2. **System path denylist, safe `/` browsing, and dynamic effective roots (`server/src/services/filesystem.ts`):**
   - Export `DENYLISTED_SYSTEM_ROOTS` (`/app`, `/bin`, `/boot`, `/dev`, `/etc`, `/lib`, `/lib32`, `/lib64`, `/libx32`, `/proc`, `/root`, `/run`, `/sbin`, `/sys`, `/tmp`, `/usr`, `/var`), `isDenylistedSystemPath`, `canonicalizePathPreservingMissingSuffix`, `validateLibraryRootPath`, `getEffectiveMediaRoots`, `getEffectiveMediaRootsWithRowRoot`, and `browseFilesystemDir`.
   - Canonicalize both target paths and denylisted entries (including resolved `config.configDir`) to defeat symlink aliases such as `/etc -> /private/etc` or `/bin -> /usr/bin`.
   - Allow injectable `denylistedSystemRoots` in helper functions and `CreateAppOptions` so tests running inside OS temp directories (`/var/folders`, `/tmp`) can exercise dynamic mode without weakening production defaults.
   - In `browseFilesystemDir`, default to `/`, return directories only (`files: []`), and hide or reject (`403`) denylisted system directories, `config.configDir`, `.incomplete`, dangling symlinks, and any symlink resolving to `/` or a denylisted path.
   - In `getEffectiveMediaRoots(db, config)`:
     - When `config.mediaRootsExplicit` is `true`, return canonical `config.mediaRoots`.
     - When `config.mediaRootsExplicit` is `false`, return validated canonical `settings.libraryRoots[].containerPath` entries from SQLite, falling back to `config.mediaDir` only when no Library Roots exist yet and `config.mediaDir` is an existing, writable, non-denylisted directory.
   - Query `settings` directly from SQLite inside `services/filesystem.ts` so `routes/settings.ts` depends on `services/filesystem.ts` in one direction with no circular import.

3. **Files, Settings, and readiness integration (`server/src/routes/files.ts`, `server/src/routes/settings.ts`, `server/src/index.ts`):**
   - Extend `GET /api/files/roots` with additive fields `mode: "dynamic" | "explicit"` and `browseFilesystemAllowed: boolean`.
   - Extend `GET /api/files/browse` with optional `scope=roots|filesystem` (default `"roots"`, `400 INVALID_SCOPE` on other values). Return `403 FILESYSTEM_BROWSE_DISABLED` on `scope=filesystem` when `config.mediaRootsExplicit` is `true`.
   - Keep `POST /api/files/mkdir` strictly confined to `getEffectiveMediaRoots(db, config)` in both modes so folders are never created inside container root overlay storage.
   - Add `config?: AppConfig` and `denylistedSystemRoots?: readonly string[]` to `SettingsRouterDeps` (wired in `createAppRuntime`). Validate `PUT /api/settings` `libraryRoots[].containerPath` via `canonicalizePathPreservingMissingSuffix`, rejecting relative paths, `..`, `\0`, `\\`, `.incomplete`, `/`, dangling symlinks, `config.configDir`, denylisted system paths (in dynamic mode), and paths outside explicit `MEDIA_ROOTS` (in explicit mode) with `400`.
   - Reject `PUT /api/settings` with `409 LIBRARY_ROOT_IN_USE` inside `withImmediateTx` if removing or replacing a Library Root referenced by active downloads (`status IN ('queued', 'downloading', 'paused', 'validating', 'moving')`).
   - Update `checkStorageReadiness(config, db?, denylistedSystemRoots?)` to check `config.configDir` plus active effective roots (passing on first run when no Library Roots exist yet, and never calling `accessSync('/', W_OK)`), wired inside `createAppRuntime` via `enableStorageReadinessCheck` for the production entrypoint.

4. **Dynamic roots in downloader, subtitles, requests, and Jellyfin listener (`server/src/services/downloader.ts`, `server/src/services/subtitles/service.ts`, `server/src/services/requests.ts`, `server/src/listeners/jellyfin.ts`):**
   - Replace static `this.config.mediaRoots` reads with `getEffectiveMediaRoots(db, config)` so newly saved Library Roots take effect immediately without restarting and downloads plus download-attached subtitles stage in `<chosenLibraryRoot>/.incomplete/<id>/`.
   - Include validated `row.destination_root` via `getEffectiveMediaRootsWithRowRoot` during finalization, startup reconciliation, staged subtitle attachment, and staged subtitle cleanup so in-flight transfers remain resilient if settings change out-of-band.
   - Replace the `'/'` fallback in `requests.ts` and `listeners/jellyfin.ts` with `getEffectiveMediaRoots`.

5. **Container packaging and documentation (`docker-entrypoint.sh`, `scripts/container-smoke.sh`, `unraid/my-bro-watch.xml`, `docker-compose.yml`, `INSTALL.md`):**
   - Log dynamic mode and skip media-root warnings in `docker-entrypoint.sh` when `MEDIA_ROOTS` is unset while preserving `/config` checks and explicit `MEDIA_ROOTS` validation.
   - Add a dynamic-mode scenario (`MEDIA_ROOTS=""`, `PUID=99`, `PGID=100`) to `scripts/container-smoke.sh`.
   - Mark `MEDIA_ROOTS` optional (`Required="false"`, `Display="advanced"`, `Default=""`) in `unraid/my-bro-watch.xml` and update `docker-compose.yml` and `INSTALL.md`.

## Why

- Maintaining a comma-separated `MEDIA_ROOTS` variable in Unraid or Docker Compose adds friction every time an admin mounts a new library share or FUSE/rclone path.
- Staging `.incomplete/<id>/` inside a generic `/media` fallback writes temporary files into Docker's overlay filesystem (`docker.img`) whenever actual shares are mounted under subdirectories such as `/media/rclone/gdrive/tv`. Resolving `mountRoot` from each chosen Library Root keeps staging on the target mount for same-filesystem atomic renames.
- Keeping explicit `MEDIA_ROOTS` as an optional lock-down preserves existing deployments and tests without breaking changes.

## Alternatives considered

- **Allowing `browseMediaDir` to mount `/` as a media root:** Rejected because `/` fails `accessSync('/', W_OK)` under non-root `PUID=99`, allows `POST /api/files/mkdir` and `.incomplete` staging inside `docker.img`, and exposes container OS files.
- **Requiring `realpathSync` existence checks on `PUT /api/settings`:** Rejected because admins and unit tests may configure Library Root paths before a mount is present; `canonicalizePathPreservingMissingSuffix` validates symlink safety while allowing non-existent paths.

## Consequences

- No SQLite schema migration is required (schema remains at `v8`).
- All API response additions (`mode` and `browseFilesystemAllowed` on `GET /api/files/roots`) are backwards compatible with existing Web UI and iOS `0.2.0` clients.
- Explicit `MEDIA_ROOTS` behavior remains unchanged, with `scope=filesystem` disabled (`403 FILESYSTEM_BROWSE_DISABLED`).

## References

- Issue: https://github.com/LTY526/bro-watch/issues/57
- Spec: `docs/specs/t20-dynamic-library-roots-and-safe-browse.md`
- Prior ADRs: `docs/decisions/0004-filesystem-downloader-jellyfin.md`, `docs/decisions/0008-docker-unraid-packaging.md`, `docs/decisions/0017-opensubtitles-and-subtitle-pipeline.md`
