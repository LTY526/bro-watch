# 0004: Confined Multi-Mount Filesystem, Download Engine, Atomic Mover, Hardened SSE, and Jellyfin Integration

## Decision

Implement the media storage, download orchestration, live event streaming, and Jellyfin integration layer in `server/src/` across five cohesive subsystems:

1. **Confined Multi-Mount Filesystem and Deterministic Shared Sanitizer (`server/src/services/filesystem.ts`, `server/src/routes/files.ts`):**
   - Support multiple independent mounted media roots (`config.mediaRoots` / `MEDIA_ROOTS`, per `D05`).
   - Enforce canonical path and symlink confinement across every browse, directory creation, path preview, enqueue, and final move operation: reject NUL bytes, backslashes, `..` traversal segments, symlink escapes (including dangling symlinks and symlink swaps between preview and move), and any user-facing access to `.incomplete`.
   - Select the most specific matching mount root for every path and stage active downloads inside `<destinationMountRoot>/.incomplete/<downloadId>/` so completed moves stay on the same filesystem mount for atomic moves, with an `EXDEV` fallback (copy to temporary file in destination directory -> atomic no-clobber link/rename -> unlink source).
   - Provide a single deterministic `sanitizeFilename()` + `buildDestinationPath()` pipeline shared identically by `POST /api/files/preview-path` and final move:
     - Movie naming: `Title (Year)/Title (Year).ext` (omitting `()` when year is absent).
     - Series naming: `Show (Year)/Season XX/Show - SXXEXX.ext` (formatting specials as `Season 00`).
     - Handles SMB-illegal characters (`<>:"/\|?*`), control characters, trailing dots and spaces, Windows/SMB reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`), Unicode NFC normalization, and UTF-8 255-byte component boundary truncation preserving file extensions.
   - Enforce a default no-clobber policy (`409` with `code: "DESTINATION_EXISTS"`) unless `collisionPolicy` is explicitly set to `"suffix"` (deterministic ` (1)`, ` (2)`, …) or `"overwrite"`.
   - Expose admin-only endpoints at `GET /api/files/roots`, `GET /api/files/browse`, `POST /api/files/mkdir`, and `POST /api/files/preview-path`.

2. **Pre-Move Media Completion Validator (`server/src/services/media-validator.ts`):**
   - Validate staged files inside `.incomplete/<downloadId>/` before any move into a media library root:
     - Reject directories containing remaining `.aria2` control files or symlinks.
     - Reject disallowed extensions outside the configured video media allowlist (`.mkv`, `.mp4`, `.m4v`, `.avi`, `.mov`, `.webm`, `.ts`, `.m2ts`, `.mpg`, `.mpeg`).
     - Inspect leading bytes to reject HTML error pages (`<!doctype`, `<html`, `<head`, `<body`), XML payloads (`<?xml`), JSON payloads (`{`, `[`), and plain-text error bodies, and verify container signatures (EBML for MKV/WebM, ISO BMFF `ftyp` for MP4/M4V/MOV, `RIFF`/`AVI ` for AVI, MPEG-TS sync `0x47`, MPEG pack/start codes).
     - Reject undersized or truncated files via configurable minimum size threshold (default 1 MiB) and ratio validation against `expectedBytes` when known.
   - On rejection, remove the staging directory, persist a redacted failure reason, mark the download `failed`, and never emit `download.completed`.

3. **`DownloaderAdapter`, `Aria2Adapter`, and DB-Authoritative `DownloadManager` (`server/src/services/aria2.ts`, `server/src/services/downloader.ts`, `server/src/routes/downloads.ts`):**
   - Isolate the download backend behind `DownloaderAdapter` (`addUri`, `tellStatus`, `pause`, `unpause`, `forceRemove`, `ping`, `changeGlobalOption`) with `Aria2Adapter` speaking JSON-RPC 2.0 to local `aria2c` (`127.0.0.1:6800/jsonrpc`) using `token:<secret>` when configured, forwarding validated request headers (rejecting CRLF injection and hop-by-hop headers), split, concurrency, and speed limits without relying on `aria2.session` restore (`D02`).
   - Wire an `aria2` readiness check into `GET /api/ready` when `aria2c` integration is configured, returning `503` when unreachable.
   - Manage download lifecycle in `DownloadManager` with SQLite as single source of truth:
     - Polls active tasks (~1s throttled in-memory SSE progress broadcast; DB progress checkpoints on state changes and ~10s intervals).
     - Performs DB-authoritative `reconcileOnStartup()` across `queued`, `downloading`, `paused`, `validating`, and `moving` rows without trusting volatile RPC session files.
     - Supports fresh-URL retry (either caller-provided fresh URL/headers or a registered resolver callback using stored `source_fingerprint_json`) with a clean restart rather than blind continuation across changed URLs.
     - Keeps `DELETE /api/downloads/:id` strictly history-only for terminal rows (never deleting files in media roots), while cancelling active downloads stops `aria2c`, deletes `.incomplete/<id>`, updates linked request items back to `pending`, and emits `download.cancelled`.
     - Updates download status, linked request items/parent rollup, and `jellyfin.refresh` outbox job atomically inside a single `withImmediateTx` transaction, emitting `download.completed` strictly post-commit (`C07`, `D03`).
   - Expose admin-only routes at `/api/downloads` (list, single/batch enqueue, pause, resume, cancel, retry, history delete, and SSE stream) plus programmatic `enqueueDownload()` and `cancelDownload()` methods for downstream request workflows (`T05`).

4. **Hardened `SseBroker` (`server/src/listeners/sse.ts`):**
   - Subscribe to `DomainEventBus` and serve authenticated Server-Sent Events at `GET /api/downloads/events` (admin-only) and `GET /api/requests/events` (authenticated user or admin).
   - Strictly isolate normal users to their own `request.*` events with zero filesystem paths, upstream URLs, or admin/download payloads.
   - Emit `Cache-Control: no-cache, no-transform`, `Connection: keep-alive`, and `X-Accel-Buffering: no`, send `: ping\n\n` heartbeats every 25s, revalidate session and role every 60s (configurable), and immediately disconnect streams on `user.sessions_revoked` (logout, password change, role change, or user deletion).

5. **Jellyfin Service, Coalesced Outbox Listener, and Library Availability Check (`server/src/services/jellyfin.ts`, `server/src/listeners/jellyfin.ts`, `server/src/routes/jellyfin.ts`):**
   - Map `containerPath` to `jellyfinPath` strictly on path-segment boundaries so sibling prefixes (such as `/media/tv` vs `/media/tv2`) never cross-match.
   - Coalesce `jellyfin.refresh` outbox jobs per library root over a configurable debounce window (default 5s) computing the narrowest shared folder ancestor inside the root, calling `POST /Library/Media/Updated` with automatic fallback to `POST /Library/Refresh` on HTTP or transport failure (`C06`, `D03`).
   - Provide `checkJellyfinAvailability(db, imdbId)` (`D08`) querying Jellyfin by IMDb provider ID (including child episode enumeration for series) with a bounded 60s TTL cache, merging with local `available` request items, and failing open cleanly to local history when Jellyfin is disabled or unreachable.
   - Mount `POST /api/settings/test-jellyfin` (admin-only, testing saved or unsaved candidate credentials without persisting) and `GET /api/library/availability/:imdbId` (any authenticated user) in dedicated `routes/jellyfin.ts` without modifying `routes/settings.ts`.

## Why

- **Filesystem integrity and Unraid multi-share compatibility (`R08`, `D05`):** Staging inside `<destinationMountRoot>/.incomplete/<downloadId>/` keeps completed moves atomic per share while canonical realpath confinement and pre-move symlink re-checks eliminate traversal and TOCTOU symlink-swap vulnerabilities.
- **Protection against upstream error payloads (`R10`, `D06`):** Upstream HTTP media endpoints can return HTTP 200 HTML/JSON error pages or truncated placeholders. Mandatory pre-move signature and size checks stop invalid files from polluting Jellyfin libraries.
- **Crash resilience without session drift (`R09`, `R13`, `D02`, `D03`):** Treating SQLite as the single source of truth eliminates `aria2.session` GID drift and plaintext URL persistence on disk, while isolating Jellyfin refreshes through the durable `event_jobs` outbox ensures external outages never fail completed downloads.
- **Least-privilege live updates (`R04`, `R09`, `R11`):** Channel-isolated SSE with periodic session/role revalidation and immediate revocation disconnects prevents data leakage and stale sessions across reverse proxies.

## Alternatives considered

- **Single global `/media/.incomplete` staging directory** — Rejected per `D05`: when multiple Unraid shares are mounted independently, moving from a single staging mount forces cross-device copies on every download instead of atomic same-mount renames.
- **Relying on `aria2.session` restore across restarts** — Rejected: persists sensitive signed upstream URLs in plaintext on disk and causes GID mismatches with SQLite state.
- **Calling Jellyfin synchronously during download completion** — Rejected per `C07`/`D03`: couples download completion reliability to external Jellyfin availability and floods Jellyfin with redundant scans during multi-episode batches.

## Consequences

- `server/src/index.ts` composes `DownloadManager`, `SseBroker`, `registerJellyfinListener`, `routes/files.ts`, `routes/downloads.ts`, `routes/jellyfin.ts`, and conditional `aria2` readiness checks inside `createAppRuntime()`, cleanly exposing `downloadManager` and `sseBroker` on `AppRuntimeContext` for `T05`.
- `routes/auth.ts` optionally accepts `eventBus` so `POST /api/auth/logout` emits `user.sessions_revoked` with `sessionId` for immediate SSE termination while remaining fully backwards-compatible.
- Downstream tasks (`T05`, `T06`, `T07`) consume `DownloadManager.enqueueDownload()`, `DownloadManager.cancelDownload()`, `checkJellyfinAvailability()`, `enqueueJellyfinRefresh()`, and the SSE endpoints directly.

## References

- Source task: `/Users/user/Documents/bro-watch-plan/tasks/T04-filesystem-downloader-jellyfin.md`
- Architecture & decisions: `/Users/user/Documents/bro-watch-plan/implementation-guide.md`, `/Users/user/Documents/bro-watch-plan/decisions.md` (`C06`, `C07`, `D02`, `D03`, `D05`, `D06`, `D08`)
- Requirements: `R04`, `R08`, `R09`, `R10`, `R11`, `R13`, `R15`
