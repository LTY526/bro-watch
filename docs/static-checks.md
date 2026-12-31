# Static checks

Last reviewed: 2026-12-31
Entrypoint: `scripts/check.sh` (fast static checks only: `./scripts/check.sh --static-only`; auto-format: `bun run format`)

## Standard strict tooling

| Stack | Tool | Config | Mode |
| --- | --- | --- | --- |
| TypeScript (`server/` + `web/`) | Biome (`@biomejs/biome`) | `biome.json` | Error-only (zero warnings): safety/correctness lint (`noExplicitAny`, `noImplicitAnyLet`, `useConst`, `noFloatingPromises`, `noTsIgnore`, unused code, `noVar`, `noDoubleEquals`, `noDebugger`, plus `noConsole` in `web/src/app/`) + formatting (2 spaces, single quotes, 100-char line width) |
| Server TypeScript | `tsc --noEmit` | `server/tsconfig.json` | `strict`, `noUncheckedIndexedAccess`, `noImplicitOverride`, `noImplicitReturns`, `noFallthroughCasesInSwitch` |
| Web Angular 22 | `tsc -p tsconfig.spec.json --noEmit` + `ng build` | `web/tsconfig.json` | `strict`, `strictTemplates`, `strictInjectionParameters`, `strictInputAccessModifiers` |
| Shell & Unraid XML | `sh -n`, `bash -n`, `xmllint --noout` | `scripts/check.sh` | Error-only syntax & XML well-formedness check |

## Custom invariant rules (`scripts/check-invariants.mjs`)

| ID | Rule (plain English) | Linked principle / goal | Status |
| --- | --- | --- | --- |
| SC-01 | Never run recursive `chown -R` on media mounts | `DP-01`, `PG-02`, `SG-auth-security-and-container-02` | active |
| SC-02 | Confine direct file moves and copies to audited staging modules | `DP-01`, `SG-fulfillment-and-downloader-01` | active |
| SC-03 | Route all SQLite write transactions through `withImmediateTx(...)` | `DP-01`, `DP-05`, `SG-requests-credits-and-events-01` | active |
| SC-04 | Keep deployment single-container with no external DB or broker sidecars | `DP-03`, `PG-02`, `NG-02` | active |
| SC-05 | Never store auth tokens, passwords, or secrets in browser storage | `DP-02`, `SG-auth-security-and-container-01` | active |
| SC-06 | Require explicit return types on named `function` declarations | Type safety (`server/src/` + `web/src/app/`) | active |
| SC-07 | Block skipped or focused tests without an explicit tracked reason | Test hygiene | active |
| SC-08 | Block module/method mocking (`mock.module`, `vi.mock`, `jest.mock`, `spyOn`) in tests | Test hygiene | active |

### SC-01. Never run recursive `chown -R` on media mounts
- **Why:** Recursively changing ownership on live host media mounts breaks Jellyfin/NAS permissions and stalls startup on large libraries.
- **Bad:** `chown -R "${PUID}:${PGID}" "$root"` in `docker-entrypoint.sh`
- **Good:** `chown -R "${PUID}:${PGID}" "$CONFIG_DIR"` (and non-mutating read/write checks on media roots)
- **Enforced by:** `scripts/check-invariants.mjs`
- **Added from:** Initial bootstrap (`DP-01`, `PG-02`)
- **Status:** active

### SC-02. Confine direct file moves and copies to audited staging modules
- **Why:** Ensures every media or subtitle move goes through path confinement, pre-move magic-byte validation, and `409` no-clobber protection.
- **Bad:** `renameSync(stagedFile, "/media/movies/Film.mkv")` inside `server/src/services/downloader.ts` or a route handler
- **Good:** Calling `moveStagedFileSafely(...)` in `server/src/services/filesystem.ts` after `validateStagedMedia(...)`
- **Enforced by:** `scripts/check-invariants.mjs` (TypeScript AST scan with 3-file allowlist: `filesystem.ts`, `subtitles/staging.ts`, `subtitles/external.ts`)
- **Added from:** Initial bootstrap (`DP-01`, `SG-fulfillment-and-downloader-01`)
- **Status:** active

### SC-03. Route all SQLite write transactions through `withImmediateTx(...)`
- **Why:** Keeps request rollups, credit ledger writes, settings, and outbox mutations synchronous and lock-safe under SQLite WAL (`BEGIN IMMEDIATE`).
- **Bad:** `db.run('BEGIN DEFERRED')` or `db.transaction(...)` inside `server/src/services/requests.ts`
- **Good:** `withImmediateTx(db, () => { ... })` imported from `server/src/db.ts`
- **Enforced by:** `scripts/check-invariants.mjs` (TypeScript AST scan outside `server/src/db.ts`)
- **Added from:** Initial bootstrap (`DP-01`, `DP-05`)
- **Status:** active

### SC-04. Keep deployment single-container with no external DB or broker sidecars
- **Why:** Preserves frictionless single-container home-server hosting (Docker, NAS, Unraid) backed by embedded SQLite WAL and `event_jobs`.
- **Bad:** Adding `"ioredis"` or `"pg"` to `package.json`, or adding a `redis:` service in `docker-compose.yml`
- **Good:** Using embedded `bun:sqlite` and the single `bro-watch` service in `docker-compose.yml`
- **Enforced by:** `scripts/check-invariants.mjs` (JSON dependency check + `docker-compose.yml` services check)
- **Added from:** Initial bootstrap (`DP-03`, `PG-02`, `NG-02`)
- **Status:** active

### SC-05. Never store auth tokens, passwords, or secrets in browser storage
- **Why:** Web auth is cookie-backed (`HttpOnly`); persisting tokens or secrets in `localStorage`/`sessionStorage` exposes credentials to XSS.
- **Bad:** `localStorage.setItem('authToken', res.token)` in `web/src/app/`
- **Good:** `localStorage.setItem('bro-watch-theme', mode)` for non-sensitive UI preferences only
- **Enforced by:** `scripts/check-invariants.mjs` (TypeScript AST scan on `web/src/app/` non-test files)
- **Added from:** Initial bootstrap (`DP-02`, `SG-auth-security-and-container-01`)
- **Status:** active

### SC-06. Require explicit return types on named `function` declarations
- **Why:** Makes public and helper function contracts self-documenting across backend and frontend without adding noise to inline callbacks.
- **Bad:** `export function computeTotal(a: number, b: number) { return a + b; }`
- **Good:** `export function computeTotal(a: number, b: number): number { return a + b; }`
- **Enforced by:** `scripts/check-invariants.mjs` (TypeScript AST scan on `server/src/` and non-test `web/src/app/`)
- **Added from:** Initial bootstrap (owner code-quality rule)
- **Status:** active

### SC-07. Block skipped or focused tests without an explicit tracked reason
- **Why:** Prevents agents or PRs from silently skipping failing tests or leaving `.only` focused suites checked in.
- **Bad:** `test.skip('creates request', ...)`, `describe.only('auth', ...)`, or `xit('loads', ...)` in `server/tests/` or `web/src/**/*.spec.ts`.
- **Good:** Running all tests unconditionally, or annotating a temporary tracked skip with `// tracked-skip: <issue-or-reason>`.
- **Enforced by:** `scripts/check-invariants.mjs` (TypeScript AST scan)
- **Added from:** Test-hygiene retrofit
- **Status:** active

### SC-08. Block module/method mocking (`mock.module`, `vi.mock`, `jest.mock`, `spyOn`) in tests
- **Why:** Keeps server and web tests exercising real Hono routes, embedded SQLite, and Angular services with injected leaf adapters (`FetchLike`, `DownloaderAdapter`) instead of mocking internal modules.
- **Bad:** `mock.module('../src/db', ...)`, `vi.mock(...)`, `jest.mock(...)`, or `spyOn(service, 'method')` in test files.
- **Good:** Passing a real temp/in-memory SQLite DB and an explicit leaf `FetchLike` or `DownloaderAdapter` into the app factory.
- **Enforced by:** `scripts/check-invariants.mjs` (TypeScript AST scan)
- **Added from:** Test-hygiene retrofit
- **Status:** active
