# t03-cinemeta-aiostreams-batch-matcher

- **Source task:** `/Users/user/Documents/bro-watch-plan/tasks/T03-cinemeta-aiostreams-batch-matcher.md`
- **ADR:** `docs/decisions/0003-cinemeta-aiostreams-batch-matcher.md`
- **Requirements:** `R04`, `R05`, `R06`, `R07`, `R15`
- **Depends on:** `T02` (`docs/specs/t02-database-auth-settings-events.md`)

## Goal

Deliver the Cinemeta catalog search and metadata service/router for authenticated users, the admin-only AIOStreams manifest normalization, connection tester, and structured-first stream parser, and the per-season corroborated batch episode matcher with retry re-fetch helpers, wired cleanly into `server/src/index.ts`.

## Acceptance criteria

- [ ] `server/src/services/cinemeta.ts` and `server/src/routes/catalog.ts` expose authenticated (`admin` and `user`; `401` unauthenticated) `GET /api/catalog/search?q=<query>&type=all|movie|series` and `GET /api/catalog/meta/:type/:id` using injectable `fetchFn`, configurable base URL (`https://v3-cinemeta.strem.io`), bounded 10-minute TTL in-memory cache, request timeout, response-size cap, and upstream `502` handling (`R05`).
- [ ] Catalog search merges movie and series results when `type=all`, filters to valid IMDb IDs (`^tt\d+$`), deduplicates by `imdbId`, and returns normalized search cards (`imdbId`, `mediaType`, `title`, `year`, `posterUrl`, `overview?`). Catalog metadata validates `type` (`movie|series`) and `id` (`^tt\d+$`, returning `400` otherwise), preserves `Season 00` Specials, normalizes episode air dates (`released` ISO string + `isUnreleased` boolean), handles missing/empty `videos` without crashing, deduplicates anomalous duplicate `(season, episode)` indices cleanly, and constructs canonical stream IDs strictly as `${imdbId}:${season}:${episode}` (`R05`).
- [ ] `server/src/routes/aiostreams.ts` owns `POST /api/settings/test-aiostreams`, `GET /api/streams/:type/:id`, and `POST /api/streams/batch-match` without modifying `server/src/routes/settings.ts`, enforcing `createRequireAuth(db)` + `createRequireAdmin()` (`401` unauthenticated, `403` normal `user`) (`R04`).
- [ ] `normalizeManifestUrl(rawUrl)` uses `new URL()`, supports `/manifest.json` or base addon URLs, preserves path prefixes and query-parameter authentication tokens, and rejects non-`http:`/`https:` protocols (`R04`, `R06`).
- [ ] `POST /api/settings/test-aiostreams` accepts an optional candidate `{ manifestUrl?: string }` tested without persisting to SQLite or falls back to saved `getRawSettings(db).aiostreamsManifestUrl`, verifies `stream` resource support, returns `{ ok, addonName?, version?, hostHint, resources?, error? }`, and never echoes raw manifest URLs or secrets in responses or error messages (`R04`, `R06`).
- [ ] `GET /api/streams/:type/:id` validates `:type` (`movie|series`) and `:id` (`^tt\d+$` for movies, `^tt\d+:\d+:\d+$` for series episodes), enforces timeout (default 25s) and response-size cap (default 5 MB), parses streams with structured-first priority (`stream.streamData` -> `stream.behaviorHints` -> text regex fallback), extracts `filename`, `sizeBytes`, `resolution`, `codec`, `hdr`, `audio`, `releaseGroup`, `bingeGroup`, `cacheStatus` (`'cached' | 'uncached' | 'unknown'`), `playable`, `unsupportedReason` (`'infoHash' | 'nzb' | 'youtube' | 'external' | 'archive' | 'error_row' | 'invalid_url' | null`), `rawName`, `rawDescription`, validated direct `http:`/`https:` `url`, sanitized `proxyHeaders` (rejecting CRLF, control characters, invalid header names, and hop-by-hop headers), and structured `sourceFingerprint` (`R06`).
- [ ] `POST /api/streams/batch-match` accepts `{ imdbId, season, anchorEpisode, anchorFingerprint, anchorBingeGroup?, targetEpisodes, preferCached? }`, fetches target episodes with bounded concurrency (`4`), isolates per-episode fetch failures without failing the batch, scores playable candidates via corroborated release fingerprint with `bingeGroup` strictly as a corroborated boost (preventing `matchingIndex`/`firstFile` collisions with conflicting release group or resolution from scoring `'high'`), hard-rejects mismatched season/episode or multi-episode pack ranges (`S01E01-E02`, `S01E01E02`) for single episodes, and returns per-episode `{ episode, confidence: 'high' | 'medium' | 'none', matchedStream, alternatives, error? }` (`R07`).
- [ ] `server/src/services/aiostreams.ts` exports `fetchParsedStreams` and `matchSourceForRetry` so downstream download retry flows can re-fetch fresh stream URLs from a persisted `sourceFingerprint` (`R06`, `R07`).
- [ ] `server/src/index.ts` wires catalog and AIOStreams routers into `createAppRuntime` with injectable `fetchFn` support for deterministic offline tests (`R05`, `R06`).
- [ ] Comprehensive offline fixture tests in `server/tests/cinemeta.test.ts` and `server/tests/aiostreams.test.ts` cover all edge cases, redaction, header sanitization, RBAC, and batch-matcher false-positive rejection; `cd server && bun test` and `cd server && bun run typecheck` both exit `0` (`R15`).

## Scope-out

- Download queueing, `aria2c` integration, filesystem browsing, and Jellyfin integration (`T04`).
- Request submission, deduplication, and atomic fulfillment workflows (`T05`).
- Frontend catalog search, title detail, source picker, and batch review UI (`T07`).
