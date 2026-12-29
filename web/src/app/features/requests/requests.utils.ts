import type {
  BulkHideResponse,
  BulkUnhideResponse,
  CatalogMediaType,
  CreateRequestResponse,
  RequestCounts,
  RequestDTO,
  RequestItemDTO,
  RequestItemStatus,
  RequestSortBy,
  RequestSortDir,
  RequestStatus,
  RequestStatusCounts,
} from '../../core/models';

export type RequestVisibilityMode = 'active' | 'hidden';

export const DEFAULT_REQUEST_SORT_BY: RequestSortBy = 'createdAt';
export const DEFAULT_REQUEST_SORT_DIR: RequestSortDir = 'desc';

export interface RequestSortOption {
  key: RequestSortBy;
  label: string;
}

export interface BulkToastSummary {
  message: string;
  variant: 'success' | 'warning' | 'default';
}

const VALID_REQUEST_SORT_BY_SET: ReadonlySet<string> = new Set<RequestSortBy>([
  'createdAt',
  'fulfilledAt',
  'updatedAt',
  'title',
  'status',
  'username',
  'hiddenAt',
]);

export function isRequestSortBy(value: string): value is RequestSortBy {
  return VALID_REQUEST_SORT_BY_SET.has(value);
}

export function getAvailableSortOptions(options: {
  isAdmin: boolean;
  visibility: RequestVisibilityMode;
}): RequestSortOption[] {
  const result: RequestSortOption[] = [
    { key: 'createdAt', label: 'Created Date' },
    { key: 'fulfilledAt', label: 'Fulfilled Date' },
    { key: 'updatedAt', label: 'Updated Date' },
    { key: 'title', label: 'Title' },
    { key: 'status', label: 'Status' },
  ];

  if (options.isAdmin) {
    result.push({ key: 'username', label: 'User' });
  }

  if (options.visibility === 'hidden') {
    result.push({ key: 'hiddenAt', label: 'Hidden Date' });
  }

  return result;
}

export function normalizeSortByForContext(
  sortBy: RequestSortBy,
  options: { isAdmin?: boolean; visibility: RequestVisibilityMode },
): RequestSortBy {
  if (sortBy === 'hiddenAt' && options.visibility !== 'hidden') {
    return DEFAULT_REQUEST_SORT_BY;
  }
  if (sortBy === 'username' && options.isAdmin === false) {
    return DEFAULT_REQUEST_SORT_BY;
  }
  return sortBy;
}

export function toggleRequestSortDir(sortDir: RequestSortDir): RequestSortDir {
  return sortDir === 'desc' ? 'asc' : 'desc';
}

export function formatSortDirLabel(sortDir: RequestSortDir): string {
  return sortDir === 'desc' ? 'Desc' : 'Asc';
}

export type RequestFilterTab =
  | 'all'
  | 'pending'
  | 'active'
  | 'partial_failed'
  | 'completed'
  | 'declined';

export interface DedupeToastSummary {
  message: string;
  variant: 'success' | 'default';
}

export interface MovieInlineDetails {
  fulfillmentNote: string | null;
  declineReason: string | null;
}

export interface TimestampFormatOptions {
  now?: number;
  locale?: string;
  timeZone?: string;
}

export type TimelineEventKind =
  | 'requested'
  | 'fulfilled'
  | 'declined'
  | 'cancelled'
  | 'failed'
  | 'updated';

export type TimelineEventTone = 'neutral' | 'success' | 'destructive' | 'muted';

export interface RequestTimelineEvent {
  kind: TimelineEventKind;
  label: string;
  epochMs: number;
  formatted: string;
  fullTitle: string;
  tone: TimelineEventTone;
}

function normalizeOptionalText(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isValidEpochMs(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function getYearInTimeZone(epochMs: number, timeZone?: string): string {
  try {
    return new Intl.DateTimeFormat('en-US', {
      year: 'numeric',
      ...(timeZone ? { timeZone } : {}),
    }).format(new Date(epochMs));
  } catch {
    return String(new Date(epochMs).getFullYear());
  }
}

function findLatestResolvedAt(
  items: readonly Pick<RequestItemDTO, 'status' | 'resolvedAt'>[],
  targetStatus: RequestItemStatus,
): number | null {
  let latest: number | null = null;
  for (const item of items) {
    if (item.status !== targetStatus) continue;
    if (isValidEpochMs(item.resolvedAt)) {
      if (latest === null || item.resolvedAt > latest) {
        latest = item.resolvedAt;
      }
    }
  }
  return latest;
}

function makeTimelineEvent(
  kind: TimelineEventKind,
  label: string,
  epochMs: number | null | undefined,
  tone: TimelineEventTone,
  options?: TimestampFormatOptions,
): RequestTimelineEvent | null {
  if (!isValidEpochMs(epochMs)) return null;
  const formatted = formatRequestTimestamp(epochMs, options);
  if (!formatted) return null;
  return {
    kind,
    label,
    epochMs,
    formatted,
    fullTitle: formatFullTimestamp(epochMs, options),
    tone,
  };
}

export function formatDedupeRequestSummary(
  res: Pick<CreateRequestResponse, 'addedCount' | 'skippedDuplicateCount' | 'skippedLibraryCount'>,
): DedupeToastSummary {
  const { addedCount, skippedDuplicateCount, skippedLibraryCount } = res;

  if (addedCount > 0) {
    const noun = addedCount === 1 ? 'request' : 'requests';
    const skippedParts: string[] = [];
    if (skippedDuplicateCount > 0) {
      skippedParts.push(`${skippedDuplicateCount} already requested`);
    }
    if (skippedLibraryCount > 0) {
      skippedParts.push(`${skippedLibraryCount} already in Jellyfin`);
    }
    const suffix = skippedParts.length > 0 ? ` (${skippedParts.join(', ')})` : '';
    return {
      message: `Added ${addedCount} ${noun}${suffix}`,
      variant: 'success',
    };
  }

  if (skippedDuplicateCount > 0 && skippedLibraryCount > 0) {
    return {
      message: `Added 0 new requests (${skippedDuplicateCount} already requested, ${skippedLibraryCount} already in Jellyfin)`,
      variant: 'default',
    };
  }
  if (skippedDuplicateCount > 0) {
    return {
      message: 'Added 0 new requests (all already requested)',
      variant: 'default',
    };
  }
  if (skippedLibraryCount > 0) {
    return {
      message: 'Added 0 new requests (all already in Jellyfin)',
      variant: 'default',
    };
  }

  return {
    message: 'No new items were added to your requests',
    variant: 'default',
  };
}

export function isRequestQueuingOnly(
  req: Pick<RequestDTO, 'status' | 'items'>,
): boolean {
  if (req.status !== 'downloading' || !req.items || req.items.length === 0) {
    return false;
  }
  const hasQueued = req.items.some((item) => item.status === 'queued');
  const hasDownloading = req.items.some((item) => item.status === 'downloading');
  return hasQueued && !hasDownloading;
}

export function formatRequestSummaryCounts(
  counts: RequestCounts,
  progress?: number,
  items?: readonly Pick<RequestItemDTO, 'status' | 'progress'>[],
): string {
  const parts: string[] = [];
  if (counts.available > 0) {
    parts.push(`${counts.available}/${counts.total} Fulfilled`);
  }
  if (counts.downloading > 0) {
    const formatPct = (value: number | undefined): string =>
      typeof value === 'number' && Number.isFinite(value) && value > 0
        ? ` (${Math.round(value)}%)`
        : '';

    if (items && items.length > 0) {
      let activeDownloading = 0;
      let activeProgressSum = 0;
      let queuing = 0;
      for (const item of items) {
        if (item.status === 'downloading') {
          activeDownloading += 1;
          activeProgressSum += Number.isFinite(item.progress) ? item.progress : 0;
        } else if (item.status === 'queued') {
          queuing += 1;
        }
      }
      if (activeDownloading > 0 || queuing > 0) {
        if (activeDownloading > 0) {
          const effectivePct =
            queuing > 0 ? activeProgressSum / activeDownloading : progress;
          parts.push(`${activeDownloading} Downloading${formatPct(effectivePct)}`);
        }
        if (queuing > 0) {
          parts.push(`${queuing} Queuing`);
        }
      } else {
        parts.push(`${counts.downloading} Downloading${formatPct(progress)}`);
      }
    } else {
      parts.push(`${counts.downloading} Downloading${formatPct(progress)}`);
    }
  }
  if (counts.pending > 0) {
    parts.push(`${counts.pending} Pending`);
  }
  if (counts.declined > 0) {
    parts.push(`${counts.declined} Rejected`);
  }
  if (counts.failed > 0) {
    parts.push(`${counts.failed} Failed`);
  }
  if (counts.cancelled > 0) {
    parts.push(`${counts.cancelled} Cancelled`);
  }
  return parts.length > 0 ? parts.join(' · ') : `${counts.total} item(s)`;
}

export function matchesRequestTab(request: Pick<RequestDTO, 'status'>, tab: RequestFilterTab): boolean {
  switch (tab) {
    case 'all':
      return true;
    case 'pending':
      return request.status === 'pending';
    case 'active':
      return request.status === 'downloading';
    case 'partial_failed':
      return request.status === 'partial' || request.status === 'failed';
    case 'completed':
      return request.status === 'available';
    case 'declined':
      return request.status === 'declined' || request.status === 'cancelled';
  }
}

export function getRequestTabStatusQuery(tab: RequestFilterTab): string | null {
  switch (tab) {
    case 'all':
      return null;
    case 'pending':
      return 'pending';
    case 'active':
      return 'downloading';
    case 'partial_failed':
      return 'partial,failed';
    case 'completed':
      return 'available';
    case 'declined':
      return 'declined,cancelled';
  }
}

export function getRequestTabCount(
  counts: RequestStatusCounts | null | undefined,
  tab: RequestFilterTab,
): number {
  if (!counts) return 0;
  switch (tab) {
    case 'all':
      return counts.all;
    case 'pending':
      return counts.pending;
    case 'active':
      return counts.active;
    case 'partial_failed':
      return counts.partialFailed;
    case 'completed':
      return counts.completed;
    case 'declined':
      return counts.declined;
  }
}

export function canHideRequest(req: Pick<RequestDTO, 'counts'>): boolean {
  return req.counts.pending === 0 && req.counts.downloading === 0;
}

export function isDirectDownloadRequest(req: Pick<RequestDTO, 'origin'>): boolean {
  return req.origin === 'direct';
}

export function canSelectRequestForBulkAction(
  req: Pick<RequestDTO, 'counts' | 'hidden'>,
  visibility: RequestVisibilityMode,
): boolean {
  if (visibility === 'hidden') {
    return true;
  }
  return !req.hidden && canHideRequest(req);
}

export function getEligibleBulkRequestIds(
  requests: readonly Pick<RequestDTO, 'id' | 'counts' | 'hidden'>[],
  visibility: RequestVisibilityMode,
): number[] {
  const ids: number[] = [];
  for (const req of requests) {
    if (canSelectRequestForBulkAction(req, visibility)) {
      ids.push(req.id);
    }
  }
  return ids;
}

export function pruneSelectedRequestIds(
  selectedIds: ReadonlySet<number>,
  requests: readonly Pick<RequestDTO, 'id' | 'counts' | 'hidden'>[],
  visibility: RequestVisibilityMode,
): Set<number> {
  if (selectedIds.size === 0) return new Set();
  const eligible = new Set(getEligibleBulkRequestIds(requests, visibility));
  const next = new Set<number>();
  for (const id of selectedIds) {
    if (eligible.has(id)) {
      next.add(id);
    }
  }
  return next;
}

export function formatBulkHideSummary(
  res: Pick<BulkHideResponse, 'hiddenIds' | 'skippedIds'>,
): BulkToastSummary {
  const hiddenCount = res.hiddenIds.length;
  const skippedCount = res.skippedIds.length;

  if (hiddenCount > 0 && skippedCount > 0) {
    const hidNoun = hiddenCount === 1 ? 'request' : 'requests';
    const skipVerb = skippedCount === 1 ? 'it is' : 'they are';
    return {
      message: `Hid ${hiddenCount} ${hidNoun} (${skippedCount} skipped because ${skipVerb} active or unavailable)`,
      variant: 'warning',
    };
  }
  if (hiddenCount > 0) {
    const hidNoun = hiddenCount === 1 ? 'request' : 'requests';
    return {
      message: `Hid ${hiddenCount} ${hidNoun}`,
      variant: 'success',
    };
  }
  if (skippedCount > 0) {
    const skipVerb = skippedCount === 1 ? 'it is' : 'they are';
    return {
      message: `No requests hidden (${skippedCount} skipped because ${skipVerb} active or unavailable)`,
      variant: 'warning',
    };
  }
  return {
    message: 'No requests were hidden',
    variant: 'default',
  };
}

export function formatBulkUnhideSummary(
  res: Pick<BulkUnhideResponse, 'unhiddenIds'>,
): BulkToastSummary {
  const count = res.unhiddenIds.length;
  if (count > 0) {
    const noun = count === 1 ? 'request' : 'requests';
    return {
      message: `Restored ${count} ${noun}`,
      variant: 'success',
    };
  }
  return {
    message: 'No hidden requests were restored',
    variant: 'default',
  };
}

export function buildRequestsListParams(options: {
  visibility: RequestVisibilityMode;
  activeTab: RequestFilterTab;
  page: number;
  pageSize: number;
  sortBy?: RequestSortBy;
  sortDir?: RequestSortDir;
  isAdmin?: boolean;
}): Record<string, string | number> {
  const sortBy = normalizeSortByForContext(options.sortBy ?? DEFAULT_REQUEST_SORT_BY, {
    visibility: options.visibility,
    isAdmin: options.isAdmin,
  });
  const sortDir: RequestSortDir = options.sortDir ?? DEFAULT_REQUEST_SORT_DIR;

  const params: Record<string, string | number> = {
    page: options.page,
    pageSize: options.pageSize,
    visibility: options.visibility,
    sortBy,
    sortDir,
  };
  if (options.visibility === 'active') {
    const statusQuery = getRequestTabStatusQuery(options.activeTab);
    if (statusQuery) {
      params['status'] = statusQuery;
    }
  }
  return params;
}

export function shouldReturnToActiveAfterHiddenLoad(
  visibility: RequestVisibilityMode,
  hiddenCount: number,
  loadedCount: number,
): boolean {
  return visibility === 'hidden' && hiddenCount === 0 && loadedCount === 0;
}

export function formatMediaTypeLabel(mediaType: CatalogMediaType): 'MOVIE' | 'SERIES' {
  return mediaType === 'movie' ? 'MOVIE' : 'SERIES';
}

export function shouldShowExpandToggle(req: Pick<RequestDTO, 'mediaType'>): boolean {
  return req.mediaType === 'series';
}

export function getMovieInlineDetails(
  req: Pick<RequestDTO, 'mediaType' | 'fulfillmentNote' | 'declineReason' | 'items'>,
): MovieInlineDetails {
  if (req.mediaType !== 'movie') {
    return { fulfillmentNote: null, declineReason: null };
  }
  const firstItem = req.items[0];
  return {
    fulfillmentNote:
      normalizeOptionalText(req.fulfillmentNote) ??
      normalizeOptionalText(firstItem?.fulfillmentNote) ??
      null,
    declineReason:
      normalizeOptionalText(req.declineReason) ??
      normalizeOptionalText(firstItem?.declineReason) ??
      null,
  };
}

export function formatRequestTimestamp(
  epochMs: number | null | undefined,
  options?: TimestampFormatOptions,
): string {
  if (!isValidEpochMs(epochMs)) return '';
  const nowMs = isValidEpochMs(options?.now) ? options.now : Date.now();
  const sameYear =
    getYearInTimeZone(epochMs, options?.timeZone) === getYearInTimeZone(nowMs, options?.timeZone);

  try {
    return new Intl.DateTimeFormat(options?.locale, {
      ...(sameYear ? {} : { year: 'numeric' }),
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      ...(options?.timeZone ? { timeZone: options.timeZone } : {}),
    }).format(new Date(epochMs));
  } catch {
    return new Date(epochMs).toISOString().slice(0, 16).replace('T', ' ');
  }
}

export function formatFullTimestamp(
  epochMs: number | null | undefined,
  options?: TimestampFormatOptions,
): string {
  if (!isValidEpochMs(epochMs)) return '';
  try {
    return new Intl.DateTimeFormat(options?.locale, {
      dateStyle: 'medium',
      timeStyle: 'medium',
      ...(options?.timeZone ? { timeZone: options.timeZone } : {}),
    }).format(new Date(epochMs));
  } catch {
    return new Date(epochMs).toISOString();
  }
}

export function buildRequestTimeline(
  req: Pick<RequestDTO, 'status' | 'createdAt' | 'updatedAt' | 'fulfilledAt' | 'counts' | 'items'>,
  options?: TimestampFormatOptions,
): RequestTimelineEvent[] {
  const events: RequestTimelineEvent[] = [];

  const requested = makeTimelineEvent('requested', 'Requested', req.createdAt, 'neutral', options);
  if (requested) {
    events.push(requested);
  }

  let secondary: RequestTimelineEvent | null = null;
  switch (req.status) {
    case 'available': {
      const fulfilledAt =
        findLatestResolvedAt(req.items, 'available') ?? req.fulfilledAt ?? req.updatedAt;
      secondary = makeTimelineEvent('fulfilled', 'Fulfilled', fulfilledAt, 'success', options);
      break;
    }
    case 'partial': {
      const hasAvailable =
        req.counts.available > 0 || req.items.some((item) => item.status === 'available');
      if (hasAvailable) {
        const fulfilledAt =
          findLatestResolvedAt(req.items, 'available') ?? req.fulfilledAt ?? req.updatedAt;
        secondary = makeTimelineEvent('fulfilled', 'Fulfilled', fulfilledAt, 'success', options);
      } else {
        secondary = makeTimelineEvent('updated', 'Updated', req.updatedAt, 'muted', options);
      }
      break;
    }
    case 'declined': {
      const declinedAt = findLatestResolvedAt(req.items, 'declined') ?? req.updatedAt;
      secondary = makeTimelineEvent('declined', 'Declined', declinedAt, 'destructive', options);
      break;
    }
    case 'cancelled': {
      secondary = makeTimelineEvent('cancelled', 'Cancelled', req.updatedAt, 'muted', options);
      break;
    }
    case 'failed': {
      secondary = makeTimelineEvent('failed', 'Failed', req.updatedAt, 'destructive', options);
      break;
    }
    case 'pending':
    case 'downloading':
      break;
  }

  if (secondary) {
    events.push(secondary);
  }

  return events;
}

export function buildEpisodeTimestamp(
  item: Pick<RequestItemDTO, 'status' | 'resolvedAt' | 'updatedAt'>,
  options?: TimestampFormatOptions,
): RequestTimelineEvent | null {
  switch (item.status) {
    case 'available':
      return makeTimelineEvent(
        'fulfilled',
        'Fulfilled',
        item.resolvedAt ?? item.updatedAt,
        'success',
        options,
      );
    case 'declined':
      return makeTimelineEvent(
        'declined',
        'Declined',
        item.resolvedAt ?? item.updatedAt,
        'destructive',
        options,
      );
    case 'cancelled':
      return makeTimelineEvent('cancelled', 'Cancelled', item.updatedAt, 'muted', options);
    case 'failed':
      return makeTimelineEvent('failed', 'Failed', item.updatedAt, 'destructive', options);
    case 'pending':
    case 'queued':
    case 'downloading':
      return null;
  }
}

export function formatStatusLabel(status: RequestStatus | RequestItemStatus): string {
  if (status === 'available') return 'FULFILLED';
  if (status === 'declined') return 'REJECTED';
  if (status === 'queued') return 'QUEUING';
  return status.toUpperCase();
}

export function formatEpisodeCode(season: number, episode: number): string {
  if (season < 0 || episode < 0) return 'Movie';
  return `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) {
    return '—';
  }
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  const decimals = unitIdx >= 3 ? 2 : unitIdx >= 2 ? 1 : 0;
  return `${value.toFixed(decimals)} ${units[unitIdx]}`;
}

export function formatEta(etaSeconds: number | null | undefined): string {
  if (etaSeconds === null || etaSeconds === undefined || !Number.isFinite(etaSeconds) || etaSeconds <= 0) {
    return '';
  }
  const total = Math.round(etaSeconds);
  if (total < 60) return `${total}s left`;
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  if (mins < 60) return `${mins}m ${secs}s left`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${remMins}m left`;
}
