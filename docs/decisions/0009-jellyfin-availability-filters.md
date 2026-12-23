# 0009: Jellyfin Availability Filtering & Cached Library IMDb Index

## Decision

Upgrade `bro-watch`'s Jellyfin availability engine, admin settings API, and Settings UI to replace unreliable per-title `AnyProviderIdEquals` lookups with a short-TTL cached Jellyfin Library IMDb Index and allow administrators to exclude specific Jellyfin libraries and/or Jellyfin item tags from `In Jellyfin` availability checks and normal-user already-owned request skipping:

1. **Settings Persistence and Cache Invalidation (`server/src/routes/settings.ts`, `server/src/listeners/jellyfin.ts`, `server/src/index.ts`):**
   - Add `jellyfinExcludedLibraryIds: string[]` (default `[]`) and `jellyfinExcludedTags: string[]` (default `[]`) to `RawSettings`, `PublicSettings`, `getRawSettings()`, `toPublicSettings()`, and `PUT /api/settings`.
   - Validate both arrays strictly with Zod: strings must be non-empty after trimming (bounded length and count), `jellyfinExcludedLibraryIds` are trimmed and deduplicated preserving order, and `jellyfinExcludedTags` are trimmed, normalized to lowercase, and deduplicated preserving order.
   - Share a runtime-scoped `JellyfinAvailabilityCache` across `createSettingsRouter`, `createLibraryRouter`, `RequestsService`, and `registerJellyfinListener` in `createAppRuntime()`, immediately invalidating the library IMDb index, unscoped presence index, per-series episode cache, and virtual-folders cache whenever any Jellyfin setting is saved via `PUT /api/settings` or when `download.completed` (or a Jellyfin refresh outbox job) completes.

2. **Admin Jellyfin Libraries Listing (`server/src/services/jellyfin.ts`, `server/src/routes/jellyfin.ts`):**
   - Add `listJellyfinLibraries(db, candidate?, options?)` calling Jellyfin `GET /Library/VirtualFolders` and normalizing entries to `{ id, name, collectionType, locations }`.
   - Expose admin-only endpoints under `/api/jellyfin`:
     - `GET /api/jellyfin/libraries` using stored Jellyfin credentials.
     - `POST /api/jellyfin/libraries` accepting optional unsaved `{ jellyfinUrl?, jellyfinApiKey? }` candidate overrides without persisting them (matching `POST /api/settings/test-jellyfin`).
   - Return `200 { libraries }` on success, `400` when Jellyfin URL/API key are missing or malformed, `502` on upstream HTTP/transport failures (with all error messages sanitized via `redactSecrets` / `sanitizeErrorMessage`), `401` when unauthenticated, and `403` for non-admin users.

3. **Cached Library IMDb Index & Library/Tag Exclusion (`server/src/services/jellyfin.ts`, `server/src/services/requests.ts`):**
   - **No `AnyProviderIdEquals`:** Jellyfin 10.10/10.11 ignores or behaves unreliably with `AnyProviderIdEquals` on `GET /Items`. Instead, build a short-TTL cached **Jellyfin Library IMDb Index** (default 120s TTL, with in-flight promise deduplication and generation-checked invalidation so concurrent search cards share a single Jellyfin fetch and stale in-flight requests cannot repopulate a cleared cache):
     - When `jellyfinExcludedLibraryIds` is empty: query `GET /Items?Recursive=true&IncludeItemTypes=Movie,Series&Fields=ProviderIds,Tags,Path&StartIndex=<offset>&Limit=1000`, paginating whenever `TotalRecordCount` exceeds the fetched count.
     - When `jellyfinExcludedLibraryIds` is non-empty: fetch (and short-TTL cache) `GET /Library/VirtualFolders`, compute the included library IDs (`all virtual folders` minus `jellyfinExcludedLibraryIds`), and query `GET /Items?ParentId=<libId>&Recursive=true&IncludeItemTypes=Movie,Series&Fields=ProviderIds,Tags,Path&StartIndex=<offset>&Limit=1000` for each included library (returning zero visible items when all libraries are excluded). A title residing in both an excluded library and an included library remains visible through the included library.
     - Match `ProviderIds` case-insensitively (`key.toLowerCase() === 'imdb'`), normalizing values to lowercase `tt<digits>` (including bare numeric IDs without a `tt` prefix).
     - Exclude any Movie or Series carrying a tag matching `jellyfinExcludedTags` case-insensitively; when a parent Series carries an excluded tag, exclude the entire series and all of its episodes without querying child episodes.
     - For matched visible `seriesIds`, query paginated `GET /Items?ParentId=<seriesId>&Recursive=true&IncludeItemTypes=Episode&Fields=Tags&StartIndex=<offset>&Limit=1000` (cached per `seriesId` + excluded tags for 60s), also filtering out episodes with excluded tags.
   - **Availability independent of Auto Library Refresh toggle:** Run `checkJellyfinAvailability()` whenever `jellyfinUrl` and `jellyfinApiKey` are saved, even if `jellyfinEnabled` (the **Auto Library Refresh** toggle) is off. `jellyfinEnabled` continues to gate automatic post-download library refresh notifications.
   - **Hidden-item leak prevention:** When Jellyfin is reachable and matching item(s) exist in Jellyfin for `imdbId` that were filtered out by `jellyfinExcludedLibraryIds` (verified lazily via a cached unscoped `ProviderIds` presence index only when local `request_items` would otherwise leak a title) or `jellyfinExcludedTags`, suppress the corresponding local `request_items` (`status = 'available'`) fallback in both `checkJellyfinAvailability()` and `RequestsService.createRequest()`. When Jellyfin is unconfigured or unreachable, preserve the existing fail-open local fallback behavior.

4. **Settings -> Jellyfin UI (`web/src/app/core/models.ts`, `web/src/app/core/settings-payload.ts`, `web/src/app/features/settings/settings.component.ts`):**
   - Add an **Availability Visibility (Hide Existing Media)** section to the Jellyfin settings tab containing:
     - **Hidden Jellyfin Libraries:** A **Load Libraries** action calling `POST /api/jellyfin/libraries` (using unsaved URL/API key inputs when typed, or stored credentials otherwise), library checkboxes where checked means excluded/hidden, and removable badges for previously saved excluded library IDs before libraries are loaded (or if a saved ID no longer exists in Jellyfin).
     - **Hidden Jellyfin Tags:** A tag input supporting `Enter`, comma-separated entry, and an **Add** button, paired with removable tag chips.
   - Wire both fields cleanly through `settings-payload.ts` (`normalizeExcludedLibraryIds`, `normalizeExcludedTags`, `buildJellyfinUpdatePayload`) into `PUT /api/settings`.
   - Style the auto library refresh path-mapping guidance as a calm, neutral informational tip (instead of an amber warning alert) so administrators do not mistake it for an error.

## Why

- **Real Jellyfin 10.10/10.11 compatibility and speed:** Relying on `AnyProviderIdEquals` caused existing Jellyfin shows and movies to miss `In Jellyfin` checks on real Jellyfin 10.10/10.11 servers and issued one HTTP round-trip per title. A cached, paginated `ProviderIds` library index works reliably across Jellyfin versions and resolves an entire search page in a single upstream fetch.
- **Intuitive configuration semantics:** Administrators expect `In Jellyfin` availability badges to work as soon as a Jellyfin URL and API key are configured, without having to enable automatic post-download library refreshes.
- **Selective privacy and library separation:** Querying included libraries via `ParentId` guarantees that an item stored only in a hidden library is excluded while a title intentionally present in both a hidden library and a visible library remains accurately detected, and hidden items never leak back through local `request_items`.
- **Immediate admin feedback:** Encoding filter state in cache keys, deduplicating in-flight index builds, and clearing the shared cache on `PUT /api/settings` and `download.completed` ensures visibility changes and new completions apply immediately without race conditions.

## Alternatives considered

- **Continuing to use `GET /Items?AnyProviderIdEquals=imdb.<id>`** — Rejected: confirmed broken/unreliable on live Jellyfin 10.10/10.11 servers and causes N+1 HTTP calls on search results.
- **Filtering items client-side by `Path` prefix instead of `ParentId` queries** — Rejected: Jellyfin virtual folder paths can differ from item paths across symlinks, multiple folders per library, or mount aliases, whereas querying included virtual folders via `ParentId` relies on Jellyfin's authoritative library membership.
- **Disabling local `request_items` merging altogether whenever any exclusion rule is configured** — Rejected: titles newly downloaded via `bro-watch` that Jellyfin has not yet indexed would prematurely disappear from availability checks even when they do not belong to any hidden library or carry any hidden tag.
- **Requiring admins to save credentials before listing libraries** — Rejected: supporting optional unsaved credentials on `POST /api/jellyfin/libraries` matches `POST /api/settings/test-jellyfin` and lets admins configure URL, API key, and hidden libraries in a single pass.

## Consequences

- `GET /api/library/availability/:imdbId` keeps its exact five-field response shape (`imdbId`, `inLibrary`, `movieAvailable`, `episodes`, `source`) for full backwards compatibility while using the cached library IMDb index and filter-aware evaluation.
- `RequestsService.createRequest()` uses `evaluateJellyfinAvailability()` so hidden titles are neither shown as `In Jellyfin` nor skipped under `skippedLibraryCount` for normal users.
- Admins can manage hidden libraries and tags directly in Settings without exposing write-only Jellyfin API keys back to the browser.

## References

- GitHub Issue: `https://github.com/LTY526/bro-watch/issues/17`
- Prior Jellyfin ADR: `docs/decisions/0004-filesystem-downloader-jellyfin.md`
- Spec: `docs/specs/t09-jellyfin-availability-filters.md`
