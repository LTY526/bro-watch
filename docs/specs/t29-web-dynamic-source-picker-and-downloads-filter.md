# t29-web-dynamic-source-picker-and-downloads-filter

- **Issue:** https://github.com/LTY526/bro-watch/issues/75
- **Depends on:** `docs/specs/t27-backend-provider-registry-and-limits.md` (`T01`), `docs/specs/t28-web-dynamic-provider-settings.md` (`T02`)
- **Scope:** Web UI (`web/`) and docs only (`server/` untouched)

## Goal

Refactor the Web UI **Source Picker** and **Downloads** pages to consume the backend's `FulfillmentProviderRegistry` via `GET /api/providers`, eliminating hardcoded 3-tab source switching, hiding disabled or unconfigured providers automatically, generalizing `remote_browser` and `url_paste` archetypes for arbitrary future providers, and adding a dynamic provider filter bar with metadata-driven badges and retry controls on Downloads.

## Behavior and contracts

### 1. Generalized External Utilities and Source Sub-Components

- **`web/src/app/features/title/external-fulfillment.utils.ts`**
  - Widens `ExternalSourceCandidate.sourceProvider` and `EditableExternalMapperRow.sourceProvider` to `DownloadSourceProvider` (`string`).
  - Parameterizes `buildOpenListCandidates(entries, providerId = 'openlist')` and `buildDirectUrlCandidates(entries, { ..., providerId })` so any `remote_browser` or `url_paste` provider stamps its own `sourceProvider` and `sourceRef: { kind: providerId, path }`.
  - Generalizes `buildExternalSubtitleInput()` and `partitionExternalMapperSubmission()` to preserve any valid `{ kind, path }` `sourceRef` instead of hardcoding `kind === 'openlist'`.
  - Adds metadata-driven presentation, filter, and retry helpers: `normalizeDownloadSourceProvider`, `formatFallbackProviderLabel`, `resolveProviderIconName`, `resolveProviderAccentBadgeClasses`, `resolveDownloadProviderBadge` (honoring `showBadge` with clean fallback formatting for unknown historical provider IDs; `V16`), `resolveDownloadRetryStrategy`, `resolveDownloadRetryButtonLabel`, and `buildDownloadsProviderFilterOptions`.
- **`web/src/app/features/title/openlist-browser.component.ts`**
  - Replaces `openlistEnabled` / `openlistUrl` inputs with `provider: FulfillmentProviderDTO` (`V10`).
  - Browses `provider().endpoints.browse` directly via `this.api.post(...)` (`V10`) and emits candidates stamped with `provider().id`.
  - Resets `currentPath` to `'/'`, clears `entries`, `selectedByPath`, `filterQuery`, and `errorMessage`, invalidates in-flight browse/loadMore sequences, and browses the new provider's `endpoints.browse` whenever `provider().id` changes (`V14`).
- **`web/src/app/features/title/direct-urls-input.component.ts`**
  - Accepts `provider: FulfillmentProviderDTO`, probes `provider().endpoints.probe` directly via `this.api.post(...)` when available, resets draft state on `provider().id` changes, and stamps candidates with `provider().id`.
- **`web/src/app/features/title/external-episode-mapper.component.ts`**
  - Generalizes the uncategorized removal note from OpenList-specific wording to remote source files.

### 2. Dynamic Source Picker (`web/src/app/features/title/source-picker.component.ts`)

- Loads `GET /api/providers` on open via `this.api.get<ProvidersResponse>('/api/providers')` alongside `GET /api/settings` for naming/destination defaults (`V10`).
- Computes `availableProviders = sortProvidersByOrder(providers).filter(p => p.enabled && p.configured)` and renders a horizontally scrollable pill tab bar (`overflow-x-auto no-scrollbar`), automatically hiding disabled or unconfigured providers (`D02`, `D12`).
- Defaults `activeProviderId` to the first provider in `availableProviders`.
- Calls `loadAnchorStreams()` lazily via `ensureAnchorStreamsLoadedIfNeeded()` whenever a `uiKind === 'stream_search'` provider becomes active (on initial open or on later tab switches when streams have not yet been loaded for the current `(mediaType, imdbId, season, anchor)` context; `V14`). Never fires `GET /api/streams/...` when `stream_search` is disabled, unconfigured, or not selected.
- Dispatches UI archetype dynamically by `activeProvider.uiKind`:
  - `'stream_search'` → existing stream search, batch review, destination & naming, and optional OpenSubtitles attachment panel (**in-picker OpenSubtitles attachment remains scoped to `stream_search`**; `V15`).
  - `'remote_browser'` → `<app-openlist-browser [provider]="currentProvider" />` → `<app-external-episode-mapper />`.
  - `'url_paste'` → `<app-direct-urls-input [provider]="currentProvider" />` → `<app-external-episode-mapper />`.
- When `availableProviders.length === 0`, renders a clear empty state with a link to **Admin → Settings → Providers** (`/settings`) while keeping in-picker **Mark Fulfilled Externally** and **Reject with Reason** actions available whenever `context.requestId != null` (`V15`).

### 3. Dynamic Downloads Filter, Uniform Badges, and Metadata Retry (`web/src/app/features/downloads/downloads.component.ts`, `web/src/app/core/downloads-store.service.ts`)

- Loads `GET /api/providers` once on mount via `this.api.get('/api/providers')` (`V10`) to build a provider metadata map (`id -> FulfillmentProviderDTO`).
- Renders a dynamic scrollable provider filter bar (`All` plus all registered providers in `order` plus any unknown `sourceProvider` present in active transfers) below the **Active Queue | History** tabs (`D11`, `D12`).
- **Active tab:** filters `store.activeDownloads()` client-side with per-provider active count pills. Keeps `QueueStateService` (navbar Active badge) bound to the **unfiltered** active total while updating in-page `Active Queue (N)` and `History (M)` labels to reflect the selected provider filter (`V13`).
- **History tab:** passes `sourceProvider` on `GET /api/downloads?status=completed,failed,cancelled&sourceProvider=<id>&page=1&pageSize=20` (omitting `sourceProvider` for `All`), resets `historyPage` to `1`, and refreshes `historyTotal` immediately on provider filter changes even while viewing the Active tab (`V13`).
- Triggers `scheduleDownloadsHistoryRefresh()` on `download.queued` SSE events in `DownloadsStoreService` so retried failed/cancelled items leave History immediately (`V13`).
- Renders provider badges uniformly for all providers with `showBadge: true` (including `AIOStreams`, `OpenList`, `Direct URL`, and any future provider) using metadata `shortLabel`, `icon`, and `accentToken`, with clean fallback formatting for unknown historical provider IDs (`V16`).
- Drives **Retry with Fresh URL** modal gating (`retryStrategy === 'fresh_url_required'`) and one-click retry labels/toasts (`auto_resolve_ref`, `auto_refetch_stream`) from provider metadata (`V16`).

## Acceptance criteria

- [x] Source Picker displays only `enabled && configured` providers dynamically from `GET /api/providers`, defaults to the first enabled provider, and never fires `GET /api/streams/...` when AIOStreams is disabled or not selected.
- [x] A synthetic 4th provider (`webdav`, `uiKind: 'remote_browser'`, custom `endpoints.browse`) renders in Source Picker, browses its endpoint, maps episodes, and submits downloads with zero changes to `SourcePickerComponent`.
- [x] Downloads page displays a dynamic scrollable provider filter bar (`All` plus registered providers plus unknown active providers) across Active (client-filtered, navbar badge unaffected) and History (server-filtered via `?sourceProvider=` with page reset to 1).
- [x] Provider badges, icons, accent styles, and Fresh URL retry modal gating on Downloads cards are driven by `FulfillmentProviderDTO` metadata (`showBadge`, `retryStrategy`) with clean fallback for unknown provider IDs.
- [x] `cd web && bun test && bunx --bun tsc -p tsconfig.spec.json --noEmit && bun run build` exits `0` with zero `server/` edits.

## Out of scope

- Backend provider registry and scheduler (`T01`, PR #72).
- Admin Settings dynamic provider UI (`T02`, PR #74).
- iOS dynamic provider settings, Source Picker, and Downloads filter (`T04`, `T05`).
