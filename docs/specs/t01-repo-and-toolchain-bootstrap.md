# t01-repo-and-toolchain-bootstrap

- **Source task:** `/Users/user/Documents/bro-watch-plan/tasks/T01-repo-and-toolchain-bootstrap.md`
- **ADR:** `docs/decisions/0001-monorepo-and-toolchain.md`
- **Requirements:** `R01`, `R02`, `R14`, `R15`
- **Depends on:** none

## Goal

Bootstrap the `bro-watch` monorepo with a tested Bun + Hono TypeScript backend skeleton (validated env config, modular `createApp()` composition root, health/readiness endpoints, JSON `/api/*` 404 handling, and safe static SPA serving) and a production-buildable Angular 22 + Tailwind CSS v4 + Spartan UI frontend skeleton using Midnight Slate / Light surfaces and Ocean Teal accent tokens.

## Acceptance criteria

- [ ] Repository root contains `server/`, `web/`, `unraid/.gitkeep`, `package.json`, `.gitignore`, `.editorconfig`, `docs/decisions/0001-monorepo-and-toolchain.md`, and `docs/specs/t01-repo-and-toolchain-bootstrap.md`.
- [ ] `server/src/config.ts` validates environment configuration with Zod: `PORT` (default `8080`), `CONFIG_DIR` (default `./data/config`), `MEDIA_ROOTS` (comma-separated list) with `MEDIA_DIR` fallback (default `./data/media`), optional `STATIC_DIR`, `COOKIE_SECURE` (`auto | true | false`, default `auto`), `TRUST_PROXY` (boolean, default `true`), and optional `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `ARIA2_RPC_URL`, `ARIA2_RPC_SECRET`.
- [ ] `server/src/index.ts` exports `createApp(options)` supporting `registerRoutes` and `readinessChecks`, guards port binding behind `if (import.meta.main)`, serves `GET /api/health` (`200` `{ ok: true }` with no secrets), serves `GET /api/ready` (`200` `{ ok: true, checks }` when all checks pass and `503` `{ ok: false, checks }` when any check fails), and returns JSON `404` `{ error: "Not found" }` for any unknown `/api/*` route (`R02`).
- [ ] When `STATIC_DIR` points to an existing directory, `server/` serves hashed static assets with `Cache-Control: public, max-age=31536000, immutable`, serves SPA deep-link routes (e.g., `/title/series/tt1375666`, `/requests`, `/setup`) with `index.html` and `Cache-Control: no-cache`, and blocks path-traversal attempts from escaping `STATIC_DIR` (`R02`).
- [ ] `server/tests/health.test.ts` verifies `/api/health`, `/api/ready` (healthy and unhealthy), unknown `/api/*` JSON `404`, hashed asset immutable cache headers, SPA deep-link `index.html` fallback with `no-cache`, and path-traversal rejection; `cd server && bun test` exits `0` (`R15`).
- [ ] `web/` is a standalone signal-based Angular 22 app configured with Tailwind CSS v4, `@spartan-ng/brain@1.11.x`, `@spartan-ng/cli@1.11.x`, `@ng-icons/core`, `@ng-icons/lucide`, `web/proxy.conf.json` forwarding `/api` to `http://127.0.0.1:8080`, Midnight Slate (`#0B1120` / `#111A2E`) dark surfaces, neutral light surfaces, and Ocean Teal (`#0891B2` / `#22D3EE`) accent tokens in `web/src/styles.css` (`R14`).
- [ ] Core Spartan Helm primitives (`button`, `input`, `badge`, `card`, `dialog`, `select`, `switch`, `table`, `tabs`, `progress`, `checkbox`, `alert`, `separator`, `utils`) are generated under `web/libs/ui/` with `@spartan-ng/helm/*` path aliases in `web/tsconfig.json`, and `web/src/app/app.ts` renders a smoke landing view using Spartan button, badge, and card primitives (`R14`).
- [ ] `cd web && bunx --bun ng build` exits `0` and emits `web/dist/web/browser/index.html` with zero TypeScript or CSS errors (`R14`).
- [ ] Live smoke test running Bun with `STATIC_DIR=../web/dist/web/browser` confirms `200` JSON on `GET /api/health`, `404` JSON on `GET /api/does-not-exist`, and `200` HTML on `GET /requests` (`R01`, `R02`).

## Scope-out

- SQLite database schema, migrations, authentication, sessions, RBAC, and settings persistence (`T02`).
- Cinemeta catalog search, AIOStreams manifest/stream parsing, and per-season batch matching (`T03`).
- Filesystem browsing, `aria2c` RPC integration, media validation, SSE queue, and Jellyfin integration (`T04`).
- User media request lifecycle and atomic fulfillment (`T05`).
- Full application shell, login/setup/admin/media views (`T06`, `T07`).
- Multi-stage `Dockerfile`, entrypoint script, Unraid DockerMan XML template, and GHCR CI workflow (`T08`).
