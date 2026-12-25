# t17-opensubtitles-and-subtitle-pipeline

- **ADR:** `docs/decisions/0017-opensubtitles-and-subtitle-pipeline.md`
- **Issue:** https://github.com/LTY526/bro-watch/issues/49
- **Depends on:** `T01` / `t16` (migration `v7`)
- **Consumed by:** Web UI (`T04`) and `bro-watch-ios` (`T06`)

## Goal

Add SQLite migration `v8` (`008_download_subtitles`), admin OpenSubtitles settings and connectivity testing, `SubtitleProvider` + `OpenSubtitlesProvider` with release-token similarity ranking, inverse Jellyfin path mapping and target discovery, strict `<videoStem>.<lang>.<ext>` naming with Jellyfin-safe `<videoStem>.2.<lang>.<ext>` suffixing, sibling `.incomplete/subtitles/<downloadId>/` staging integrated into `DownloadManager`, and optional `subtitles` + `subtitleWarnings` on download and request-fulfill routes.

## API Contracts (Authoritative for `T04` Web UI and `T06` iOS)

All endpoints below require an authenticated admin session (`401` unauthenticated, `403` non-admin).

### 1. Admin Settings & Connectivity Test

- `GET /api/settings` & `PUT /api/settings`:
  - `PublicSettings` fields added:
    - `hasOpensubtitlesApiKey: boolean`
    - `opensubtitlesUsername: string | null`
    - `hasOpensubtitlesPassword: boolean`
    - `subtitlePreferredLanguages: string[]` (default `["en", "zh-cn", "zh-tw"]`)
  - `PUT /api/settings` patch fields added:
    - `opensubtitlesApiKey?: string` (write-only; blank/omitted preserves existing)
    - `clearOpensubtitlesApiKey?: boolean` (mutually exclusive with non-empty `opensubtitlesApiKey`)
    - `opensubtitlesUsername?: string | null`
    - `opensubtitlesPassword?: string` (write-only; blank/omitted preserves existing)
    - `clearOpensubtitlesPassword?: boolean` (mutually exclusive with non-empty `opensubtitlesPassword`)
    - `subtitlePreferredLanguages?: string[]` (each lowercased and validated against `/^[a-z]{2,3}(?:-[a-z0-9]{2,4})?$/`, max 20)
- `POST /api/settings/test-opensubtitles` (mounted before `/api/settings`):
  - Body (optional, strict): `{ opensubtitlesApiKey?, clearOpensubtitlesApiKey?, opensubtitlesUsername?, opensubtitlesPassword?, clearOpensubtitlesPassword? }`
  - Response (`200`): `{ ok: boolean, authenticated?: boolean, remaining?: number, allowedDownloads?: number, userLevel?: string, error?: string }`

### 2. Subtitle Target Discovery

- `GET /api/subtitles/targets?mediaType=movie|series&imdbId=tt...`
  - Response (`200`):
    ```json
    {
      "mediaType": "series",
      "imdbId": "tt9253284",
      "hasConfiguredProvider": true,
      "preferredLanguages": ["en", "zh-cn", "zh-tw"],
      "jellyfinWarning": "optional redacted warning when Jellyfin is unreachable",
      "targets": [
        {
          "targetKey": "series:1:1:path:/media/tv/Andor (2022)/Season 01/Andor - S01E01.mkv",
          "mediaType": "series",
          "imdbId": "tt9253284",
          "season": 1,
          "episode": 1,
          "multiEpisodeRange": { "start": 1, "end": 2 },
          "source": "jellyfin",
          "downloadId": null,
          "downloadStatus": null,
          "videoPath": "/media/tv/Andor (2022)/Season 01/Andor - S01E01.mkv",
          "videoFilename": "Andor - S01E01.mkv",
          "pathResolved": true,
          "pathResolutionReason": null,
          "existingSubtitles": [
            { "filename": "Andor - S01E01.en.srt", "language": "en", "extension": ".srt" }
          ],
          "stagedSubtitles": []
        }
      ]
    }
    ```
  - `source`: `"downloading" | "jellyfin" | "local"`.
  - When a Jellyfin file cannot be mapped into configured `mediaRoots`, it is still returned with `pathResolved: false`, `videoPath: null`, and `pathResolutionReason` (e.g. `"UNMAPPED_JELLYFIN_PATH"`, `"FILE_NOT_FOUND"`).

### 3. Subtitle Search

- `POST /api/subtitles/search`
  - Request body (strict):
    ```json
    {
      "mediaType": "movie",
      "imdbId": "tt1160419",
      "season": 1,
      "episode": 1,
      "query": "optional manual override",
      "matchImdb": true,
      "languages": ["en", "zh-cn"],
      "videoFilename": "optional release/filename used only for ranking"
    }
    ```
  - Response (`200`):
    ```json
    {
      "provider": "opensubtitles",
      "languages": ["en", "zh-cn"],
      "matchImdb": true,
      "queryUsed": null,
      "results": [
        {
          "provider": "opensubtitles",
          "providerFileId": "9001",
          "fileName": "Dune.2021.2160p.WEB-DL.x265-FLUX.en.srt",
          "release": "Dune.2021.2160p.WEB-DL.x265-FLUX",
          "language": "en",
          "extension": ".srt",
          "downloadCount": 1200,
          "rating": 8.5,
          "fromTrusted": true,
          "hearingImpaired": false,
          "foreignPartsOnly": false,
          "aiTranslated": false,
          "machineTranslated": false,
          "fps": 23.976,
          "uploader": "subber",
          "matchScore": 94,
          "bestMatch": true
        }
      ]
    }
    ```

### 4. Multi-Episode Batch Match

- `POST /api/subtitles/batch-match`
  - Request body (strict):
    ```json
    {
      "imdbId": "tt9253284",
      "season": 1,
      "languages": ["en", "zh-cn"],
      "releaseHint": "optional release hint",
      "matchImdb": true,
      "episodes": [
        { "episode": 1, "videoFilename": "Andor.S01E01.1080p.WEB-DL-FLUX.mkv", "targetKey": "..." }
      ]
    }
    ```
  - Response (`200`):
    ```json
    {
      "provider": "opensubtitles",
      "imdbId": "tt9253284",
      "season": 1,
      "languages": ["en", "zh-cn"],
      "results": [
        {
          "episode": 1,
          "targetKey": "...",
          "matchedSubtitle": { "...SubtitleCandidateDTO..." },
          "matchedByLanguage": {
            "en": { "...SubtitleCandidateDTO..." },
            "zh-cn": { "...SubtitleCandidateDTO..." }
          },
          "alternatives": [],
          "error": "optional per-episode error"
        }
      ],
      "totalMatched": 1,
      "quota": { "remaining": 19, "resetTimeUtc": "2026-12-26T00:00:00Z" }
    }
    ```

### 5. Standalone Subtitle Download (Single or Batch)

- `POST /api/subtitles/download`
  - Single item body (strict):
    `{ provider?: "opensubtitles", providerFileId: string | number, language: string, releaseName?: string | null, videoPath?: string, downloadId?: number }`
    - Response (`200`): `{ result: DownloadSubtitleItemResult, quota: SubtitleQuotaInfo }`
  - Batch body (strict): `{ items: DownloadSubtitleItemInput[] }` (1..50 items)
    - Response (`200`): `{ results: DownloadSubtitleItemResult[], warnings: SubtitleWarningDTO[], quota: SubtitleQuotaInfo }`
  - `DownloadSubtitleItemResult`:
    `{ status: "saved" | "staged" | "failed", provider, providerFileId, language, extension?, downloadId?, finalPath?, filename?, stagedPath?, deduplicated?, error?, code? }`
  - Status codes on single-item errors: `400` validation/unconfigured, `403` symlink/traversal escape, `404` missing video/download, `406` quota exceeded, `409` cancelled/failed download or missing completed file, `429` rate limited, `502` upstream error.

### 6. Optional Subtitle Attachments on Downloads & Request Fulfillment

- Shared attachment schema (`subtitles?: SubtitleSelectionInput[]`, max 20):
  `{ provider?: "opensubtitles", providerFileId: string | number, language: string, releaseName?: string | null }`
- `SubtitleWarningDTO`:
  `{ downloadId?: number, requestItemId?: number, provider: string, providerFileId: string, language: string, code: string, message: string }`
- `POST /api/downloads`:
  - Single item returns `{ download, subtitleWarnings? }` (`201`).
  - Batch `{ items }` returns `{ downloads, subtitleWarnings? }` (`201`).
- `POST /api/requests/:id/fulfill`:
  - `dispositions[].subtitles` is allowed only when `action === "download"` (`400` otherwise).
  - Returns `{ request, queuedDownloads, subtitleWarnings? }` (`200`).
  - Subtitles are staged post-commit only for successfully dispatched downloads and never re-staged on `Idempotency-Key` replay; `subtitleWarnings` is persisted into `idempotency_keys`.

## Acceptance Criteria

- [x] OpenSubtitles settings save/preserve/clear/redact secrets and `POST /api/settings/test-opensubtitles` tests saved and unsaved candidates (`R1`).
- [x] `POST /api/subtitles/search` defaults to IMDb lookup, ranks candidates against release tokens, and supports custom `query` + `matchImdb` (`R2`).
- [x] `GET /api/subtitles/targets` merges active/completed downloads and Jellyfin paths mapped via `libraryRoots`, validates confinement + `existsSync`, scans existing sidecars, and degrades gracefully (`R3`).
- [x] Strict `<videoStem>.<lang>.<ext>` naming (`D02`), Jellyfin-safe `<videoStem>.2.<lang>.<ext>` suffix collision (`D03`), allowlisted extensions, and symlink/traversal rejection (`R4`).
- [x] Immediate write + debounced Jellyfin refresh for on-disk videos; sibling `.incomplete/subtitles/<downloadId>/` staging finalized in `finalizeDownload()` and `completeAlreadyMovedRow()`, surviving retries, and cleaned up on cancel / `pollOnce` `removed` / `deleteDownloadHistory()` (`R5`, `D07`).
- [x] Throttled `POST /api/subtitles/batch-match`, plus optional `subtitles` + `subtitleWarnings` on download and fulfill routes without rolling back video queues or re-staging on idempotency replay (`R6`).
- [x] All subtitle endpoints return `401` unauthenticated and `403` for non-admin users.

## Scope-out

- Web UI (`T04`) and iOS (`T06`) client implementations.
- Live OpenSubtitles API key verification (covered via mocked HTTP `fetch` tests; no API key configured locally).
