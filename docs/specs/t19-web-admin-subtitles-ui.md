# t19-web-admin-subtitles-ui

- **Issue:** https://github.com/LTY526/bro-watch/issues/53
- **Backend Spec:** `docs/specs/t17-opensubtitles-and-subtitle-pipeline.md`
- **Depends on:** `T02` (`d690568`), `T03` (`4d2f10c`)

## Goal

Deliver the admin-only Web UI for OpenSubtitles configuration and testing, standalone Movie and TV Series subtitle discovery/download (single-episode and multi-episode batch match with Daily Quota Guard), optional subtitle search and attachment inside `SourcePickerComponent` (Step 1 single and Step 2 batch review with `subtitleWarnings` feedback), and the admin-only **Find Subtitles** button on `TitleComponent`.

## Implemented Behavior

### Core Models, Settings Payloads, & SSE (`web/src/app/core/`)
- `models.ts`: Added OpenSubtitles settings fields (`hasOpensubtitlesApiKey`, `opensubtitlesUsername`, `hasOpensubtitlesPassword`, `subtitlePreferredLanguages`), `TestOpenSubtitlesPayload` / `OpenSubtitlesTestResult`, subtitle pipeline DTOs (`SubtitleTargetsResponse`, `SubtitleTargetDTO`, `ExistingSidecarSubtitleDTO`, `StagedSubtitleDTO`, `SubtitleCandidateDTO`, `SubtitleSearchRequestPayload`/`Response`, `BatchSubtitleMatchRequestPayload`/`Response`, `SubtitleSelectionInput`, `SubtitleWarningDTO`, `DownloadSubtitleItemPayload`/`Result`, single/batch download responses), and `subtitles` / `subtitleWarnings` extensions on download and request-fulfill DTOs.
- `settings-payload.ts`: Added `DEFAULT_SUBTITLE_PREFERRED_LANGUAGES`, `MAX_SUBTITLE_PREFERRED_LANGUAGES`, `isValidSubtitleLanguageCode()`, `normalizeSubtitlePreferredLanguages()`, `parseSubtitleLanguagesInput()`, `validateOpenSubtitlesDraft()`, `buildOpenSubtitlesUpdatePayload()` (write-only secrets + `clear*` exclusivity), and `buildTestOpenSubtitlesPayload()` (strict 5-field payload matching `POST /api/settings/test-opensubtitles`).
- `downloads-store.service.ts`: Tracks `lastCompletedDownload` (`{ seq, downloadId, imdbId }`) on `download.completed` SSE events by resolving `imdbId` from the active downloads cache before refresh.

### Admin Settings — Subtitles Tab (`web/src/app/features/settings/settings.component.ts`)
- Added an 8th **Subtitles** tab (`hlmTabsContent="subtitles"`, `hlmCard`) matching the exact header, write-only secret input + Clear checkbox + Test Connection + Save spacing of the Jellyfin and Notifications/Email tabs (`D10`).
- Supports `opensubtitlesApiKey` (write-only + clear flag), optional `opensubtitlesUsername` / `opensubtitlesPassword` (write-only + clear flag), preferred language preset chips + custom ISO language entry (`max 20`), `<videoStem>.<lang>.<ext>` / `<videoStem>.2.<lang>.<ext>` naming guidance (`D02`/`D03`), and **Test Connection** against unsaved candidates via `POST /api/settings/test-opensubtitles`.

### Pure Subtitle Utilities & Standalone Modal (`web/src/app/features/title/subtitle-picker.{utils,component,spec}.ts`)
- `subtitle-picker.utils.ts`: Pure helpers mirrored for iOS (`T06`) covering language selection (always keeping >= 1 active), actionable vs unmapped target eligibility and disabled hints, season grouping (Specials last), existing/staged/failed badge aggregation, `download.completed` SSE match detection, strict search/batch-match validation and payload builders, multi-select candidate conversion, per-episode batch swap/skip, Daily Quota Guard evaluation, and `subtitleWarnings` summary formatting.
- `subtitle-picker.component.ts`: Mobile PWA safe-area bottom sheet (`max-h-[min(92dvh,calc(100dvh-env(safe-area-inset-top,0px)-1rem))]`, `pb-safe`, mobile drag handle) and centered desktop modal (`D10`):
  - Displays OpenSubtitles configuration prompt (links to `/settings`) when unconfigured and surfaces `jellyfinWarning` and unmapped `pathResolutionReason` clearly.
  - Supports **Movie** flow and **TV Series** flow (season tabs limited to eligible `downloading` / `jellyfin` / `local` targets, **Single Episode** browse AND **Batch Season Match** with `Select Missing` / `Select All`, per-episode swap dropdowns per language, and **Daily Quota Guard**).
  - Supports editable Search Term + `Match IMDb ID` toggle (default on), language filter chips, candidate metadata (`BEST MATCH`, `TRUSTED`, `HI`, `FORCED`, `AI`/`MT`, download count, rating, FPS, score), single/batch downloads (`POST /api/subtitles/download`, chunked at 50), outcome summary, and automatic targets refresh to update existing/staged badges.

### Source Picker Optional Subtitles (`web/src/app/features/title/source-picker.{component,utils}.ts`)
- Added collapsible **"Also find subtitles (optional)"** section below Destination & Naming:
  - **Step 1 (movies & single episodes):** search with editable term, `Match IMDb ID` toggle, language chips, multi-select candidates attached as `subtitles` on direct `POST /api/downloads` and `POST /api/requests/:id/fulfill`.
  - **Step 2 (multi-episode Batch Review):** toggle batch subtitle matching, choose languages and optional release hint, run per-season `POST /api/subtitles/batch-match`, show per-episode `SUB: ...` badges on review rows, per-episode language swap dropdowns, and **Daily Quota Guard**; attach strictly to `action === 'download'` dispositions.
- Surfaces `subtitleWarnings` from single/batch downloads and request fulfillment via warning toast without losing the primary video queue confirmation toast.

### Title Detail Admin Button (`web/src/app/features/title/title.component.ts`)
- Renders admin-only **Find Subtitles** directly below **Find Sources & Download** with matched widths/heights in both desktop and mobile (`h-11 w-full`) button stacks (`D10`).
- Enabled only when at least one eligible target is returned by `GET /api/subtitles/targets` (disabled with clear movie/series hint otherwise).
- Refreshes targets in `onDownloadCompleted()` and reactively on matching `download.completed` SSE events.
- Non-admins never render the button/modal or trigger `/api/subtitles/targets` requests.

## Verification

- `cd web && bun test`
- `cd web && bunx --bun tsc -p tsconfig.spec.json --noEmit`
- `cd web && bun run build`
