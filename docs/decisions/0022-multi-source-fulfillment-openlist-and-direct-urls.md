# 0022: Multi-source fulfillment via OpenList Cloud Drive, Direct URLs, and shared Episode Mapper

## Decision

Extend the `bro-watch` backend fulfillment pipeline beyond AIOStreams so admins can fulfill Cinemeta movies, series, and pending user requests from OpenList Cloud Drive (Baidu, QuarkTV, and other mounted drives) and Direct URLs Paste without breaking existing clients (`GET /api/info` remains `apiVersion: 1`, zero SQLite migrations):

1. **Write-only OpenList settings & expanded secret redaction (`server/src/security/redact.ts`, `server/src/routes/settings.ts`):**
   - Add `sign`, `auth_key`, `x-oss-signature`, `x-oss-security-token`, and `x-oss-credential` to `SENSITIVE_QUERY_PARAM_PATTERN`.
   - Persist `openlistEnabled` (`false`), `openlistUrl` (normalized without trailing slash), write-only `openlistToken` (+ `clearOpenlistToken` mutual exclusion), and `openlistDownloadMode` (`'proxy' | 'direct'`, default `'proxy'`) in the `settings` table.
   - Include `openlistToken` in `getKnownSecrets()`, expose only `hasOpenlistToken` on `PublicSettings`, and add admin-only `POST /api/settings/test-openlist` (supporting unsaved draft overrides) returning discovered top-level mount folders.

2. **Read-only OpenList directory browse & segment-wise proxy/direct URL resolution (`server/src/services/openlist.ts`, `server/src/routes/openlist.ts`):**
   - Expose admin-only `POST /api/openlist/list` enforcing canonical path validation (leading `/`, no `..`, `.`, `\`, or control characters), returning `{ path, parentPath, total, entries }` with `detectedRole` (`directory`, `video`, `subtitle`, `uncategorized`) and never exposing `raw_url` or `sign` to clients.
   - Keep OpenList strictly read-only (no `/api/fs/remove`).
   - Resolve files at dispatch time via `OpenListService.resolveDownloadTarget(path)`: `'proxy'` mode builds `<openlistUrl>/p/<segmentEncodedPath>?sign=<encodedSign>` with empty headers; `'direct'` mode uses `raw_url` and sanitized OpenList headers.

3. **Canonical server-side Episode Mapper & explicit Direct URL probe (`server/src/services/episode-mapper.ts`, `server/src/services/url-probe.ts`, `server/src/routes/external-sources.ts`):**
   - Expose admin-only `POST /api/external/map-episodes` implementing deterministic Western, CJK (`第N集`, `第N话`, `第N話`, `第N回`), anime (`EPN`, `[N]`, ` - N`, bare numeric with `episodeOffset`), and specials (`SP`, `OVA`, `OAD`, `Special N`) parsing immune to resolution pairs (`1920x1080`), title words (`Special.Ops.Lioness.E02`), and leading year/resolution/codec brackets (`[2025][Show][01]`).
   - Classify each file as `video`, `subtitle` (with CJK/standard language inference), or `uncategorized`, query `JellyfinAvailabilityCache` on the server (`checkJellyfinAvailability`), and check active/completed video-only rows in `downloads` (ignoring `fileRole === 'uncategorized'`). Keep subtitle rows enabled (`action: 'download'`) even on in-library episodes for standalone subtitle installs.
   - Expose admin-only explicit `POST /api/external/probe-urls` (up to 50 HTTP(S) URLs) running `HEAD` with `GET` `Range: bytes=0-0` fallback on `405`/`501`, immediate body cancellation, cross-origin auth header stripping, and redacted errors. Never auto-probe on paste.

4. **Paired and standalone external subtitles (`server/src/services/subtitles/external.ts`, `server/src/services/subtitles/targets.ts`):**
   - Support paired `externalSubtitles` on `POST /api/downloads` items and `POST /api/requests/:id/fulfill` dispositions (never on `streamInputSchema` or `fileRole: 'uncategorized'`), staging via `writeSubtitleToStagingSync` with collision-free 64-char SHA-256 hex `providerFileId` hashes so CJK filenames never collide and raw URLs never leak in `StagedSubtitleDTO`.
   - Expose admin-only `POST /api/external/subtitles` for standalone installs matching an existing episode video (`writeSubtitleNextToVideoSync`) or atomically writing into the computed episode directory without clobbering, followed by a debounced Jellyfin refresh.
   - Exclude `fileRole === 'uncategorized'` rows from `getSubtitleTargets()`.

5. **Unrestricted uncategorized raw-file downloads (`server/src/services/media-validator.ts`, `server/src/services/filesystem.ts`, `server/src/routes/files.ts`):**
   - Add `validateStagedRawFile` enforcing staging existence, no symlinks, no `.aria2`, and `sizeBytes > 0` without restricting file extensions or magic bytes, and route all 4 validation call sites in `DownloadManager` through a unified `validateStagedForRow(row)` helper.
   - Give explicit `input.extension` precedence in `buildDestinationPath()` and ignore non-media dot tokens (e.g. `.x264`) for video files.
   - Add `buildUncategorizedDestinationPath` consulting `detectSeriesNamingInDirectory()` when `smartNaming` is true and preserving extensionless sanitized filenames (`README`, `LICENSE`); expose `fileRole` on `POST /api/files/preview-path`.
   - Store `season_key = -1, episode_key = -1` and completely isolate uncategorized downloads from `requests`/`request_items` (on enqueue and retry), `origin = 'direct'` creation, `title_download_preferences` (on enqueue, cancel, and fallback lookup), `getSubtitleTargets()`, and Episode Mapper duplicate checks.

6. **Zero-migration provenance, lazy OpenList dispatch, and provider-aware retry (`server/src/services/download-provenance.ts`, `server/src/services/downloader.ts`, `server/src/services/requests.ts`, `server/src/index.ts`):**
   - Store server-managed provenance keys (`provider`, `fileRole`, `validationMode`, `openlistPath`, `skipRedirectResolve`, `splitOverride`) in `downloads.source_fingerprint_json` and derive additive `sourceProvider` and `fileRole` on `DownloadDTO` (defaulting legacy rows to `'aiostreams'` and `'video'`).
   - Accept optional `sourceRef: { kind: 'openlist', path }` without upfront `sourceUrl` on `POST /api/downloads` and `POST /api/requests/:id/fulfill`; resolve fresh OpenList URLs lazily inside `DownloadManager.dispatchPendingEntry()` when a slot opens, persist `openlist:<path>` in `source_url_redacted`, pre-register all batch items into `pendingDispatch` with per-item error isolation (`dispatchPreparedBatch`), and preserve `sourceRef` and `skipRedirectResolve` across HTTP 429 retries.
   - Preserve server-owned provenance keys across `retryDownload()`, re-enqueue `openlist` retries lazily via `{ sourceRef }` without clobbering `openlist:<path>`, reject empty-body `direct_url` retries with `400 FRESH_URL_REQUIRED` without calling AIOStreams, and re-register durable `queued` and `paused` OpenList rows (`aria2_gid IS NULL`) during `reconcileOnStartup()`.

## Why

- Local OpenList proxy mode (`/p/<encodedPath>?sign=<sign>`) avoids double internet bandwidth on the same server and shields `aria2c` from QuarkTV and Baidu header restrictions, while `'direct'` stays available per admin choice.
- Lazy dispatch-time URL resolution prevents queued cloud links from expiring before a concurrency slot opens and survives server restarts for both `queued` and pre-dispatch `paused` rows.
- Server-side canonical episode parsing guarantees identical matching across Angular Web UI and `bro-watch-ios`.
- Reusing `downloads.source_fingerprint_json` with provenance protection avoids SQLite schema migration churn and preserves full backward compatibility for existing `apiVersion: 1` clients.

## Alternatives considered

- **Virtual Aria2 JSON-RPC Intake / LinkSwift bridge:** Rejected because OpenList with Baidu and QuarkTV refresh tokens works directly on the server without running external browser extensions or a VM.
- **SQLite migration `010` for `source_provider` and `file_role` columns:** Rejected because `source_fingerprint_json` already persists JSON provenance per download and protecting server-owned keys on retry avoids dual-source-of-truth drift and migration complexity.
- **Automatic archive extraction (`.zip`, `.rar`, `.7z`):** Excluded to keep the pipeline deterministic and avoid zip-slip / disk-amplification hazards; admins can still download raw archives as uncategorized files.
- **Destructive OpenList deletion (`/api/fs/remove`):** Excluded so a misclick in the Episode Mapper can never erase cloud drive files.

## Consequences

- Zero SQLite schema migrations (`schema_migrations` stays at `v9`).
- `GET /api/info` stays at `apiVersion: 1`; all new DTO fields (`sourceProvider`, `fileRole`, OpenList settings flags) are strictly additive.
- Live Unraid OpenList `/p/` streaming against Baidu and QuarkTV remains to be verified in the live Unraid environment; `'direct'` mode provides an immediate fallback if needed.

## References

- Issue: https://github.com/LTY526/bro-watch/issues/65
- Spec: `docs/specs/t24-backend-openlist-direct-urls-and-episode-mapper.md`
- Prior ADRs: `docs/decisions/0004-filesystem-downloader-jellyfin.md`, `docs/decisions/0017-opensubtitles-and-subtitle-pipeline.md`, `docs/decisions/0020-dynamic-library-roots-and-safe-browse.md`, `docs/decisions/0021-requests-sorting-bulk-hide-and-direct-downloads.md`
