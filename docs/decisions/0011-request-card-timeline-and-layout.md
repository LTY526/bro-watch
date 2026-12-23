# 0011: Request Card Media-Type Badges, Inline Movie Layout & Lifecycle Timestamps

## Decision

Upgrade the `/requests` view (`web/src/app/features/requests/`) for both Normal Users (*My Requests*) and Admins (*All Requests*) so every request card communicates media type, status, notes/reasons, and lifecycle timing cleanly without redundant controls:

1. **Always-Visible `MOVIE` / `SERIES` Badge & Clickable Navigation:**
   - Render a distinct `MOVIE` or `SERIES` pill badge next to every request title on both Normal User and Admin views.
   - Keep both the poster thumbnail and title linked directly to `/title/:mediaType/:imdbId` for one-tap inspection.

2. **Media-Type-Aware Card Layout (`shouldShowExpandToggle`):**
   - **Movies (`mediaType === 'movie'`):** Never render an `Items (1)` / `Hide` expand toggle or collapsible drawer. Render any movie-level fulfillment note or decline reason directly inline on the card (falling back to the single underlying movie item when needed) and omit redundant `1/1 Fulfilled` / `1 Pending` counts since the `MOVIE` badge, status badge, and timeline already convey the state clearly.
   - **TV Series (`mediaType === 'series'`):** Preserve the itemized summary counts (`4/5 Fulfilled · 1 Rejected`) and render an `Episodes (N)` / `Hide` expand toggle to inspect individual episodes (`S01E01`, `S01E02`, ...), including each episode's status badge, per-episode lifecycle timestamp, fulfillment note, decline reason, and Admin `Reopen` control.
   - **Fulfilled Display Copy:** Render backend `'available'` status in the Requests UI as **`FULFILLED`** (`formatStatusLabel('available') === 'FULFILLED'`, series summary `N/M Fulfilled`, external modal CTA `Mark Fulfilled`) while preserving the `'available'` API/database value unchanged.

3. **Request & Episode Lifecycle Timestamps (`buildRequestTimeline`, `buildEpisodeTimestamp`, `formatRequestTimestamp`):**
   - Add pure, deterministic formatting and timeline-building utilities in `web/src/app/features/requests/requests.utils.ts`:
     - Always display **Requested `<date/time>`** from `req.createdAt` with a full locale timestamp tooltip (`title`).
     - Display the relevant terminal or latest milestone beside it:
       - `available` → **Fulfilled `<date/time>`** using the latest `resolvedAt` across available items (falling back to `req.updatedAt`).
       - `partial` → **Fulfilled `<date/time>`** (latest `resolvedAt` across available items, falling back to `req.updatedAt`) when at least one item is available; otherwise **Updated `<date/time>`** (`req.updatedAt`).
       - `declined` → **Declined `<date/time>`** using the latest `resolvedAt` across declined items (falling back to `req.updatedAt`).
       - `cancelled` → **Cancelled `<date/time>`** (`req.updatedAt`).
       - `failed` → **Failed `<date/time>`** (`req.updatedAt`).
     - For expanded series episodes, display per-episode timestamps (`Fulfilled`, `Declined`, `Cancelled`, `Failed`) using `item.resolvedAt ?? item.updatedAt` for resolved states and `item.updatedAt` for cancelled/failed states.
   - Format timestamps concisely with `Intl.DateTimeFormat` (`MMM d, h:mm a`, adding the year when different from the current year) and expose full date/time precision in the `title` attribute so narrow mobile viewports wrap cleanly without horizontal overflow.

4. **Backend Timestamp Completeness Verification:**
   - Verified `server/src/services/downloader.ts` (`finalizeDownload` and `completeAlreadyMovedRow`) and `server/src/services/requests.ts` (`external` and `decline` dispositions, `reopenRequestItems`, and `cancelRequest`): `request_items.resolved_at` is already populated on download completion, external fulfillment, and decline, cleared on reopen, and `requests.updated_at` is updated on every status transition including cancellation and failure.
   - Strengthened `server/tests/requests.test.ts` to assert `resolvedAt` on download completion, decline, reopen (`null`), and external fulfillment.

## Why

- **Eliminate wasted clicks on Movie cards:** Expanding a single-item movie request only revealed a redundant `Movie AVAILABLE` pill; surfacing movie notes, reasons, and timestamps inline makes movie status immediately scannable on desktop and mobile.
- **Give requestors and admins full lifecycle visibility:** Showing when a request was submitted and when it was fulfilled, declined, cancelled, or failed answers the most common follow-up question during real household usage without requiring database or log inspection.
- **Preserve XSS and RBAC boundaries (`R04`, `R14`):** All text, notes, reasons, and formatted dates are rendered exclusively via Angular `{{ }}` interpolation (zero `[innerHTML]`), and Admin-only metadata (`username`, `EXTERNAL`/`MIXED`, `OVERLAP`, fulfillment/rejection/reopen actions) remains strictly gated behind `auth.isAdmin()`.

## Alternatives considered

- **Relative-only timestamps ("2 hours ago"):** Rejected because relative strings drift without live interval timers and obscure exact fulfillment dates on older requests; compact absolute date/time (`Dec 23, 2:24 PM`) with full tooltip stays accurate indefinitely and wraps cleanly on mobile.
- **Adding new server-side timestamp columns (e.g. `fulfilled_at`, `cancelled_at`):** Rejected as unnecessary schema churn because `requests.created_at`, `requests.updated_at`, and `request_items.resolved_at` already capture exact request creation, per-item fulfillment/decline, and terminal transition timestamps.

## Consequences

- `web/src/app/features/requests/requests.utils.ts` exports `formatMediaTypeLabel`, `shouldShowExpandToggle`, `getMovieInlineDetails`, `formatRequestTimestamp`, `formatFullTimestamp`, `buildRequestTimeline`, and `buildEpisodeTimestamp`.
- `web/src/app/features/requests/requests.component.ts` updates request card markup for responsive mobile wrapping, inline movie details, `MOVIE`/`SERIES` pills, `Episodes (N)` expand buttons for series only, and card + episode timestamps.
- Unit tests in `web/src/app/features/requests/requests-utils.spec.ts` and `server/tests/requests.test.ts` cover all helper branches and backend `resolvedAt` persistence.

## References

- GitHub Issue: `https://github.com/LTY526/bro-watch/issues/19`
- Prior ADR: `docs/decisions/0007-webui-media-requests-downloads.md`
- Spec: `docs/specs/t11-request-card-timeline-and-layout.md`
