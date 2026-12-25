# 0017: OpenSubtitles Provider, Jellyfin Path Resolution, and Sidecar Subtitle Pipeline

## Decision

Add an admin-only subtitle discovery, search, ranking, and download pipeline to `bro-watch` backed by OpenSubtitles REST API v1, inverse Jellyfin path mapping, and sibling `.incomplete/subtitles/<downloadId>/` staging:

1. **Migration `008_download_subtitles` (`server/src/db.ts`):**
   - Add migration `8` (`008_download_subtitles`) creating `download_subtitles (id, download_id, provider, provider_file_id, language, extension, release_name, staged_path, final_path, status, error_message, created_at, updated_at)` with `FOREIGN KEY (download_id) REFERENCES downloads(id) ON DELETE CASCADE`, `CHECK (status IN ('staged', 'moved', 'failed'))`, `UNIQUE (download_id, provider, provider_file_id)`, and `idx_download_subtitles_download_id`.

2. **OpenSubtitles Settings & Connectivity Test (`server/src/routes/settings.ts`, `server/src/routes/opensubtitles-test.ts`, `server/src/security/redact.ts`, `server/src/index.ts`):**
   - Extend `RawSettings` with `opensubtitlesApiKey`, `opensubtitlesUsername`, `opensubtitlesPassword`, and `subtitlePreferredLanguages` (default `['en', 'zh-cn', 'zh-tw']`).
   - Expose write-only masked flags `hasOpensubtitlesApiKey`, `opensubtitlesUsername`, `hasOpensubtitlesPassword`, and `subtitlePreferredLanguages` in `PublicSettings`, with `clearOpensubtitlesApiKey` and `clearOpensubtitlesPassword` patch flags and mutual-exclusion validation.
   - Register `opensubtitlesApiKey` and `opensubtitlesPassword` in `getKnownSecrets()` and add `Api-Key` / `api-key` to `HEADER_LINE_PATTERN` and `JSON_HEADER_PATTERN` in `server/src/security/redact.ts`.
   - Mount `POST /api/settings/test-opensubtitles` before `/api/settings` in `server/src/index.ts`, accepting optional unsaved candidate credentials without persisting and testing either `/infos/languages` (API-key-only) or `/login` + `/infos/user` (username + password).
   - Invalidate cached OpenSubtitles JWT sessions via `onOpensubtitlesSettingsChanged` when credentials change.

3. **`SubtitleProvider` Abstraction, `OpenSubtitlesProvider`, and Release-Token Ranker (`server/src/services/subtitles/{provider,opensubtitles,ranker}.ts`):**
   - Place OpenSubtitles behind `SubtitleProvider` (`search`, `downloadFile`, `testConnection`).
   - `OpenSubtitlesProvider` queries `/subtitles` using IMDb ID (`imdb_id` or `parent_imdb_id` + `season_number` + `episode_number`) by default without sending noisy filenames as `query`, supports explicit `query` + `matchImdb: false`, caches `/login` JWTs in memory keyed by credential hash with single `401` refresh, enforces a 10 MiB download cap and allowlisted subtitle extensions (`.srt`, `.ass`, `.ssa`, `.vtt`, `.sub`), and never forwards `Api-Key` or `Authorization` headers to the temporary CDN file URL.
   - `rankSubtitleCandidates()` scores subtitle releases against video filename tokens (release group, source, resolution, codec, token overlap, trusted/translation/download tie-breakers) and marks the top result `bestMatch: true`.

4. **Inverse Jellyfin Path Mapping & Target Discovery (`server/src/services/jellyfin.ts`, `server/src/services/subtitles/targets.ts`):**
   - Add longest-prefix `mapJellyfinToContainerPath()` mirroring `mapContainerToJellyfinPath()` on strict path-segment boundaries.
   - Extend `querySeriesEpisodes()` to fetch `Fields=Tags,Path` and add `resolveJellyfinMediaPaths()` for movies and episodes, deduplicating multi-episode `IndexNumberEnd` items sharing one physical `Path` into `multiEpisodeRange`, validating confinement with `resolveSafeMediaPath(..., { rejectSymlinkLeaf: true })` and `existsSync()`, and degrading gracefully with a redacted warning when Jellyfin is unreachable.
   - `GET /api/subtitles/targets` merges active downloads, existing on-disk completed downloads, and Jellyfin media paths (deduplicating by canonical path), scans destination directories for existing external sidecars using a strict `<videoStem>.` boundary, and includes staged subtitles per active download.

5. **Strict Naming, Jellyfin-Safe Collisions, Sibling Staging, and Download/Fulfill Integration (`server/src/services/subtitles/{naming,staging,service}.ts`, `server/src/services/downloader.ts`, `server/src/routes/{subtitles,downloads,requests}.ts`, `server/src/services/requests.ts`):**
   - Enforce strict `<videoStem>.<lang>.<ext>` naming (`D02`, no `.forced`/`.hi` modifiers) with lowercased `language` validated against `/^[a-z]{2,3}(?:-[a-z0-9]{2,4})?$/`, and Jellyfin-safe suffix collisions `<videoStem>.2.<lang>.<ext>` .. `.9999.<lang>.<ext>` (`D03`) with per-directory write serialization and atomic no-clobber (`linkSync` + `unlinkSync`) retry.
   - Write immediately beside on-disk videos with debounced `enqueueJellyfinRefresh`. For active downloads, fetch immediately and stage under `<mountRoot>/.incomplete/subtitles/<downloadId>/` (`D07`), leaving `validateStagedMedia()` untouched.
   - Finalize staged subtitles synchronously using the final post-collision video stem in both `DownloadManager.finalizeDownload()` and `DownloadManager.completeAlreadyMovedRow()`, isolating subtitle failures so video completion never fails. Preserve staged subtitles across `retryDownload()`, and clean them up in `cancelDownload()`, `pollOnce()` `removed`, and before `DELETE FROM downloads` in `deleteDownloadHistory()`.
   - Re-check `downloads.status` atomically inside `withImmediateTx` in `POST /api/subtitles/download`: write directly beside `destination_path` + refresh Jellyfin if already `completed` and on disk, or return `409` if `cancelled`/`failed`.
   - Accept optional `subtitles` on `POST /api/downloads` (single and `{ items }` batch) and `POST /api/requests/:id/fulfill` (`download` dispositions only), staging post-commit only for successfully dispatched downloads (never on idempotency replay) and returning optional `subtitleWarnings` persisted in `idempotency_keys`.

## Why

- **Immediate fetch with sibling staging:** OpenSubtitles download URLs expire quickly and daily quota errors must surface immediately; sibling `.incomplete/subtitles/<downloadId>/` staging keeps aria2 video staging and `validateStagedMedia()` completely isolated while surviving failed-download retries.
- **Synchronous finalization before `completed` commit:** Running `finalizeStagedSubtitles()` synchronously right after `moveStagedFileSafely()` closes the race window between `POST /api/subtitles/download` and `finalizeDownload()`, ensures subtitles exist before `enqueueJellyfinRefresh`, and automatically matches post-collision video stems such as `Dune (2021) (1).en.srt`.
- **Non-blocking subtitle warnings:** Subtitle quota exhaustion or upstream outages must never roll back queued video downloads or block video completion.

## Alternatives considered

- **Deferring OpenSubtitles downloads until video completion:** Rejected (`D07`) because quota failures would occur silently later and temporary download links expire.
- **Appending `.forced` / `.hi` modifiers or overwriting existing subtitles:** Rejected (`D02`, `D03`) in favor of strict `<videoStem>.<lang>.<ext>` and Jellyfin-safe `<videoStem>.2.<lang>.<ext>` suffixing.

## Consequences

- `server/src/db.ts` advances schema version to `v8` (`008_download_subtitles`).
- Admin endpoints `/api/settings/test-opensubtitles` and `/api/subtitles/{targets,search,batch-match,download}` are added (all returning `401` unauthenticated, `403` non-admin).
- `POST /api/downloads` and `POST /api/requests/:id/fulfill` accept additive optional `subtitles` arrays and may include additive `subtitleWarnings` when subtitle staging fails.

## References

- Issue: https://github.com/LTY526/bro-watch/issues/49
- Spec: `docs/specs/t17-opensubtitles-and-subtitle-pipeline.md`
- Prior ADRs: `docs/decisions/0004-filesystem-downloader-jellyfin.md`, `docs/decisions/0005-requests-workflow-and-lifecycle.md`, `docs/decisions/0009-jellyfin-availability-filters.md`, `docs/decisions/0016-request-hiding-email-gate-and-source-prefs.md`
