# t06-webui-shell-auth-admin

- **Source task:** `/Users/user/Documents/bro-watch-plan/tasks/T06-webui-shell-auth-admin.md`
- **ADR:** `docs/decisions/0006-webui-shell-auth-admin.md`
- **Requirements:** `R03`, `R04`, `R06`, `R10`, `R11`, `R13`, `R14`, `R15`
- **Depends on:** `T01` (`docs/specs/t01-repo-and-toolchain-bootstrap.md`), `T02` (`docs/specs/t02-database-auth-settings-events.md`), `T03` (`docs/specs/t03-cinemeta-aiostreams-batch-matcher.md`), `T04` (`docs/specs/t04-filesystem-downloader-jellyfin.md`)

## Goal

Deliver the Bro Apps icon suite, responsive multi-viewport Angular 22 + Spartan UI application shell, signal-based authentication and functional route guards, first-run Setup Wizard, Login screen, Admin Users management, and Admin Write-Only Settings screen (Stream Addon manifest test, multi-mount Storage & Naming, Jellyfin connection test, Downloader options, and Outbox dead-letter retry panel).

## Acceptance criteria

- [ ] Bro Apps icon suite (`C11`) is generated in Midnight Slate to Deep Ocean Teal diagonal gradient with crisp off-white geometric cinema emblem and luminous Ocean Teal / Cyan accent: `docs/assets/bro-watch.png` (1024x1024 opaque PNG), `web/public/favicon.svg`, `web/public/favicon.ico`, `web/public/apple-touch-icon.png` (180x180), `web/public/icon-192.png`, `web/public/icon-512.png`, `web/public/manifest.webmanifest`, wired in `web/src/index.html` with synced `<meta name="theme-color">`, and mirrored as an inline SVG brand mark in the Shell sidebar and mobile topbar.
- [ ] Core services (`models.ts`, `api.service.ts`, `auth.service.ts`, `theme.service.ts`, `toast.service.ts`, `queue-state.service.ts`) and functional guards (`setupGuard`, `noSetupGuard`, `authGuard`, `guestGuard`, `adminGuard`) match backend JSON contracts 1:1 with `withCredentials: true` (`R03`, `R04`, `R14`).
- [ ] Visiting the app on a fresh database redirects to `/setup`, creates the initial Admin, signs them in, navigates to `/search`, and blocks revisiting `/setup` once initialized (`R03`, `R14`).
- [ ] `/login` displays generic authentication errors and `429` rate-limit feedback cleanly (`R03`).
- [ ] Responsive `ShellComponent` renders collapsible desktop sidebar (`3px` left Ocean Teal accent bar), sticky topbar with Admin Queue sheet hook, mobile horizontal scrollable tab strip (`3px` bottom Ocean Teal accent bar), responsive bottom-sheet dialogs (`items-end sm:items-center`), and persisted Dark (Midnight Slate default) / Light toggle (`C10`, `R14`).
- [ ] Normal users see only `Search` and `Requests` in navigation across desktop and mobile viewports and are redirected to `/search` if accessing `/downloads`, `/users`, or `/settings` (`R04`, `R14`).
- [ ] `/users` lets admins list users with role badges, create accounts (username + password >= 8 chars + role), edit role or reset password with an explicit session-revocation notice, and delete users while disabling deletion of self or the sole remaining admin (`R04`).
- [ ] `/settings` respects write-only secrets: never displays stored manifest URLs or Jellyfin API keys, shows configured status hints, leaves stored secrets untouched when inputs are blank, supports explicit secret clearing, manages multi-mount Library Roots with detected `/api/files/roots` hints + global Jellyfin Naming toggle, runs live **Test Manifest** (`POST /api/settings/test-aiostreams`) and **Test Jellyfin** (`POST /api/settings/test-jellyfin`) without persisting unsaved inputs, edits downloader concurrency/split/speed settings, and lists/retries `pending`/`failed`/`dead` outbox jobs via `GET /api/outbox` and `POST /api/outbox/:id/retry` (`R04`, `R06`, `R10`, `R11`, `R13`).
- [ ] Placeholder routed views exist for `/search`, `/title/:type/:id`, `/requests`, and `/downloads` ready for `T07`.
- [ ] All code, comments, UI copy, docs, commits, and PR descriptions maintain strict neutral self-hosted media wording with zero external UI inspiration or third-party design-system references (`C10`).
- [ ] Production build (`cd web && bunx --bun ng build`), frontend unit tests (guards, auth bootstrap, write-only settings payload), and live end-to-end verification against the Bun server (`STATIC_DIR=../web/dist/web/browser`) pass cleanly (`R14`, `R15`).

## Scope-out

- Backend API or database modifications (`server/` is owned by concurrent `T05`).
- Full Catalog Search, Title Detail, Stream Source Picker, User Requests, and Live SSE Downloads Queue views (`T07`).
- Container image packaging, showcase README, screenshots, and Unraid XML template (`T08`).
