# t11-request-card-timeline-and-layout

- **GitHub Issue:** `https://github.com/LTY526/bro-watch/issues/19`
- **ADR:** `docs/decisions/0011-request-card-timeline-and-layout.md`
- **Depends on:** `T05` (`docs/specs/t05-requests-workflow-and-lifecycle.md`), `T07` (`docs/specs/t07-webui-media-requests-downloads.md`)

## Goal

Polish the Requests view for both Normal Users and Admins by adding clear `MOVIE` / `SERIES` badges, removing the redundant expand toggle on movie cards in favor of inline details, and surfacing clear request and per-episode lifecycle timestamps (requested, fulfilled, declined, cancelled, failed) with mobile-friendly wrapping.

## Acceptance criteria

- [x] Backend timestamp completeness verified across `server/src/services/downloader.ts` and `server/src/services/requests.ts`: `request_items.resolved_at` is set on download completion, external fulfillment, and decline, cleared on reopen, and `requests.updated_at` reflects cancellation and failure; unit test assertions in `server/tests/requests.test.ts` cover download completion, decline, reopen, and external fulfillment `resolvedAt`.
- [x] Every request card (Normal User and Admin) displays a `MOVIE` or `SERIES` pill badge next to the clickable title and clickable poster (`/title/:mediaType/:imdbId`).
- [x] Requests UI renders backend `'available'` status unambiguously as **`FULFILLED`** (status badges, series progress summaries like `4/5 Fulfilled · 1 Rejected`, and external fulfillment modal CTA `Mark Fulfilled`) without changing the underlying `'available'` API status value.
- [x] Movie requests (`mediaType === 'movie'`) never display an `Items (1)` / `Hide` expand button or collapsible drawer, omit redundant `1/1 Fulfilled` summary counts, and render any fulfillment note or decline reason inline on the card.
- [x] Series requests (`mediaType === 'series'`) retain itemized summary counts and show an `Episodes (N)` / `Hide` expand toggle revealing requested episodes (`S01E01`, ...) with status badges, per-episode resolved/status timestamps, fulfillment notes, decline reasons, and Admin `Reopen` controls.
- [x] Pure utilities in `web/src/app/features/requests/requests.utils.ts` format compact date/time values and full tooltip titles and build lifecycle timelines covering `pending`, `downloading`, `available` (`resolvedAt` with `updatedAt` fallback), `partial` (latest `Fulfilled` when any item is available, else `Updated`), `declined`, `cancelled`, and `failed`.
- [x] All dynamic strings render via Angular `{{ }}` interpolation (zero `[innerHTML]`), strict Admin/Normal User RBAC separation is preserved, and narrow mobile viewports wrap cleanly without horizontal overflow.
- [x] Unit tests in `web/src/app/features/requests/requests-utils.spec.ts` and `server/tests/requests.test.ts` plus `cd server && bun test`, `cd server && bun run typecheck`, `cd web && bun test`, `cd web && bunx --bun tsc -p tsconfig.spec.json --noEmit`, and `cd web && bunx --bun ng build` all exit `0`.
- [x] Zero forbidden external-UI or piracy-adjacent references appear anywhere in code, comments, UI copy, docs, commits, or PR metadata (`C10`).

## Scope-out

- Adding new database columns or altering REST API schemas (existing `createdAt`, `updatedAt`, and per-item `resolvedAt` already supply all required timestamps).
- Changes to Settings, Jellyfin availability filters (`T09`), or Catalog search/title detail (`T10`).
