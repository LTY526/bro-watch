import type { Database } from 'bun:sqlite';
import {
  withImmediateTx,
  type FulfillmentMode,
  type MediaType,
  type RequestItemRow,
  type RequestOrigin,
  type RequestRow,
  type RequestStatus,
  type UserRole,
} from '../db';
import type { DomainEventBus } from '../events/bus';

export type TerminalRequestStatus =
  | 'available'
  | 'partial'
  | 'failed'
  | 'declined'
  | 'cancelled';

export interface RequestRollupSnapshot {
  requestId: number;
  userId: number;
  title: string;
  mediaType: MediaType;
  status: RequestStatus;
  counts: RequestCounts;
}

export interface RequestResolvedEvent {
  requestId: number;
  userId: number;
  title: string;
  mediaType: MediaType;
  status: TerminalRequestStatus;
  previousStatus: RequestStatus;
  counts: RequestCounts;
  declineReason: string | null;
  fulfillmentNote: string | null;
  creditRefunded: boolean;
  cancelledByAdmin: boolean;
}

export type RequestCounts = {
  total: number;
  available: number;
  downloading: number;
  pending: number;
  failed: number;
  declined: number;
  cancelled: number;
};

export interface RequestRollup {
  requestId: number;
  userId: number;
  origin: RequestOrigin;
  status: RequestStatus;
  fulfillmentMode: FulfillmentMode | null;
  version: number;
  counts: RequestCounts;
  unhiddenUserIds: number[];
}

export function canHideRequest(counts: Pick<RequestCounts, 'pending' | 'downloading'>): boolean {
  return counts.pending === 0 && counts.downloading === 0;
}

export function countHiddenRequestsForUser(
  db: Database,
  userId: number,
  role?: UserRole,
): number {
  const effectiveRole =
    role ??
    db.query<{ role: UserRole }, [number]>('SELECT role FROM users WHERE id = ?').get(userId)?.role;
  if (!effectiveRole) return 0;

  if (effectiveRole === 'admin') {
    const row = db
      .query<{ count: number }, [number]>(
        `SELECT COUNT(*) AS count
         FROM user_hidden_requests uhr
         INNER JOIN requests r ON r.id = uhr.request_id
         WHERE uhr.user_id = ?`,
      )
      .get(userId);
    return Number(row?.count ?? 0);
  }

  const row = db
    .query<{ count: number }, [number, number]>(
      `SELECT COUNT(*) AS count
       FROM user_hidden_requests uhr
       INNER JOIN requests r ON r.id = uhr.request_id
       WHERE uhr.user_id = ? AND r.user_id = ? AND r.origin = 'request'`,
    )
    .get(userId, userId);
  return Number(row?.count ?? 0);
}

export function emitAutoUnhideEvents(
  db: Database,
  eventBus: DomainEventBus,
  rollups: readonly Pick<RequestRollup, 'requestId' | 'unhiddenUserIds' | 'origin'>[],
): void {
  const emitted = new Set<string>();
  const roleCache = new Map<number, UserRole | null>();
  const getRole = (userId: number): UserRole | null => {
    if (!roleCache.has(userId)) {
      const row = db
        .query<{ role: UserRole }, [number]>('SELECT role FROM users WHERE id = ?')
        .get(userId);
      roleCache.set(userId, row?.role ?? null);
    }
    return roleCache.get(userId) ?? null;
  };

  for (const rollup of rollups) {
    if (rollup.unhiddenUserIds.length === 0) continue;
    for (const userId of rollup.unhiddenUserIds) {
      const role = getRole(userId);
      if (!role) continue;
      if (rollup.origin === 'direct' && role !== 'admin') {
        continue;
      }
      const key = `${rollup.requestId}:${userId}`;
      if (emitted.has(key)) continue;
      emitted.add(key);
      const hiddenCount = countHiddenRequestsForUser(db, userId, role);
      eventBus.emit('request.visibility_updated', {
        userId,
        requestId: rollup.requestId,
        hidden: false,
        hiddenCount,
      });
    }
  }
}

export interface RecomputeRequestOptions {
  forceCancelled?: boolean;
  bumpVersion?: boolean;
  onlyIfChanged?: boolean;
}

export interface ReconcileRequestsSummary {
  checked: number;
  repaired: number;
  repairedIds: number[];
}

export interface CalculatedRollup {
  status: RequestStatus;
  fulfillmentMode: FulfillmentMode | null;
  counts: RequestCounts;
}

/**
 * Pure deterministic rollup from a request's items to its parent status,
 * fulfillment mode, and itemized counts.
 *
 * Priority order:
 * 1. `cancelled` (explicitly cancelled or all items `cancelled`)
 * 2. `downloading` (at least 1 item in `'queued' | 'downloading'`)
 * 3. `available` (all non-cancelled items `'available'` and count > 0)
 * 4. `declined` (all non-cancelled items `'declined'` and count > 0)
 * 5. `failed` (all non-cancelled/non-declined items `'failed'`, with 0 available/pending/queued/downloading)
 * 6. `pending` (all non-cancelled items `'pending'`)
 * 7. `partial` (any mixed state)
 */
export function calculateRequestRollup(
  items: readonly Pick<RequestItemRow, 'status' | 'fulfillment_method'>[],
  currentStatus: RequestStatus,
  options?: { forceCancelled?: boolean },
): CalculatedRollup {
  const counts: RequestCounts = {
    total: items.length,
    available: 0,
    downloading: 0,
    pending: 0,
    failed: 0,
    declined: 0,
    cancelled: 0,
  };

  let downloadAvail = 0;
  let externalAvail = 0;

  for (const item of items) {
    switch (item.status) {
      case 'available':
        counts.available += 1;
        if (item.fulfillment_method === 'external') {
          externalAvail += 1;
        } else {
          downloadAvail += 1;
        }
        break;
      case 'queued':
      case 'downloading':
        counts.downloading += 1;
        break;
      case 'pending':
        counts.pending += 1;
        break;
      case 'failed':
        counts.failed += 1;
        break;
      case 'declined':
        counts.declined += 1;
        break;
      case 'cancelled':
        counts.cancelled += 1;
        break;
    }
  }

  const nonCancelled = counts.total - counts.cancelled;

  let status: RequestStatus;
  if (counts.total === 0) {
    status = options?.forceCancelled ? 'cancelled' : currentStatus;
  } else if (
    options?.forceCancelled ||
    counts.cancelled === counts.total ||
    (currentStatus === 'cancelled' &&
      counts.cancelled > 0 &&
      counts.downloading === 0 &&
      counts.pending === 0)
  ) {
    status = 'cancelled';
  } else if (counts.downloading > 0) {
    status = 'downloading';
  } else if (nonCancelled > 0 && counts.available === nonCancelled) {
    status = 'available';
  } else if (nonCancelled > 0 && counts.declined === nonCancelled) {
    status = 'declined';
  } else if (
    counts.failed > 0 &&
    counts.available === 0 &&
    counts.pending === 0 &&
    counts.downloading === 0
  ) {
    status = 'failed';
  } else if (nonCancelled > 0 && counts.pending === nonCancelled) {
    status = 'pending';
  } else {
    status = 'partial';
  }

  let fulfillmentMode: FulfillmentMode | null = null;
  if (counts.available > 0) {
    if (downloadAvail > 0 && externalAvail > 0) {
      fulfillmentMode = 'mixed';
    } else if (externalAvail > 0) {
      fulfillmentMode = 'external';
    } else {
      fulfillmentMode = 'download';
    }
  }

  return {
    status,
    fulfillmentMode,
    counts,
  };
}

export function snapshotRequestRollupInTx(
  db: Database,
  requestId: number,
): RequestRollupSnapshot | null {
  const reqRow = db
    .query<Pick<RequestRow, 'id' | 'user_id' | 'title' | 'media_type' | 'status'>, [number]>(
      'SELECT id, user_id, title, media_type, status FROM requests WHERE id = ?',
    )
    .get(requestId);
  if (!reqRow) return null;

  const items = db
    .query<Pick<RequestItemRow, 'status' | 'fulfillment_method'>, [number]>(
      'SELECT status, fulfillment_method FROM request_items WHERE request_id = ?',
    )
    .all(requestId);

  const calculated = calculateRequestRollup(items, reqRow.status);
  return {
    requestId: reqRow.id,
    userId: reqRow.user_id,
    title: reqRow.title,
    mediaType: reqRow.media_type,
    status: reqRow.status,
    counts: calculated.counts,
  };
}

export function shouldEmitRequestResolved(
  prev: {
    status: RequestStatus;
    counts: Pick<RequestCounts, 'pending' | 'downloading'>;
  },
  next: {
    status: RequestStatus;
    counts: Pick<RequestCounts, 'pending' | 'downloading'>;
  },
  options?: { cancelledByAdmin?: boolean },
): boolean {
  if (next.counts.pending !== 0 || next.counts.downloading !== 0) {
    return false;
  }
  if (next.status === 'pending' || next.status === 'downloading') {
    return false;
  }
  if (next.status === 'cancelled' && !options?.cancelledByAdmin) {
    return false;
  }
  const wasUnresolved = prev.counts.pending + prev.counts.downloading > 0;
  return wasUnresolved || prev.status !== next.status;
}

export function buildRequestResolvedEventInTx(
  db: Database,
  prev: RequestRollupSnapshot,
  next: RequestRollup,
  options?: { creditRefunded?: boolean; cancelledByAdmin?: boolean },
): RequestResolvedEvent | null {
  const cancelledByAdmin = options?.cancelledByAdmin === true;
  if (!shouldEmitRequestResolved(prev, next, { cancelledByAdmin })) {
    return null;
  }

  const reqMeta = db
    .query<Pick<RequestRow, 'origin' | 'decline_reason' | 'fulfillment_note'>, [number]>(
      'SELECT origin, decline_reason, fulfillment_note FROM requests WHERE id = ?',
    )
    .get(next.requestId);

  if (reqMeta?.origin === 'direct') {
    return null;
  }

  let declineReason = reqMeta?.decline_reason ?? null;
  if (declineReason === null && next.counts.declined > 0) {
    const itemDecline = db
      .query<{ decline_reason: string }, [number]>(
        `SELECT decline_reason
         FROM request_items
         WHERE request_id = ? AND status = 'declined' AND decline_reason IS NOT NULL
         ORDER BY id ASC
         LIMIT 1`,
      )
      .get(next.requestId);
    declineReason = itemDecline?.decline_reason ?? null;
  }

  return {
    requestId: next.requestId,
    userId: next.userId,
    title: prev.title,
    mediaType: prev.mediaType,
    status: next.status as TerminalRequestStatus,
    previousStatus: prev.status,
    counts: { ...next.counts },
    declineReason,
    fulfillmentNote: reqMeta?.fulfillment_note ?? null,
    creditRefunded: options?.creditRefunded === true,
    cancelledByAdmin,
  };
}

/**
 * Single authoritative in-transaction parent request rollup used by both
 * RequestsService and DownloadManager.
 */
export function recomputeRequestSummary(
  db: Database,
  requestId: number,
  now: number = Date.now(),
  options: RecomputeRequestOptions = {},
): RequestRollup | null {
  const reqRow = db
    .query<RequestRow, [number]>('SELECT * FROM requests WHERE id = ?')
    .get(requestId);
  if (!reqRow) return null;

  const items = db
    .query<Pick<RequestItemRow, 'status' | 'fulfillment_method'>, [number]>(
      'SELECT status, fulfillment_method FROM request_items WHERE request_id = ?',
    )
    .all(requestId);

  const calculated = calculateRequestRollup(items, reqRow.status, {
    forceCancelled: options.forceCancelled,
  });

  let unhiddenUserIds: number[] = [];
  if (!canHideRequest(calculated.counts)) {
    const hiddenRows = db
      .query<{ user_id: number }, [number]>(
        'SELECT user_id FROM user_hidden_requests WHERE request_id = ? ORDER BY user_id ASC',
      )
      .all(requestId);
    if (hiddenRows.length > 0) {
      db.query('DELETE FROM user_hidden_requests WHERE request_id = ?').run(requestId);
      unhiddenUserIds = hiddenRows.map((row) => row.user_id);
    }
  }

  const changed =
    reqRow.status !== calculated.status ||
    reqRow.fulfillment_mode !== calculated.fulfillmentMode;

  if (options.onlyIfChanged && !changed) {
    return {
      requestId,
      userId: reqRow.user_id,
      origin: reqRow.origin,
      status: reqRow.status,
      fulfillmentMode: reqRow.fulfillment_mode,
      version: reqRow.version,
      counts: calculated.counts,
      unhiddenUserIds,
    };
  }

  const bumpVersion = options.bumpVersion ?? true;
  const nextVersion = bumpVersion ? reqRow.version + 1 : reqRow.version;

  db.query(
    `UPDATE requests
     SET status = ?, fulfillment_mode = ?, version = ?, updated_at = ?
     WHERE id = ?`,
  ).run(calculated.status, calculated.fulfillmentMode, nextVersion, now, requestId);

  return {
    requestId,
    userId: reqRow.user_id,
    origin: reqRow.origin,
    status: calculated.status,
    fulfillmentMode: calculated.fulfillmentMode,
    version: nextVersion,
    counts: calculated.counts,
    unhiddenUserIds,
  };
}

/**
 * Startup integrity repair pass ensuring every parent request row matches
 * its authoritative child item rollup.
 */
export function reconcileRequestsOnStartup(
  db: Database,
  now: number = Date.now(),
): ReconcileRequestsSummary {
  return withImmediateTx(db, () => {
    const requests = db
      .query<Pick<RequestRow, 'id' | 'status' | 'fulfillment_mode' | 'version'>, []>(
        'SELECT id, status, fulfillment_mode, version FROM requests ORDER BY id ASC',
      )
      .all();

    const repairedIds: number[] = [];

    for (const req of requests) {
      const items = db
        .query<Pick<RequestItemRow, 'status' | 'fulfillment_method'>, [number]>(
          'SELECT status, fulfillment_method FROM request_items WHERE request_id = ?',
        )
        .all(req.id);

      const calculated = calculateRequestRollup(items, req.status);

      if (!canHideRequest(calculated.counts)) {
        db.query('DELETE FROM user_hidden_requests WHERE request_id = ?').run(req.id);
      }

      if (
        req.status !== calculated.status ||
        req.fulfillment_mode !== calculated.fulfillmentMode
      ) {
        db.query(
          `UPDATE requests
           SET status = ?, fulfillment_mode = ?, version = version + 1, updated_at = ?
           WHERE id = ?`,
        ).run(calculated.status, calculated.fulfillmentMode, now, req.id);
        repairedIds.push(req.id);
      }
    }

    return {
      checked: requests.length,
      repaired: repairedIds.length,
      repairedIds,
    };
  });
}
