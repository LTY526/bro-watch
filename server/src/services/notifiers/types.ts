import type { EmailProviderId, RawSettings } from '../../routes/settings';

export type NotificationChannel = 'email' | (string & {});

export type DigestEventType = 'request_created' | 'request_resolved' | 'download_failed';

export interface DigestDeliveryItem {
  deliveryId: number;
  eventType: DigestEventType;
  requestId: number | null;
  payload: Record<string, unknown>;
  createdAt: number;
}

export interface DeliveryContext {
  audience: 'admin' | 'user';
  bucketKey: string;
  idempotencyKey: string;
  recipientUserId?: number | null;
}

export interface EmailTestOverrides {
  emailProvider?: EmailProviderId;
  emailFromAddress?: string | null;
  emailFromName?: string | null;
  resendApiKey?: string | null;
  clearResendApiKey?: boolean;
  smtpHost?: string | null;
  smtpPort?: number;
  smtpSecure?: boolean;
  smtpUser?: string | null;
  smtpPass?: string | null;
  clearSmtpPassword?: boolean;
}

export interface INotifier {
  readonly channel: NotificationChannel;
  isEnabled(settings: RawSettings): boolean;
  sendDigest(
    target: string,
    items: readonly DigestDeliveryItem[],
    ctx: DeliveryContext,
  ): Promise<void>;
  sendTest(target: string, overrides?: Record<string, unknown>): Promise<void>;
}

export interface EmailAttachment {
  filename: string;
  content: Buffer;
  contentType: string;
  contentId?: string;
}

export interface EmailMessage {
  from: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  idempotencyKey?: string;
  attachments?: readonly EmailAttachment[];
}

export interface IEmailProvider {
  readonly providerId: EmailProviderId;
  send(message: EmailMessage): Promise<void>;
}
