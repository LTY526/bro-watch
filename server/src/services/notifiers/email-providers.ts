import nodemailer from 'nodemailer';
import type { EmailProviderId } from '../../routes/settings';
import { sanitizeErrorMessage } from '../../security/redact';
import type { EmailMessage, IEmailProvider } from './types';

export const RESEND_API_URL = 'https://api.resend.com/emails';
export const DEFAULT_EMAIL_TIMEOUT_MS = 15_000;

export interface ResendEmailProviderOptions {
  apiKey: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  apiUrl?: string;
  extraSecrets?: Iterable<string | null | undefined>;
}

export interface SmtpMailAttachment {
  filename: string;
  content: Buffer;
  contentType: string;
  cid?: string;
  contentDisposition?: 'inline' | 'attachment';
}

export interface SmtpMailTransport {
  sendMail(mailOptions: {
    from: string;
    to: string;
    subject: string;
    html: string;
    text: string;
    headers?: Record<string, string>;
    attachments?: SmtpMailAttachment[];
  }): Promise<unknown>;
  close?: () => void;
}

export interface SmtpTransportConfig {
  host: string;
  port: number;
  secure: boolean;
  auth?: {
    user: string;
    pass: string;
  };
  connectionTimeout: number;
  greetingTimeout: number;
  socketTimeout: number;
}

export type SmtpTransportFactory = (config: SmtpTransportConfig) => SmtpMailTransport;

export interface SmtpEmailProviderOptions {
  host: string;
  port: number;
  secure: boolean;
  user?: string | null;
  pass?: string | null;
  timeoutMs?: number;
  createTransport?: SmtpTransportFactory;
  extraSecrets?: Iterable<string | null | undefined>;
}

export interface EmailProviderConfig {
  emailProvider: EmailProviderId;
  resendApiKey: string | null;
  smtpHost: string | null;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUser: string | null;
  smtpPass: string | null;
}

export interface EmailProviderFactoryDeps {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  resendApiUrl?: string;
  createSmtpTransport?: SmtpTransportFactory;
  extraSecrets?: Iterable<string | null | undefined>;
}

export type EmailProviderFactory = (
  config: EmailProviderConfig,
  deps?: EmailProviderFactoryDeps,
) => IEmailProvider;

function combineSecrets(
  primary: string | null | undefined,
  extra?: Iterable<string | null | undefined>,
): Array<string | null | undefined> {
  const list: Array<string | null | undefined> = [];
  if (primary) list.push(primary);
  if (extra) {
    for (const item of extra) {
      if (item) list.push(item);
    }
  }
  return list;
}

export class ResendEmailProvider implements IEmailProvider {
  public readonly providerId = 'resend' as const;
  private readonly apiKey: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly apiUrl: string;
  private readonly extraSecrets?: Iterable<string | null | undefined>;

  constructor(options: ResendEmailProviderOptions) {
    const trimmedKey = options.apiKey.trim();
    if (!trimmedKey) {
      throw new Error('Resend API key is not configured');
    }
    this.apiKey = trimmedKey;
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_EMAIL_TIMEOUT_MS;
    this.apiUrl = options.apiUrl ?? RESEND_API_URL;
    this.extraSecrets = options.extraSecrets;
  }

  async send(message: EmailMessage): Promise<void> {
    const secrets = combineSecrets(this.apiKey, this.extraSecrets);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      'Content-Type': 'application/json',
    };
    if (message.idempotencyKey) {
      headers['Idempotency-Key'] = message.idempotencyKey;
    }

    const payload: Record<string, unknown> = {
      from: message.from,
      to: [message.to],
      subject: message.subject,
      html: message.html,
      text: message.text,
    };
    if (message.attachments && message.attachments.length > 0) {
      payload.attachments = message.attachments.map((att) => ({
        filename: att.filename,
        content: att.content.toString('base64'),
        content_type: att.contentType,
        ...(att.contentId ? { content_id: att.contentId } : {}),
      }));
    }

    try {
      const response = await this.fetchFn(this.apiUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (!response.ok) {
        let detail = '';
        try {
          const rawText = (await response.text()).slice(0, 500);
          try {
            const parsed = JSON.parse(rawText) as { message?: unknown; error?: unknown };
            if (typeof parsed.message === 'string' && parsed.message.trim().length > 0) {
              detail = parsed.message.trim();
            } else if (typeof parsed.error === 'string' && parsed.error.trim().length > 0) {
              detail = parsed.error.trim();
            } else {
              detail = rawText.trim();
            }
          } catch {
            detail = rawText.trim();
          }
        } catch {
          detail = response.statusText || 'Request failed';
        }

        const safeDetail = sanitizeErrorMessage(detail || `HTTP ${response.status}`, secrets);
        throw new Error(`Resend API error (${response.status}): ${safeDetail}`);
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw new Error(`Resend API request timed out after ${this.timeoutMs}ms`);
      }
      throw new Error(sanitizeErrorMessage(err, secrets));
    } finally {
      clearTimeout(timer);
    }
  }
}

export class SmtpEmailProvider implements IEmailProvider {
  public readonly providerId = 'smtp' as const;
  private readonly host: string;
  private readonly port: number;
  private readonly secure: boolean;
  private readonly user: string | null;
  private readonly pass: string | null;
  private readonly timeoutMs: number;
  private readonly createTransport: SmtpTransportFactory;
  private readonly extraSecrets?: Iterable<string | null | undefined>;

  constructor(options: SmtpEmailProviderOptions) {
    const trimmedHost = options.host.trim();
    if (!trimmedHost) {
      throw new Error('SMTP host is not configured');
    }
    this.host = trimmedHost;
    this.port = options.port;
    this.secure = options.secure;
    this.user = options.user?.trim() ? options.user.trim() : null;
    this.pass = options.pass?.trim() ? options.pass.trim() : null;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_EMAIL_TIMEOUT_MS;
    this.createTransport =
      options.createTransport ??
      ((config) => nodemailer.createTransport(config) as unknown as SmtpMailTransport);
    this.extraSecrets = options.extraSecrets;
  }

  async send(message: EmailMessage): Promise<void> {
    const secrets = combineSecrets(this.pass, this.extraSecrets);
    const transportConfig: SmtpTransportConfig = {
      host: this.host,
      port: this.port,
      secure: this.secure,
      connectionTimeout: this.timeoutMs,
      greetingTimeout: this.timeoutMs,
      socketTimeout: this.timeoutMs,
    };
    if (this.user !== null || this.pass !== null) {
      transportConfig.auth = {
        user: this.user ?? '',
        pass: this.pass ?? '',
      };
    }

    const transporter = this.createTransport(transportConfig);
    try {
      const mailOptions: Parameters<SmtpMailTransport['sendMail']>[0] = {
        from: message.from,
        to: message.to,
        subject: message.subject,
        html: message.html,
        text: message.text,
        headers: message.idempotencyKey
          ? { 'X-Idempotency-Key': message.idempotencyKey }
          : undefined,
      };
      if (message.attachments && message.attachments.length > 0) {
        mailOptions.attachments = message.attachments.map((att) => ({
          filename: att.filename,
          content: att.content,
          contentType: att.contentType,
          ...(att.contentId
            ? { cid: att.contentId, contentDisposition: 'inline' as const }
            : {}),
        }));
      }
      await transporter.sendMail(mailOptions);
    } catch (err) {
      throw new Error(sanitizeErrorMessage(err, secrets));
    } finally {
      try {
        transporter.close?.();
      } catch {
      }
    }
  }
}

export function createEmailProvider(
  config: EmailProviderConfig,
  deps: EmailProviderFactoryDeps = {},
): IEmailProvider {
  if (config.emailProvider === 'resend') {
    if (!config.resendApiKey || config.resendApiKey.trim().length === 0) {
      throw new Error('Resend API key is not configured');
    }
    return new ResendEmailProvider({
      apiKey: config.resendApiKey,
      fetchFn: deps.fetchFn,
      timeoutMs: deps.timeoutMs,
      apiUrl: deps.resendApiUrl,
      extraSecrets: deps.extraSecrets,
    });
  }

  if (!config.smtpHost || config.smtpHost.trim().length === 0) {
    throw new Error('SMTP host is not configured');
  }

  return new SmtpEmailProvider({
    host: config.smtpHost,
    port: config.smtpPort,
    secure: config.smtpSecure,
    user: config.smtpUser,
    pass: config.smtpPass,
    timeoutMs: deps.timeoutMs,
    createTransport: deps.createSmtpTransport,
    extraSecrets: deps.extraSecrets,
  });
}
