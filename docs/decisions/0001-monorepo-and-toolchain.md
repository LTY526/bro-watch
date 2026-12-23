# 0001: Monorepo Layout and Bun + Angular 22 + Spartan UI Toolchain

## Decision

Organize `bro-watch` as a single monorepo with three top-level directories:

- `server/` — Bun + TypeScript (strict) backend powered by Hono and Zod, exposing a modular `createApp(options)` composition root with pluggable feature routers (`registerRoutes`), readiness checks (`readinessChecks`), public liveness (`GET /api/health`), readiness (`GET /api/ready`), JSON `404` on unknown `/api/*` routes, and safe static SPA serving with immutable asset caching and deep-link `index.html` fallback.
- `web/` — Standalone, signal-based Angular 22 frontend using Tailwind CSS v4, Spartan UI (`@spartan-ng/brain` + generated Helm primitives under `web/libs/ui/`), and `@ng-icons/lucide`, configured with Midnight Slate dark surfaces, crisp neutral light surfaces, Ocean Teal accent tokens, and an `/api` dev proxy to `http://127.0.0.1:8080`.
- `unraid/` — Reserved directory for the Unraid DockerMan XML template delivered in packaging.

Use Bun (`bun` / `bunx --bun`) as the primary backend runtime, test runner (`bun test`), package manager, and CLI invoker for Angular 22 (`bunx --bun ng ...`) so builds succeed on hosts whose system Node is below Angular 22's minimum Node version.

## Why

- **Single-container Unraid deployment (`R01`, `R02`):** Compiling the Angular frontend into static assets served directly by the Bun HTTP server eliminates multi-process frontend/backend runtimes and external reverse-proxy complexity while keeping memory footprint low.
- **Modular composition root (`R02`, `R15`):** Exporting `createApp()` without binding a network port at import time (`if (import.meta.main)`) lets subsequent tasks mount isolated feature routers (`auth`, `catalog`, `aiostreams`, `downloads`, `requests`) and run fast in-process integration tests with `bun test`.
- **Multi-mount Unraid & reverse-proxy readiness (`D05`, `D07`):** Validating `MEDIA_ROOTS` (with `MEDIA_DIR` fallback), `CONFIG_DIR`, `STATIC_DIR`, `COOKIE_SECURE` (`auto|true|false`), `TRUST_PROXY`, and optional admin/aria2 configuration in `server/src/config.ts` from day one prevents configuration churn across later tasks.
- **Accessible, zero-dependency UI primitives (`R14`, `C10`):** Angular 22 + Tailwind CSS v4 + Spartan UI Brain/Helm keeps component primitives owned in-repo (`web/libs/ui/`), fully tree-shakable, and styled with CSS custom properties for Midnight Slate dark mode, neutral light mode, and Ocean Teal accents.

## Alternatives considered

- **Separate frontend and backend repositories** — Rejected because `bro-watch` ships as one Docker image with tightly coupled API contracts and static asset serving; separate repos add cross-repo release friction.
- **Node.js + Express/Fastify backend** — Rejected because Bun provides native TypeScript execution, `bun:sqlite`, Argon2id `Bun.password`, and a built-in test runner in one lightweight runtime.
- **Angular 21 fallback or non-Spartan component libraries** — Rejected because `@angular/cli@22.x` and `@spartan-ng/brain@1.11.x` + `@spartan-ng/cli@1.11.x` are verified compatible and satisfy `R14` with Tailwind CSS v4.
- **Invoking `ng` via system Node directly** — Rejected as the default script path because hosts running Node `22.17.x` fail Angular 22's engine check (`>=22.22.3`); `bunx --bun ng` runs cleanly on Bun `>=1.3` and remains compatible with Node `24+`.

## Consequences

- Subsequent backend tasks (`T02`–`T05`) register routers and readiness checks through `createApp()` in `server/src/index.ts` and read validated environment settings from `server/src/config.ts`.
- Subsequent frontend tasks (`T06`–`T07`) import Spartan Helm primitives via `@spartan-ng/helm/*` path aliases and consume CSS design tokens defined in `web/src/styles.css`.
- Static file serving in `server/` must strictly enforce canonical path confinement within `STATIC_DIR` to prevent path traversal, keep unknown `/api/*` paths returning JSON `404`, and apply `Cache-Control: public, max-age=31536000, immutable` only to hashed assets while serving `index.html` with `Cache-Control: no-cache`.

## References

- Source task: `/Users/user/Documents/bro-watch-plan/tasks/T01-repo-and-toolchain-bootstrap.md`
- Requirements: `R01`, `R02`, `R14`, `R15`
