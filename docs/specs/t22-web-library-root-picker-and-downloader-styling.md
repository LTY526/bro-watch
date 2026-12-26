# t22-web-library-root-picker-and-downloader-styling

- **Issue:** https://github.com/LTY526/bro-watch/issues/60
- **Depends on:** `docs/specs/t20-dynamic-library-roots-and-safe-browse.md` (`T01`)
- **Scope:** Web UI (`web/`) only

## Goal

Add container folder browsing to **Settings > Storage & Naming > Library Root Presets** using the `T01` filesystem browse API when `browseFilesystemAllowed` is true, refresh **Detected Container Mounts** after saving storage settings, and restyle **Settings > Downloader > Concurrency & Connections** to match the **Bandwidth Limits** card directly below it.

## Behavior and contracts

### 1. `MediaRootsResponse` (`web/src/app/core/models.ts`)

Add optional fields matching `GET /api/files/roots`:

- `mode?: 'explicit' | 'dynamic'`
- `browseFilesystemAllowed?: boolean`

Clients treat omitted fields from older servers as `mode: 'explicit'` and `browseFilesystemAllowed: false`.

### 2. `FolderBrowserComponent` (`web/src/app/features/title/folder-browser.component.ts`)

Add optional inputs while keeping existing `roots` callers unchanged:

- `browseScope = input<'roots' | 'filesystem'>('roots')`
- `title = input<string>('Browse Destination Folder')`
- `subtitle = input<string | null>(null)`

Behavior in `filesystem` scope:

- Every `GET /api/files/browse` request (initial load, folder navigation, breadcrumbs, parent navigation, and quick-location root chips) includes `scope: 'filesystem'`.
- When `initialPath` is blank or missing on disk, initialization falls back to `{ path: '/', scope: 'filesystem' }`.
- Quick-location chips include `/ (Container Root)` followed by saved presets and detected mounts.
- Inline subfolder creation is hidden and `createFolder()` returns early without calling `POST /api/files/mkdir`.
- Selecting `/` is disabled (`canConfirmFolderSelection` returns `false` when `path === '/'`).
- Subtitle and empty-directory copy reflect container filesystem browsing without referencing subfolder creation.

Behavior in default `roots` scope:

- `GET /api/files/browse` omits `scope` (matching server default `'roots'`).
- Inline subfolder creation, root chip selection, and root confirmation work as before.

### 3. `SettingsComponent` Storage & Naming (`web/src/app/features/settings/settings.component.ts`)

- Tracks `mode` and `browseFilesystemAllowed` from `GET /api/files/roots`.
- Adds a **Browse Folder** button next to **Add Library Root** and a **Browse** button next to each Library Root row's **Container Path** input.
- Opens `FolderBrowserComponent` with `browseScope: 'filesystem'` when `browseFilesystemAllowed` is true, or `'roots'` when `browseFilesystemAllowed` is false and detected mounts exist.
- Picking a folder from **Browse Folder** appends a new Library Root preset with a derived label and unique slug ID.
- Picking a folder from a row's **Browse** button updates `containerPath`, fills a blank `label`, and replaces a blank or untouched placeholder `library` ID without overwriting custom values.
- Updates empty-state copy in **Detected Container Mounts** and **Library Root Presets** when `mode === 'dynamic'`.
- Calls `GET /api/files/roots` after `saveStorageSettings()` succeeds so **Detected Container Mounts** reflects newly saved roots immediately.

### 4. `SettingsComponent` Downloader Concurrency & Connections (`web/src/app/features/settings/settings.component.ts`)

- Wraps **Max Concurrent Downloads (1-16)** and **Connections per File / Split (1-16)** inside a bordered card (`space-y-4 rounded-xl border border-border bg-muted/20 p-4`) directly above **Bandwidth Limits**.
- Displays card heading, helper text, live value badges (`N active`, `N connection(s)`), `1-16` range sliders with `1 / 4 / 8 / 12 / 16` tick marks, and compact right-aligned `w-24 font-mono text-xs text-right` number inputs.
- Clamps slider and numeric inputs to integers in `1-16` and preserves the existing `PUT /api/settings` downloader payload.

## Acceptance criteria

- [x] **Settings > Storage & Naming** opens `FolderBrowserComponent` in `filesystem` scope when `browseFilesystemAllowed` is true, starts at `/` (or the row's existing path), hides inline subfolder creation, disables confirming `/`, populates `containerPath` (plus blank `label`/`id`), and refreshes `GET /api/files/roots` after saving.
- [x] Explicit `MEDIA_ROOTS` mode (`browseFilesystemAllowed: false`) stays confined to configured roots and preserves **Detected Container Mounts > Use**.
- [x] **Settings > Downloader** renders **Concurrency & Connections** in a card matching **Bandwidth Limits** with `1-16` sliders, tick marks, live badges, and compact right-aligned monospace inputs.
- [x] `cd web && bun test && bunx --bun tsc -p tsconfig.spec.json --noEmit && bunx --bun ng build` pass.

## Out of scope

- Backend `/api/files/*` and `/api/settings` changes (completed in `T01`).
- Web UI Requests sorting, direct downloads, and bulk hide/unhide (`T04`).
- iOS Settings folder picker and Downloader styling (`T05`).
