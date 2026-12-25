import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import type { EventJobRow, NotificationDeliveryRow } from '../db';
import { withImmediateTx } from '../db';
import { enqueueOutboxJob, type OutboxWorker } from '../events/outbox';
import {
  getRawSettings,
  type DigestScheduleConfig,
  type DigestSettingsChangeSet,
  type RawSettings,
} from '../routes/settings';
import type { NotificationAudience } from './notifications';
import type { NotifierRegistry } from './notifiers/registry';
import type { DigestDeliveryItem } from './notifiers/types';
import { getNextDailyOccurrenceMs } from './timezone';

export const NOTIFICATION_DIGEST_EVENT = 'notification.deliver_digest';
export const NOTIFICATION_DIGEST_DEDUPE_PREFIX = 'notif:digest:';

export interface DigestJobPayload {
  channel: string;
  bucketKey: string;
  audience: NotificationAudience;
  firstEnqueuedAt: number;
  lastEnqueuedAt: number;
}

export interface NotificationDigestServiceOptions {
  db: Database;
  registry: NotifierRegistry;
  outboxWorker: OutboxWorker;
  maxAttempts?: number;
  now?: () => number;
}

export function buildDigestDedupeKey(channel: string, bucketKey: string): string {
  return `${NOTIFICATION_DIGEST_DEDUPE_PREFIX}${channel.trim().toLowerCase()}:${bucketKey}`;
}

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
  }
  return {};
}

function readPositiveInt(payload: Record<string, unknown>, key: string): number | null {
  const value = payload[key];
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function inferAudienceFromBucket(bucketKey: string): NotificationAudience {
  return bucketKey.startsWith('admin:') ? 'admin' : 'user';
}

function parseDedupeKey(dedupeKey: string | null): { channel: string; bucketKey: string } | null {
  if (!dedupeKey || !dedupeKey.startsWith(NOTIFICATION_DIGEST_DEDUPE_PREFIX)) {
    return null;
  }
  const rest = dedupeKey.slice(NOTIFICATION_DIGEST_DEDUPE_PREFIX.length);
  const sep = rest.indexOf(':');
  if (sep <= 0 || sep === rest.length - 1) {
    return null;
  }
  return {
    channel: rest.slice(0, sep),
    bucketKey: rest.slice(sep + 1),
  };
}

function computeIdempotencyKey(
  channel: string,
  bucketKey: string,
  target: string,
  capturedIds: readonly number[],
): string {
  return createHash('sha256')
    .update(`notif-digest:${channel}:${bucketKey}:${target}:${capturedIds.join(',')}`)
    .digest('hex');
}

function computeNextRunForSchedule(
  config: DigestScheduleConfig,
  timeZone: string,
  now: number,
  firstEnqueuedAt: number,
  existingNextRunAt: number | null,
): number {
  if (config.mode === 'debounce') {
    const debounceMs = config.debounceMinutes * 60_000;
    if (debounceMs <= 0) {
      return now;
    }
    const maxWaitMs = config.maxWaitMinutes * 60_000;
    return Math.min(now + debounceMs, firstEnqueuedAt + maxWaitMs);
  }

  if (config.mode === 'interval') {
    const intervalMs = config.intervalHours * 60 * 60_000;
    const candidate = now + intervalMs;
    return existingNextRunAt !== null ? Math.min(existingNextRunAt, candidate) : candidate;
  }

  const candidate = getNextDailyOccurrenceMs(now, timeZone, config.dailyTime);
  return existingNextRunAt !== null ? Math.min(existingNextRunAt, candidate) : candidate;
}

function computeRecalculatedNextRun(
  config: DigestScheduleConfig,
  timeZone: string,
  now: number,
  firstEnqueuedAt: number,
  lastEnqueuedAt: number,
): number {
  if (config.mode === 'debounce') {
    const debounceMs = config.debounceMinutes * 60_000;
    if (debounceMs <= 0) {
      return now;
    }
    const maxWaitMs = config.maxWaitMinutes * 60_000;
    return Math.max(now, Math.min(lastEnqueuedAt + debounceMs, firstEnqueuedAt + maxWaitMs));
  }

  if (config.mode === 'interval') {
    const intervalMs = config.intervalHours * 60 * 60_000;
    return Math.max(now, firstEnqueuedAt + intervalMs);
  }

  return getNextDailyOccurrenceMs(now, timeZone, config.dailyTime);
}

export class NotificationDigestService {
  private readonly db: Database;
  private readonly registry: NotifierRegistry;
  private readonly maxAttempts: number;
  private readonly now: () => number;

  constructor(options: NotificationDigestServiceOptions) {
    this.db = options.db;
    this.registry = options.registry;
    this.maxAttempts = options.maxAttempts ?? 5;
    this.now = options.now ?? (() => Date.now());

    options.outboxWorker.registerHandler(NOTIFICATION_DIGEST_EVENT, async (job, payload) => {
      await this.processDigestJob(job, payload);
    });
  }

  scheduleBucket(
    channel: string,
    bucketKey: string,
    audience: NotificationAudience,
    nowOverride?: number,
  ): EventJobRow {
    const now = nowOverride ?? this.now();
    const normalizedChannel = channel.trim().toLowerCase();
    const dedupeKey = buildDigestDedupeKey(normalizedChannel, bucketKey);

    return withImmediateTx(this.db, () => {
      const settings = getRawSettings(this.db);
      const digestConfig = audience === 'admin' ? settings.adminDigest : settings.userDigest;

      const existing = this.db
        .query<EventJobRow, [string]>(
          "SELECT * FROM event_jobs WHERE dedupe_key = ? AND status = 'pending' LIMIT 1",
        )
        .get(dedupeKey);

      let firstEnqueuedAt = now;
      if (existing) {
        const prevPayload = parseJsonObject(existing.payload_json);
        firstEnqueuedAt =
          typeof prevPayload.firstEnqueuedAt === 'number' &&
          Number.isFinite(prevPayload.firstEnqueuedAt)
            ? prevPayload.firstEnqueuedAt
            : existing.created_at;
      }

      const nextRunAt = computeNextRunForSchedule(
        digestConfig,
        settings.serverTimezone,
        now,
        firstEnqueuedAt,
        existing ? existing.next_run_at : null,
      );

      const payload: DigestJobPayload = {
        channel: normalizedChannel,
        bucketKey,
        audience,
        firstEnqueuedAt,
        lastEnqueuedAt: now,
      };

      return enqueueOutboxJob(this.db, {
        eventType: NOTIFICATION_DIGEST_EVENT,
        dedupeKey,
        payload,
        maxAttempts: this.maxAttempts,
        delayMs: Math.max(0, nextRunAt - now),
        now,
      });
    });
  }

  recalculatePendingJobs(
    changed?: DigestSettingsChangeSet,
    nowOverride?: number,
  ): number {
    const now = nowOverride ?? this.now();

    return withImmediateTx(this.db, () => {
      const settings = getRawSettings(this.db);
      const pendingJobs = this.db
        .query<EventJobRow, [string]>(
          `SELECT * FROM event_jobs
           WHERE event_type = ? AND status = 'pending'
           ORDER BY id ASC`,
        )
        .all(NOTIFICATION_DIGEST_EVENT);

      if (pendingJobs.length === 0) {
        return 0;
      }

      const updateStmt = this.db.query(
        `UPDATE event_jobs
         SET next_run_at = ?, updated_at = ?
         WHERE id = ? AND status = 'pending'`,
      );

      let updatedCount = 0;
      for (const job of pendingJobs) {
        const parsed = parseJsonObject(job.payload_json);
        const fromDedupe = parseDedupeKey(job.dedupe_key);
        const bucketKey =
          typeof parsed.bucketKey === 'string' && parsed.bucketKey.length > 0
            ? parsed.bucketKey
            : (fromDedupe?.bucketKey ?? '');
        const audience: NotificationAudience =
          parsed.audience === 'admin' || parsed.audience === 'user'
            ? parsed.audience
            : inferAudienceFromBucket(bucketKey);

        const digestConfig = audience === 'admin' ? settings.adminDigest : settings.userDigest;

        if (changed) {
          const audienceChanged = audience === 'admin' ? changed.admin : changed.user;
          if (!audienceChanged && !(changed.timezone && digestConfig.mode === 'daily')) {
            continue;
          }
        }

        const firstEnqueuedAt =
          typeof parsed.firstEnqueuedAt === 'number' && Number.isFinite(parsed.firstEnqueuedAt)
            ? parsed.firstEnqueuedAt
            : job.created_at;
        const lastEnqueuedAt =
          typeof parsed.lastEnqueuedAt === 'number' && Number.isFinite(parsed.lastEnqueuedAt)
            ? parsed.lastEnqueuedAt
            : job.updated_at;

        const nextRunAt = computeRecalculatedNextRun(
          digestConfig,
          settings.serverTimezone,
          now,
          firstEnqueuedAt,
          lastEnqueuedAt,
        );

        const res = updateStmt.run(nextRunAt, now, job.id);
        if (Number(res.changes ?? 0) > 0) {
          updatedCount += 1;
        }
      }

      return updatedCount;
    });
  }

  private evaluateSuppressionReason(
    row: NotificationDeliveryRow,
    payload: Record<string, unknown>,
    settings: RawSettings,
  ): string | null {
    if (row.event_type === 'request_created') {
      if (row.request_id === null) {
        return 'request_cancelled';
      }
      const req = this.db
        .query<{ status: string }, [number]>('SELECT status FROM requests WHERE id = ?')
        .get(row.request_id);
      if (!req || req.status === 'cancelled') {
        return 'request_cancelled';
      }
      if (req.status !== 'pending') {
        return 'request_acted';
      }
    } else if (row.event_type === 'download_failed') {
      const downloadId = readPositiveInt(payload, 'downloadId');
      if (downloadId === null) {
        return 'download_recovered';
      }
      const download = this.db
        .query<{ status: string }, [number]>('SELECT status FROM downloads WHERE id = ?')
        .get(downloadId);
      if (!download || download.status !== 'failed') {
        return 'download_recovered';
      }
    }

    if (settings.suppressEmailIfReadInApp) {
      if (row.notification_id !== null) {
        const notif = this.db
          .query<{ read_at: number | null }, [number]>(
            'SELECT read_at FROM notifications WHERE id = ?',
          )
          .get(row.notification_id);
        if (notif && notif.read_at !== null) {
          return 'read_in_app';
        }
      } else if (row.recipient_user_id === null) {
        if (row.event_type === 'request_created' && row.request_id !== null) {
          const anyRead = this.db
            .query<{ hit: number }, [number]>(
              `SELECT 1 AS hit FROM notifications
               WHERE request_id = ? AND category = 'request_created' AND read_at IS NOT NULL
               LIMIT 1`,
            )
            .get(row.request_id);
          if (anyRead) {
            return 'read_in_app';
          }
        } else if (row.event_type === 'download_failed') {
          const downloadId = readPositiveInt(payload, 'downloadId');
          if (downloadId !== null) {
            const anyRead = this.db
              .query<{ hit: number }, [number]>(
                `SELECT 1 AS hit FROM notifications
                 WHERE category = 'download_failed'
                   AND read_at IS NOT NULL
                   AND json_extract(metadata_json, '$.downloadId') = ?
                 LIMIT 1`,
              )
              .get(downloadId);
            if (anyRead) {
              return 'read_in_app';
            }
          }
        }
      }
    }

    return null;
  }

  private markSuppressedByIds(ids: readonly number[], reason: string): void {
    if (ids.length === 0) return;
    const placeholders = ids.map(() => '?').join(', ');
    this.db
      .query(
        `UPDATE notification_deliveries
         SET status = 'suppressed', suppression_reason = ?
         WHERE id IN (${placeholders}) AND status = 'pending'`,
      )
      .run(reason, ...ids);
  }

  private markSentByIds(ids: readonly number[], sentAt: number): void {
    if (ids.length === 0) return;
    const placeholders = ids.map(() => '?').join(', ');
    this.db
      .query(
        `UPDATE notification_deliveries
         SET status = 'sent', sent_at = ?
         WHERE id IN (${placeholders}) AND status = 'pending'`,
      )
      .run(sentAt, ...ids);
  }

  private async processDigestJob(job: EventJobRow, rawPayload: unknown): Promise<void> {
    const parsed =
      rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)
        ? (rawPayload as Record<string, unknown>)
        : {};
    const fromDedupe = parseDedupeKey(job.dedupe_key);

    const channel =
      typeof parsed.channel === 'string' && parsed.channel.trim().length > 0
        ? parsed.channel.trim().toLowerCase()
        : (fromDedupe?.channel ?? '');
    const bucketKey =
      typeof parsed.bucketKey === 'string' && parsed.bucketKey.length > 0
        ? parsed.bucketKey
        : (fromDedupe?.bucketKey ?? '');
    const audience: NotificationAudience =
      parsed.audience === 'admin' || parsed.audience === 'user'
        ? parsed.audience
        : inferAudienceFromBucket(bucketKey);

    if (!channel || !bucketKey) {
      throw new Error('Malformed notification digest job payload');
    }

    const preparation = withImmediateTx(this.db, () => {
      const pendingRows = this.db
        .query<NotificationDeliveryRow, [string, string]>(
          `SELECT * FROM notification_deliveries
           WHERE channel = ? AND bucket_key = ? AND status = 'pending'
           ORDER BY created_at ASC, id ASC`,
        )
        .all(channel, bucketKey);

      if (pendingRows.length === 0) {
        return {
          notifier: null,
          deliverable: [] as Array<{
            row: NotificationDeliveryRow;
            payload: Record<string, unknown>;
          }>,
        };
      }

      const settings = getRawSettings(this.db);
      const notifier = this.registry.get(channel);

      if (!notifier || !notifier.isEnabled(settings)) {
        this.markSuppressedByIds(
          pendingRows.map((row) => row.id),
          'channel_disabled',
        );
        return {
          notifier: null,
          deliverable: [] as Array<{
            row: NotificationDeliveryRow;
            payload: Record<string, unknown>;
          }>,
        };
      }

      const suppressedByReason = new Map<string, number[]>();
      const deliverable: Array<{
        row: NotificationDeliveryRow;
        payload: Record<string, unknown>;
      }> = [];

      for (const row of pendingRows) {
        const payload = parseJsonObject(row.payload_json);
        const reason = this.evaluateSuppressionReason(row, payload, settings);
        if (reason !== null) {
          let ids = suppressedByReason.get(reason);
          if (!ids) {
            ids = [];
            suppressedByReason.set(reason, ids);
          }
          ids.push(row.id);
        } else {
          deliverable.push({ row, payload });
        }
      }

      for (const [reason, ids] of suppressedByReason.entries()) {
        this.markSuppressedByIds(ids, reason);
      }

      return { notifier, deliverable };
    });

    if (!preparation.notifier || preparation.deliverable.length === 0) {
      return;
    }

    const groupedByTarget = new Map<
      string,
      Array<{ row: NotificationDeliveryRow; payload: Record<string, unknown> }>
    >();
    for (const entry of preparation.deliverable) {
      let group = groupedByTarget.get(entry.row.target);
      if (!group) {
        group = [];
        groupedByTarget.set(entry.row.target, group);
      }
      group.push(entry);
    }

    for (const [target, entries] of groupedByTarget.entries()) {
      const capturedIds = entries.map((entry) => entry.row.id);
      const items: DigestDeliveryItem[] = entries.map((entry) => ({
        deliveryId: entry.row.id,
        eventType: entry.row.event_type,
        requestId: entry.row.request_id,
        payload: entry.payload,
        createdAt: entry.row.created_at,
      }));
      const idempotencyKey = computeIdempotencyKey(channel, bucketKey, target, capturedIds);

      const recipientUserId = entries[0]?.row.recipient_user_id ?? null;

      await preparation.notifier.sendDigest(target, items, {
        audience,
        bucketKey,
        idempotencyKey,
        recipientUserId,
      });

      withImmediateTx(this.db, () => {
        this.markSentByIds(capturedIds, this.now());
      });
    }
  }
}
