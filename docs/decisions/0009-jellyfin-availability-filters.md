# 0009: Jellyfin Availability Filtering by Library and Tags

## Decision

Extend `bro-watch`'s Jellyfin integration, admin settings API, and Settings UI so administrators can exclude specific Jellyfin libraries and/or Jellyfin item tags from `In Jellyfin` availability checks and normal-user already-owned request skipping:

1. **Settings Persistence and Cache Invalidation (`server/src/routes/settings.ts`, `server/src/index.ts`):**
   - Add `jellyfinExcludedLibraryIds: string[]` (default `[]`) and `jellyfinExcludedTags: string[]` (default `[]`) to `RawSettings`, `PublicSettings`, `getRawSettings()`, `toPublicSettings()`, and `PUT /api/settings`.
   - Validate both arrays strictly with Zod: strings must be non-empty after trimming (bounded length and count), `jellyfinExcludedLibraryIds` are trimmed and deduplicated preserving order, and `jellyfinExcludedTags` are trimmed, normalized to lowercase, and deduplicated preserving order.
   - Share a runtime-scoped `JellyfinAvailabilityCache` across `createSettingsRouter`, `createLibraryRouter`, and `RequestsService` in `createAppRuntime()`, and invalidate both availability entries and cached virtual folders immediately whenever any Jellyfin setting (including `jellyfinExcludedLibraryIds` or `jellyfinExcludedTags`) is saved via `PUT /api/settings`.

2. **Admin Jellyfin Libraries Listing (`server/src/services/jellyfin.ts`, `server/src/routes/jellyfin.ts`):**
   - Add `listJellyfinLibraries(db, candidate?, options?)` calling Jellyfin `GET /Library/VirtualFolders` and normalizing entries to `{ id, name, collectionType, locations }`.
   - Expose admin-only endpoints under `/api/jellyfin`:
     - `GET /api/jellyfin/libraries` using stored Jellyfin credentials.
     - `POST /api/jellyfin/libraries` accepting optional unsaved `{ jellyfinUrl?, jellyfinApiKey? }` candidate overrides without persisting them (matching `POST /api/settings/test-jellyfin`).
   - Return `200 { libraries }` on success, `400` when Jellyfin URL/API key are missing or malformed, `502` on upstream HTTP/transport failures (with all error messages sanitized via `redactSecrets` / `sanitizeErrorMessage`), `401` when unauthenticated, and `403` for non-admin users.

3. **Library & Tag Exclusion in `checkJellyfinAvailability()` (`server/src/services/jellyfin.ts`, `server/src/services/requests.ts`):**
   - Key `JellyfinAvailabilityCache` entries by `baseUrl`, `imdbId`, sorted `jellyfinExcludedLibraryIds`, and sorted `jellyfinExcludedTags` so filter updates can never serve stale cached availability even across independent cache instances.
   - Request `Fields=ProviderIds,Tags,Path` on `/Items` queries for Movies and Series, and `Fields=Tags` on child Episode queries.
   - **Tag filtering:** Exclude any Movie, Series, or Episode carrying a tag matching `jellyfinExcludedTags` case-insensitively. When a parent Series carries an excluded tag, exclude the entire series and all of its episodes without querying its child episodes.
   - **Library filtering:** When `jellyfinExcludedLibraryIds` is non-empty, fetch (and short-TTL cache) Jellyfin's virtual folders (`GET /Library/VirtualFolders`), compute the included library IDs (`all virtual folders` minus `jellyfinExcludedLibraryIds`), and:
     - If zero included libraries remain, treat Jellyfin as returning zero visible items.
     - Otherwise query `/Items?ParentId=<libId>&AnyProviderIdEquals=imdb.<id>&Recursive=true&IncludeItemTypes=Movie,Series&Fields=ProviderIds,Tags,Path` for each included library. A title residing in both an excluded library and an included library remains visible through the included library.
   - **Hidden-item leak prevention:** When Jellyfin is reachable and matching item(s) exist in Jellyfin for `imdbId` that were filtered out by `jellyfinExcludedLibraryIds` or `jellyfinExcludedTags`, suppress the corresponding local `request_items` (`status = 'available'`) fallback in both `checkJellyfinAvailability()` and `RequestsService.createRequest()`. When Jellyfin is disabled or unreachable, preserve the existing fail-open local fallback behavior.

4. **Settings -> Jellyfin UI (`web/src/app/core/models.ts`, `web/src/app/core/settings-payload.ts`, `web/src/app/features/settings/settings.component.ts`):**
   - Add an **Availability Visibility (Hide Existing Media)** section to the Jellyfin settings tab containing:
     - **Hidden Jellyfin Libraries:** A **Load Libraries** action calling `POST /api/jellyfin/libraries` (using unsaved URL/API key inputs when typed, or stored credentials otherwise), library checkboxes where checked means excluded/hidden, and removable badges for previously saved excluded library IDs before libraries are loaded (or if a saved ID no longer exists in Jellyfin).
     - **Hidden Jellyfin Tags:** A tag input supporting `Enter`, comma-separated entry, and an **Add** button, paired with removable tag chips.
   - Wire both fields cleanly through `settings-payload.ts` (`normalizeExcludedLibraryIds`, `normalizeExcludedTags`, `buildJellyfinUpdatePayload`) into `PUT /api/settings`.

## Why

- **Selective privacy and library separation:** Media servers often contain separate libraries (e.g., personal archives, kids profiles, or separate quality tiers) or tagged items that admins do not want surfaced as `In Jellyfin` or blocking normal users from submitting requests in `bro-watch`.
- **Accurate multi-library semantics:** Querying included libraries via `ParentId` guarantees that an item stored only in a hidden library is excluded while a title intentionally present in both a hidden library and a visible library remains accurately detected.
- **No accidental local-history leaks:** Because `bro-watch` normally merges Jellyfin availability with locally completed `request_items`, hiding a previously fulfilled title via library or tag rules requires suppressing local fallback specifically when Jellyfin confirms the item exists only behind active exclusion filters—without breaking fail-open behavior when Jellyfin is disabled or offline.
- **Immediate admin feedback:** Invalidating the shared Jellyfin cache on `PUT /api/settings` and encoding filter state in cache keys ensures visibility changes apply immediately without waiting for TTL expiration.

## Alternatives considered

- **Filtering items client-side by `Path` prefix instead of `ParentId` queries** — Rejected: Jellyfin virtual folder paths can differ from item paths across symlinks, multiple folders per library, or mount aliases, whereas querying included virtual folders via `ParentId` relies on Jellyfin's authoritative library membership.
- **Disabling local `request_items` merging altogether whenever any exclusion rule is configured** — Rejected: titles newly downloaded via `bro-watch` that Jellyfin has not yet indexed would prematurely disappear from availability checks even when they do not belong to any hidden library or carry any hidden tag.
- **Requiring admins to save credentials before listing libraries** — Rejected: supporting optional unsaved credentials on `POST /api/jellyfin/libraries` matches `POST /api/settings/test-jellyfin` and lets admins configure URL, API key, and hidden libraries in a single pass.

## Consequences

- `GET /api/library/availability/:imdbId` keeps its exact five-field response shape (`imdbId`, `inLibrary`, `movieAvailable`, `episodes`, `source`) for full backwards compatibility while using the internal filter-aware evaluation result.
- `RequestsService.createRequest()` uses `evaluateJellyfinAvailability()` so hidden titles are neither shown as `In Jellyfin` nor skipped under `skippedLibraryCount` for normal users.
- Admins can manage hidden libraries and tags directly in Settings without exposing write-only Jellyfin API keys back to the browser.

## References

- GitHub Issue: `https://github.com/LTY526/bro-watch/issues/17`
- Prior Jellyfin ADR: `docs/decisions/0004-filesystem-downloader-jellyfin.md`
- Spec: `docs/specs/t09-jellyfin-availability-filters.md`
