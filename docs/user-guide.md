# bro-watch User Guide

`bro-watch` is a self-hosted media catalog, request portal, and Jellyfin library organizer that runs in a single Docker container.

- [First-Run Setup & User Roles](#first-run-setup--user-roles)
- [Search & Title Details](#search--title-details)
- [Requesting Media, Credits & Tracking Status](#requesting-media-credits--tracking-status)
- [In-App Notifications & Saved Email Targets](#in-app-notifications--saved-email-targets)
- [Admin Fulfillment & Batch Season Matching](#admin-fulfillment--batch-season-matching)
- [Live Downloads Queue](#live-downloads-queue)
- [Managing Users & Settings](#managing-users--settings)
- [Setting up Cloudflare Domain Email with Resend](#setting-up-cloudflare-domain-email-with-resend)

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

## Requesting Media, Credits & Tracking Status

1. From any movie or series title page, select the title or desired episodes and click **Request**.
2. Add an optional note (for example, a quality or audio preference). If outbound email is useful to you, toggle email alerts and select one or more of your saved email addresses (or click **+ Add email** inline to save a new address).
3. **Request Credits (when enabled):**
   - Each net-new request costs **1 credit** (whether a movie or a multi-episode TV series request). Requests where every selected item is already requested or already in Jellyfin cost **0 credits**.
   - Normal users top up daily to the configured allowance (default **5 credits/day**) at local midnight in the configured **Server Timezone**, preserving any extra admin-granted credits above the daily allowance. Admins always have **unlimited (`∞`)** credits.
   - Credits are automatically refunded (`+1`) once if you cancel a pending request, an admin declines the entire request, or an admin cancels a request with zero available items.
   - Click the topbar credit pill (or open **Account → Credit History**) to inspect your append-only credit ledger. If an admin disables Request Credits in Settings, all credit limits and badges disappear cleanly across open sessions without deleting prior history.
4. **Graceful deduplication:** If some selected episodes are already requested by you or already present in Jellyfin, `bro-watch` silently skips those items, submits only the net-new items, and displays a clear summary toast (for example, *Added 3 requests (1 already requested, 1 already in Jellyfin)*).
5. Open **Requests (`/requests`)** to monitor progress in real time:
   - Each request shows itemized progress counts (such as `4/5 Available · 1 Rejected`), a live progress bar while transfers are running, and expandable per-episode badges with fulfillment notes or decline reasons.
   - Normal users can cancel their own `pending` requests at any time.

## In-App Notifications & Saved Email Targets

- **Live Notification Bell:** Both admins and normal users see a live notification bell in the top bar with an unread badge updated in real time via SSE. Clicking any notification marks it read and navigates directly to the linked request (highlighting it even if it is not on page 1) or to the Downloads view for admin download failures.
- **Terminal-Only User Alerts:** For TV series requests, `bro-watch` waits until every episode settles (`pending === 0` and `downloading === 0`) and sends one consolidated notification (`available`, `partial`, `failed`, `declined`, or admin `cancelled`) instead of spamming per-episode updates while downloads are in progress.
- **Saved Email Targets (No Verification Required):** Open the topbar **Account** menu to save up to **5 email addresses** with optional labels and default selections (pre-checked whenever you open the Request dialog). Admins can also toggle **Receive admin alerts** on each saved email address.
- **Read-In-App Suppression:** When outbound email is enabled and **Suppress email if already read in-app** is on (default), reading a notification in the bell (or acting on / cancelling a request) before the digest timer fires skips the redundant email automatically.

## Admin Fulfillment & Batch Season Matching

Admins can initiate transfers directly from a title page (**Download**) or from **Requests → Fulfill**.

### Dynamic Multi-Source Fulfillment (Providers)
The Admin Source Picker dynamically renders a scrollable switcher containing only providers that are both **enabled** and **configured** under **Settings → Providers** (disabled or unconfigured providers are hidden automatically):
- **AIOStreams (`stream_search`):** Query configured stream manifests, filter by resolution/cache status, run per-season auto-matching, and optionally attach OpenSubtitles sidecar subtitles (in-picker OpenSubtitles attachment is scoped to `stream_search` providers).
- **OpenList & Remote Browsers (`remote_browser`):** Browse configured remote drive providers (such as OpenList mounted Baidu/Quark drives) with breadcrumbs, refresh, role badges (`Video`, `Subtitle`, `Extra`), and multi-folder selection. Remote browser access is strictly read-only.
- **Direct URLs (`url_paste`):** Paste one or more HTTP(S) links (`url` or `filename | url`) with optional shared headers (`User-Agent`, `Cookie`, `Referer`, or custom lines), toggle redirect pre-probing off for single-use/signed links, click **Probe URLs** on demand to inspect remote filenames/sizes, or select a container extension (`.mp4` / `.mkv`) for extensionless links.
- **Shared Episode Mapper:** Selected remote browser or Direct URL files enter the Episode Mapper, where you can adjust `Season` and `Episode Offset`, switch any file between **Video**, **Subtitle** (with language tag; paired subtitles stage with their video, standalone subtitles install directly next to existing library videos), and **Uncategorized** (**Download to directory** with unrestricted file types or **Remove** from batch).
- **Zero-Provider Empty State:** If no providers are enabled and configured, Source Picker shows a direct link to **Admin → Settings → Providers**. When opened for a pending user request, **Mark Fulfilled Externally** and **Reject with Reason** remain available in-picker.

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

- **Dynamic Provider Filter Bar:** Filter both **Active Queue** (client-side with live counts per provider while keeping the topbar Queue badge on the unfiltered active total) and **History** (server-side via `?sourceProvider=` with automatic page 1 reset) using the scrollable **All** + registered providers bar.
- **Active Queue:** Live SSE progress bars, transfer speed, ETA, provider source badge, and destination path, with **Pause**, **Resume**, and **Cancel** controls. Cancelling an active transfer stops `aria2c`, deletes its `.incomplete/<id>/` staging directory, and reverts any linked request item back to `pending`.
- **Pre-move validation:** Before moving a finished file into a media library, `bro-watch` verifies there is no remaining `.aria2` control file, checks container magic bytes (rejecting HTML/JSON/XML/text error pages), and validates file size. Failed validations stay quarantined and never enter your Jellyfin directories.
- **History:** Displays completed, failed, and cancelled items with uniform provider badges (for example **AIOStreams**, **OpenList**, **Direct URL**, or any registered/historical provider) plus an **Extra** badge for uncategorized files. Retry actions follow each provider's strategy: one-click **Retry (Re-fetch URL)** / **Retry (Re-resolve)** for auto-resolvable providers, or **Retry with Fresh URL** modal for providers requiring a replacement link and optional headers. **Remove from History** deletes only the database history entry and never touches media files on disk.

## Managing Users & Settings

- **Users (`/users`):** Create, edit roles (`admin` / `user`), reset passwords, or delete accounts. When Request Credits are enabled, admins can view each user's live balance, add or deduct credits with an audit note, set a per-user daily allowance override (including `0`), and inspect the user's ledger history. Role changes, password resets, and deletions immediately revoke active sessions and disconnect open SSE streams for that user. The sole remaining admin cannot be deleted or demoted.
- **Settings (`/settings`):**
  - **Stream Manifest & Jellyfin Credentials (Write-Only):** Stored URLs and API keys are never sent back to the browser. Leaving a secret input blank preserves the saved value; check **Clear** explicitly to remove it. Use **Test Manifest** / **Test Connection** to validate either saved or unsaved candidate values before saving.
  - **Library Roots:** Map each container mount path (e.g., `/media/movies`) to its corresponding Jellyfin path (e.g., `/data/movies`) for targeted library refreshes.
  - **Naming & Refresh Toggles:** Toggle default Jellyfin naming, automatic coalesced library refreshes, default cached-only filtering, and `aria2c` concurrency/bandwidth limits.
  - **Request Credits & Timezone:** Toggle the Request Credits feature on or off globally, set the default daily credit allowance (`0–1000`), and choose the IANA **Server Timezone** used for daily midnight credit refills and daily digest times.
  - **Notifications & Email:** Enable outbound email delivery via **Resend API** (with an inline Cloudflare setup checklist) or **Generic SMTP** (`nodemailer`), manage write-only API keys / SMTP passwords, click **Send Test Email** to test unsaved overrides before saving, manage your admin alert targets alongside optional static fallback recipients, configure independent **Admin** and **User** digest schedules (**Smart Debounce**, **Every X Hours**, or **Daily Digest**), and toggle read-in-app suppression and opt-in download-failure alerts.
  - **Outbox Dead-Letter Panel:** Inspect any background side-effect jobs (such as Jellyfin refresh calls or email digests when an upstream service was offline) that exhausted retries and re-queue them with one click.
- **Theme:** Switch between **Dark Mode** (Midnight Slate + Ocean Teal) and **Light Mode** from the sidebar or topbar at any time.

## Setting up Cloudflare Domain Email with Resend

Cloudflare Email Routing only forwards **inbound** mail—it does not provide an outbound SMTP/API relay. To send reliable outbound notifications from your Cloudflare-managed domain without running into residential ISP port 25/587 blocks, pair Cloudflare DNS with **Resend** (free tier: 3,000 emails/month, 100/day, sent over HTTPS):

1. **Create a Resend account & add your domain:**
   - Sign in at [resend.com](https://resend.com) and go to **Domains → Add Domain**.
   - Enter your Cloudflare-managed domain or a dedicated sending subdomain such as `mail.yourdomain.com` (recommended to keep notification DNS records isolated from your root domain's main inbox).
2. **Publish DNS records in Cloudflare:**
   - Click **Sign in to Cloudflare** inside Resend to automatically create the required `SPF` (TXT), `DKIM` (TXT), and optional `DMARC` (TXT) records—or copy and paste each record manually into your Cloudflare DNS dashboard with Proxy status set to **DNS only**.
   - Return to Resend and click **Verify DNS Records**. Verification usually completes within 1–2 minutes.
3. **Create a scoped Sending API key:**
   - Go to **API Keys → Create API Key**, choose **Sending access**, restrict it to your verified domain, and copy the generated `re_...` key.
4. **Configure `bro-watch` Settings:**
   - Open **Settings → Notifications & Email** in `bro-watch`.
   - Select **Resend API**, set **From Name** (for example `bro-watch`), set **From Address** to an address on your verified domain (for example `noreply@mail.yourdomain.com`), and paste your `re_...` token into **Resend API Key**.
5. **Send a test email & enable delivery:**
   - Enter your own email in **Send Test Email** and click **Send Test Email** to verify delivery before saving.
   - Toggle **Enable Outbound Email Delivery** on, opt at least one of your saved admin emails into **Admin alerts** (or add a static fallback recipient), adjust your Admin/User digest schedules if desired, and click **Save Notifications & Email**.

*(Prefer an existing SMTP relay such as SMTP2GO, Brevo, Mailgun, Postmark, Fastmail, or a local relay? Switch the provider to **Generic SMTP**, enter your host, port `587` for STARTTLS or `465` with Implicit TLS enabled, optional credentials, and verify with **Send Test Email**.)*
