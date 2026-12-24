import type { Database } from 'bun:sqlite';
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
  EmailTestOverrides,
  INotifier,
} from './types';

export interface EmailNotifierOptions {
  db: Database;
  config?: AppConfig;
  providerFactory?: EmailProviderFactory;
  fetchFn?: typeof fetch;
  createSmtpTransport?: SmtpTransportFactory;
  timeoutMs?: number;
  resendApiUrl?: string;
}

export interface ResolvedTestEmailConfig extends EmailProviderConfig {
  emailFromAddress: string | null;
  emailFromName: string;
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

function describeDigestItem(item: DigestDeliveryItem): { heading: string; detail: string } {
  const payload = item.payload;
  const title = readString(payload, 'title', 'Untitled media');

  if (item.eventType === 'request_created') {
    const requester = readString(payload, 'requesterUsername', 'A user');
    const mediaType = readString(payload, 'mediaType', 'movie');
    const itemCount = readNumber(payload, 'itemCount');
    const note = readString(payload, 'note');
    const episodeText =
      mediaType === 'series' && itemCount !== null
        ? ` (${itemCount} episode${itemCount === 1 ? '' : 's'})`
        : '';
    const noteText = note ? ` Note: ${note}` : '';
    return {
      heading: `New request: ${title}`,
      detail: `${requester} requested ${title}${episodeText}.${noteText}`,
    };
  }

  if (item.eventType === 'request_resolved') {
    const status = readString(payload, 'status', 'updated');
    const declineReason = readString(payload, 'declineReason');
    const fulfillmentNote = readString(payload, 'fulfillmentNote');
    const refunded = payload.creditRefunded === true ? ' 1 credit refunded.' : '';
    const extras = [
      declineReason ? `Reason: ${declineReason}` : '',
      fulfillmentNote ? `Note: ${fulfillmentNote}` : '',
    ]
      .filter((part) => part.length > 0)
      .join(' ');
    return {
      heading: `${title} — ${status}`,
      detail: `Your request for ${title} is now ${status}.${extras ? ` ${extras}` : ''}${refunded}`,
    };
  }

  const errorText = readString(payload, 'error', 'Download failed');
  const season = readNumber(payload, 'seasonKey');
  const episode = readNumber(payload, 'episodeKey');
  const epLabel =
    season !== null && season >= 0 && episode !== null && episode >= 0
      ? ` S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`
      : '';
  return {
    heading: `Download failed: ${title}${epLabel}`,
    detail: errorText,
  };
}

function buildDigestSubject(items: readonly DigestDeliveryItem[], ctx: DeliveryContext): string {
  if (items.length === 1) {
    const single = describeDigestItem(items[0]!);
    return stripHeaderLineBreaks(`[bro-watch] ${single.heading}`);
  }
  const label =
    ctx.audience === 'admin'
      ? `${items.length} admin notifications`
      : `${items.length} request updates`;
  return stripHeaderLineBreaks(`[bro-watch] ${label}`);
}

function renderDigestEmail(
  items: readonly DigestDeliveryItem[],
  ctx: DeliveryContext,
): { subject: string; html: string; text: string } {
  const subject = buildDigestSubject(items, ctx);
  const described = items.map(describeDigestItem);

  const heading =
    ctx.audience === 'admin' ? 'bro-watch Admin Digest' : 'bro-watch Request Update';

  const textLines = [
    heading,
    '',
    ...described.map((entry, idx) => `${idx + 1}. ${entry.heading}\n   ${entry.detail}`),
  ];

  const htmlItems = described
    .map(
      (entry) =>
        `<li style="margin-bottom:12px;"><strong>${escapeHtml(entry.heading)}</strong><br/><span style="color:#444;">${escapeHtml(entry.detail)}</span></li>`,
    )
    .join('');

  const html = [
    '<!doctype html><html><body style="font-family:system-ui,-apple-system,sans-serif;line-height:1.5;color:#111;max-width:600px;margin:0 auto;padding:16px;">',
    `<h2 style="margin-top:0;">${escapeHtml(heading)}</h2>`,
    `<ul style="padding-left:20px;">${htmlItems}</ul>`,
    '</body></html>',
  ].join('');

  return {
    subject,
    html,
    text: textLines.join('\n'),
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

  constructor(options: EmailNotifierOptions) {
    this.db = options.db;
    this.config = options.config;
    this.providerFactory = options.providerFactory ?? createEmailProvider;
    this.fetchFn = options.fetchFn;
    this.createSmtpTransport = options.createSmtpTransport;
    this.timeoutMs = options.timeoutMs;
    this.resendApiUrl = options.resendApiUrl;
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
    const rendered = renderDigestEmail(items, ctx);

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
        subject: '[bro-watch] Test Email',
        html: `<p>This is a test email from <strong>bro-watch</strong> sent via ${escapeHtml(providerLabel)}.</p>`,
        text: `This is a test email from bro-watch sent via ${providerLabel}.`,
      });
    } catch (err) {
      throw new Error(sanitizeErrorMessage(err, candidateSecrets));
    }
  }
}
