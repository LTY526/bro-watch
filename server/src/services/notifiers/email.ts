import type { Database } from 'bun:sqlite';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../../config';
import {
  getKnownSecrets,
  getRawSettings,
  type RawSettings,
} from '../../routes/settings';
import { sanitizeErrorMessage } from '../../security/redact';
import {
  createEmailProvider,
  type EmailProviderConfig,
  type EmailProviderFactory,
  type SmtpTransportFactory,
} from './email-providers';
import type {
  DeliveryContext,
  DigestDeliveryItem,
  EmailAttachment,
  EmailTestOverrides,
  INotifier,
} from './types';

export const BRAND_LOGO_CID = 'bro-watch-logo';
export const BRAND_LOGO_FILENAME = 'bro-watch-logo.png';

export interface EmailNotifierOptions {
  db: Database;
  config?: AppConfig;
  providerFactory?: EmailProviderFactory;
  fetchFn?: typeof fetch;
  createSmtpTransport?: SmtpTransportFactory;
  timeoutMs?: number;
  resendApiUrl?: string;
  logoPng?: Buffer | null;
}

export interface ResolvedTestEmailConfig extends EmailProviderConfig {
  emailFromAddress: string | null;
  emailFromName: string;
}

type StatusTone = 'available' | 'partial' | 'declined' | 'failed' | 'cancelled' | 'pending';

interface EnrichedDigestItem {
  eventType: DigestDeliveryItem['eventType'];
  statusTone: StatusTone;
  statusLabel: string;
  subjectHeading: string;
  title: string;
  year: string | null;
  mediaLabel: string;
  metaLine: string;
  posterUrl: string | null;
  detail: string;
  noteLabel: string | null;
  note: string | null;
  creditRefunded: boolean;
}

export interface RenderedEmailContent {
  subject: string;
  html: string;
  text: string;
  attachments?: readonly EmailAttachment[];
}

const logoCache = new Map<string, Buffer | null>();

function resolveBrandLogoPng(config?: AppConfig): Buffer | null {
  const cacheKey = config?.staticDir ?? '__default__';
  if (logoCache.has(cacheKey)) {
    return logoCache.get(cacheKey) ?? null;
  }

  const candidates: string[] = [];
  if (config?.staticDir) {
    candidates.push(path.join(config.staticDir, 'icon-192.png'));
  }
  candidates.push(
    path.resolve(import.meta.dir, '../../../../web/public/icon-192.png'),
    path.resolve(process.cwd(), 'web/public/icon-192.png'),
    path.resolve(process.cwd(), '../web/public/icon-192.png'),
  );

  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) {
        const buffer = readFileSync(candidate);
        if (buffer.length > 0) {
          logoCache.set(cacheKey, buffer);
          return buffer;
        }
      }
    } catch {
      // Ignore unreadable path and try next candidate
    }
  }

  logoCache.set(cacheKey, null);
  return null;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function stripHeaderLineBreaks(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

export function formatEmailFromHeader(fromName: string, fromAddress: string): string {
  const cleanAddress = stripHeaderLineBreaks(fromAddress);
  const cleanName = stripHeaderLineBreaks(fromName);
  if (!cleanName) {
    return cleanAddress;
  }
  if (/^[A-Za-z0-9 _-]+$/.test(cleanName)) {
    return `${cleanName} <${cleanAddress}>`;
  }
  const escaped = cleanName.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${escaped}" <${cleanAddress}>`;
}

function readString(payload: Record<string, unknown>, key: string, fallback = ''): string {
  const value = payload[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback;
}

function readNumber(payload: Record<string, unknown>, key: string): number | null {
  const value = payload[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readCounts(payload: Record<string, unknown>): Record<string, number> | null {
  const raw = payload.counts;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const out: Record<string, number> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof val === 'number' && Number.isFinite(val)) {
      out[key] = val;
    }
  }
  return out;
}

export function sanitizePosterUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\s"'<>]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function computePosterMonogram(title: string): string {
  const words = title
    .replace(/[^A-Za-z0-9\s]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0);
  if (words.length === 0) return 'BW';
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  return `${words[0]![0] ?? ''}${words[1]![0] ?? ''}`.toUpperCase() || 'BW';
}

function extractUserIdFromContext(ctx: DeliveryContext): number | null {
  if (
    typeof ctx.recipientUserId === 'number' &&
    Number.isSafeInteger(ctx.recipientUserId) &&
    ctx.recipientUserId > 0
  ) {
    return ctx.recipientUserId;
  }
  const userMatch = /^user:(\d+)$/.exec(ctx.bucketKey);
  if (userMatch) {
    const id = Number(userMatch[1]);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  }
  const adminMatch = /^admin:(\d+):/.exec(ctx.bucketKey);
  if (adminMatch) {
    const id = Number(adminMatch[1]);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  }
  return null;
}

function lookupRecipientUsername(db: Database, ctx: DeliveryContext): string | null {
  const userId = extractUserIdFromContext(ctx);
  if (userId === null) return null;
  try {
    const row = db
      .query<{ username: string }, [number]>('SELECT username FROM users WHERE id = ?')
      .get(userId);
    const trimmed = row?.username?.trim() ?? '';
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

function lookupRequestFallbackMedia(
  db: Database,
  requestIds: readonly number[],
): Map<number, { posterUrl: string | null; year: string | null }> {
  const map = new Map<number, { posterUrl: string | null; year: string | null }>();
  const uniqueIds = Array.from(new Set(requestIds.filter((id) => Number.isSafeInteger(id) && id > 0)));
  if (uniqueIds.length === 0) return map;

  try {
    const placeholders = uniqueIds.map(() => '?').join(', ');
    const rows = db
      .query<{ id: number; poster_url: string | null; year: string | null }, number[]>(
        `SELECT id, poster_url, year FROM requests WHERE id IN (${placeholders})`,
      )
      .all(...uniqueIds);
    for (const row of rows) {
      map.set(row.id, {
        posterUrl: sanitizePosterUrl(row.poster_url),
        year: row.year && row.year.trim().length > 0 ? row.year.trim() : null,
      });
    }
  } catch {
    // Ignore lookup failure and rely on payload fields
  }
  return map;
}

function describeDigestItem(
  item: DigestDeliveryItem,
  fallbackMedia?: { posterUrl: string | null; year: string | null },
): EnrichedDigestItem {
  const payload = item.payload;
  const title = readString(payload, 'title', 'Untitled media');
  const year = readString(payload, 'year') || fallbackMedia?.year || null;
  const posterUrl = sanitizePosterUrl(payload.posterUrl) ?? fallbackMedia?.posterUrl ?? null;
  const mediaType = readString(payload, 'mediaType', 'movie');
  const mediaLabel = mediaType === 'series' ? 'Series' : 'Movie';

  if (item.eventType === 'request_created') {
    const requester = readString(payload, 'requesterUsername', 'A user');
    const itemCount = readNumber(payload, 'itemCount');
    const note = readString(payload, 'note') || null;
    const episodeMeta =
      mediaType === 'series' && itemCount !== null && itemCount > 0
        ? `${itemCount} episode${itemCount === 1 ? '' : 's'}`
        : null;
    const metaParts = [mediaLabel, `Requested by ${requester}`, episodeMeta].filter(
      (part): part is string => Boolean(part),
    );
    const episodeText = episodeMeta ? ` (${episodeMeta})` : '';

    return {
      eventType: item.eventType,
      statusTone: 'pending',
      statusLabel: 'New Request',
      subjectHeading: `New request: ${title}`,
      title,
      year,
      mediaLabel,
      metaLine: metaParts.join(' · '),
      posterUrl,
      detail: `${requester} requested ${title}${episodeText}.`,
      noteLabel: note ? 'Requester note' : null,
      note,
      creditRefunded: false,
    };
  }

  if (item.eventType === 'request_resolved') {
    const rawStatus = readString(payload, 'status', 'updated').toLowerCase();
    const counts = readCounts(payload);
    const declineReason = readString(payload, 'declineReason') || null;
    const fulfillmentNote = readString(payload, 'fulfillmentNote') || null;
    const creditRefunded = payload.creditRefunded === true;

    let statusTone: StatusTone = 'pending';
    let statusLabel = 'Updated';
    let subjectStatus = rawStatus;
    let detail = `Your request for ${title} was updated.`;
    let extraMeta: string | null = null;
    let noteLabel: string | null = null;
    let note: string | null = null;

    switch (rawStatus) {
      case 'available': {
        statusTone = 'available';
        statusLabel = 'Ready to Watch';
        subjectStatus = 'ready to watch';
        const availCount = counts?.available ?? 0;
        if (mediaType === 'series' && availCount > 0) {
          extraMeta = `${availCount} episode${availCount === 1 ? '' : 's'} available`;
          detail = `All ${availCount} requested episode${availCount === 1 ? '' : 's'} ${availCount === 1 ? 'is' : 'are'} in the library and ready to stream.`;
        } else {
          extraMeta = 'Added to library';
          detail = 'Added to the library and ready to stream.';
        }
        if (fulfillmentNote) {
          noteLabel = 'Admin note';
          note = fulfillmentNote;
        }
        break;
      }
      case 'partial': {
        statusTone = 'partial';
        statusLabel = 'Partially Fulfilled';
        subjectStatus = 'partially fulfilled';
        const parts: string[] = [];
        if ((counts?.available ?? 0) > 0) parts.push(`${counts!.available} available`);
        if ((counts?.failed ?? 0) > 0) parts.push(`${counts!.failed} failed`);
        if ((counts?.declined ?? 0) > 0) parts.push(`${counts!.declined} declined`);
        if ((counts?.cancelled ?? 0) > 0) parts.push(`${counts!.cancelled} cancelled`);
        extraMeta = parts.length > 0 ? parts.join(' · ') : 'Partially fulfilled';
        detail =
          parts.length > 0
            ? `Finished with ${parts.join(', ')}.`
            : `Your request for ${title} was partially fulfilled.`;
        if (declineReason) {
          noteLabel = 'Reason';
          note = declineReason;
        } else if (fulfillmentNote) {
          noteLabel = 'Admin note';
          note = fulfillmentNote;
        }
        break;
      }
      case 'failed': {
        statusTone = 'failed';
        statusLabel = 'Failed';
        subjectStatus = 'failed';
        const failedCount = counts?.failed ?? 0;
        detail =
          mediaType === 'series' && failedCount > 0
            ? `All ${failedCount} requested episode${failedCount === 1 ? '' : 's'} failed to download.`
            : 'This request could not be downloaded.';
        if (fulfillmentNote) {
          noteLabel = 'Note';
          note = fulfillmentNote;
        }
        break;
      }
      case 'declined': {
        statusTone = 'declined';
        statusLabel = 'Declined';
        subjectStatus = 'declined';
        detail = 'Your request was declined by an admin.';
        if (declineReason) {
          noteLabel = 'Reason';
          note = declineReason;
        }
        break;
      }
      case 'cancelled': {
        statusTone = 'cancelled';
        statusLabel = 'Cancelled';
        subjectStatus = 'cancelled';
        const availCount = counts?.available ?? 0;
        detail =
          availCount > 0
            ? `Cancelled by an admin. ${availCount} item${availCount === 1 ? '' : 's'} remain available.`
            : 'This request was cancelled by an admin.';
        break;
      }
      default: {
        if (declineReason) {
          noteLabel = 'Reason';
          note = declineReason;
        } else if (fulfillmentNote) {
          noteLabel = 'Note';
          note = fulfillmentNote;
        }
        break;
      }
    }

    const metaLine = [mediaLabel, extraMeta].filter((part): part is string => Boolean(part)).join(' · ');

    return {
      eventType: item.eventType,
      statusTone,
      statusLabel,
      subjectHeading: `${title} — ${subjectStatus}`,
      title,
      year,
      mediaLabel,
      metaLine,
      posterUrl,
      detail,
      noteLabel,
      note,
      creditRefunded,
    };
  }

  const errorText = readString(payload, 'error', 'Download failed');
  const season = readNumber(payload, 'seasonKey');
  const episode = readNumber(payload, 'episodeKey');
  const epCode =
    season !== null && season >= 0 && episode !== null && episode >= 0
      ? `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`
      : null;
  const epSuffix = epCode ? ` ${epCode}` : '';
  const metaLine = [mediaLabel, epCode].filter((part): part is string => Boolean(part)).join(' · ');

  return {
    eventType: item.eventType,
    statusTone: 'failed',
    statusLabel: 'Download Failed',
    subjectHeading: `Download failed: ${title}${epSuffix}`,
    title,
    year,
    mediaLabel,
    metaLine,
    posterUrl,
    detail: 'Download could not be completed and needs attention.',
    noteLabel: 'Error detail',
    note: errorText,
    creditRefunded: false,
  };
}

function buildDigestSubject(
  described: readonly EnrichedDigestItem[],
  ctx: DeliveryContext,
  brandLabel: string,
): string {
  const prefix = `[${brandLabel}]`;
  if (described.length === 1) {
    return stripHeaderLineBreaks(`${prefix} ${described[0]!.subjectHeading}`);
  }
  if (ctx.audience === 'admin') {
    const allCreated = described.every((item) => item.eventType === 'request_created');
    const allFailed = described.every((item) => item.eventType === 'download_failed');
    if (allCreated) {
      return stripHeaderLineBreaks(`${prefix} ${described.length} new media requests`);
    }
    if (allFailed) {
      return stripHeaderLineBreaks(`${prefix} ${described.length} download failures`);
    }
    return stripHeaderLineBreaks(`${prefix} ${described.length} admin notifications`);
  }
  return stripHeaderLineBreaks(`${prefix} ${described.length} request updates`);
}

function buildGreetingAndIntro(
  described: readonly EnrichedDigestItem[],
  ctx: DeliveryContext,
  recipientUsername: string | null,
): { greeting: string; intro: string; preheader: string } {
  const greeting = recipientUsername
    ? `Hi ${recipientUsername},`
    : ctx.audience === 'admin'
      ? described.every((item) => item.eventType === 'download_failed')
        ? 'Download Alert'
        : 'Admin Digest'
      : 'Hi there,';

  if (described.length === 1) {
    const single = described[0]!;
    const yearSuffix = single.year ? ` (${single.year})` : '';

    if (single.eventType === 'request_created') {
      return {
        greeting,
        intro: 'A new media request is waiting for review.',
        preheader: `${single.detail}`,
      };
    }
    if (single.eventType === 'download_failed') {
      return {
        greeting,
        intro: 'A download failed and needs attention.',
        preheader: `${single.title}${yearSuffix}: ${single.note ?? single.detail}`,
      };
    }

    switch (single.statusTone) {
      case 'available':
        return {
          greeting,
          intro: 'Good news — your request is ready to watch.',
          preheader: `${single.title}${yearSuffix} is now ready to watch.`,
        };
      case 'partial':
        return {
          greeting,
          intro: 'Your request finished with a partial update.',
          preheader: `${single.title}${yearSuffix} — ${single.detail}`,
        };
      case 'failed':
        return {
          greeting,
          intro: 'We ran into an issue fulfilling your request.',
          preheader: `${single.title}${yearSuffix} failed to download.`,
        };
      case 'declined':
        return {
          greeting,
          intro: 'There is an update on your request.',
          preheader: `${single.title}${yearSuffix} was declined.`,
        };
      case 'cancelled':
        return {
          greeting,
          intro: 'Your request has been cancelled.',
          preheader: `${single.title}${yearSuffix} was cancelled.`,
        };
      default:
        return {
          greeting,
          intro: 'There is an update on your request.',
          preheader: `${single.title}${yearSuffix} — ${single.statusLabel}.`,
        };
    }
  }

  if (ctx.audience === 'admin') {
    const allCreated = described.every((item) => item.eventType === 'request_created');
    const allFailed = described.every((item) => item.eventType === 'download_failed');
    const intro = allCreated
      ? `${described.length} new media requests are waiting for review.`
      : allFailed
        ? `${described.length} downloads failed and need attention.`
        : `Here are ${described.length} recent admin notifications.`;
    const titlesPreview = described
      .slice(0, 3)
      .map((item) => item.title)
      .join(', ');
    return {
      greeting,
      intro,
      preheader: `${intro} ${titlesPreview}`,
    };
  }

  const intro = `Here is a summary of your ${described.length} recent request updates.`;
  const titlesPreview = described
    .slice(0, 3)
    .map((item) => `${item.title} (${item.statusLabel})`)
    .join(', ');
  return {
    greeting,
    intro,
    preheader: titlesPreview,
  };
}

function statusColors(tone: StatusTone): { light: string; className: string } {
  switch (tone) {
    case 'available':
      return { light: '#15803d', className: 'bw-status-available' };
    case 'partial':
      return { light: '#b45309', className: 'bw-status-partial' };
    case 'declined':
    case 'failed':
      return { light: '#be123c', className: 'bw-status-danger' };
    case 'cancelled':
      return { light: '#52525b', className: 'bw-status-cancelled' };
    case 'pending':
    default:
      return { light: '#0e7490', className: 'bw-status-pending' };
  }
}

function renderBrandWordmarkHtml(brandName: string): string {
  const normalized = brandName.trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (!normalized || normalized === 'browatch') {
    return `<span class="bw-text" style="color:#18181b;">BRO</span><span class="bw-accent" style="color:#0891b2;">WATCH</span>`;
  }
  return `<span class="bw-text" style="color:#18181b;">${escapeHtml(brandName.trim())}</span>`;
}

function renderEmailShellHtml(options: {
  title: string;
  preheader: string;
  brandName: string;
  hasLogo: boolean;
  bodyHtml: string;
  footerText: string;
}): string {
  const logoCell = options.hasLogo
    ? `<td style="vertical-align:middle;padding-right:11px;"><img src="cid:${BRAND_LOGO_CID}" width="38" height="38" alt="${escapeHtml(options.brandName)}" style="width:38px;height:38px;border-radius:10px;display:block;border:0;" /></td>`
    : '';

  const wordmarkHtml = renderBrandWordmarkHtml(options.brandName);
  const preheaderPadding = '&zwnj;&nbsp;'.repeat(24);

  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width,initial-scale=1" />',
    '<meta name="color-scheme" content="light dark" />',
    '<meta name="supported-color-schemes" content="light dark" />',
    `<title>${escapeHtml(options.title)}</title>`,
    '<style>',
    ':root { color-scheme: light dark; supported-color-schemes: light dark; }',
    '@media (prefers-color-scheme: dark) {',
    '  .bw-canvas { background-color: #0d0e11 !important; }',
    '  .bw-card { background-color: #18181b !important; border-color: #27272a !important; }',
    '  .bw-text { color: #f4f4f5 !important; }',
    '  .bw-muted { color: #a1a1aa !important; }',
    '  .bw-subtle { color: #71717a !important; }',
    '  .bw-accent { color: #22d3ee !important; }',
    '  .bw-divider { border-top-color: #27272a !important; }',
    '  .bw-note { border-left-color: #3f3f46 !important; color: #a1a1aa !important; }',
    '  .bw-status-available { color: #34d399 !important; }',
    '  .bw-status-available-dot { background-color: #34d399 !important; }',
    '  .bw-status-partial { color: #fbbf24 !important; }',
    '  .bw-status-partial-dot { background-color: #fbbf24 !important; }',
    '  .bw-status-danger { color: #fb7185 !important; }',
    '  .bw-status-danger-dot { background-color: #fb7185 !important; }',
    '  .bw-status-cancelled { color: #a1a1aa !important; }',
    '  .bw-status-cancelled-dot { background-color: #a1a1aa !important; }',
    '  .bw-status-pending { color: #22d3ee !important; }',
    '  .bw-status-pending-dot { background-color: #22d3ee !important; }',
    '}',
    '[data-ogsc] .bw-canvas { background-color: #0d0e11 !important; }',
    '[data-ogsc] .bw-card { background-color: #18181b !important; border-color: #27272a !important; }',
    '[data-ogsc] .bw-text { color: #f4f4f5 !important; }',
    '[data-ogsc] .bw-muted { color: #a1a1aa !important; }',
    '[data-ogsc] .bw-subtle { color: #71717a !important; }',
    '[data-ogsc] .bw-accent { color: #22d3ee !important; }',
    '</style>',
    '</head>',
    '<body class="bw-canvas" style="margin:0;padding:0;background-color:#eef1f5;font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',Roboto,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased;">',
    `<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;font-size:1px;line-height:1px;color:transparent;">${escapeHtml(options.preheader)}${preheaderPadding}</div>`,
    '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" class="bw-canvas" style="background-color:#eef1f5;width:100%;">',
    '<tr>',
    '<td align="center" style="padding:24px 12px;">',
    '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" class="bw-card" style="max-width:560px;width:100%;background-color:#ffffff;border:1px solid #e4e4e7;border-radius:14px;">',
    '<tr>',
    '<td style="padding:32px 28px 26px;">',
    '<table role="presentation" cellspacing="0" cellpadding="0" border="0" align="center" style="margin:0 auto 24px auto;">',
    '<tr>',
    logoCell,
    `<td style="vertical-align:middle;font-size:21px;font-weight:800;letter-spacing:0.06em;line-height:1;">${wordmarkHtml}</td>`,
    '</tr>',
    '</table>',
    options.bodyHtml,
    `<div class="bw-divider bw-subtle" style="margin-top:28px;padding-top:16px;border-top:1px solid #e4e4e7;font-size:12px;line-height:1.5;color:#71717a;text-align:center;">${escapeHtml(options.footerText)}</div>`,
    '</td>',
    '</tr>',
    '</table>',
    '</td>',
    '</tr>',
    '</table>',
    '</body>',
    '</html>',
  ].join('');
}

function renderPosterCellHtml(item: EnrichedDigestItem): string {
  if (item.posterUrl) {
    return `<td width="64" valign="top" style="width:64px;vertical-align:top;padding-right:16px;"><img src="${escapeHtml(item.posterUrl)}" width="64" height="96" alt="${escapeHtml(item.title)}" style="width:64px;height:96px;object-fit:cover;border-radius:8px;display:block;border:0;background-color:#162033;" /></td>`;
  }

  const monogram = computePosterMonogram(item.title);
  return [
    '<td width="64" valign="top" style="width:64px;vertical-align:top;padding-right:16px;">',
    '<table role="presentation" width="64" height="96" cellspacing="0" cellpadding="0" border="0" style="width:64px;height:96px;border-radius:8px;background-color:#162033;">',
    `<tr><td align="center" valign="middle" style="text-align:center;vertical-align:middle;font-size:18px;font-weight:700;letter-spacing:0.04em;color:#67e8f9;border-radius:8px;">${escapeHtml(monogram)}</td></tr>`,
    '</table>',
    '</td>',
  ].join('');
}

function renderEditorialItemHtml(item: EnrichedDigestItem, index: number): string {
  const status = statusColors(item.statusTone);
  const dividerStyle =
    index > 0
      ? 'border-top:1px solid #e4e4e7;padding-top:18px;margin-top:18px;'
      : '';
  const dividerClass = index > 0 ? ' class="bw-divider"' : '';
  const yearHtml = item.year
    ? ` <span class="bw-subtle" style="font-weight:400;color:#71717a;font-size:14px;">(${escapeHtml(item.year)})</span>`
    : '';
  const noteHtml = item.note
    ? `<p class="bw-note" style="margin:8px 0 0;font-size:13px;line-height:1.5;color:#52525b;padding-left:10px;border-left:2px solid #e4e4e7;"><span class="bw-subtle" style="color:#71717a;font-weight:600;">${escapeHtml(item.noteLabel ?? 'Note')}:</span> ${escapeHtml(item.note)}</p>`
    : '';
  const refundHtml = item.creditRefunded
    ? `<div class="bw-accent" style="margin-top:8px;font-size:12px;font-weight:600;color:#0891b2;">1 request credit refunded</div>`
    : '';

  return [
    `<div${dividerClass} style="${dividerStyle}">`,
    '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">',
    '<tr>',
    renderPosterCellHtml(item),
    '<td valign="top" style="vertical-align:top;">',
    `<div class="${status.className}" style="font-size:12px;font-weight:600;color:${status.light};margin-bottom:4px;"><span class="${status.className}-dot" style="display:inline-block;width:7px;height:7px;border-radius:50%;background-color:${status.light};vertical-align:middle;margin-right:6px;"></span>${escapeHtml(item.statusLabel)}</div>`,
    `<div class="bw-text" style="font-size:16px;font-weight:700;color:#18181b;line-height:1.3;">${escapeHtml(item.title)}${yearHtml}</div>`,
    `<div class="bw-subtle" style="font-size:12.5px;color:#71717a;margin-top:3px;">${escapeHtml(item.metaLine)}</div>`,
    `<p class="bw-muted" style="margin:8px 0 0;font-size:14px;line-height:1.55;color:#52525b;">${escapeHtml(item.detail)}</p>`,
    noteHtml,
    refundHtml,
    '</td>',
    '</tr>',
    '</table>',
    '</div>',
  ].join('');
}

export function renderDigestEmail(
  items: readonly DigestDeliveryItem[],
  ctx: DeliveryContext,
  options?: {
    brandName?: string;
    recipientUsername?: string | null;
    logoPng?: Buffer | null;
    fallbackMediaByRequestId?: ReadonlyMap<
      number,
      { posterUrl: string | null; year: string | null }
    >;
  },
): RenderedEmailContent {
  const brandName = options?.brandName?.trim() || 'bro-watch';
  const described = items.map((item) =>
    describeDigestItem(
      item,
      item.requestId !== null ? options?.fallbackMediaByRequestId?.get(item.requestId) : undefined,
    ),
  );
  const subject = buildDigestSubject(described, ctx, brandName);
  const { greeting, intro, preheader } = buildGreetingAndIntro(
    described,
    ctx,
    options?.recipientUsername ?? null,
  );

  const bodyHtml = [
    `<p class="bw-text" style="margin:0 0 8px;font-size:15px;line-height:1.6;color:#18181b;font-weight:500;">${escapeHtml(greeting)}</p>`,
    `<p class="bw-muted" style="margin:0 0 22px;font-size:15px;line-height:1.6;color:#52525b;">${escapeHtml(intro)}</p>`,
    ...described.map((entry, idx) => renderEditorialItemHtml(entry, idx)),
  ].join('');

  const logoPng = options?.logoPng ?? null;
  const html = renderEmailShellHtml({
    title: subject,
    preheader,
    brandName,
    hasLogo: Boolean(logoPng && logoPng.length > 0),
    bodyHtml,
    footerText: `Sent by ${brandName} · Household media notifications`,
  });

  const textLines: string[] = [greeting, intro, ''];
  described.forEach((entry, idx) => {
    const yearSuffix = entry.year ? ` (${entry.year})` : '';
    const prefix = described.length > 1 ? `${idx + 1}. ` : '';
    textLines.push(`${prefix}[${entry.statusLabel}] ${entry.title}${yearSuffix}`);
    if (entry.metaLine) {
      textLines.push(`   ${entry.metaLine}`);
    }
    textLines.push(`   ${entry.detail}`);
    if (entry.note) {
      textLines.push(`   ${entry.noteLabel ?? 'Note'}: ${entry.note}`);
    }
    if (entry.creditRefunded) {
      textLines.push('   1 request credit refunded.');
    }
    if (idx < described.length - 1) {
      textLines.push('');
    }
  });
  textLines.push('', `— Sent by ${brandName}`);

  const attachments: EmailAttachment[] | undefined =
    logoPng && logoPng.length > 0
      ? [
          {
            filename: BRAND_LOGO_FILENAME,
            content: logoPng,
            contentType: 'image/png',
            contentId: BRAND_LOGO_CID,
          },
        ]
      : undefined;

  return {
    subject,
    html,
    text: textLines.join('\n'),
    attachments,
  };
}

export function renderTestEmail(options: {
  brandName?: string;
  providerLabel: string;
  logoPng?: Buffer | null;
}): RenderedEmailContent {
  const brandName = options.brandName?.trim() || 'bro-watch';
  const subject = stripHeaderLineBreaks(`[${brandName}] Test Email`);
  const preheader = `Your ${brandName} outbound email via ${options.providerLabel} is configured and working.`;

  const bodyHtml = [
    `<p class="bw-text" style="margin:0 0 14px;font-size:15px;line-height:1.65;color:#18181b;font-weight:500;">Hi there,</p>`,
    `<p class="bw-muted" style="margin:0 0 14px;font-size:15px;line-height:1.65;color:#52525b;">Your <strong class="bw-text" style="color:#18181b;">${escapeHtml(brandName)}</strong> outbound email is configured and delivering properly via <strong class="bw-text" style="color:#18181b;">${escapeHtml(options.providerLabel)}</strong>.</p>`,
    `<p class="bw-muted" style="margin:0;font-size:14px;line-height:1.6;color:#52525b;">Future request updates and admin digests will arrive using this format.</p>`,
  ].join('');

  const logoPng = options.logoPng ?? null;
  const html = renderEmailShellHtml({
    title: subject,
    preheader,
    brandName,
    hasLogo: Boolean(logoPng && logoPng.length > 0),
    bodyHtml,
    footerText: `Sent by ${brandName} · Household media notifications`,
  });

  const text = [
    'Hi there,',
    '',
    `Your ${brandName} outbound email is configured and delivering properly via ${options.providerLabel}.`,
    'Future request updates and admin digests will arrive using this format.',
    '',
    `— Sent by ${brandName}`,
  ].join('\n');

  const attachments: EmailAttachment[] | undefined =
    logoPng && logoPng.length > 0
      ? [
          {
            filename: BRAND_LOGO_FILENAME,
            content: logoPng,
            contentType: 'image/png',
            contentId: BRAND_LOGO_CID,
          },
        ]
      : undefined;

  return {
    subject,
    html,
    text,
    attachments,
  };
}

export function resolveTestEmailSettings(
  saved: RawSettings,
  overrides?: EmailTestOverrides,
): ResolvedTestEmailConfig {
  const emailProvider = overrides?.emailProvider ?? saved.emailProvider;

  let emailFromAddress = saved.emailFromAddress;
  if (overrides?.emailFromAddress !== undefined) {
    emailFromAddress =
      overrides.emailFromAddress && overrides.emailFromAddress.trim().length > 0
        ? overrides.emailFromAddress.trim()
        : null;
  }

  let emailFromName = saved.emailFromName;
  if (overrides?.emailFromName !== undefined) {
    const trimmed = overrides.emailFromName?.trim() ?? '';
    emailFromName = trimmed.length > 0 ? trimmed : 'bro-watch';
  }

  let resendApiKey = saved.resendApiKey;
  if (overrides?.clearResendApiKey) {
    resendApiKey = null;
  } else if (
    typeof overrides?.resendApiKey === 'string' &&
    overrides.resendApiKey.trim().length > 0
  ) {
    resendApiKey = overrides.resendApiKey.trim();
  }

  let smtpHost = saved.smtpHost;
  if (overrides?.smtpHost !== undefined) {
    smtpHost =
      overrides.smtpHost && overrides.smtpHost.trim().length > 0
        ? overrides.smtpHost.trim()
        : null;
  }

  const smtpPort = overrides?.smtpPort ?? saved.smtpPort;
  const smtpSecure = overrides?.smtpSecure ?? saved.smtpSecure;

  let smtpUser = saved.smtpUser;
  if (overrides?.smtpUser !== undefined) {
    smtpUser =
      overrides.smtpUser && overrides.smtpUser.trim().length > 0
        ? overrides.smtpUser.trim()
        : null;
  }

  let smtpPass = saved.smtpPass;
  if (overrides?.clearSmtpPassword) {
    smtpPass = null;
  } else if (typeof overrides?.smtpPass === 'string' && overrides.smtpPass.trim().length > 0) {
    smtpPass = overrides.smtpPass.trim();
  }

  return {
    emailProvider,
    emailFromAddress,
    emailFromName,
    resendApiKey,
    smtpHost,
    smtpPort,
    smtpSecure,
    smtpUser,
    smtpPass,
  };
}

export class EmailNotifier implements INotifier {
  public readonly channel = 'email' as const;
  private readonly db: Database;
  private readonly config?: AppConfig;
  private readonly providerFactory: EmailProviderFactory;
  private readonly fetchFn?: typeof fetch;
  private readonly createSmtpTransport?: SmtpTransportFactory;
  private readonly timeoutMs?: number;
  private readonly resendApiUrl?: string;
  private readonly explicitLogoPng?: Buffer | null;

  constructor(options: EmailNotifierOptions) {
    this.db = options.db;
    this.config = options.config;
    this.providerFactory = options.providerFactory ?? createEmailProvider;
    this.fetchFn = options.fetchFn;
    this.createSmtpTransport = options.createSmtpTransport;
    this.timeoutMs = options.timeoutMs;
    this.resendApiUrl = options.resendApiUrl;
    this.explicitLogoPng = options.logoPng;
  }

  private getLogoPng(): Buffer | null {
    if (this.explicitLogoPng !== undefined) {
      return this.explicitLogoPng;
    }
    return resolveBrandLogoPng(this.config);
  }

  isEnabled(settings: RawSettings): boolean {
    return Boolean(
      settings.emailEnabled &&
        settings.emailFromAddress &&
        settings.emailFromAddress.trim().length > 0,
    );
  }

  async sendDigest(
    target: string,
    items: readonly DigestDeliveryItem[],
    ctx: DeliveryContext,
  ): Promise<void> {
    if (items.length === 0) return;

    const settings = getRawSettings(this.db);
    const secrets = getKnownSecrets(this.db, this.config);

    if (!settings.emailFromAddress) {
      throw new Error('Email From address is not configured');
    }

    const from = formatEmailFromHeader(settings.emailFromName, settings.emailFromAddress);
    const recipientUsername = lookupRecipientUsername(this.db, ctx);
    const missingMediaRequestIds = items
      .filter(
        (item) =>
          item.requestId !== null &&
          (!sanitizePosterUrl(item.payload.posterUrl) || !readString(item.payload, 'year')),
      )
      .map((item) => item.requestId as number);
    const fallbackMediaByRequestId = lookupRequestFallbackMedia(this.db, missingMediaRequestIds);

    const rendered = renderDigestEmail(items, ctx, {
      brandName: settings.emailFromName,
      recipientUsername,
      logoPng: this.getLogoPng(),
      fallbackMediaByRequestId,
    });

    try {
      const provider = this.providerFactory(settings, {
        fetchFn: this.fetchFn,
        createSmtpTransport: this.createSmtpTransport,
        timeoutMs: this.timeoutMs,
        resendApiUrl: this.resendApiUrl,
        extraSecrets: secrets,
      });

      await provider.send({
        from,
        to: stripHeaderLineBreaks(target),
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
        idempotencyKey: ctx.idempotencyKey,
        attachments: rendered.attachments,
      });
    } catch (err) {
      throw new Error(sanitizeErrorMessage(err, secrets));
    }
  }

  async sendTest(target: string, overrides?: Record<string, unknown>): Promise<void> {
    const typedOverrides = overrides as EmailTestOverrides | undefined;
    const saved = getRawSettings(this.db);
    const resolved = resolveTestEmailSettings(saved, typedOverrides);

    const candidateSecrets: Array<string | null | undefined> = [
      ...getKnownSecrets(this.db, this.config),
      typedOverrides?.resendApiKey,
      typedOverrides?.smtpPass,
      resolved.resendApiKey,
      resolved.smtpPass,
    ];

    if (!resolved.emailFromAddress) {
      throw new Error('Email From address is not configured');
    }

    const from = formatEmailFromHeader(resolved.emailFromName, resolved.emailFromAddress);
    const providerLabel = resolved.emailProvider === 'resend' ? 'Resend' : 'SMTP';
    const rendered = renderTestEmail({
      brandName: resolved.emailFromName,
      providerLabel,
      logoPng: this.getLogoPng(),
    });

    try {
      const provider = this.providerFactory(resolved, {
        fetchFn: this.fetchFn,
        createSmtpTransport: this.createSmtpTransport,
        timeoutMs: this.timeoutMs,
        resendApiUrl: this.resendApiUrl,
        extraSecrets: candidateSecrets,
      });

      await provider.send({
        from,
        to: stripHeaderLineBreaks(target),
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
        attachments: rendered.attachments,
      });
    } catch (err) {
      throw new Error(sanitizeErrorMessage(err, candidateSecrets));
    }
  }
}
