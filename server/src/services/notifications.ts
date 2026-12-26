import type { Database } from 'bun:sqlite';
import type { AuthUser } from '../auth';
import type { AppConfig } from '../config';
import {
  withImmediateTx,
  type MediaType,
  type NotificationCategory,
  type NotificationChannel,
  type NotificationRow,
  type RequestNotificationTargetRow,
  type UserNotificationTargetRow,
} from '../db';
import type { AppEventMap, DomainEventBus } from '../events/bus';
import {
  DEFAULT_PAGE_SIZE,
  MAX_LEGACY_LIMIT,
  buildPaginationMeta,
  type PaginationMeta,
} from '../routes/pagination';
import { getKnownSecrets, getRawSettings } from '../routes/settings';
import { redactSecrets } from '../security/redact';

export const MAX_NOTIFICATION_TARGETS_PER_CHANNEL = 5;
export const SUPPORTED_NOTIFICATION_CHANNELS: readonly NotificationChannel[] = ['email'];

export type NotificationAudience = 'admin' | 'user';

export type OnDeliveriesQueuedCallback = (
  channel: string,
  bucketKey: string,
  audience: NotificationAudience,
) => void;

export class NotificationError extends Error {
  public readonly code: string;
  public readonly statusCode: 400 | 403 | 404 | 409;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    statusCode: 400 | 403 | 404 | 409 = 400,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'NotificationError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export interface NotificationTargetDTO {
  id: number;
  userId: number;
  channel: string;
  target: string;
  label: string | null;
  isDefault: boolean;
  receiveAdminAlerts: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface RequestNotificationTargetDTO {
  channel: string;
  target: string;
}

export interface NotificationDTO {
  id: number;
  userId: number;
  category: NotificationCategory;
  requestId: number | null;
  title: string;
  body: string;
  metadata: Record<string, unknown>;
  readAt: number | null;
  createdAt: number;
}

export interface PaginatedNotificationsResult {
  notifications: NotificationDTO[];
  unreadCount: number;
  pagination: PaginationMeta;
}

export interface AddNotificationTargetInput {
  channel: NotificationChannel;
  target: string;
  label?: string | null;
  isDefault?: boolean;
  receiveAdminAlerts?: boolean;
}

export interface UpdateNotificationTargetInput {
  label?: string | null;
  isDefault?: boolean;
  receiveAdminAlerts?: boolean;
}

export interface NotificationsServiceOptions {
  db: Database;
  config?: AppConfig;
  eventBus: DomainEventBus;
  isChannelEnabled?: (channel: string) => boolean;
  getStaticAdminTargets?: (channel: string) => readonly string[];
  onDeliveriesQueued?: OnDeliveriesQueuedCallback;
  now?: () => number;
}

export function normalizeNotificationChannel(channel: string): string {
  return channel.trim().toLowerCase();
}

export function normalizeNotificationTarget(channel: string, rawTarget: string): string {
  const trimmed = rawTarget.trim();
  return normalizeNotificationChannel(channel) === 'email' ? trimmed.toLowerCase() : trimmed;
}

function toNotificationTargetDTO(row: UserNotificationTargetRow): NotificationTargetDTO {
  return {
    id: row.id,
    userId: row.user_id,
    channel: row.channel,
    target: row.target,
    label: row.label,
    isDefault: row.is_default === 1,
    receiveAdminAlerts: row.receive_admin_alerts === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseMetadataJson(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
  }
  return {};
}

function toNotificationDTO(row: NotificationRow): NotificationDTO {
  return {
    id: row.id,
    userId: row.user_id,
    category: row.category,
    requestId: row.request_id,
    title: row.title,
    body: row.body,
    metadata: parseMetadataJson(row.metadata_json),
    readAt: row.read_at,
    createdAt: row.created_at,
  };
}

export function validateSavedNotificationTargetsInTx(
  db: Database,
  userId: number,
  inputs: readonly RequestNotificationTargetDTO[] | undefined,
): RequestNotificationTargetDTO[] {
  if (!inputs || inputs.length === 0) {
    return [];
  }

  const savedRows = db
    .query<Pick<UserNotificationTargetRow, 'channel' | 'target'>, [number]>(
      'SELECT channel, target FROM user_notification_targets WHERE user_id = ?',
    )
    .all(userId);

  const savedMap = new Map<string, RequestNotificationTargetDTO>();
  for (const row of savedRows) {
    const channel = normalizeNotificationChannel(row.channel);
    const key = `${channel}:${row.target.trim().toLowerCase()}`;
    savedMap.set(key, { channel, target: row.target });
  }

  const seen = new Set<string>();
  const countsByChannel = new Map<string, number>();
  const validated: RequestNotificationTargetDTO[] = [];

  for (const input of inputs) {
    const channel = normalizeNotificationChannel(input.channel);
    const trimmedTarget = input.target.trim();
    const key = `${channel}:${trimmedTarget.toLowerCase()}`;
    const saved = savedMap.get(key);
    if (!saved) {
      throw new NotificationError(
        'INVALID_NOTIFICATION_TARGET',
        `Notification target "${trimmedTarget}" is not saved for channel "${channel}"`,
        400,
        { channel, target: trimmedTarget },
      );
    }

    if (seen.has(key)) {
      continue;
    }

    const nextCount = (countsByChannel.get(channel) ?? 0) + 1;
    if (nextCount > MAX_NOTIFICATION_TARGETS_PER_CHANNEL) {
      throw new NotificationError(
        'INVALID_NOTIFICATION_TARGET',
        `At most ${MAX_NOTIFICATION_TARGETS_PER_CHANNEL} notification targets can be selected per channel`,
        400,
        { channel, maxPerChannel: MAX_NOTIFICATION_TARGETS_PER_CHANNEL },
      );
    }

    seen.add(key);
    countsByChannel.set(channel, nextCount);
    validated.push(saved);
  }

  return validated;
}

export function persistRequestNotificationTargetsInTx(
  db: Database,
  requestId: number,
  targets: readonly RequestNotificationTargetDTO[],
  now: number,
): void {
  if (targets.length === 0) return;
  const stmt = db.query(
    `INSERT INTO request_notification_targets (request_id, channel, target, created_at)
     VALUES (?, ?, ?, ?)`,
  );
  for (const entry of targets) {
    stmt.run(requestId, entry.channel, entry.target, now);
  }
}

export function loadRequestNotificationTargetsMap(
  db: Database,
  requestIds: readonly number[],
): Map<number, RequestNotificationTargetDTO[]> {
  const byRequest = new Map<number, RequestNotificationTargetDTO[]>();
  if (requestIds.length === 0) return byRequest;

  const placeholders = requestIds.map(() => '?').join(', ');
  const rows = db
    .query<Pick<RequestNotificationTargetRow, 'request_id' | 'channel' | 'target'>, number[]>(
      `SELECT request_id, channel, target
       FROM request_notification_targets
       WHERE request_id IN (${placeholders})
       ORDER BY id ASC`,
    )
    .all(...requestIds);

  for (const row of rows) {
    let list = byRequest.get(row.request_id);
    if (!list) {
      list = [];
      byRequest.set(row.request_id, list);
    }
    list.push({ channel: row.channel, target: row.target });
  }
  return byRequest;
}

function readStaticAdminEmailRecipientsFromDb(db: Database): string[] {
  const row = db
    .query<{ value_json: string }, [string]>('SELECT value_json FROM settings WHERE key = ?')
    .get('adminEmailRecipients');
  if (!row) return [];
  try {
    const parsed = JSON.parse(row.value_json);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim().toLowerCase())
      .filter((item) => item.length > 0);
  } catch {
    return [];
  }
}

function buildResolvedNotificationText(payload: AppEventMap['request.resolved']): {
  title: string;
  body: string;
} {
  const refundSuffix = payload.creditRefunded ? ' 1 credit was refunded.' : '';
  const { counts, title, mediaType, declineReason, fulfillmentNote } = payload;

  switch (payload.status) {
    case 'available': {
      const base =
        mediaType === 'series'
          ? `All ${counts.available} requested episode${counts.available === 1 ? '' : 's'} of ${title} ${counts.available === 1 ? 'is' : 'are'} ready to watch.`
          : `Your request for ${title} is ready to watch.`;
      const noteSuffix = fulfillmentNote ? ` Note: ${fulfillmentNote}` : '';
      return {
        title: `${title} is now available`,
        body: `${base}${noteSuffix}`,
      };
    }
    case 'partial': {
      const parts: string[] = [];
      if (counts.available > 0) parts.push(`${counts.available} available`);
      if (counts.failed > 0) parts.push(`${counts.failed} failed`);
      if (counts.declined > 0) parts.push(`${counts.declined} declined`);
      if (counts.cancelled > 0) parts.push(`${counts.cancelled} cancelled`);
      const summary = parts.length > 0 ? parts.join(', ') : 'partially completed';
      const reasonSuffix = declineReason ? ` Reason: ${declineReason}` : '';
      return {
        title: `${title} partially fulfilled`,
        body: `Your request for ${title} finished with ${summary}.${reasonSuffix}${refundSuffix}`,
      };
    }
    case 'failed': {
      const base =
        mediaType === 'series'
          ? `All ${counts.failed} requested episode${counts.failed === 1 ? '' : 's'} of ${title} failed to download.`
          : `Your request for ${title} failed to download.`;
      return {
        title: `${title} request failed`,
        body: `${base}${refundSuffix}`,
      };
    }
    case 'declined': {
      const reasonPart = declineReason ? `: ${declineReason}` : '';
      return {
        title: `${title} request declined`,
        body: `Your request for ${title} was declined${reasonPart}.${refundSuffix}`,
      };
    }
    case 'cancelled': {
      const availableSuffix =
        counts.available > 0
          ? ` ${counts.available} item${counts.available === 1 ? '' : 's'} remain available.`
          : '';
      return {
        title: `${title} request cancelled`,
        body: `Your request for ${title} was cancelled by an admin.${availableSuffix}${refundSuffix}`,
      };
    }
  }
}

export class NotificationsService {
  private readonly db: Database;
  private readonly config?: AppConfig;
  private readonly eventBus: DomainEventBus;
  private readonly now: () => number;
  private isChannelEnabledFn: (channel: string) => boolean;
  private getStaticAdminTargetsFn: (channel: string) => readonly string[];
  private onDeliveriesQueuedFn?: OnDeliveriesQueuedCallback;
  private readonly unsubscribers: Array<() => void> = [];

  constructor(options: NotificationsServiceOptions) {
    this.db = options.db;
    this.config = options.config;
    this.eventBus = options.eventBus;
    this.now = options.now ?? (() => Date.now());
    this.isChannelEnabledFn = options.isChannelEnabled ?? (() => false);
    this.getStaticAdminTargetsFn =
      options.getStaticAdminTargets ??
      ((channel) => (channel === 'email' ? readStaticAdminEmailRecipientsFromDb(this.db) : []));
    this.onDeliveriesQueuedFn = options.onDeliveriesQueued;

    this.unsubscribers.push(
      this.eventBus.on('request.created', (payload) => {
        this.handleRequestCreated(payload);
      }),
      this.eventBus.on('request.resolved', (payload) => {
        this.handleRequestResolved(payload);
      }),
      this.eventBus.on('download.failed', (payload) => {
        this.handleDownloadFailed(payload);
      }),
    );
  }

  close(): void {
    while (this.unsubscribers.length > 0) {
      this.unsubscribers.pop()?.();
    }
  }

  setChannelEnabledChecker(checker: (channel: string) => boolean): void {
    this.isChannelEnabledFn = checker;
  }

  setStaticAdminTargetsProvider(provider: (channel: string) => readonly string[]): void {
    this.getStaticAdminTargetsFn = provider;
  }

  setOnDeliveriesQueued(callback: OnDeliveriesQueuedCallback | undefined): void {
    this.onDeliveriesQueuedFn = callback;
  }

  private sanitizeLabel(raw: string | null | undefined): string | null {
    if (raw === undefined || raw === null) return null;
    const trimmed = raw.trim();
    if (trimmed.length === 0) return null;
    return redactSecrets(trimmed, getKnownSecrets(this.db, this.config));
  }

  private countUnreadInTx(userId: number): number {
    const row = this.db
      .query<{ count: number }, [number]>(
        'SELECT COUNT(*) AS count FROM notifications WHERE user_id = ? AND read_at IS NULL',
      )
      .get(userId);
    return Number(row?.count ?? 0);
  }

  listTargets(actor: AuthUser, channel?: string): NotificationTargetDTO[] {
    const normalizedChannel = channel ? normalizeNotificationChannel(channel) : null;
    const rows = normalizedChannel
      ? this.db
          .query<UserNotificationTargetRow, [number, string]>(
            `SELECT * FROM user_notification_targets
             WHERE user_id = ? AND channel = ?
             ORDER BY is_default DESC, created_at ASC, id ASC`,
          )
          .all(actor.id, normalizedChannel)
      : this.db
          .query<UserNotificationTargetRow, [number]>(
            `SELECT * FROM user_notification_targets
             WHERE user_id = ?
             ORDER BY channel ASC, is_default DESC, created_at ASC, id ASC`,
          )
          .all(actor.id);

    return rows.map(toNotificationTargetDTO);
  }

  addTarget(actor: AuthUser, input: AddNotificationTargetInput): NotificationTargetDTO {
    if (actor.role !== 'admin' && input.receiveAdminAlerts !== undefined) {
      throw new NotificationError(
        'FORBIDDEN',
        'Only admins can configure receiveAdminAlerts',
        403,
      );
    }

    const channel = normalizeNotificationChannel(input.channel);
    const target = normalizeNotificationTarget(channel, input.target);
    const label = this.sanitizeLabel(input.label);
    const isDefault = input.isDefault ? 1 : 0;
    const receiveAdminAlerts = actor.role === 'admin' && input.receiveAdminAlerts ? 1 : 0;
    const now = this.now();

    const row = withImmediateTx(this.db, () => {
      const existing = this.db
        .query<{ id: number }, [number, string, string]>(
          `SELECT id FROM user_notification_targets
           WHERE user_id = ? AND channel = ? AND target = ? COLLATE NOCASE`,
        )
        .get(actor.id, channel, target);
      if (existing) {
        throw new NotificationError(
          'DUPLICATE_NOTIFICATION_TARGET',
          `Notification target "${target}" is already saved for channel "${channel}"`,
          409,
        );
      }

      const countRow = this.db
        .query<{ count: number }, [number, string]>(
          'SELECT COUNT(*) AS count FROM user_notification_targets WHERE user_id = ? AND channel = ?',
        )
        .get(actor.id, channel);
      const currentCount = Number(countRow?.count ?? 0);
      if (currentCount >= MAX_NOTIFICATION_TARGETS_PER_CHANNEL) {
        throw new NotificationError(
          'NOTIFICATION_TARGET_LIMIT_REACHED',
          `You can save at most ${MAX_NOTIFICATION_TARGETS_PER_CHANNEL} targets per channel`,
          409,
          { channel, maxPerChannel: MAX_NOTIFICATION_TARGETS_PER_CHANNEL },
        );
      }

      const inserted = this.db
        .query(
          `INSERT INTO user_notification_targets (
             user_id, channel, target, label, is_default, receive_admin_alerts, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(actor.id, channel, target, label, isDefault, receiveAdminAlerts, now, now);

      return this.db
        .query<UserNotificationTargetRow, [number]>(
          'SELECT * FROM user_notification_targets WHERE id = ?',
        )
        .get(Number(inserted.lastInsertRowid))!;
    });

    return toNotificationTargetDTO(row);
  }

  updateTarget(
    actor: AuthUser,
    targetId: number,
    input: UpdateNotificationTargetInput,
  ): NotificationTargetDTO {
    if (actor.role !== 'admin' && input.receiveAdminAlerts !== undefined) {
      throw new NotificationError(
        'FORBIDDEN',
        'Only admins can configure receiveAdminAlerts',
        403,
      );
    }

    const now = this.now();
    const updatedRow = withImmediateTx(this.db, () => {
      const existing = this.db
        .query<UserNotificationTargetRow, [number]>(
          'SELECT * FROM user_notification_targets WHERE id = ?',
        )
        .get(targetId);
      if (!existing) {
        throw new NotificationError('NOT_FOUND', 'Notification target not found', 404);
      }
      if (existing.user_id !== actor.id) {
        throw new NotificationError(
          'FORBIDDEN',
          'You do not have access to this notification target',
          403,
        );
      }

      const nextLabel =
        input.label !== undefined ? this.sanitizeLabel(input.label) : existing.label;
      const nextIsDefault =
        input.isDefault !== undefined ? (input.isDefault ? 1 : 0) : existing.is_default;
      const nextReceiveAdminAlerts =
        input.receiveAdminAlerts !== undefined
          ? input.receiveAdminAlerts
            ? 1
            : 0
          : existing.receive_admin_alerts;

      this.db
        .query(
          `UPDATE user_notification_targets
           SET label = ?, is_default = ?, receive_admin_alerts = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(nextLabel, nextIsDefault, nextReceiveAdminAlerts, now, targetId);

      return this.db
        .query<UserNotificationTargetRow, [number]>(
          'SELECT * FROM user_notification_targets WHERE id = ?',
        )
        .get(targetId)!;
    });

    return toNotificationTargetDTO(updatedRow);
  }

  deleteTarget(actor: AuthUser, targetId: number): { deleted: true; id: number } {
    withImmediateTx(this.db, () => {
      const existing = this.db
        .query<Pick<UserNotificationTargetRow, 'id' | 'user_id'>, [number]>(
          'SELECT id, user_id FROM user_notification_targets WHERE id = ?',
        )
        .get(targetId);
      if (!existing) {
        throw new NotificationError('NOT_FOUND', 'Notification target not found', 404);
      }
      if (existing.user_id !== actor.id) {
        throw new NotificationError(
          'FORBIDDEN',
          'You do not have access to this notification target',
          403,
        );
      }
      this.db.query('DELETE FROM user_notification_targets WHERE id = ?').run(targetId);
    });

    return { deleted: true, id: targetId };
  }

  listNotifications(
    actor: AuthUser,
    options?: {
      page?: number;
      pageSize?: number;
      offset?: number;
      unreadOnly?: boolean;
    },
  ): PaginatedNotificationsResult {
    const pageSize = Math.max(
      1,
      Math.min(MAX_LEGACY_LIMIT, Math.floor(options?.pageSize ?? DEFAULT_PAGE_SIZE)),
    );
    const page = Math.max(1, Math.floor(options?.page ?? 1));
    const offset =
      options?.offset !== undefined
        ? Math.max(0, Math.floor(options.offset))
        : (page - 1) * pageSize;

    const unreadClause = options?.unreadOnly ? 'AND read_at IS NULL' : '';

    const totalRow = this.db
      .query<{ count: number }, [number]>(
        `SELECT COUNT(*) AS count FROM notifications WHERE user_id = ? ${unreadClause}`,
      )
      .get(actor.id);
    const total = Number(totalRow?.count ?? 0);

    const unreadCount = this.countUnreadInTx(actor.id);

    const rows = this.db
      .query<NotificationRow, [number, number, number]>(
        `SELECT * FROM notifications
         WHERE user_id = ? ${unreadClause}
         ORDER BY created_at DESC, id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(actor.id, pageSize, offset);

    return {
      notifications: rows.map(toNotificationDTO),
      unreadCount,
      pagination: buildPaginationMeta(page, pageSize, total),
    };
  }

  markRead(
    actor: AuthUser,
    notificationId: number,
  ): { notification: NotificationDTO; unreadCount: number } {
    const now = this.now();
    const outcome = withImmediateTx(this.db, () => {
      const existing = this.db
        .query<NotificationRow, [number]>('SELECT * FROM notifications WHERE id = ?')
        .get(notificationId);
      if (!existing) {
        throw new NotificationError('NOT_FOUND', 'Notification not found', 404);
      }
      if (existing.user_id !== actor.id) {
        throw new NotificationError(
          'FORBIDDEN',
          'You do not have access to this notification',
          403,
        );
      }

      let changed = false;
      let row = existing;
      if (existing.read_at === null) {
        this.db
          .query('UPDATE notifications SET read_at = ? WHERE id = ? AND read_at IS NULL')
          .run(now, notificationId);
        row = this.db
          .query<NotificationRow, [number]>('SELECT * FROM notifications WHERE id = ?')
          .get(notificationId)!;
        changed = true;
      }

      const unreadCount = this.countUnreadInTx(actor.id);
      return {
        notification: toNotificationDTO(row),
        unreadCount,
        changed,
        readAt: row.read_at ?? now,
      };
    });

    if (outcome.changed) {
      this.eventBus.emit('notification.read', {
        userId: actor.id,
        notificationId: outcome.notification.id,
        all: false,
        readAt: outcome.readAt,
        unreadCount: outcome.unreadCount,
      });
    }

    return {
      notification: outcome.notification,
      unreadCount: outcome.unreadCount,
    };
  }

  markAllRead(actor: AuthUser): { markedCount: number; unreadCount: number; readAt: number } {
    const now = this.now();
    const outcome = withImmediateTx(this.db, () => {
      const res = this.db
        .query('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL')
        .run(now, actor.id);
      return {
        markedCount: Number(res.changes ?? 0),
        unreadCount: 0,
      };
    });

    if (outcome.markedCount > 0) {
      this.eventBus.emit('notification.read', {
        userId: actor.id,
        notificationId: null,
        all: true,
        readAt: now,
        unreadCount: 0,
      });
    }

    return {
      markedCount: outcome.markedCount,
      unreadCount: outcome.unreadCount,
      readAt: now,
    };
  }

  private handleRequestCreated(payload: AppEventMap['request.created']): void {
    const now = this.now();

    interface CreatedRequestDetailRow {
      id: number;
      user_id: number;
      origin: 'request' | 'direct';
      title: string;
      media_type: MediaType;
      year: string | null;
      poster_url: string | null;
      imdb_id: string;
      note: string | null;
      username: string;
      item_count: number;
    }

    const txOutcome = withImmediateTx(this.db, () => {
      const req = this.db
        .query<CreatedRequestDetailRow, [number]>(
          `SELECT r.id, r.user_id, r.origin, r.title, r.media_type, r.year, r.poster_url, r.imdb_id, r.note, u.username,
                  (SELECT COUNT(*) FROM request_items ri WHERE ri.request_id = r.id) AS item_count
           FROM requests r
           INNER JOIN users u ON u.id = r.user_id
           WHERE r.id = ?`,
        )
        .get(payload.requestId);
      if (!req || req.origin === 'direct') {
        return {
          createdEvents: [] as Array<{
            userId: number;
            notification: NotificationDTO;
            unreadCount: number;
          }>,
          queuedBuckets: [] as Array<{
            channel: string;
            bucketKey: string;
            audience: NotificationAudience;
          }>,
        };
      }

      const admins = this.db
        .query<{ id: number }, [number]>(
          "SELECT id FROM users WHERE role = 'admin' AND id != ? ORDER BY id ASC",
        )
        .all(req.user_id);

      if (admins.length === 0) {
        return {
          createdEvents: [],
          queuedBuckets: [],
        };
      }

      const mediaLabel = req.media_type === 'series' ? 'series' : 'movie';
      const episodeSuffix =
        req.media_type === 'series'
          ? ` (${req.item_count} episode${req.item_count === 1 ? '' : 's'})`
          : '';
      const title = `New ${mediaLabel} request: ${req.title}`;
      const body = `${req.username} requested ${req.title}${episodeSuffix}.`;
      const metadata = {
        requestId: req.id,
        title: req.title,
        mediaType: req.media_type,
        year: req.year,
        posterUrl: req.poster_url,
        imdbId: req.imdb_id,
        requesterId: req.user_id,
        requesterUsername: req.username,
        itemCount: Number(req.item_count ?? 0),
        note: req.note,
      };
      const metadataJson = JSON.stringify(metadata);

      const insertNotifStmt = this.db.query(
        `INSERT INTO notifications (
           user_id, category, request_id, title, body, metadata_json, read_at, created_at
         ) VALUES (?, 'request_created', ?, ?, ?, ?, NULL, ?)`,
      );

      const adminNotificationIdByUserId = new Map<number, number>();
      const createdEvents: Array<{
        userId: number;
        notification: NotificationDTO;
        unreadCount: number;
      }> = [];

      for (const admin of admins) {
        const inserted = insertNotifStmt.run(
          admin.id,
          req.id,
          title,
          body,
          metadataJson,
          now,
        );
        const notifId = Number(inserted.lastInsertRowid);
        adminNotificationIdByUserId.set(admin.id, notifId);
        const row = this.db
          .query<NotificationRow, [number]>('SELECT * FROM notifications WHERE id = ?')
          .get(notifId)!;
        createdEvents.push({
          userId: admin.id,
          notification: toNotificationDTO(row),
          unreadCount: this.countUnreadInTx(admin.id),
        });
      }

      const savedAdminTargets = this.db
        .query<{ user_id: number; channel: string; target: string }, [number]>(
          `SELECT unt.user_id, unt.channel, unt.target
           FROM user_notification_targets unt
           INNER JOIN users u ON u.id = unt.user_id
           WHERE u.role = 'admin'
             AND unt.receive_admin_alerts = 1
             AND unt.user_id != ?
           ORDER BY unt.user_id ASC, unt.is_default DESC, unt.created_at ASC, unt.id ASC`,
        )
        .all(req.user_id);

      const candidateChannels = new Set<string>(['email']);
      for (const row of savedAdminTargets) {
        candidateChannels.add(normalizeNotificationChannel(row.channel));
      }

      const insertDeliveryStmt = this.db.query(
        `INSERT INTO notification_deliveries (
           bucket_key, channel, recipient_user_id, target, notification_id, request_id,
           event_type, payload_json, status, suppression_reason, created_at, sent_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'request_created', ?, 'pending', NULL, ?, NULL)`,
      );

      const deliveryPayloadJson = JSON.stringify({
        requestId: req.id,
        title: req.title,
        mediaType: req.media_type,
        year: req.year,
        posterUrl: req.poster_url,
        imdbId: req.imdb_id,
        requesterId: req.user_id,
        requesterUsername: req.username,
        itemCount: Number(req.item_count ?? 0),
        note: req.note,
      });

      const queuedBucketKeys = new Set<string>();
      const queuedBuckets: Array<{
        channel: string;
        bucketKey: string;
        audience: NotificationAudience;
      }> = [];

      for (const channel of candidateChannels) {
        if (!this.isChannelEnabledFn(channel)) {
          continue;
        }

        const seenTargets = new Set<string>();

        for (const row of savedAdminTargets) {
          if (normalizeNotificationChannel(row.channel) !== channel) continue;
          const normalizedTarget = normalizeNotificationTarget(channel, row.target);
          const dedupeKey = normalizedTarget.toLowerCase();
          if (seenTargets.has(dedupeKey)) continue;
          seenTargets.add(dedupeKey);

          const bucketKey = `admin:${row.user_id}:requests`;
          const notifId = adminNotificationIdByUserId.get(row.user_id) ?? null;
          insertDeliveryStmt.run(
            bucketKey,
            channel,
            row.user_id,
            normalizedTarget,
            notifId,
            req.id,
            deliveryPayloadJson,
            now,
          );

          const queueKey = `${channel}:${bucketKey}`;
          if (!queuedBucketKeys.has(queueKey)) {
            queuedBucketKeys.add(queueKey);
            queuedBuckets.push({ channel, bucketKey, audience: 'admin' });
          }
        }

        const staticTargets = this.getStaticAdminTargetsFn(channel);
        for (const rawStaticTarget of staticTargets) {
          const normalizedTarget = normalizeNotificationTarget(channel, rawStaticTarget);
          if (normalizedTarget.length === 0) continue;
          const dedupeKey = normalizedTarget.toLowerCase();
          if (seenTargets.has(dedupeKey)) continue;
          seenTargets.add(dedupeKey);

          const bucketKey = 'admin:static:requests';
          insertDeliveryStmt.run(
            bucketKey,
            channel,
            null,
            normalizedTarget,
            null,
            req.id,
            deliveryPayloadJson,
            now,
          );

          const queueKey = `${channel}:${bucketKey}`;
          if (!queuedBucketKeys.has(queueKey)) {
            queuedBucketKeys.add(queueKey);
            queuedBuckets.push({ channel, bucketKey, audience: 'admin' });
          }
        }
      }

      return { createdEvents, queuedBuckets };
    });

    for (const evt of txOutcome.createdEvents) {
      this.eventBus.emit('notification.created', evt);
    }

    for (const bucket of txOutcome.queuedBuckets) {
      this.onDeliveriesQueuedFn?.(bucket.channel, bucket.bucketKey, bucket.audience);
    }
  }

  private handleRequestResolved(payload: AppEventMap['request.resolved']): void {
    const now = this.now();
    const { title, body } = buildResolvedNotificationText(payload);

    const txOutcome = withImmediateTx(this.db, () => {
      const userExists = this.db
        .query<{ id: number }, [number]>('SELECT id FROM users WHERE id = ?')
        .get(payload.userId);
      if (!userExists) {
        return {
          createdEvent: null as {
            userId: number;
            notification: NotificationDTO;
            unreadCount: number;
          } | null,
          queuedBuckets: [] as Array<{
            channel: string;
            bucketKey: string;
            audience: NotificationAudience;
          }>,
        };
      }

      const reqRow = this.db
        .query<
          {
            id: number;
            origin: 'request' | 'direct';
            year: string | null;
            poster_url: string | null;
            imdb_id: string;
          },
          [number]
        >('SELECT id, origin, year, poster_url, imdb_id FROM requests WHERE id = ?')
        .get(payload.requestId);
      if (reqRow?.origin === 'direct') {
        return {
          createdEvent: null as {
            userId: number;
            notification: NotificationDTO;
            unreadCount: number;
          } | null,
          queuedBuckets: [] as Array<{
            channel: string;
            bucketKey: string;
            audience: NotificationAudience;
          }>,
        };
      }
      const linkedRequestId = reqRow ? payload.requestId : null;

      const metadata = {
        requestId: payload.requestId,
        title: payload.title,
        mediaType: payload.mediaType,
        year: reqRow?.year ?? null,
        posterUrl: reqRow?.poster_url ?? null,
        imdbId: reqRow?.imdb_id ?? null,
        status: payload.status,
        previousStatus: payload.previousStatus,
        counts: payload.counts,
        declineReason: payload.declineReason,
        fulfillmentNote: payload.fulfillmentNote,
        creditRefunded: payload.creditRefunded,
        cancelledByAdmin: payload.cancelledByAdmin,
      };
      const metadataJson = JSON.stringify(metadata);

      const inserted = this.db
        .query(
          `INSERT INTO notifications (
             user_id, category, request_id, title, body, metadata_json, read_at, created_at
           ) VALUES (?, 'request_resolved', ?, ?, ?, ?, NULL, ?)`,
        )
        .run(payload.userId, linkedRequestId, title, body, metadataJson, now);

      const notifId = Number(inserted.lastInsertRowid);
      const notifRow = this.db
        .query<NotificationRow, [number]>('SELECT * FROM notifications WHERE id = ?')
        .get(notifId)!;
      const unreadCount = this.countUnreadInTx(payload.userId);

      const queuedBuckets: Array<{
        channel: string;
        bucketKey: string;
        audience: NotificationAudience;
      }> = [];
      const queuedBucketKeys = new Set<string>();

      if (linkedRequestId !== null) {
        const targets = this.db
          .query<Pick<RequestNotificationTargetRow, 'channel' | 'target'>, [number]>(
            'SELECT channel, target FROM request_notification_targets WHERE request_id = ? ORDER BY id ASC',
          )
          .all(linkedRequestId);

        const insertDeliveryStmt = this.db.query(
          `INSERT INTO notification_deliveries (
             bucket_key, channel, recipient_user_id, target, notification_id, request_id,
             event_type, payload_json, status, suppression_reason, created_at, sent_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'request_resolved', ?, 'pending', NULL, ?, NULL)`,
        );

        const bucketKey = `user:${payload.userId}`;
        for (const row of targets) {
          const channel = normalizeNotificationChannel(row.channel);
          if (!this.isChannelEnabledFn(channel)) {
            continue;
          }
          const normalizedTarget = normalizeNotificationTarget(channel, row.target);
          insertDeliveryStmt.run(
            bucketKey,
            channel,
            payload.userId,
            normalizedTarget,
            notifId,
            linkedRequestId,
            metadataJson,
            now,
          );

          const queueKey = `${channel}:${bucketKey}`;
          if (!queuedBucketKeys.has(queueKey)) {
            queuedBucketKeys.add(queueKey);
            queuedBuckets.push({ channel, bucketKey, audience: 'user' });
          }
        }
      }

      return {
        createdEvent: {
          userId: payload.userId,
          notification: toNotificationDTO(notifRow),
          unreadCount,
        },
        queuedBuckets,
      };
    });

    if (txOutcome.createdEvent) {
      this.eventBus.emit('notification.created', txOutcome.createdEvent);
    }

    for (const bucket of txOutcome.queuedBuckets) {
      this.onDeliveriesQueuedFn?.(bucket.channel, bucket.bucketKey, bucket.audience);
    }
  }

  private handleDownloadFailed(payload: AppEventMap['download.failed']): void {
    const settings = getRawSettings(this.db);
    if (!settings.notifyAdminOnDownloadFailed) {
      return;
    }

    const now = this.now();

    interface FailedDownloadDetailRow {
      id: number;
      request_id: number | null;
      media_type: MediaType;
      imdb_id: string;
      title: string;
      year: string | null;
      poster_url: string | null;
      season_key: number;
      episode_key: number;
      error_message: string | null;
    }

    const txOutcome = withImmediateTx(this.db, () => {
      const download = this.db
        .query<FailedDownloadDetailRow, [number]>(
          `SELECT d.id, d.request_id, d.media_type, d.imdb_id, d.title,
                  r.year, r.poster_url, d.season_key, d.episode_key, d.error_message
           FROM downloads d
           LEFT JOIN requests r ON r.id = d.request_id
           WHERE d.id = ?`,
        )
        .get(payload.downloadId);

      if (!download) {
        return {
          createdEvents: [] as Array<{
            userId: number;
            notification: NotificationDTO;
            unreadCount: number;
          }>,
          queuedBuckets: [] as Array<{
            channel: string;
            bucketKey: string;
            audience: NotificationAudience;
          }>,
        };
      }

      const admins = this.db
        .query<{ id: number }, []>("SELECT id FROM users WHERE role = 'admin' ORDER BY id ASC")
        .all();

      if (admins.length === 0) {
        return {
          createdEvents: [],
          queuedBuckets: [],
        };
      }

      const episodeSuffix =
        download.media_type === 'series' && download.season_key >= 0 && download.episode_key >= 0
          ? ` S${String(download.season_key).padStart(2, '0')}E${String(download.episode_key).padStart(2, '0')}`
          : '';
      const rawErrorText = payload.error || download.error_message || 'Download failed';
      const errorText = redactSecrets(rawErrorText, getKnownSecrets(this.db, this.config));
      const title = `Download failed: ${download.title}${episodeSuffix}`;
      const body = `${download.title}${episodeSuffix} failed: ${errorText}`;

      const metadata = {
        downloadId: download.id,
        requestId: download.request_id,
        title: download.title,
        mediaType: download.media_type,
        imdbId: download.imdb_id,
        year: download.year,
        posterUrl: download.poster_url,
        seasonKey: download.season_key,
        episodeKey: download.episode_key,
        error: errorText,
      };
      const metadataJson = JSON.stringify(metadata);

      const insertNotifStmt = this.db.query(
        `INSERT INTO notifications (
           user_id, category, request_id, title, body, metadata_json, read_at, created_at
         ) VALUES (?, 'download_failed', ?, ?, ?, ?, NULL, ?)`,
      );

      const adminNotificationIdByUserId = new Map<number, number>();
      const createdEvents: Array<{
        userId: number;
        notification: NotificationDTO;
        unreadCount: number;
      }> = [];

      for (const admin of admins) {
        const inserted = insertNotifStmt.run(
          admin.id,
          download.request_id,
          title,
          body,
          metadataJson,
          now,
        );
        const notifId = Number(inserted.lastInsertRowid);
        adminNotificationIdByUserId.set(admin.id, notifId);
        const row = this.db
          .query<NotificationRow, [number]>('SELECT * FROM notifications WHERE id = ?')
          .get(notifId)!;
        createdEvents.push({
          userId: admin.id,
          notification: toNotificationDTO(row),
          unreadCount: this.countUnreadInTx(admin.id),
        });
      }

      const savedAdminTargets = this.db
        .query<{ user_id: number; channel: string; target: string }, []>(
          `SELECT unt.user_id, unt.channel, unt.target
           FROM user_notification_targets unt
           INNER JOIN users u ON u.id = unt.user_id
           WHERE u.role = 'admin'
             AND unt.receive_admin_alerts = 1
           ORDER BY unt.user_id ASC, unt.is_default DESC, unt.created_at ASC, unt.id ASC`,
        )
        .all();

      const candidateChannels = new Set<string>(['email']);
      for (const row of savedAdminTargets) {
        candidateChannels.add(normalizeNotificationChannel(row.channel));
      }

      const insertDeliveryStmt = this.db.query(
        `INSERT INTO notification_deliveries (
           bucket_key, channel, recipient_user_id, target, notification_id, request_id,
           event_type, payload_json, status, suppression_reason, created_at, sent_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'download_failed', ?, 'pending', NULL, ?, NULL)`,
      );

      const queuedBucketKeys = new Set<string>();
      const queuedBuckets: Array<{
        channel: string;
        bucketKey: string;
        audience: NotificationAudience;
      }> = [];

      for (const channel of candidateChannels) {
        if (!this.isChannelEnabledFn(channel)) {
          continue;
        }

        const seenTargets = new Set<string>();

        for (const row of savedAdminTargets) {
          if (normalizeNotificationChannel(row.channel) !== channel) continue;
          const normalizedTarget = normalizeNotificationTarget(channel, row.target);
          const dedupeKey = normalizedTarget.toLowerCase();
          if (seenTargets.has(dedupeKey)) continue;
          seenTargets.add(dedupeKey);

          const bucketKey = `admin:${row.user_id}:downloads`;
          const notifId = adminNotificationIdByUserId.get(row.user_id) ?? null;
          insertDeliveryStmt.run(
            bucketKey,
            channel,
            row.user_id,
            normalizedTarget,
            notifId,
            download.request_id,
            metadataJson,
            now,
          );

          const queueKey = `${channel}:${bucketKey}`;
          if (!queuedBucketKeys.has(queueKey)) {
            queuedBucketKeys.add(queueKey);
            queuedBuckets.push({ channel, bucketKey, audience: 'admin' });
          }
        }

        const staticTargets = this.getStaticAdminTargetsFn(channel);
        for (const rawStaticTarget of staticTargets) {
          const normalizedTarget = normalizeNotificationTarget(channel, rawStaticTarget);
          if (normalizedTarget.length === 0) continue;
          const dedupeKey = normalizedTarget.toLowerCase();
          if (seenTargets.has(dedupeKey)) continue;
          seenTargets.add(dedupeKey);

          const bucketKey = 'admin:static:downloads';
          insertDeliveryStmt.run(
            bucketKey,
            channel,
            null,
            normalizedTarget,
            null,
            download.request_id,
            metadataJson,
            now,
          );

          const queueKey = `${channel}:${bucketKey}`;
          if (!queuedBucketKeys.has(queueKey)) {
            queuedBucketKeys.add(queueKey);
            queuedBuckets.push({ channel, bucketKey, audience: 'admin' });
          }
        }
      }

      return { createdEvents, queuedBuckets };
    });

    for (const evt of txOutcome.createdEvents) {
      this.eventBus.emit('notification.created', evt);
    }

    for (const bucket of txOutcome.queuedBuckets) {
      this.onDeliveriesQueuedFn?.(bucket.channel, bucket.bucketKey, bucket.audience);
    }
  }
}
