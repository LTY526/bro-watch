# 0006: WebUI Application Shell, Bro Apps Icon Suite, Auth Flows, Users Management, and Write-Only Admin Settings

## Decision

Implement the Angular 22 + Spartan UI + Tailwind CSS v4 WebUI foundation in `web/` and the Bro Apps icon suite in `docs/assets/` and `web/public/`:

1. **Bro Apps Icon Suite & Web Manifest (`C11`):**
   - Design a minimalist flat geometric media emblem matching the sibling Bro Apps visual family: a deep Midnight Slate to Deep Ocean Teal diagonal gradient (`#0E4D64` to `#0B1120`), crisp off-white (`#F1F5F9`) rounded cinema screen frame, and luminous Ocean Teal / Cyan (`#22D3EE` / `#67E8F9`) play emblem and media accent bar.
   - Ship `docs/assets/bro-watch.png` (1024x1024 opaque PNG), `web/public/favicon.svg`, `web/public/favicon.ico` (multi-resolution 16/32/48px), `web/public/apple-touch-icon.png` (180x180 PNG), `web/public/icon-192.png` (192x192 PNG), `web/public/icon-512.png` (512x512 PNG), and `web/public/manifest.webmanifest`.
   - Wire all icon links, web manifest, `viewport-fit=cover`, and a dynamic `<meta name="theme-color" id="meta-theme-color">` tag into `web/src/index.html`, alongside a matching reusable inline SVG `BrandMarkComponent` rendered in the shell sidebar, mobile topbar, and auth screens.

2. **Core Typed Models, HTTP Client, Signal State & Functional Route Guards (`web/src/app/core/`):**
   - `models.ts`: Define strict TypeScript DTOs aligned 1:1 with `server/src/routes/{auth,users,settings,aiostreams,jellyfin,outbox,files}.ts` (`AuthUser`, `UserDTO`, `PublicSettings`, `UpdateSettingsPayload`, `LibraryRootSetting`, `MediaRootInfo`, `ManifestTestResult`, `JellyfinTestResult`, `OutboxJobDTO`).
   - `api.service.ts`: Provide a thin `HttpClient` wrapper sending `withCredentials: true` on every request and normalizing structured API errors (`ApiError` with HTTP status, message, optional code, and `retryAfterSeconds` parsed from `Retry-After` on `429` responses).
   - `auth.service.ts`: Expose signal-based authentication state (`user`, `isAuthenticated`, `isAdmin`, `needsSetup`, `initialized`, `loading`) with deduplicated `bootstrap()` (`GET /api/auth/status` followed by `GET /api/auth/me` when configured), `setup()`, `login()`, and `logout()`.
   - `theme.service.ts`: Persist Dark (**Midnight Slate** default) and Light mode in `localStorage`, toggle `document.documentElement.classList.toggle('dark', ...)`, and synchronize `<meta name="theme-color">` (`#0B1120` dark / `#FFFFFF` light).
   - `toast.service.ts` & `queue-state.service.ts`: Provide signal-based global toast notifications and a shared live Queue state hook (`activeCount`, `isLive`, `items`, `sheetOpen`) ready for `T07`'s `DownloadsStoreService` to populate without modifying the shell.
   - `auth.guard.ts`: Implement functional `CanActivateFn` route guards (`setupGuard`, `noSetupGuard`, `authGuard`, `guestGuard`, `adminGuard`) enforcing first-run setup redirect, permanent `/setup` lockout after bootstrap, authenticated routing, and strict admin route protection (`R03`, `R04`, `R14`).

3. **Responsive Multi-Viewport `ShellComponent` (`web/src/app/layout/shell.component.ts`):**
   - Build a standalone Angular 22 + Spartan UI Helm + Tailwind CSS v4 shell (`C03`, `C10`) with:
     - Desktop collapsible sidebar featuring a `3px` left Ocean Teal accent-mark indicator on the active route, collapse toggle, theme toggle, user badge, and logout action.
     - Sticky topbar with dynamic page heading, Admin live Queue sheet trigger with active-count indicator, theme toggle, and user menu/logout controls.
     - Mobile horizontal scrollable tab strip with a `3px` bottom Ocean Teal accent-mark underline and responsive bottom-sheet dialogs (`items-end sm:items-center`) so mobile viewports have zero overlap or clipping.
     - Role-aware navigation: Normal users see `Search` and `Requests`; Admins additionally see `Downloads`, `Users`, and `Settings`.
     - Minimal placeholder route components for `/search`, `/title/:type/:id`, `/requests`, and `/downloads` prepared for `T07`.

4. **Auth, Admin Users & Write-Only Admin Settings Views (`web/src/app/features/`):**
   - `features/auth/setup.component.ts` (`/setup`) & `features/auth/login.component.ts` (`/login`): First-run Admin account wizard (username pattern + password >= 8 chars + confirmation) and Sign-In view with generic auth errors and `429` rate-limit countdown/retry feedback.
   - `features/users/users.component.ts` (`/users`): Responsive Spartan table/list of local accounts with role badges, Create User dialog, Edit User (role change / password reset >= 8 chars) dialog with explicit notice that active sessions are immediately revoked, and Delete User confirmation dialog disabling deletion of self or the sole remaining admin.
   - `features/settings/settings.component.ts` (`/settings`): Tabbed Spartan settings screen enforcing **write-only secrets** via pure payload builders (`buildStreamAddonUpdatePayload`, `buildStorageUpdatePayload`, `buildJellyfinUpdatePayload`, `buildDownloaderUpdatePayload` in `core/settings-payload.ts`):
     - Never renders stored manifest URLs or Jellyfin API keys; shows configured status hints (`Configured: <hostHint>` / `Not configured`, `Configured` / `Not set`).
     - Blank secret fields are omitted from `PUT /api/settings` so stored secrets remain untouched; explicit clear checkboxes send `clearAIOStreamsUrl` / `clearJellyfinApiKey` mutually exclusively with replacement inputs.
     - **Stream Addon (Manifest):** Status badge, write-only URL input, default `Cached only` toggle, and **Test Manifest** (`POST /api/settings/test-aiostreams`) testing unsaved input or stored secret without persisting.
     - **Storage & Naming:** Multi-mount Library Roots editor (`{ id, label, containerPath, jellyfinPath? }`) assisted by detected container mount hints from `GET /api/files/roots`, plus global **Jellyfin Naming** toggle (`D05`, `C06`).
     - **Jellyfin:** **Auto Library Refresh** toggle, base URL, write-only API key, inline path-mapping & HTTP `204` path-visibility note, and **Test Connection** (`POST /api/settings/test-jellyfin`).
     - **Downloader:** Max concurrent downloads (`1–16`), connections per file (`split`, `1–16`), and global speed limit (`0`, `10M`, `500K`).
     - **Background Jobs (Outbox):** Lists `pending`/`failed`/`dead` jobs from `GET /api/outbox` with redacted error summary, attempt count, and one-click **Retry** (`POST /api/outbox/:id/retry`) (`D03`, `R13`).

## Why

- **Strict write-only secret hygiene (`R04`, `R06`, `R11`):** Keeping secret construction in a pure, unit-tested helper guarantees that saving unrelated settings never blanks stored credentials and never triggers strict backend validation errors.
- **Role isolation on both routes and navigation (`R04`, `R14`):** Functional guards backed by signal auth state ensure normal users cannot navigate to `/downloads`, `/users`, or `/settings`, while `/setup` becomes unreachable once the first admin exists (`D07`).
- **Seamless `T07` handoff:** Exporting clean core services (`ApiService`, `AuthService`, `ThemeService`, `ToastService`, `QueueStateService`), DTOs, and placeholder feature routes allows `T07` to drop in Search, Title Detail, Requests, and Downloads without refactoring shell layout or auth plumbing.
- **Consistent Bro Apps branding (`C10`, `C11`):** Generating all raster icons and favicons from one crisp vector master guarantees sharp visual fidelity across desktop browsers, iOS home screens, Unraid Docker templates, and PWA manifests while keeping all copy strictly neutral.

## Alternatives considered

- **Full-page form submitting all settings fields unconditionally** — Rejected: sending empty strings for write-only secrets or unknown fields violates strict backend validation and risks clearing or corrupting stored credentials.
- **Role-hiding in CSS/templates without route guards** — Rejected: normal users could still deep-link directly to `/users` or `/settings`; functional route guards enforce redirects cleanly before view activation.
- **Hardcoding a single `/media` library root input** — Rejected per `D05`: Unraid deployments mount multiple shares independently, requiring a multi-row Library Roots editor with per-mount optional `jellyfinPath` mapping.

## Consequences

- `web/src/app/app.config.ts` registers `provideRouter(routes)` and `provideHttpClient(withFetch())`.
- `web/src/app/app.ts` becomes a lightweight root host (`<router-outlet />` + toast overlay) delegating authenticated layout to `ShellComponent`.
- Frontend unit tests cover route guards (`setupGuard`, `noSetupGuard`, `authGuard`, `guestGuard`, `adminGuard`), `AuthService` bootstrap/setup/login/logout flows, `ThemeService`, `extractApiError`, and the pure write-only settings payload helpers (`settings-payload.ts`).

## References

- Source task: `/Users/user/Documents/bro-watch-plan/tasks/T06-webui-shell-auth-admin.md`
- Architecture & decisions: `/Users/user/Documents/bro-watch-plan/decisions.md` (`C03`, `C05`, `C10`, `C11`, `D03`, `D05`, `D07`), `/Users/user/Documents/bro-watch-plan/implementation-guide.md`
- Requirements: `R03`, `R04`, `R06`, `R10`, `R11`, `R13`, `R14`, `R15`
