# t09-jellyfin-availability-filters

- **Issue:** `https://github.com/LTY526/bro-watch/issues/17`
- **ADR:** `docs/decisions/0009-jellyfin-availability-filters.md`
- **Depends on:** `T04` (`docs/specs/t04-filesystem-downloader-jellyfin.md`), `T05` (`docs/specs/t05-requests-workflow-and-lifecycle.md`), `T06` (`docs/specs/t06-webui-shell-auth-admin.md`)

## Goal

Fix Jellyfin 10.10/10.11 library availability detection by replacing `AnyProviderIdEquals` with a short-TTL cached Jellyfin Library IMDb Index, run availability checks whenever Jellyfin URL and API key are configured, and allow administrators to exclude specific Jellyfin libraries (`jellyfinExcludedLibraryIds`) and/or Jellyfin item tags (`jellyfinExcludedTags`) from `In Jellyfin` badges and normal-user already-owned request skipping.

## Acceptance criteria

- [ ] `server/src/routes/settings.ts` persists `jellyfinExcludedLibraryIds: string[]` (default `[]`, trimmed, non-empty, deduplicated) and `jellyfinExcludedTags: string[]` (default `[]`, trimmed, lowercased, non-empty, deduplicated) in `RawSettings`, `PublicSettings`, Zod validation, `GET /api/settings`, and `PUT /api/settings`.
- [ ] Saving Jellyfin settings (including `jellyfinExcludedLibraryIds` or `jellyfinExcludedTags`) via `PUT /api/settings` or completing a download (`download.completed`) immediately invalidates the Jellyfin library IMDb index, unscoped presence cache, per-series episode cache, and virtual-folders cache.
- [ ] `server/src/services/jellyfin.ts` implements `listJellyfinLibraries(db, candidate?, options?)` calling Jellyfin `GET /Library/VirtualFolders` and normalizing `{ id, name, collectionType, locations }`.
- [ ] `server/src/routes/jellyfin.ts` and `server/src/index.ts` expose admin-only `GET /api/jellyfin/libraries` (saved credentials) and `POST /api/jellyfin/libraries` (optional unsaved `{ jellyfinUrl?, jellyfinApiKey? }` candidate without persistence), returning `200 { libraries }`, `400`/`502` with redacted error messages on errors, `401` unauthenticated, and `403` for normal users.
- [ ] `checkJellyfinAvailability()` never sends `AnyProviderIdEquals`; instead it builds a short-TTL (~120s) cached, paginated (`StartIndex`/`Limit=1000`) Jellyfin Library IMDb Index from `GET /Items` with `Fields=ProviderIds,Tags,Path`, matching `ProviderIds` IMDb keys case-insensitively (`Imdb`, `imdb`, bare numeric IDs) and coalescing concurrent in-flight index builds.
- [ ] `checkJellyfinAvailability()` runs whenever `jellyfinUrl` and `jellyfinApiKey` are saved (even if the `jellyfinEnabled` Auto Library Refresh toggle is `false`), while `jellyfinEnabled` continues to control automatic post-download library refresh notifications.
- [ ] Per-series episodes are fetched via `GET /Items?ParentId=<seriesId>&Recursive=true&IncludeItemTypes=Episode&Fields=Tags` (paginated, cached per `seriesId` + excluded tags for 60s) and exclude episodes carrying any tag in `jellyfinExcludedTags`.
- [ ] Tag exclusion matches case-insensitively against Movie, Series, and Episode `Tags`; when a Series has an excluded tag, the entire series and all of its episodes are excluded.
- [ ] Library exclusion queries only included virtual folders via `ParentId`; when all libraries are excluded, Jellyfin returns zero visible items; when a title exists in both an excluded library and an included library, it remains visible via the included library.
- [ ] Hidden-item leak prevention ensures that when Jellyfin confirms matching item(s) exist for `imdbId` and all matching items were filtered out by `jellyfinExcludedLibraryIds` or `jellyfinExcludedTags`, neither `checkJellyfinAvailability()` nor `RequestsService.createRequest()` leaks the title back via local `request_items` (`status = 'available'`), while preserving fail-open local fallback when Jellyfin is unconfigured or unreachable.
- [ ] Normal users can submit requests for titles hidden via excluded libraries or excluded tags without being blocked/skipped under `skippedLibraryCount`.
- [ ] Settings -> Jellyfin UI (`web/src/app/core/models.ts`, `web/src/app/core/settings-payload.ts`, `web/src/app/features/settings/settings.component.ts`) provides an **Availability Visibility (Hide Existing Media)** section with **Load Libraries** (`POST /api/jellyfin/libraries`), library exclusion checkboxes, saved excluded-ID display/removal before loading, and tag input + removable chips wired cleanly to `PUT /api/settings`, plus a calm neutral informational tip for auto library refresh path mapping (no amber warning alert).
- [ ] Backend tests (`server/tests/jellyfin.test.ts`, `server/tests/settings.test.ts`, `server/tests/requests.test.ts`) and frontend tests (`web/src/app/core/settings-payload.spec.ts`) cover the cached IMDb index, pagination, case-insensitive `ProviderIds` matching, availability with `jellyfinEnabled: false`, exclusion rules, RBAC, redaction, cache invalidation (`PUT /api/settings` & `download.completed`), request creation, and serialization; `cd server && bun test`, `cd server && bun run typecheck`, `cd web && bun test`, `cd web && bunx --bun tsc -p tsconfig.spec.json --noEmit`, and `cd web && bunx --bun ng build` all exit `0`.

## Scope-out

- Modifying Jellyfin server permissions, libraries, or item metadata directly on the Jellyfin server.
- Per-user visibility rules (exclusions apply globally across `bro-watch` availability checks).
- Catalog search or title credits persistence (`T10`).
