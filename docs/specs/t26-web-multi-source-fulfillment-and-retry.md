# t26-web-multi-source-fulfillment-and-retry

- **Issue:** https://github.com/LTY526/bro-watch/issues/69
- **Depends on:**
  - `docs/specs/t24-backend-openlist-direct-urls-and-episode-mapper.md` (`T01`)
  - `docs/specs/t25-web-openlist-settings.md` (`T02`)
- **Scope:** Web UI (`web/`) only

## Goal

Add a modular multi-source fulfillment switcher (**AIOStreams** | **OpenList** | **Direct URLs**) inside the Admin Source Picker, an interactive OpenList Cloud Drive folder browser, a Direct URLs paste editor with optional headers, explicit **Probe URLs**, and missing-extension warnings, a shared **Episode Mapper** (`Video`, paired/standalone `Subtitle`, and `Uncategorized` extras), and Downloads Queue provider/extra badges plus a **Retry with Fresh URL** modal for `direct_url` downloads.

## Architecture & Contracts

### 1. Core Models (`web/src/app/core/models.ts`)

- Additive external source DTOs aligned 1:1 with `server/src/routes/openlist.ts`, `external-sources.ts`, `downloads.ts`, `requests.ts`, and `files.ts`:
  - `DownloadSourceProvider` (`'aiostreams' | 'openlist' | 'direct_url'`), `DownloadFileRole` (`'video' | 'uncategorized'`), `DownloadSourceRef` (`{ kind: 'openlist'; path: string }`), `ExternalSubtitleInput`.
  - `OpenListEntryDTO`, `OpenListListRequest`, `OpenListListResponse`.
  - `EpisodeMapRequest`, `EpisodeMapResponse`, `MappedEpisodeItem`, `UrlProbeRequest`, `UrlProbeResponse`, `StandaloneExternalSubtitlesRequest`, `StandaloneExternalSubtitlesResponse`.
- Updated payloads (`V10`, `V11`):
  - `EnqueueDownloadPayload.sourceUrl` and `FulfillStreamPayload.url` are optional and omitted whenever `sourceRef` is provided.
  - `externalSubtitles` sits on `FulfillDispositionPayload` (alongside `subtitles`) and `EnqueueDownloadPayload`, never on `FulfillStreamPayload`.
  - `fileRole` sits on `EnqueueDownloadPayload` and `PreviewPathPayload`, never on `FulfillStreamPayload`.
  - `DownloadDTO` includes additive `sourceProvider`, `fileRole`, and `destinationBaseDir`.
  - `RetryDownloadPayload` includes additive `skipRedirectResolve` and `splitOverride`.

### 2. Pure Utilities (`web/src/app/features/title/external-fulfillment.utils.ts`)

- `parseDirectUrlLines` parses `url` and `filename | url` lines, extracts filenames and dot extensions, and detects extensionless links (`directUrlNeedsVideoExtensionWarning`).
- `parseHeaderLines` merges optional `User-Agent`, `Cookie`, `Referer`, and custom `Header-Name: value` lines with strict header name validation.
- `chunkProbeUrlItems` chunks `POST /api/external/probe-urls` batches to `<= 50` items without `skipRedirectResolve`.
- `buildEpisodeMapRequest` builds strict `EpisodeMapRequest` payloads (clamping movie `-1/-1` request item coordinates to `0/0` and mapping `episodeTitle` to `title`).
- `partitionExternalMapperSubmission` validates targets and partitions kept rows:
  - Kept `video` rows with matching eligible `requestItemId` in Request mode route to `POST /api/requests/:id/fulfill` with paired `externalSubtitles` on the disposition (`V11`).
  - Remaining eligible request items receive `{ action: 'pending' }` only when at least one actionable request-item disposition exists; when zero actionable dispositions exist, `fulfillPayload` is `null` and `POST /api/requests/:id/fulfill` is skipped (`V13`).
  - Unmatched/direct `video` rows and kept `uncategorized` rows (`fileRole: 'uncategorized'`, `season: null`, `episode: null`, never carrying subtitles) route to `POST /api/downloads` (`D14`).
  - Unpaired kept `subtitle` rows route to `POST /api/external/subtitles` (`D15`).
  - Removed rows are omitted completely; OpenList stays strictly read-only (`D13`).
- `buildDirectUrlRetryPayload` validates replacement HTTP(S) URLs and optional headers into a strict `RetryDownloadPayload`.

### 3. Modular UI Components (`web/src/app/features/title/`)

- **`OpenListBrowserComponent` (`openlist-browser.component.ts`):** Shows a Settings link when OpenList is disabled/unconfigured; otherwise browses via `POST /api/openlist/list` with breadcrumbs, parent navigation, refresh (`refresh: true`), role badges (`VIDEO`, `SUBTITLE`, `EXTRA`), quick-select helpers, and cross-folder multi-select.
- **`DirectUrlsInputComponent` (`direct-urls-input.component.ts`):** Multiline URL paste editor, collapsible optional headers, `skipRedirectResolve` toggle (default on), explicit-only **Probe URLs** button (`D10`), and missing-extension warning with per-row container dropdown (`.mp4`, `.mkv`, `.webm`, `.mov`, `.ts`, `.avi`).
- **`ExternalEpisodeMapperComponent` (`external-episode-mapper.component.ts`):** Calls `POST /api/external/map-episodes`; renders role selector (`Video`, `Subtitle`, `Uncategorized`), `seasonHint` and `episodeOffset` controls with **Re-map**, per-row episode preset + season/episode inputs, subtitle language selector + `PAIRED` / `STANDALONE` badges, `Download to directory` vs `Remove` toggle for uncategorized files, Jellyfin/active-download badges, destination root presets + folder browser, and live `POST /api/files/preview-path` previews (passing `fileRole: 'uncategorized'` for kept extras per `V10`).
- **`SourcePickerComponent` (`source-picker.component.ts`):** Adds the 3-tab source switcher (`AIOStreams` | `OpenList` | `Direct URLs`) while preserving existing AIOStreams single/batch flows, `expectedVersion`, `Idempotency-Key`, direct-download tracking, and reactive `409 DESTINATION_EXISTS` collision retries (including partial-step tracking for external plans).

### 4. Downloads Queue (`web/src/app/features/downloads/downloads.component.ts`)

- Displays `OpenList`, `Direct URL`, and `Extra` badges alongside status badges.
- Keeps one-click auto-retry for `aiostreams` and `openlist` (lazy re-resolve on dispatch).
- Opens a **Retry with Fresh URL** modal for failed/cancelled `direct_url` downloads with replacement URL, optional headers, and `skipRedirectResolve` (default on) calling `POST /api/downloads/:id/retry`.

## Verification

- `cd web && bun test`
- `cd web && bunx --bun tsc -p tsconfig.spec.json --noEmit`
- `cd web && bun run build`
