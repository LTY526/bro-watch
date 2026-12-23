import type { Database } from 'bun:sqlite';
import {
  withImmediateTx,
  type FulfillmentMode,
  type RequestItemRow,
  type RequestRow,
  type RequestStatus,
} from '../db';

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
  status: RequestStatus;
  fulfillmentMode: FulfillmentMode | null;
  version: number;
  counts: RequestCounts;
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

  const changed =
    reqRow.status !== calculated.status ||
    reqRow.fulfillment_mode !== calculated.fulfillmentMode;

  if (options.onlyIfChanged && !changed) {
    return {
      requestId,
      userId: reqRow.user_id,
      status: reqRow.status,
      fulfillmentMode: reqRow.fulfillment_mode,
      version: reqRow.version,
      counts: calculated.counts,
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
    status: calculated.status,
    fulfillmentMode: calculated.fulfillmentMode,
    version: nextVersion,
    counts: calculated.counts,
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
