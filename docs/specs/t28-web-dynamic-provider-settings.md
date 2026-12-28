# t28-web-dynamic-provider-settings

- **Issue:** https://github.com/LTY526/bro-watch/issues/73
- **Depends on:** `docs/specs/t27-backend-provider-registry-and-limits.md` (`T01`)
- **Scope:** Web UI (`web/`) only

## Goal

Replace the hardcoded **Stream Addon** and **OpenList** Admin Settings tabs with a single schema-driven **Providers** tab powered by `GET /api/providers`, `PUT /api/providers/:id`, and `POST /api/providers/:id/test`, and update **Downloader Engine** to label global limits as **Global Totals** alongside a read-only **Per-Provider Overrides** summary with jump links to the **Providers** tab.

## Behavior and contracts

### 1. Models (`web/src/app/core/models.ts`)

- Add provider registry DTOs matching `server/src/services/providers/types.ts` and `server/src/routes/providers.ts`:
  - `ProviderUiKind`, `ProviderRetryStrategy`, `ProviderConfigFieldType`, `ProviderConfigFieldOption`, `ProviderConfigFieldSchema` (supporting orthogonal `sensitive`, `requiredWhenEnabled`, `requiredForTest`, and `maxLength`), `ProviderDownloadLimitsDTO`, `ProviderSecretFieldState`, `ProviderEndpointsDTO`, `FulfillmentProviderDTO`, `ProviderGlobalLimitsDTO`, `ProvidersResponse`, `UpdateProviderPayload`, `UpdateProviderResponse`, `TestProviderPayload`, and `ProviderTestResult`.
- Widen `DownloadSourceProvider = string` and `DownloadSourceRef.kind = string` so arbitrary registered providers compile cleanly across Web UI modules (`V09`).
- Keep `web/src/app/core/api.service.ts` as a thin generic HTTP wrapper (`this.api.get` / `post` / `put`; `V10`) so existing `Partial<ApiService>` test mocks remain intact.

### 2. Pure Provider Settings Helpers (`web/src/app/core/provider-settings.utils.ts`)

- `isProviderFieldSensitive(field)` treats `field.sensitive === true` orthogonally to `field.type`, so fields like AIOStreams `manifestUrl` (`type: 'url'`, `sensitive: true`) render write-only while validating as HTTP(S) URLs (`V16`).
- `createProviderFormDraft(provider)` initializes draft values from `configSchema`, `config`, and `downloadLimits`, always starting sensitive inputs blank and distinguishing `perFileSpeedLimit === null` (`inherit`), `'0'` (`unlimited` override), and custom rates (`'10M'`, `'512K'`).
- `validateProviderDraft(provider, draft)` and `validateProviderTestDraft(provider, draft)` enforce `required`, `requiredWhenEnabled`, `requiredForTest` (allowing stored non-cleared secrets), `maxLength`, URL scheme, control-character checks, select options, numeric finiteness, clear-vs-replace mutual exclusion, and bounded concurrency/split (`1..16`) and speed inputs.
- `buildProviderUpdatePayload(provider, draft)` and `buildProviderTestPayload(provider, draft)` emit strict payloads omitting blank sensitive inputs (preserving stored secrets) and sending `clearSecrets` exclusively when cleared.
- `buildProviderOverridesSummary(providers)` computes read-only summary chips for providers with custom download limits (`maxConcurrentDownloads`, non-zero `maxSpeedLimit`, non-null `perFileSpeedLimit` including `'0'`, or `split`).

### 3. Dynamic Provider Card (`web/src/app/features/settings/provider-settings.component.ts`)

- Renders any `FulfillmentProviderDTO` dynamically without per-provider hardcoding:
  - Provider header with semantic icon, accent tint, `CONFIGURED` / `DISABLED` / `NEEDS SETUP` status badge, description, and inline **Enable / Disable** switch.
  - Dynamic `configSchema` field renderer supporting `url`, `secret`, `text`, `boolean`, `select` (radio cards with descriptions), and `number`, with write-only password inputs, masked host hint display, and two-step inline clear confirmation (`Clear stored …` -> `Confirm Clear` / `Cancel` -> `Undo`) for any `sensitive` field.
  - Per-provider **Download Limits** editor (`maxConcurrentDownloads`, `split`, `maxSpeedLimit`, and `perFileSpeedLimit` inherit/unlimited/custom selector) displaying the active **Global Totals** hard ceiling note.
  - **Save** (`PUT /api/providers/:id`) emitting `providerUpdated` and resetting write-only inputs cleanly.
  - **Test Connection** (`POST /api/providers/:id/test` when `supportsTest` is true) passing unsaved draft overrides and rendering normalized `details[]` and `items[]` on success or `error` on `{ ok: false }` / request failure.

### 4. Admin Settings Refactor (`web/src/app/features/settings/settings.component.ts`)

- Replaces the separate `addon` and `openlist` tabs with one **Providers** tab (default active tab) rendering one `<app-provider-settings>` per entry returned by `GET /api/providers` ordered by `order`.
- Labels **Downloader Engine** settings explicitly as **Global Totals** and adds a read-only **Per-Provider Overrides** summary card with **Edit in Providers** jump links that switch to the **Providers** tab and focus/highlight the target provider card.

## Acceptance criteria

- [x] Admin Settings renders a dynamic **Providers** tab showing `AIOStreams`, `OpenList`, `Direct URLs`, and any arbitrary provider returned by `GET /api/providers` without hardcoding per-provider tabs.
- [x] Each provider panel supports toggling `enabled`, editing schema-declared fields (including write-only secrets with clear confirmation), running **Test Connection** when `supportsTest` is true, and editing `maxConcurrentDownloads`, `maxSpeedLimit`, `perFileSpeedLimit`, and `split`.
- [x] **Downloader Engine** labels global settings as **Global Totals** and displays a read-only **Per-Provider Overrides** summary with jump links to the **Providers** tab.
- [x] Unit tests prove a synthetic 4th provider (`secret` + `select` + `supportsTest: true` + `downloadLimits`) renders, validates, tests, and saves end-to-end with zero component code changes.
- [x] `cd web && bun test && bunx --bun tsc -p tsconfig.spec.json --noEmit && bun run build` exits `0` with zero `server/` edits.

## Out of scope

- Backend provider registry and scheduler (`T01`, PR #72).
- Source Picker and Downloads page dynamic provider refactor (`T03`).
- iOS dynamic provider settings and models (`T04`, `T05`).
