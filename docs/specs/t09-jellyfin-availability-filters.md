# t09-jellyfin-availability-filters

- **Issue:** `https://github.com/LTY526/bro-watch/issues/17`
- **ADR:** `docs/decisions/0009-jellyfin-availability-filters.md`
- **Depends on:** `T04` (`docs/specs/t04-filesystem-downloader-jellyfin.md`), `T05` (`docs/specs/t05-requests-workflow-and-lifecycle.md`), `T06` (`docs/specs/t06-webui-shell-auth-admin.md`)

## Goal

Allow administrators to hide existing Jellyfin movies and shows from `bro-watch`'s `In Jellyfin` availability badges and normal-user already-owned request skipping by excluding specific Jellyfin libraries (`jellyfinExcludedLibraryIds`) and/or Jellyfin item tags (`jellyfinExcludedTags`).

## Acceptance criteria

- [ ] `server/src/routes/settings.ts` persists `jellyfinExcludedLibraryIds: string[]` (default `[]`, trimmed, non-empty, deduplicated) and `jellyfinExcludedTags: string[]` (default `[]`, trimmed, lowercased, non-empty, deduplicated) in `RawSettings`, `PublicSettings`, Zod validation, `GET /api/settings`, and `PUT /api/settings`.
- [ ] Saving Jellyfin settings (including `jellyfinExcludedLibraryIds` or `jellyfinExcludedTags`) via `PUT /api/settings` immediately invalidates the Jellyfin availability cache and virtual-folders cache.
- [ ] `server/src/services/jellyfin.ts` implements `listJellyfinLibraries(db, candidate?, options?)` calling Jellyfin `GET /Library/VirtualFolders` and normalizing `{ id, name, collectionType, locations }`.
- [ ] `server/src/routes/jellyfin.ts` and `server/src/index.ts` expose admin-only `GET /api/jellyfin/libraries` (saved credentials) and `POST /api/jellyfin/libraries` (optional unsaved `{ jellyfinUrl?, jellyfinApiKey? }` candidate without persistence), returning `200 { libraries }`, `400`/`502` with redacted error messages on errors, `401` unauthenticated, and `403` for normal users.
- [ ] `checkJellyfinAvailability()` encodes `jellyfinExcludedLibraryIds` and `jellyfinExcludedTags` into its cache key, requests `Fields=ProviderIds,Tags,Path` on `/Items` (and `Fields=Tags` on episode queries), and caches virtual folders with a short TTL.
- [ ] Tag exclusion matches case-insensitively against Movie, Series, and Episode `Tags`; when a Series has an excluded tag, the entire series and all of its episodes are excluded.
- [ ] Library exclusion queries only included virtual folders via `ParentId`; when all libraries are excluded, Jellyfin returns zero visible items; when a title exists in both an excluded library and an included library, it remains visible via the included library.
- [ ] Hidden-item leak prevention ensures that when Jellyfin confirms matching item(s) exist for `imdbId` and all matching items were filtered out by `jellyfinExcludedLibraryIds` or `jellyfinExcludedTags`, neither `checkJellyfinAvailability()` nor `RequestsService.createRequest()` leaks the title back via local `request_items` (`status = 'available'`), while preserving fail-open local fallback when Jellyfin is disabled or unreachable.
- [ ] Normal users can submit requests for titles hidden via excluded libraries or excluded tags without being blocked/skipped under `skippedLibraryCount`.
- [ ] Settings -> Jellyfin UI (`web/src/app/core/models.ts`, `web/src/app/core/settings-payload.ts`, `web/src/app/features/settings/settings.component.ts`) provides an **Availability Visibility (Hide Existing Media)** section with **Load Libraries** (`POST /api/jellyfin/libraries`), library exclusion checkboxes, saved excluded-ID display/removal before loading, and tag input + removable chips, wired cleanly to `PUT /api/settings`.
- [ ] Backend tests (`server/tests/jellyfin.test.ts`, `server/tests/settings.test.ts`, `server/tests/requests.test.ts`) and frontend tests (`web/src/app/core/settings-payload.spec.ts`) cover all exclusion, RBAC, redaction, cache invalidation, request creation, and serialization behaviors; `cd server && bun test`, `cd server && bun run typecheck`, `cd web && bun test`, `cd web && bunx --bun tsc -p tsconfig.spec.json --noEmit`, and `cd web && bunx --bun ng build` all exit `0`.

## Scope-out

- Modifying Jellyfin server permissions, libraries, or item metadata directly on the Jellyfin server.
- Per-user visibility rules (exclusions apply globally across `bro-watch` availability checks).
- Catalog search or title credits persistence (`T10`).
