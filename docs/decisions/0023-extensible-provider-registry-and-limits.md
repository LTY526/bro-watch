# 0023: Extensible Fulfillment Provider Registry, Indexed `source_provider`, and Per-Provider Limits

## Decision

Introduce a single backend `FulfillmentProviderRegistry` that owns provider descriptors, schema-driven configuration, secret redaction, connection testing, download resolution, and per-provider concurrency and speed limits, backed by versioned SQLite Migration `10` (`010_download_source_provider`) while keeping `GET /api/info` `apiVersion: 1` and all `v0.4.0` `/api/settings` contracts strictly backward compatible:

1. **Unified `FulfillmentProviderRegistry` (`server/src/services/providers/`):**
   - Register built-in providers `aiostreams` (`stream_search`, `auto_refetch_stream`, default `enabled: true`), `openlist` (`remote_browser`, `auto_resolve_ref`, default `enabled: false`), and `direct_url` (`url_paste`, `fresh_url_required`, default `enabled: true`).
   - Expose stable metadata (`id`, `displayName`, `shortLabel`, `description`, `icon`, `accentToken`, `showBadge: true`, `order`, `uiKind`, `retryStrategy`, `supportsTest`, `endpoints`), schema-driven `configSchema` (with orthogonal `sensitive?: boolean`, `requiredWhenEnabled`, `requiredForTest`, `maxLength`), computed `configured` state (`enabled && all required fields present`), redacted `config`, `secretFields`, and `downloadLimits`.
   - Store provider secrets under the self-describing SQLite namespace `providerSecrets.<id>` so `getKnownSecrets(db, config)` automatically redacts every `sensitive: true` value from any built-in or future provider across all call sites without signature changes.

2. **Schema-driven `/api/providers` routes with bidirectional legacy `/api/settings` sync (`server/src/routes/providers.ts`, `server/src/routes/settings.ts`):**
   - Expose admin endpoints `GET /api/providers`, `PUT /api/providers/:id`, `POST /api/providers/:id/test` (always returning HTTP `200` with `{ ok: false, error }` for upstream/config failures; `404` only for unknown provider IDs), and `POST /api/providers/:id/list` (for `remote_browser` providers).
   - Maintain bidirectional sync between `providerConfig.<id>` / `providerSecrets.<id>` and legacy flat `settings` keys (`aiostreamsManifestUrl`, `cachedOnlyDefault`, `openlistEnabled`, `openlistUrl`, `openlistToken`, `openlistDownloadMode`). Gate legacy `PUT /api/settings` auto-enabling of `aiostreams` strictly on non-empty `input.aiostreamsManifestUrl` so unrelated settings saves never re-enable a disabled provider.
   - Enforce `400 PROVIDER_DISABLED` across stream search, directory browse, URL probing, external subtitle installs (`subtitles/external.ts`), enqueue, request fulfillment, and retry when targeting an explicitly disabled provider, while preserving `OPENLIST_NOT_CONFIGURED` / `NOT_CONFIGURED` on legacy unconfigured routes and allowing already-queued transfers to finish via `allowWhenDisabled: true`.

3. **SQLite Migration `10` (`010_download_source_provider`) and indexed `?sourceProvider=` filtering (`server/src/db.ts`, `server/src/routes/downloads.ts`):**
   - Add `downloads.source_provider TEXT NOT NULL DEFAULT 'aiostreams'`, backfill safely with `json_valid()` + `json_type(..., '$.provider') = 'text'` + `length(trim(...)) > 0` guards (never aborting on malformed JSON or pre-`v0.4.0` `NULL` fingerprints), and create composite index `idx_downloads_provider_status_created` on `(source_provider, status, created_at DESC, id DESC)`.
   - Prefer `row.source_provider` in `toDownloadDTO()`, widen provenance and route validation to arbitrary registered provider IDs, and support single or comma-separated `?sourceProvider=` filtering on `GET /api/downloads`.

4. **Fair non-starving per-provider concurrency and dynamic aggregate speed budgeting (`server/src/services/downloader.ts`, `server/src/services/aria2.ts`):**
   - Transition freshly dispatched rows to DB `status = 'downloading'` immediately on `addUri` success so `status = 'queued' AND aria2_gid IS NOT NULL` exclusively represents scheduler-held paused GIDs waiting for a concurrency slot.
   - Preserve DB `status = 'queued'` in `pollOnce()` and `reconcileOnStartup()` when aria2 reports `paused` on a queued row; remove the `pendingDispatch.size === 0` short-circuit in `drainPendingDispatches()`; trim per-provider and global excess in `syncEngineSettings({ enforceConcurrency: true })` via `pause(gid)` only (never immediately unpausing); enforce both ceilings in `resumeDownload()`; and scan past capped providers in `drainPendingDispatches()` so other providers never starve.
   - Keep `aria2` `max-overall-download-limit` bound to global `downloadSpeedLimit`, divide each provider's `maxSpeedLimit` evenly across its active tasks (`Math.max(1024, Math.floor(providerMaxBytes / activeCount))`, clamped by effective per-file cap), distinguish `perFileSpeedLimit: null` (inherit global) from `'0'` (explicitly unlimited, sending `'max-download-limit': '0'` in `Aria2Adapter.addUri()`), apply `min(providerSplit ?? globalSplit, entry.splitOverride ?? Infinity)`, and rebalance live via `aria2.changeOption()` on task start, pause, resume, completion, failure, cancellation, 429 backoff, and settings updates.

## Why

- Centralizing provider metadata, schemas, and behavior in `FulfillmentProviderRegistry` allows Web UI (`T02`, `T03`) and iOS (`T04`, `T05`) to render settings, source switchers, badges, and download filters dynamically without per-provider client branching.
- A dedicated indexed `downloads.source_provider` column avoids silent loss of pre-`v0.4.0` `NULL`-fingerprint rows and enables fast indexed pagination and per-provider concurrency counting.
- Separating `downloading` from scheduler-held `queued` paused GIDs eliminates `pollOnce()` / restart status corruption and prevents `resumeDownload()` or `syncEngineSettings()` from violating per-provider concurrency caps.

## Alternatives considered

- **Querying `json_extract(source_fingerprint_json, '$.provider')` without a migration:** Rejected because pre-`v0.4.0` rows have `NULL` fingerprints, malformed JSON aborts SQLite evaluation, and unindexed JSON extraction scales poorly for paginated History filtering.
- **Overloading `.strict()` `PUT /api/settings` with dynamic provider maps:** Rejected because future providers need arbitrary `configSchema` fields without modifying a central `.strict()` Zod schema; dedicated `/api/providers/:id` endpoints solve this while bidirectional sync preserves `v0.4.0` compatibility.
- **Rejecting `resumeDownload()` at capacity with `409`:** Rejected in favor of queueing the paused GID and waking it automatically when a slot frees, giving admins predictable non-erroring resume behavior.

## Consequences

- `schema_migrations` advances from `v9` to `v10` with automatic `VACUUM INTO` pre-migration backup on upgrade.
- `GET /api/info` remains `apiVersion: 1`; all `v0.4.0` clients remain compatible.
- Freshly dispatched downloads now report `status: 'downloading'` immediately upon `aria2.addUri` success rather than remaining `'queued'` until the first `pollOnce()` tick.

## References

- Issue: https://github.com/LTY526/bro-watch/issues/71
- Spec: `docs/specs/t27-backend-provider-registry-and-limits.md`
- Prior ADR: `docs/decisions/0022-multi-source-fulfillment-openlist-and-direct-urls.md`
