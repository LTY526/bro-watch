# t27-backend-provider-registry-and-limits

- **ADR:** `docs/decisions/0023-extensible-provider-registry-and-limits.md`
- **Issue:** https://github.com/LTY526/bro-watch/issues/71
- **Depends on:** `t24-backend-openlist-direct-urls-and-episode-mapper` (advances SQLite schema from `v9` to `v10`)
- **Consumed by:** Web UI dynamic Providers Settings (`T02`), Web UI dynamic Source Picker & Downloads filter (`T03`), iOS dynamic Providers Settings & models (`T04`), iOS dynamic Source Picker & Downloads filter (`T05`)

## Goal

Replace hardcoded 3-way provider branching across the `bro-watch` backend with `FulfillmentProviderRegistry`, expose schema-driven `/api/providers` admin APIs bidirectionally synced with legacy `/api/settings` (`apiVersion: 1`), add indexed `downloads.source_provider` (Migration `10`) with `?sourceProvider=` filtering, and implement fair non-starving per-provider concurrency and dynamic aggregate speed budgeting.

## API contracts (`apiVersion: 1`, strictly additive)

### 1. Dynamic Provider APIs (`/api/providers`, Admin)

- **`GET /api/providers`:** Returns `200 { providers: FulfillmentProviderDTO[], globalLimits: { maxConcurrentDownloads, downloadSpeedLimit, downloadPerFileSpeedLimit, downloadSplit } }`, ordered by `order` (`aiostreams` `10`, `openlist` `20`, `direct_url` `30`, plus any registered providers).
  - `FulfillmentProviderDTO`: `id`, `displayName`, `shortLabel`, `description`, `icon`, `accentToken`, `showBadge` (`true`), `order`, `enabled`, `configured` (`enabled && required fields present`), `uiKind` (`'stream_search' | 'remote_browser' | 'url_paste'`), `retryStrategy` (`'auto_refetch_stream' | 'auto_resolve_ref' | 'fresh_url_required'`), `supportsTest`, `endpoints` (`{ browse, probe, test }`), `configSchema` (with orthogonal `sensitive`, `requiredWhenEnabled`, `requiredForTest`, `maxLength`), non-sensitive `config`, write-only `secretFields` (`{ hasValue, hint }`), and `downloadLimits` (`{ maxConcurrentDownloads, maxSpeedLimit, perFileSpeedLimit, split }`).
- **`PUT /api/providers/:id`:** Validates `{ enabled?, config?, clearSecrets?, downloadLimits? }` against the provider's `configSchema` and limit bounds (`maxConcurrentDownloads` `1..16 | null`, `split` `1..16 | null`, speed regex `/^(0|[1-9]\d*[KMG]?)$/i | null`), persists `providerConfig.<id>`, `providerSecrets.<id>`, and `providerLimits.<id>` atomically, mirrors legacy flat settings keys, triggers `downloadManager.syncEngineSettings({ enforceConcurrency: true })` when limits change, and returns `200 { provider }`.
- **`POST /api/providers/:id/test`:** Accepts optional `{ config?, clearSecrets? }` draft overrides and returns HTTP `200` with `{ ok: true, message?, details?, items? }` or `{ ok: false, error }` for all config/upstream failures (HTTP `404` only for unknown provider ID, `401`/`403` for auth). Redacts all secrets.
- **`POST /api/providers/:id/list`:** Generic directory browse endpoint for providers implementing `browse` (`uiKind === 'remote_browser'`). Returns `404` for unknown provider, `400 PROVIDER_BROWSE_UNSUPPORTED` when unsupported, `400 PROVIDER_DISABLED` when disabled, or `200 { path, parentPath, total, entries }`.

### 2. Legacy Settings Sync & `PROVIDER_DISABLED`

- `GET /api/settings`, `PUT /api/settings` (`.strict()`), `/api/settings/test-aiostreams`, `/api/settings/test-openlist`, and `/api/openlist/list` remain backward compatible for `v0.4.0` clients.
- `aiostreams.enabled` defaults to `true`, `direct_url.enabled` defaults to `true`, and `openlist.enabled` mirrors `openlistEnabled` (`false` default).
- Legacy `PUT /api/settings` auto-enables `aiostreams` strictly when `typeof input.aiostreamsManifestUrl === 'string' && input.aiostreamsManifestUrl.trim().length > 0`.
- `getKnownSecrets(db, config)` automatically scans `settings WHERE key LIKE 'providerSecrets.%'` in addition to legacy secret columns.
- Legacy unconfigured routes preserve `NOT_CONFIGURED` (`/api/streams/*`) and `OPENLIST_NOT_CONFIGURED` (`/api/openlist/list` when URL is absent); explicitly disabled providers return `400 PROVIDER_DISABLED` across stream search, directory browse, URL probing, standalone external subtitles (`POST /api/external/subtitles`), enqueue, request fulfillment, and retry. Already-queued transfers resolve and finish via `allowWhenDisabled: true`.

### 3. Indexed `downloads.source_provider` & Downloads Filter

- SQLite Migration `10` (`010_download_source_provider`) adds `downloads.source_provider TEXT NOT NULL DEFAULT 'aiostreams'`, safely backfills with `json_valid()` + `json_type(..., '$.provider') = 'text'` + `length(trim(...)) > 0`, and creates `idx_downloads_provider_status_created` on `(source_provider, status, created_at DESC, id DESC)`.
- `GET /api/downloads` accepts additive `?sourceProvider=<id>[,<id>...]` (validated against `/^[a-z0-9][a-z0-9_-]{0,63}$/i`) returning exact filtered rows and pagination metadata.
- `sourceProvider` and `sourceRef.kind` on download, request fulfillment, and external subtitle schemas accept arbitrary registered provider IDs.

### 4. Per-Provider Concurrency & Speed Budgeting

- `dispatchPendingEntry()` transitions rows to DB `status = 'downloading'` immediately on `addUri` success; `status = 'queued' AND aria2_gid IS NOT NULL` exclusively identifies scheduler-held paused GIDs.
- `pollOnce()` and `reconcileOnStartup()` preserve DB `status = 'queued'` for held paused GIDs; `reconcileOnStartup()` calls `syncEngineSettings({ enforceConcurrency: true })`.
- `drainPendingDispatches()` scans all queued rows in FIFO order (without `pendingDispatch.size === 0` short-circuit), skipping capped providers without starving other providers, and unpausing held paused GIDs when slots open.
- `resumeDownload()` checks global and per-provider caps, queueing paused GIDs instead of exceeding capacity; `syncEngineSettings({ enforceConcurrency: true })` trims per-provider then global excess via `pause(gid)` only.
- `computeTaskSpeedLimitBytes()` divides `provider.maxSpeedLimit` evenly across active tasks (`Math.max(1024, Math.floor(providerMaxBytes / activeCount))`), clamps by effective per-file cap (`null` inherits global; `'0'` explicitly passes `'max-download-limit': '0'` in `Aria2Adapter.addUri()`), and rebalances live via `aria2.changeOption()` on task start, pause, resume, completion, failure, cancellation, 429 backoff, and settings changes while global `max-overall-download-limit` caps total throughput.

## Verification

- `cd server && bun run typecheck` exits `0`.
- `cd server && bun test` passes across all existing and new test suites (`db.test.ts` v10 upgrade, `providers.test.ts`, `provider-scheduler.test.ts`).
