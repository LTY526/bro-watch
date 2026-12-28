# t25-web-openlist-settings

- **Issue:** https://github.com/LTY526/bro-watch/issues/67
- **Depends on:** `docs/specs/t24-backend-openlist-direct-urls-and-episode-mapper.md` (`T01`)
- **Scope:** Web UI (`web/`) only

## Goal

Add an **OpenList** tab to **Admin Settings** so administrators can configure their OpenList instance (enable toggle, Base URL, write-only static Admin Token with a `Configured` badge and `Clear saved token` option, and `proxy` vs `direct` download mode) and verify connectivity via **Test Connection** showing discovered mounted drives before using OpenList in the fulfillment picker (`T03`).

## Behavior and contracts

### 1. Models (`web/src/app/core/models.ts`)

Add OpenList types matching `server/src/routes/settings.ts` and `server/src/routes/openlist-test.ts`:

- `OpenListDownloadMode = 'proxy' | 'direct'`
- Additive fields on `PublicSettings`:
  - `openlistEnabled: boolean`
  - `openlistUrl: string | null`
  - `hasOpenlistToken: boolean`
  - `openlistDownloadMode: OpenListDownloadMode`
- Additive optional fields on `UpdateSettingsPayload`:
  - `openlistEnabled?: boolean`
  - `openlistUrl?: string | null`
  - `openlistToken?: string`
  - `clearOpenlistToken?: boolean`
  - `openlistDownloadMode?: OpenListDownloadMode`
- `TestOpenListPayload` (`{ openlistUrl?: string | null; openlistToken?: string | null; clearOpenlistToken?: boolean }`)
- `OpenListTestDrive` (`{ name: string; path: string }`)
- `OpenListTestResult` (`{ ok: boolean; drives?: OpenListTestDrive[]; error?: string }`)

### 2. Pure Validation and Payload Builders (`web/src/app/core/settings-payload.ts`)

- `isValidHttpUrl(raw)` and `normalizeOpenListBaseUrl(raw)` validate `http://`/`https://` URLs without line breaks and trim trailing slashes (`null` when blank).
- `validateOpenListDraft(draft)` enforces:
  - Non-empty valid `http://`/`https://` Base URL when `openlistEnabled` is `true`, and valid `http://`/`https://` format whenever a non-empty URL is provided.
  - Admin Token length at most 512 characters when `clearToken` is `false`.
  - Valid `openlistDownloadMode` (`'proxy'` or `'direct'`).
- `validateTestOpenListDraft(draft)` enforces a non-empty valid `http://`/`https://` Base URL and max 512-character token before calling `POST /api/settings/test-openlist`.
- `buildOpenListUpdatePayload(draft)` emits `openlistEnabled`, normalized `openlistUrl`, and `openlistDownloadMode`; omits `openlistToken` and `clearOpenlistToken` when the token input is blank and not cleared; and emits `clearOpenlistToken: true` exclusively (never alongside `openlistToken`) when cleared.
- `buildTestOpenListPayload(draft)` emits strict draft overrides (`openlistUrl`, optional `openlistToken` or exclusive `clearOpenlistToken: true`) with no extra keys (`openlistEnabled` and `openlistDownloadMode` are omitted to satisfy backend `.strict()` validation).

### 3. Settings Component UI (`web/src/app/features/settings/settings.component.ts`)

- Adds an **OpenList** tab in **Settings** (`hlmTabsTrigger="openlist"` / `hlmTabsContent="openlist"`).
- Hydrates `openlistEnabled`, `openlistUrl`, and `openlistDownloadMode` (default `'proxy'`) from `GET /api/settings`, always resetting the write-only `openlistTokenInput` to blank and `clearOpenlistToken` to `false`.
- Renders:
  - Status badge (`ENABLED`, `CONFIGURED (DISABLED)`, or `NOT CONFIGURED`).
  - **Enable OpenList Integration** switch.
  - **OpenList Base URL** input (`http://` / `https://`).
  - Write-only **OpenList Admin Token** password input with a `Configured` badge and `Clear saved token` checkbox when `hasOpenlistToken` is true (typing a token unchecks clear; checking clear empties and disables the input).
  - **Download Mode** radio selector defaulting to **Local Proxy** (`proxy`) with **Direct URL** (`direct`) option.
  - **Save OpenList Settings** (`PUT /api/settings`) and **Test Connection** (`POST /api/settings/test-openlist`) actions, plus inline result alert rendering discovered mounted drives (for example `/baidu`, `/quark`) or the returned error message.

## Acceptance criteria

- [x] Admin Settings renders an OpenList section with enable toggle, Base URL input, write-only Admin Token input with `Configured` badge and `Clear saved token` option, and Download Mode selector (`proxy` default, `direct` option).
- [x] Saving OpenList settings omits blank token inputs so stored tokens remain intact, sends `clearOpenlistToken: true` only when cleared, and validates `http://`/`https://` URLs before calling `PUT /api/settings`.
- [x] Clicking **Test Connection** calls `POST /api/settings/test-openlist` with unsaved draft overrides and renders discovered mounted drives or the returned error message.
- [x] `cd web && bun test && bunx --bun tsc -p tsconfig.spec.json --noEmit && bun run build` pass.

## Out of scope

- Backend OpenList endpoints and lazy dispatch (`T01`, PR #66).
- Multi-source fulfillment picker and Direct URL retry dialog (`T03`).
- iOS OpenList settings and models (`T04`).
