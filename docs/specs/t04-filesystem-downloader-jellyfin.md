# t04-filesystem-downloader-jellyfin

- **Source task:** `/Users/user/Documents/bro-watch-plan/tasks/T04-filesystem-downloader-jellyfin.md`
- **ADR:** `docs/decisions/0004-filesystem-downloader-jellyfin.md`
- **Requirements:** `R04`, `R08`, `R09`, `R10`, `R11`, `R13`, `R15`
- **Depends on:** `T02` (`docs/specs/t02-database-auth-settings-events.md`)

## Goal

Deliver the confined multi-mount media filesystem service and shared deterministic sanitizer, pre-move media completion validator, `DownloaderAdapter` + `Aria2Adapter`, DB-authoritative `DownloadManager` with atomic mover and `EXDEV` fallback, hardened `SseBroker`, and Jellyfin connection testing, coalesced outbox refresh, and cached library availability checks.

## Acceptance criteria

- [ ] `server/src/services/filesystem.ts` and `server/src/routes/files.ts` support multiple independent media mount roots (`config.mediaRoots` / `MEDIA_ROOTS`, `D05`), enforce canonical path and realpath symlink confinement, reject path traversal, symlink swaps between preview and move, and `.incomplete` access (`400`/`403`) across browse, mkdir, preview, enqueue, and move (`R08`).
- [ ] `sanitizeFilename()` and `buildDestinationPath()` are shared identically between `POST /api/files/preview-path` and final move, implementing toggleable Jellyfin movie (`Title (Year)/Title (Year).ext`, omitting `()` when year is missing) and series (`Show (Year)/Season XX/Show - SXXEXX.ext`, supporting `Season 00` specials) naming, SMB-illegal character stripping, trailing dot/space trimming, Windows reserved device name guarding, Unicode NFC normalization, and 255-byte UTF-8 boundary truncation preserving extensions (`R08`, `R10`).
- [ ] Default no-clobber collision checks return `409` (`code: "DESTINATION_EXISTS"`) when the destination exists; `collisionPolicy: "suffix"` deterministically appends ` (1)`, ` (2)`, etc., and `collisionPolicy: "overwrite"` permits explicit replacement (`R08`, `R10`).
- [ ] `server/src/services/media-validator.ts` validates staged files before moving into media roots: rejects `.aria2` control files, symlinks, disallowed extensions, HTML/JSON/XML/plain-text error payloads, invalid media container signatures, and tiny/truncated files (minimum size threshold + `expectedBytes` ratio check). On rejection, staging is cleaned, the download is marked `failed` with a redacted error, and `download.completed` is never emitted (`R10`).
- [ ] `server/src/services/aria2.ts` defines `DownloaderAdapter` and `Aria2Adapter` speaking JSON-RPC 2.0 to local `aria2c` (`token:<secret>`, validated headers, split/concurrency/speed options, no `aria2.session` restore) and integrates an `aria2` readiness check into `GET /api/ready` returning `503` when enabled and unreachable (`R09`).
- [ ] `server/src/services/downloader.ts` and `server/src/routes/downloads.ts` implement per-mount staging (`<mountRoot>/.incomplete/<id>/`), atomic no-clobber moves with verified `EXDEV` copy-to-tmp + rename + unlink fallback, DB-authoritative `reconcileOnStartup()` covering all crash states (`queued`, `downloading`, `paused`, `validating`, `moving`), fresh-URL retry without blind continuation across changed URLs, history-only `DELETE /api/downloads/:id` (never deleting files in media roots), active cancel with staging cleanup and linked request reversion, programmatic `enqueueDownload()`/`cancelDownload()` exports, and same-transaction DB + outbox commits with post-commit domain events (`R09`, `R10`, `R13`).
- [ ] `server/src/listeners/sse.ts` implements `SseBroker` for `GET /api/downloads/events` (admin-only) and `GET /api/requests/events` (authenticated user/admin) with `text/event-stream`, `Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no`, 25s `: ping\n\n` heartbeats, periodic 60s session/role revalidation, immediate disconnect on `user.sessions_revoked`, and strict channel isolation so normal users only receive their own request updates with zero paths, URLs, or admin data (`R04`, `R09`).
- [ ] `server/src/services/jellyfin.ts`, `server/src/listeners/jellyfin.ts`, and `server/src/routes/jellyfin.ts` implement `POST /api/settings/test-jellyfin` (admin-only, saved or unsaved candidate without persistence, redacted errors), `GET /api/library/availability/:imdbId` (any authenticated user) backed by cached `checkJellyfinAvailability(db, imdbId)` (failing open cleanly to local `available` items when disabled/unreachable), path-segment-only `mapContainerToJellyfinPath()`, and coalesced outbox `jellyfin.refresh` jobs calling `/Library/Media/Updated` with fallback to `/Library/Refresh` (`R11`, `R13`).
- [ ] Non-admin callers receive `403` on `/api/files/*`, `/api/downloads/*`, and `/api/settings/test-jellyfin` (`R04`).
- [ ] All unit/integration tests (`filesystem`, `media-validator`, `jellyfin`, `downloader`, `sse`) and a live local `aria2c` smoke test pass; `cd server && bun test` and `cd server && bun run typecheck` exit `0` (`R15`).

## Scope-out

- Catalog search and upstream stream addon parsing/matching (`T03`).
- End-user request creation, deduplication, and atomic fulfillment command routes (`T05`).
- Angular frontend views (`T06`, `T07`).
- Container image packaging and Unraid template (`T08`).
