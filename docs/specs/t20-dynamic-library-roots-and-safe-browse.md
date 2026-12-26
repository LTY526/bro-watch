# t20-dynamic-library-roots-and-safe-browse

- **ADR:** `docs/decisions/0020-dynamic-library-roots-and-safe-browse.md`
- **Issue:** https://github.com/LTY526/bro-watch/issues/57
- **Depends on:** none (schema remains at `v8`)
- **Consumed by:** Web UI Settings folder picker (`T03`) and `bro-watch-ios` Settings folder picker (`T05`)

## Goal

Make `MEDIA_ROOTS` optional so administrators can browse mounted container directories from `/` (excluding OS/container internals and `CONFIG_DIR`) inside Settings, save Library Roots that take effect immediately without restarting, and stage downloads plus download-attached subtitles inside `<chosenLibraryRoot>/.incomplete/<id>/`, while keeping explicit `MEDIA_ROOTS` working as an optional lock-down.

## API contracts

All endpoints below require an authenticated admin session (`401` unauthenticated, `403` non-admin).

### 1. `GET /api/files/roots`

Response (`200`):

```json
{
  "roots": [
    { "path": "/media/rclone/gdrive/plex/tv", "exists": true, "writable": true }
  ],
  "mode": "dynamic",
  "browseFilesystemAllowed": true
}
```

- `mode`: `"dynamic"` when `MEDIA_ROOTS` is unset or blank; `"explicit"` when `MEDIA_ROOTS` is explicitly configured.
- `browseFilesystemAllowed`: `true` in `"dynamic"` mode; `false` in `"explicit"` mode.
- `roots`: canonical effective roots (`settings.libraryRoots` in dynamic mode, falling back to `MEDIA_DIR` only if no Library Roots exist yet and `MEDIA_DIR` exists and is writable; explicit `MEDIA_ROOTS` in explicit mode).

### 2. `GET /api/files/browse?path=<absPath>&scope=roots|filesystem`

- `scope` defaults to `"roots"`. Any value other than `"roots"` or `"filesystem"` returns `400` (`INVALID_SCOPE`).
- `scope=roots`: browses inside `getEffectiveMediaRoots(db, config)`.
- `scope=filesystem`:
  - Returns `403` (`FILESYSTEM_BROWSE_DISABLED`) when `MEDIA_ROOTS` is explicitly set.
  - When `MEDIA_ROOTS` is unset: defaults `path` to `"/"`, returns `{ path, mountRoot: "/", parentPath, directories, files: [] }`, sorted alphabetically by directory name.
  - Hides and rejects (`403 SYSTEM_PATH_FORBIDDEN`) denylisted system directories (`/app`, `/bin`, `/boot`, `/dev`, `/etc`, `/lib`, `/lib32`, `/lib64`, `/libx32`, `/proc`, `/root`, `/run`, `/sbin`, `/sys`, `/tmp`, `/usr`, `/var`), resolved `config.configDir`, and symlinks resolving to `/` or any denylisted path.
  - Hides and rejects `.incomplete` (`403 INCOMPLETE_DIR_FORBIDDEN`), dangling symlinks (`403 SYMLINK_ESCAPE`), and `..` traversal (`403 PATH_TRAVERSAL`).

### 3. `POST /api/files/mkdir`

- Strictly confined to `getEffectiveMediaRoots(db, config)` in both dynamic and explicit modes. Never creates folders outside configured Library Roots or explicit `MEDIA_ROOTS`.

### 4. `PUT /api/settings` (`libraryRoots`)

- Validates each `libraryRoots[].containerPath` via `canonicalizePathPreservingMissingSuffix`:
  - Rejects relative paths, `..`, `\0`, `\\`, `.incomplete`, `/`, dangling symlinks, `config.configDir`, symlinks resolving to `/` or denylisted paths, denylisted system directories (dynamic mode), and paths outside explicit `MEDIA_ROOTS` (explicit mode) with `400`.
  - Allows non-existent paths whose existing ancestors are valid and non-denylisted.
- Active-download removal guard:
  - Inside `withImmediateTx`, rejects removing or replacing a Library Root referenced by any active download (`status IN ('queued', 'downloading', 'paused', 'validating', 'moving')`) with `409` (`LIBRARY_ROOT_IN_USE`).
- Newly saved Library Roots take effect immediately across `/api/files/*`, downloads, subtitles, naming detection, Jellyfin path resolution, and `/api/ready` without restarting the container.

### 5. `GET /api/ready` (`checkStorageReadiness(config, db?)`)

- Verifies `config.configDir` plus active effective media roots (`config.mediaRoots` in explicit mode; `getEffectiveMediaRoots(db, config)` in dynamic mode).
- Passes on first run in dynamic mode when `config.configDir` is writable and no Library Roots are configured yet.
- Never calls `accessSync('/', W_OK)`.

## Staging and in-flight resilience

- Downloads and download-attached subtitles resolve `mountRoot` via `findMostSpecificRoot(destPath, effectiveRoots)` and stage under `<chosenLibraryRoot>/.incomplete/<downloadId>/` and `<chosenLibraryRoot>/.incomplete/subtitles/<downloadId>/`.
- Finalization (`finalizeDownload`, `completeAlreadyMovedRow`), startup reconciliation (`reconcileOnStartup`), staged subtitle attachment, and staged subtitle cleanup include validated `row.destination_root` alongside current effective roots so in-flight transfers complete and clean up safely if settings change out-of-band.

## Acceptance criteria

- [x] When `MEDIA_ROOTS` is unset, `GET /api/files/roots` returns `mode: "dynamic"` and `browseFilesystemAllowed: true`; when explicitly set, it returns `mode: "explicit"` and `browseFilesystemAllowed: false`.
- [x] `GET /api/files/browse?scope=filesystem` (admin only) browses from `/` when `MEDIA_ROOTS` is unset, hides and returns `403 SYSTEM_PATH_FORBIDDEN` for denylisted system directories (`/lib32`, `/libx32`, etc.), `config.configDir`, `.incomplete`, and symlinks resolving to `/` or denylisted paths.
- [x] When `MEDIA_ROOTS` is explicitly set, `GET /api/files/browse?scope=filesystem` returns `403 FILESYSTEM_BROWSE_DISABLED`, and `POST /api/files/mkdir` remains confined to effective media roots in both modes.
- [x] `PUT /api/settings` validates `libraryRoots[].containerPath` via `canonicalizePathPreservingMissingSuffix`, rejects invalid/denylisted/escaping/outside-explicit paths with `400`, rejects removing a root referenced by active downloads with `409`, and newly saved Library Roots take effect immediately without restarting.
- [x] Downloads and download-attached subtitles stage in `<chosenLibraryRoot>/.incomplete/<id>/`, and in-flight finalization, startup reconciliation, and subtitle cleanup retain validated `row.destination_root` access.
- [x] `GET /api/ready` (`checkStorageReadiness(config, db?)`) checks `config.configDir` plus active effective roots, passes on first run when no Library Roots are configured yet, and never runs `accessSync('/', W_OK)`.
- [x] `docker-entrypoint.sh` starts cleanly when `MEDIA_ROOTS` is unset, `scripts/container-smoke.sh` covers a dynamic-mode (`MEDIA_ROOTS=""`, `PUID=99`) container boot, `unraid/my-bro-watch.xml` marks `MEDIA_ROOTS` optional (`Required="false"`, `Display="advanced"`, default `""`), and existing explicit-`MEDIA_ROOTS` tests continue passing.

## Scope-out

- Web UI folder picker and Downloader styling changes (`T03`).
- iOS Settings folder picker and Downloader styling changes (`T05`).
- Live Docker execution of `scripts/container-smoke.sh` on macOS without a Docker daemon (covered by `sh -n`, mocked-PATH entrypoint verification locally, and full Docker execution in CI at the end of the `bro-watch` wave).
