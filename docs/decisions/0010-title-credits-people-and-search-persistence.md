# 0010: Title Credits, Clickable People Filmography & Persistent Search Navigation

## Decision

Extend `bro-watch`'s catalog metadata pipeline, Title Detail view, and Search navigation with full Cinemeta credits/metadata, one-tap person filmography browsing, and persistent search state across back-navigation:

1. **Extended Cinemeta Metadata Parsing (`server/src/services/cinemeta.ts`):**
   - Extend `CatalogMetaDTO` with:
     - `cast: string[]`
     - `directors: string[]`
     - `writers: string[]`
     - `country: string | null`
     - `awards: string | null`
     - `runtime: string | null` (retained and normalized)
     - `imdbRating: string | null` (normalized for both string and numeric payloads)
   - Extract credits safely from both direct Cinemeta fields (`cast`, `director`/`directors`, `writer`/`writers` — accepting both string arrays and comma-separated strings) and `meta.links` entries whose `category` matches `cast`/`actor`/`actors`, `director`/`directors`, or `writer`/`writers` case-insensitively.
   - Normalize whitespace, strip control characters, and deduplicate names case-insensitively while preserving first-seen order and casing. Return empty arrays (`[]`) or `null` gracefully when fields are absent.

2. **Persistent Search State & URL Synchronization (`web/src/app/core/search-state.service.ts`, `web/src/app/features/search/search.component.ts`):**
   - Introduce root-provided `SearchStateService` storing the active search snapshot (`{ query, type, person, results, availabilityByImdb, hasSearched, scrollY }`), a bounded LRU cache keyed by `${type}::${query.toLowerCase()}`, and a shared bounded library-availability cache across searches.
   - Synchronize `SearchComponent` with URL query parameters (`/search?q=...&type=all|movie|series&person=...`):
     - Typing or switching media-type chips updates query params using `replaceUrl: true` so intermediate edits do not pollute browser history.
     - Clicking a person chip from Title Detail pushes a new history entry (`/search?q=<name>&type=all&person=<name>`) so stepping backward returns cleanly through each visited title and search.
     - Entering `/search` reads query parameters first; entering bare `/search` (such as from the sidebar or mobile tab strip) restores the last active `SearchStateService` state unless the user explicitly cleared search via the `×` button.
     - When cached results exist for `(query, type)`, `SearchComponent` renders them immediately with zero blank flash and restores `scrollY` once layout settles.
   - When `person` is active, display a crisp dismissible credits banner (`Credits: <Person> ×`) while preserving `All` / `Movies` / `TV Series` filtering.
   - Clear `SearchStateService` on sign-out so cached search results never persist across user sessions.

3. **Rich Title Detail, Clickable Credits & Seamless Back-Navigation (`web/src/app/features/title/title.component.ts`):**
   - Upgrade **Back to Search** so when Title Detail was entered from `/search` (tracked via router navigation state), it invokes `Location.back()`, keeping browser history clean and matching browser Back / iOS swipe-back behavior; when entered directly or from another section (such as `/requests`), it navigates to `/search` with the last saved query params (or bare `/search`).
   - Enrich the Title Detail hero metadata strip with IMDb rating (`★`), runtime, year, genres, country, and a subtle awards row when available.
   - Add a responsive **Cast & Crew** card grouping clickable **Directors**, **Writers**, and **Cast** chips. Selecting any person navigates to `/search` with `{ q: personName, type: 'all', person: personName }` to browse that person's movies and TV series using Cinemeta's native search endpoint with zero additional API keys.
   - Render all untrusted Cinemeta strings strictly via Angular `{{ }}` interpolation (zero `[innerHTML]`).

## Why

- **Zero extra upstream dependencies:** Live Cinemeta already returns `cast`, `director`, `writer`, `links`, `runtime`, `imdbRating`, `country`, and `awards` on `/meta/<type>/<imdbId>.json` and natively supports person filmography queries on `/catalog/{movie,series}/top/search=<Person>.json`.
- **Instant multi-hop navigation:** Combining URL query parameters with an in-memory LRU cache in `SearchStateService` ensures both single-hop (`Search -> Title -> Back`) and multi-hop (`Search -> Title -> Click Person -> Second Title -> Back -> Back`) flows restore results, filter chips, and scroll position without blank flashes or redundant network requests.
- **Safety & hygiene (`C10`):** Strict Angular interpolation prevents XSS from upstream metadata, while clearing search state on logout isolates sessions cleanly.

## Alternatives considered

- **Angular `RouteReuseStrategy` for keeping `SearchComponent` mounted** — Rejected: adds router lifecycle complexity, does not naturally handle distinct history entries for a regular search vs. a person filmography search (`Search A -> Title 1 -> Person Search B -> Title 2`), and interacts poorly with query-param-driven back-navigation.
- **External people-metadata API (e.g., TMDB)** — Rejected: requires API keys and extra configuration when Cinemeta already provides credits and person search natively.

## Consequences

- `CatalogMetaDTO` in both `server/src/services/cinemeta.ts` and `web/src/app/core/models.ts` gains `cast`, `directors`, `writers`, `country`, and `awards` fields (additive, backward-compatible).
- `SearchStateService` is introduced under `web/src/app/core/` and cleared on logout in `ShellComponent`.
- Unit tests cover Cinemeta credit/metadata parsing (arrays, comma strings, `links` merging, deduplication, nulls), `SearchStateService` LRU caching & multi-hop scroll restoration, query-param parsing, and person-chip navigation helpers.

## References

- GitHub Issue: `https://github.com/LTY526/bro-watch/issues/18`
- Related ADRs: `docs/decisions/0003-cinemeta-aiostreams-batch-matcher.md`, `docs/decisions/0007-webui-media-requests-downloads.md`
