# t10-title-credits-people-and-search-persistence

- **GitHub Issue:** `https://github.com/LTY526/bro-watch/issues/18`
- **ADR:** `docs/decisions/0010-title-credits-people-and-search-persistence.md`
- **Depends on:** `T03` (`docs/specs/t03-cinemeta-aiostreams-batch-matcher.md`), `T07` (`docs/specs/t07-webui-media-requests-downloads.md`)

## Goal

Enrich Title Detail (`/title/:type/:id`) with full Cinemeta metadata and clickable Cast & Crew credits that open Search showing each person's movies and TV series, and persist Search query, filter chip, loaded results, and scroll position across both in-app Back navigation and browser/iOS swipe-back.

## Acceptance criteria

- [ ] `CatalogMetaDTO` in `server/src/services/cinemeta.ts` and `web/src/app/core/models.ts` exposes `cast: string[]`, `directors: string[]`, `writers: string[]`, `runtime: string | null`, `country: string | null`, `awards: string | null`, and `imdbRating: string | null`.
- [ ] `CinemetaService.getTitleMeta` extracts `cast`, `directors`, and `writers` from both direct fields (`cast`, `director`/`directors`, `writer`/`writers` as arrays or comma-separated strings) and `meta.links` (`category` matching cast/actor/director/writer case-insensitively), trimming whitespace, deduplicating case-insensitively while preserving order, and returning empty arrays or `null` cleanly when absent.
- [ ] `SearchStateService` (`web/src/app/core/search-state.service.ts`) persists active search state (`query`, `type`, `person`, `results`, `availabilityByImdb`, `hasSearched`, `scrollY`) plus a bounded LRU cache keyed by `${type}::${query.toLowerCase()}`, supporting multi-hop back navigation (`Search -> Title -> Person Search -> Second Title -> Back -> Back`) and clean clearing.
- [ ] `SearchComponent` synchronizes state with URL query params (`/search?q=...&type=all|movie|series&person=...`), uses `replaceUrl: true` while typing or toggling filters, restores cached results and `scrollY` immediately on back-navigation or sidebar re-entry without a blank flash, resets cleanly via the Clear (`×`) button, and renders a dismissible `Credits: <Person> ×` banner when `person` is active while keeping `All` / `Movies` / `TV Series` filter chips functional.
- [ ] `TitleComponent` upgrades **Back to Search** to call `Location.back()` when entered from `/search` (matching browser/iOS swipe-back) or fall back to navigating to `/search` with saved query params otherwise.
- [ ] `TitleComponent` renders IMDb rating, runtime, year, genres, country, awards (when present), and a responsive **Cast & Crew** card with grouped clickable buttons/chips for **Directors**, **Writers**, and **Cast** navigating to `/search?q=<name>&type=all&person=<name>`.
- [ ] All metadata, awards, country, and credit names render strictly via Angular `{{ }}` interpolation (zero `[innerHTML]`), and zero forbidden external-UI or piracy-adjacent branding appears anywhere in code, docs, UI copy, commits, or PRs (`C10`).
- [ ] Backend and frontend unit tests, TypeScript checks, and Angular production build all pass (`cd server && bun test`, `cd server && bun run typecheck`, `cd web && bun test`, `cd web && bunx --bun tsc -p tsconfig.spec.json --noEmit`, `cd web && bunx --bun ng build`).

## Scope-out

- Dedicated person biography pages or external person-metadata providers (Cinemeta search is used directly with zero extra API keys).
- Jellyfin availability filter chips on Search (tracked separately under `T09` / `#17`).
