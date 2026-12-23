# 0003: Cinemeta Catalog Service, Structured AIOStreams Parser, and Per-Season Batch Matcher

## Decision

Implement the catalog lookup, HTTP stream addon integration, and per-season episode batch matching layer in `server/src/` across four dedicated modules mounted into `server/src/index.ts`:

1. **Cinemeta Catalog Service & Authenticated Router (`server/src/services/cinemeta.ts`, `server/src/routes/catalog.ts`):**
   - Provide `CinemetaService` (default base URL `https://v3-cinemeta.strem.io`) with injectable `fetchFn`, configurable timeout, bounded response-size cap, and a bounded 10-minute TTL in-memory cache for successful responses.
   - Expose `GET /api/catalog/search?q=<query>&type=all|movie|series` and `GET /api/catalog/meta/:type/:id` guarded by `createRequireAuth(db)` so both `admin` and normal `user` roles can browse and inspect titles.
   - Enforce strict IMDb ID validation (`^tt\d+$`), returning `400` with an explicit unsupported-ID error for non-IMDb identifiers.
   - Normalize series episode lists by grouping episodes by numeric season (explicitly preserving `Season 00` Specials), preserving normalized ISO air dates (`released`) and computing `isUnreleased`, deduplicating anomalous duplicate `(season, episode)` entries cleanly, handling missing/empty `videos` gracefully, and constructing canonical Stremio stream IDs strictly as `${imdbId}:${season}:${episode}`.

2. **AIOStreams Addon Service & Dedicated Admin Router (`server/src/services/aiostreams.ts`, `server/src/routes/aiostreams.ts`):**
   - Own `POST /api/settings/test-aiostreams`, `GET /api/streams/:type/:id`, and `POST /api/streams/batch-match` in a dedicated router without modifying `server/src/routes/settings.ts`.
   - Guard every endpoint with `createRequireAuth(db)` + `createRequireAdmin()` so unauthenticated callers receive `401` and normal users receive `403`.
   - Implement `normalizeManifestUrl(rawUrl)` via `new URL()` supporting both `/manifest.json` and base addon URLs, rejecting non-`http:`/`https:` protocols, and preserving both path prefixes and query-parameter authentication tokens.
   - Implement `POST /api/settings/test-aiostreams` accepting an optional unsaved candidate `{ manifestUrl?: string }` (never persisted during test) or falling back to saved `getRawSettings(db).aiostreamsManifestUrl`, validating manifest reachability and `stream` resource support, and returning `{ ok, addonName?, version?, hostHint, resources?, error? }` with strict secret redaction via `redactSecrets` / `sanitizeErrorMessage`.
   - Implement `GET /api/streams/:type/:id` validating `:type` (`movie|series`) and `:id` (`^tt\d+$` for movies, `^tt\d+:\d+:\d+$` for series episodes), enforcing request timeout (default 25s) and response-size cap (default 5 MB), and parsing streams using **structured-first precedence**:
     1. `stream.streamData`
     2. `stream.behaviorHints`
     3. Text regex fallbacks on `name` / `description` / `title`
   - Classify cache availability as `'cached' | 'uncached' | 'unknown'`, accept only validated `http:`/`https:` direct URLs as playable, sanitize `proxyHeaders` by rejecting invalid header names, CRLF/control characters, and hop-by-hop headers (`host`, `connection`, `keep-alive`, `proxy-authenticate`, `proxy-authorization`, `proxy-connection`, `te`, `trailer`, `transfer-encoding`, `upgrade`, `content-length`), and surface non-HTTP, archive, and addon error/info rows distinctly (`unsupportedReason`) without crashing.
   - Compute a structured `sourceFingerprint` (`{ releaseGroup, resolution, codec, hdr, audio, sizeBytes, bingeGroup, filename }`) on every parsed stream and export `fetchParsedStreams()` and `matchSourceForRetry()` for downstream retry URL re-fetch workflows (`T04`/`T05`).

3. **Per-Season Corroborated Batch Matcher (`matchSeasonBatch`, `POST /api/streams/batch-match`):**
   - Accept `{ imdbId, season, anchorEpisode, anchorFingerprint, anchorBingeGroup?, targetEpisodes, preferCached? }`.
   - Query `targetEpisodes` with bounded concurrency (`4`) and isolate per-episode fetch failures into the individual episode result (`error`) without aborting the batch.
   - Hard-reject candidates whose parsed season/episode conflicts with the target episode or represents a multi-episode range (such as `S01E01-E02` or `S01E01E02`) when matching a single episode.
   - Score playable candidates by corroborating release fingerprint attributes (`releaseGroup`, `resolution`, `codec`, `hdr`, `audio`, size closeness, cache preference) while treating `bingeGroup` strictly as a **corroborated boost only** so `matchingIndex` or `firstFile` group collisions with conflicting release group or resolution never receive `'high'` confidence.

## Why

- **Strict separation of concerns and zero merge contention (`R04`, `R06`):** Isolating `/api/settings/test-aiostreams` and `/api/streams/*` inside `routes/aiostreams.ts` avoids concurrent edits to `routes/settings.ts` and cleanly separates admin-only addon access from authenticated catalog browsing.
- **Resilient stream parsing across addon configurations (`R06`, `D06`):** Addon outputs vary across structured `streamData`, Stremio `behaviorHints`, and custom text templates. Preferring structured fields before regex fallbacks yields consistent metadata while safely surfacing unsupported protocols, archives, and addon error rows.
- **False-positive-resistant batch matching (`R07`, `D04`):** Because `behaviorHints.bingeGroup` depends on user-configured auto-play grouping modes (`matchingFile`, `matchingIndex`, `firstFile`, `off`), relying on `bingeGroup` alone causes silent wrong-release downloads. Requiring corroborated release fingerprint signals and hard-rejecting episode ranges prevents mis-matched season batches.
- **Defense-in-depth secret and header hygiene (`R04`):** Manifest URLs often embed path or query tokens, and untrusted addon `proxyHeaders` flow into downstream HTTP downloaders. Centralizing redaction and header sanitization at the service boundary prevents secret leakage and header-injection vulnerabilities.

## Alternatives considered

- **Using `bingeGroup` equality alone for `'high'` batch confidence** — Rejected: under `matchingIndex` or `firstFile` modes, unrelated releases across episodes share identical `bingeGroup` strings, causing silent quality or release-group mismatches.
- **Adding `test-aiostreams` inside `routes/settings.ts`** — Rejected: couples addon HTTP client logic to settings persistence and creates unnecessary cross-task edit conflicts.
- **Silently dropping unsupported or error stream rows** — Rejected: admins need visibility when an addon returns error rows, non-HTTP entries, or archive links instead of seeing an empty list with no explanation.

## Consequences

- `createAppRuntime()` in `server/src/index.ts` accepts optional injectable `fetchFn`, `cinemetaService`, and `aiostreamsService` parameters for deterministic offline integration testing while exposing `cinemetaService` and `aiostreamsService` on `AppRuntimeContext`.
- Downstream download and request workflows (`T04`, `T05`) can reuse `SourceFingerprint`, `ParsedStreamDTO`, `fetchParsedStreams()`, and `matchSourceForRetry()` directly for fresh URL re-fetch on download retries.
- Frontend catalog, title detail, source picker, and batch review views (`T07`) consume stable normalized DTOs for search cards, Specials/air-date seasons, structured stream badges, and per-season batch match results.

## References

- Source task: `/Users/user/Documents/bro-watch-plan/tasks/T03-cinemeta-aiostreams-batch-matcher.md`
- Architecture & decisions: `/Users/user/Documents/bro-watch-plan/implementation-guide.md`, `/Users/user/Documents/bro-watch-plan/decisions.md` (`C04`, `D04`, `D06`)
- Requirements: `R04`, `R05`, `R06`, `R07`, `R15`
