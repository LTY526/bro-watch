# bro-watch User Guide

`bro-watch` is a self-hosted media catalog, request portal, and Jellyfin library organizer that runs in a single Docker container.

- [First-Run Setup & User Roles](#first-run-setup--user-roles)
- [Search & Title Details](#search--title-details)
- [Requesting Media & Tracking Status](#requesting-media--tracking-status)
- [Admin Fulfillment & Batch Season Matching](#admin-fulfillment--batch-season-matching)
- [Live Downloads Queue](#live-downloads-queue)
- [Managing Users & Settings](#managing-users--settings)

## First-Run Setup & User Roles

When starting `bro-watch` against an empty `/config` directory, navigating to the WebUI opens the **Setup Wizard** (`/setup`) where you create the initial **Admin** account (minimum 8-character password). Once the first admin exists, `/setup` is permanently locked. *(Alternatively, you can pre-seed the initial admin via `ADMIN_USERNAME` and `ADMIN_PASSWORD` environment variables.)*

`bro-watch` enforces two distinct roles:

| Capability | Normal User | Admin |
| --- | --- | --- |
| Search catalog & browse seasons/episodes | Yes | Yes |
| View **`In Jellyfin`** library availability badges | Yes | Yes |
| Submit & track own media requests | Yes | Yes |
| View all requests & fulfill / decline / reopen items | No | Yes |
| Query configured HTTP stream manifests & queue downloads | No | Yes |
| Browse container media directories & manage live queue | No | Yes |
| Manage users, write-only service credentials & library roots | No | Yes |

Normal users never receive stream manifest URLs, direct source URLs, host filesystem paths, or admin configuration values.

## Search & Title Details

- **Search (`/search`):** Enter a movie or TV series title and filter by **All**, **Movies**, or **TV Series**. When Jellyfin integration is enabled in Settings, cards display a subtle **`In Jellyfin`** badge for titles already present in your library.
- **Title Detail (`/title/:type/:id`):** Displays synopsis, genres, rating, and library status. For TV series, switch across seasons (including **`Season 00` Specials**), view unreleased air-date badges, and select individual episodes or an entire season with **Select Season**.
  - For normal users, titles or episodes already in Jellyfin are flagged and automatically skipped during selection.
  - Admins remain unrestricted so they can download higher-quality upgrades or replacements into their library (protected by no-clobber destination checks).

## Requesting Media & Tracking Status

1. From any movie or series title page, select the title or desired episodes and click **Request**.
2. Add an optional note (for example, a quality or audio preference) and submit.
3. **Graceful deduplication:** If some selected episodes are already requested by you or already present in Jellyfin, `bro-watch` silently skips those items, submits only the net-new items, and displays a clear summary toast (for example, *Added 3 requests (1 already requested, 1 already in Jellyfin)*).
4. Open **Requests (`/requests`)** to monitor progress in real time:
   - Each request shows itemized progress counts (such as `4/5 Available · 1 Rejected`), a live progress bar while transfers are running, and expandable per-episode badges with fulfillment notes or decline reasons.
   - Normal users can cancel their own `pending` requests at any time.

## Admin Fulfillment & Batch Season Matching

Admins can initiate transfers directly from a title page (**Download**) or from **Requests → Fulfill**.

### Single Title or Episode Source Picker
- Filter available HTTP streams by resolution, **Cached only** (enabled by default in Settings), or text search, and sort by addon order or file size.
- Non-HTTP or informational entries are displayed clearly as **Unsupported / Info** without breaking the list.
- Queueing an **Uncached** stream prompts an explicit confirmation dialog before proceeding.
- Choose a **Library Root** preset or click **Browse Folder** to navigate configured media roots and create subfolders. Toggle **Jellyfin Naming** on or off and inspect the exact live destination path preview before starting.
- If the destination file already exists, `bro-watch` returns a `409` collision prompt allowing you to **Keep Both (Suffix)**, **Overwrite Existing**, or **Pick Another Folder**—never silently overwriting existing media.

### Per-Season Batch Matching & One-Pass Resolution
When fulfilling or downloading multiple episodes:
1. Select an anchor episode per season and pick your preferred release.
2. Click **Auto-Match Season** to score candidates across the remaining episodes using release group, resolution, codec, HDR, audio, and cache compatibility.
3. Review the editable **Batch Review Table**, where each episode shows a confidence badge (`High`, `Medium`, `No Match`) and lets you choose one of four per-episode dispositions:
   - **Download** (with a dropdown to swap to any alternative stream)
   - **Keep Pending** (default for unmatched request items)
   - **Fulfill Externally** (mark as available with an optional note when added manually outside `bro-watch`)
   - **Reject** (decline with a required reason visible to the requester)
4. Submit all dispositions in a single atomic operation. Declined items can be reopened later with **Reopen** if sources become available.

## Live Downloads Queue

Admins monitor transfers in **Downloads (`/downloads`)** or from the topbar **Queue** slide-over sheet anywhere in the app:

- **Active Queue:** Live SSE progress bars, transfer speed, ETA, and destination path, with **Pause**, **Resume**, and **Cancel** controls. Cancelling an active transfer stops `aria2c`, deletes its `.incomplete/<id>/` staging directory, and reverts any linked request item back to `pending`.
- **Pre-move validation:** Before moving a finished file into a media library, `bro-watch` verifies there is no remaining `.aria2` control file, checks container magic bytes (rejecting HTML/JSON/XML/text error pages), and validates file size. Failed validations stay quarantined and never enter your Jellyfin directories.
- **History:** Displays completed, failed, and cancelled items. Use **Retry (Re-fetch URL)** on failed/cancelled transfers to fetch a fresh matching stream URL automatically. **Remove from History** deletes only the database history entry and never touches media files on disk.

## Managing Users & Settings

- **Users (`/users`):** Create, edit roles (`admin` / `user`), reset passwords, or delete accounts. Role changes, password resets, and deletions immediately revoke active sessions and disconnect open SSE streams for that user. The sole remaining admin cannot be deleted or demoted.
- **Settings (`/settings`):**
  - **Stream Manifest & Jellyfin Credentials (Write-Only):** Stored URLs and API keys are never sent back to the browser. Leaving a secret input blank preserves the saved value; click **Clear** explicitly to remove it. Use **Test Connection** to validate either saved or unsaved candidate values before saving.
  - **Library Roots:** Map each container mount path (e.g., `/media/movies`) to its corresponding Jellyfin path (e.g., `/data/movies`) for targeted library refreshes.
  - **Naming & Refresh Toggles:** Toggle default Jellyfin naming, automatic coalesced library refreshes, default cached-only filtering, and `aria2c` concurrency/bandwidth limits.
  - **Outbox Dead-Letter Panel:** Inspect any background side-effect jobs (such as Jellyfin refresh calls when Jellyfin was offline) that exhausted retries and re-queue them with one click.
- **Theme:** Switch between **Dark Mode** (Midnight Slate + Ocean Teal) and **Light Mode** from the sidebar or topbar at any time.
