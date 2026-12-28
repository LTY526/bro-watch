# t24-backend-openlist-direct-urls-and-episode-mapper

- **ADR:** `docs/decisions/0022-multi-source-fulfillment-openlist-and-direct-urls.md`
- **Issue:** https://github.com/LTY526/bro-watch/issues/65
- **Depends on:** `t21-requests-sorting-bulk-hide-and-direct-downloads` (zero SQLite migrations; schema remains at `v9`)
- **Consumed by:** Web UI OpenList Settings (`T02`), Web UI multi-source fulfillment (`T03`), iOS OpenList Settings & models (`T04`), iOS multi-source fulfillment (`T05`)

## Goal

Add backend OpenList integration, canonical CJK/anime/J-drama Episode Mapper (`video`, `subtitle`, `uncategorized`), explicit Direct URL metadata probing, paired and standalone external subtitle installation, unrestricted uncategorized raw-file downloads isolated from requests and subtitle targets, lazy dispatch-time OpenList URL resolution, provider-aware retries, and expanded secret redaction while keeping `GET /api/info` `apiVersion: 1` and all existing AIOStreams callers strictly backward compatible.

## API contracts (`apiVersion: 1`, strictly additive)

### 1. Settings & OpenList Connection Test

- **`GET /api/settings` (`PublicSettings` additive keys):**
  - `openlistEnabled: boolean` (default `false`)
  - `openlistUrl: string | null` (normalized HTTP(S) base URL without trailing slash)
  - `hasOpenlistToken: boolean` (write-only flag; raw token never returned)
  - `openlistDownloadMode: 'proxy' | 'direct'` (default `'proxy'`)
- **`PUT /api/settings` (`putSettingsSchema`, `.strict()`):**
  - Optional `openlistEnabled`, `openlistUrl` (`'' | string | null`), `openlistToken` (max 512 chars), `clearOpenlistToken`, `openlistDownloadMode`.
  - Rejects simultaneous non-empty `openlistToken` and `clearOpenlistToken` with `400`.
  - Includes `openlistToken` in `getKnownSecrets()`.
- **`POST /api/settings/test-openlist` (Admin):**
  - Optional draft overrides `{ openlistUrl?, openlistToken?, clearOpenlistToken? }`.
  - Calls `<openlistUrl>/api/fs/list` at `/` with `Authorization: <token>` and returns `200 { ok: true, drives: Array<{ name, path }> }` or `200 { ok: false, error }` with secrets redacted.

### 2. OpenList Directory Browse

- **`POST /api/openlist/list` (Admin):**
  - Body: `{ path: string, refresh?: boolean, page?: number, perPage?: number }`.
  - Requires `openlistEnabled && openlistUrl` (`400 OPENLIST_NOT_CONFIGURED`).
  - Validates canonical path (leading `/`, no `..`, `.`, `\`, or control chars; `400 INVALID_OPENLIST_PATH`).
  - Returns `200 { path, parentPath, total, entries: Array<{ name, path, isDir, sizeBytes, modifiedAt, extension, detectedRole }> }`.
  - Never returns `raw_url` or `sign` fields to clients.

### 3. External Sources Endpoints (`/api/external/*`, Admin)

- **`POST /api/external/map-episodes`:**
  - Body: `{ mediaType, imdbId, seasonHint?, episodeOffset?, files: Array<{ id, filename, sizeBytes?, extension? }>, targetEpisodes?: Array<{ season, episode, title?, requestItemId?, inLibrary? }> }`.
  - Classifies each file (`video`, `subtitle`, `uncategorized`), parses Western/CJK/anime/specials episodes (immune to `1920x1080`, `Special` title words, and `[2025]`/`[1080]`/`[264]` brackets), applies `episodeOffset`, infers subtitle languages, queries `JellyfinAvailabilityCache` on the server via `checkJellyfinAvailability`, and checks active/completed video-only DB rows (`fileRole !== 'uncategorized'`).
  - Video rows in library or already downloaded default to `action: 'remove'`; subtitle rows on in-library episodes remain `action: 'download'`.
- **`POST /api/external/probe-urls`:**
  - Body: `{ items: Array<{ id, url, headers? }> }` (1..50 items).
  - Runs explicit `HEAD` with `GET` `Range: bytes=0-0` fallback on `405`/`501`, max 5 redirects with cross-origin auth header stripping, immediate body cancellation, and redacted error messages.
- **`POST /api/external/subtitles`:**
  - Body: `{ mediaType, imdbId, title, year?, destinationBaseDir, useJellyfinNaming?, smartNaming?, items: Array<{ season?, episode?, episodeTitle?, language, extension?, originalFilename?, sourceRef?, sourceUrl?, sourceHeaders? }> }`.
  - Fetches each subtitle (max 25 MiB, 20s timeout, rejects HTML error pages and disallowed extensions), installs next to an existing matching episode video (`writeSubtitleNextToVideoSync`) or atomically into the computed episode directory without clobbering, and enqueues a debounced Jellyfin refresh.

### 4. Downloads, Requests Fulfillment, Path Preview, and Retry

- **`POST /api/files/preview-path`:** accepts optional `fileRole?: 'video' | 'uncategorized'`. When `'uncategorized'`, resolves path via `buildUncategorizedDestinationPath` (consulting `detectSeriesNamingInDirectory()` when `smartNaming: true` and preserving extensionless sanitized names).
- **`POST /api/downloads` (single and batch):**
  - `sourceUrl` optional when `sourceRef: { kind: 'openlist', path }` is provided.
  - Additive fields: `sourceRef`, `sourceProvider`, `fileRole` (`'video' | 'uncategorized'`), `skipRedirectResolve`, `splitOverride` (`1..16`), and `externalSubtitles` (max 20, rejected when `fileRole === 'uncategorized'`).
- **`POST /api/requests/:id/fulfill`:**
  - `streamInputSchema` (`.strict()`): optional `url` when `sourceRef` is provided; additive `sourceRef`, `sourceProvider`, `skipRedirectResolve`, `splitOverride`. Rejects `fileRole` and `externalSubtitles` on `stream`.
  - `dispositionSchema` (`.strict()`): additive `externalSubtitles` (max 20, valid only when `action === 'download'`).
- **`DownloadDTO` additive fields:** `sourceProvider: 'aiostreams' | 'openlist' | 'direct_url'` and `fileRole: 'video' | 'uncategorized'`, derived from `source_fingerprint_json`.
- **`POST /api/downloads/:id/retry`:**
  - Additive `skipRedirectResolve`, `splitOverride`.
  - Preserves server-owned provenance keys (`provider`, `fileRole`, `validationMode`, `openlistPath`, `skipRedirectResolve`, `splitOverride`) across retries.
  - Empty-body retry on `'openlist'` re-enqueues `{ sourceRef }` lazily preserving `openlist:<path>` in `source_url_redacted`.
  - Empty-body retry on `'direct_url'` returns `400 FRESH_URL_REQUIRED` without calling AIOStreams.
  - Skips request auto-linking when `fileRole === 'uncategorized'`.

## Reliability and Safety Invariants

1. **Secret redaction:** `redactSecrets()` scrubs `sign`, `auth_key`, `x-oss-signature`, `x-oss-security-token`, and `x-oss-credential`; OpenList rows store `openlist:<path>` in `source_url_redacted`.
2. **Batch dispatch error isolation:** `DownloadManager.dispatchPreparedBatch()` registers all batch items into `pendingDispatch` up front and dispatches with per-item error isolation so one resolution or engine failure never strands later items.
3. **Unified staged validation:** All 4 validation sites in `DownloadManager` (`finalizeDownload`, `pollOnce` lost-GID, and both `reconcileOnStartup` paths) route through `validateStagedForRow(row)` (`validateStagedRawFile` for uncategorized raw downloads, `validateStagedMedia` for video downloads).
4. **Startup recovery:** `reconcileOnStartup()` re-registers durable `openlist` rows with `aria2_gid = NULL` in both `'queued'` and `'paused'` states into `pendingDispatch` without failing pre-dispatch paused rows.
5. **Subtitle staging collision safety:** Paired external subtitles derive 64-char SHA-256 hex `providerFileId` hashes so CJK filenames never overwrite each other in staging and raw URLs never appear in `StagedSubtitleDTO`.
6. **Uncategorized isolation:** `fileRole === 'uncategorized'` sets `season_key = -1, episode_key = -1` and never touches `requests`, `request_items`, `title_download_preferences`, `getSubtitleTargets()`, or `EpisodeMapper` video duplicate checks.

## Verification

- `cd server && bun test` passes across all existing and new tests (`openlist`, `episode-mapper`, `url-probe`, `external-subtitles`, `external-fulfillment`).
- `cd server && bun run typecheck` exits `0`.
- Live Unraid OpenList `/p/<encodedPath>?sign=<sign>` streaming on Baidu and QuarkTV is recorded as `unproven` locally until verified against the live Unraid container.
