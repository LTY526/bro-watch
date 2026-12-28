import type { Database } from 'bun:sqlite';
import type { AuthUser } from '../auth';
import type { AppConfig } from '../config';
import {
  withImmediateTx,
  type CollisionPolicy,
  type DownloadRow,
  type DownloadStatus,
  type FulfillmentMethod,
  type FulfillmentMode,
  type IdempotencyKeyRow,
  type MediaType,
  type RequestItemRow,
  type RequestItemStatus,
  type RequestOrigin,
  type RequestRow,
  type RequestStatus,
} from '../db';
import type { DomainEventBus } from '../events/bus';
import {
  DEFAULT_JELLYFIN_DEBOUNCE_MS,
  enqueueJellyfinRefresh,
} from '../listeners/jellyfin';
import { getKnownSecrets, getRawSettings } from '../routes/settings';
import {
  DEFAULT_PAGE_SIZE,
  MAX_LEGACY_LIMIT,
  buildPaginationMeta,
  type PaginationMeta,
} from '../routes/pagination';
import { redactSecrets } from '../security/redact';
import {
  CreditError,
  CreditsService,
  type CreditSummaryDTO,
} from './credits';
import {
  ACTIVE_DOWNLOAD_STATUSES,
  DownloadError,
  type DownloadDTO,
  type DownloadManager,
  type DownloadSourceProvider,
  type DownloadSourceRef,
  type LinkedRequestUpdate,
  type PreparedDownloadRecord,
} from './downloader';
import type { ExternalSubtitleInput } from './download-provenance';
import type { OpenListService } from './openlist';
import type { FulfillmentProviderRegistry } from './providers/registry';
import { attachExternalSubtitlesToDownload } from './subtitles/external';
import { getEffectiveMediaRoots } from './filesystem';
import {
  evaluateJellyfinAvailability,
  type JellyfinAvailabilityCache,
} from './jellyfin';
import {
  NotificationError,
  loadRequestNotificationTargetsMap,
  persistRequestNotificationTargetsInTx,
  validateSavedNotificationTargetsInTx,
  type RequestNotificationTargetDTO,
} from './notifications';
import type {
  SubtitleSelectionInput,
  SubtitleWarningDTO,
  SubtitlesService,
} from './subtitles/service';
import {
  buildRequestResolvedEventInTx,
  calculateRequestRollup,
  canHideRequest,
  countHiddenRequestsForUser,
  emitAutoUnhideEvents,
  recomputeRequestSummary,
  reconcileRequestsOnStartup,
  snapshotRequestRollupInTx,
  type ReconcileRequestsSummary,
  type RequestCounts,
  type RequestResolvedEvent,
  type RequestRollup,
  type RequestRollupSnapshot,
} from './request-rollup';

export {
  calculateRequestRollup,
  canHideRequest,
  recomputeRequestSummary,
  reconcileRequestsOnStartup,
  type ReconcileRequestsSummary,
  type RequestCounts,
  type RequestRollup,
};

export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

export class RequestError extends Error {
  public readonly code: string;
  public readonly statusCode: 400 | 403 | 404 | 409 | 502;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    statusCode: 400 | 403 | 404 | 409 | 502 = 400,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'RequestError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export interface RequestItemDTO {
  id: number;
  requestId: number;
  season: number;
  episode: number;
  episodeTitle: string | null;
  status: RequestItemStatus;
  fulfillmentMethod: FulfillmentMethod | null;
  fulfillmentNote: string | null;
  declineReason: string | null;
  resolvedBy: number | null;
  resolvedAt: number | null;
  progress: number;
  createdAt: number;
  updatedAt: number;
  downloadId?: number | null;
}

export interface RequestOverlapInfo {
  requestId: number;
  userId: number;
  username: string;
  status: RequestStatus;
  overlappingItems: Array<{ season: number; episode: number }>;
}

export interface RequestDTO {
  id: number;
  userId: number;
  username?: string;
  mediaType: MediaType;
  imdbId: string;
  title: string;
  year: string | null;
  posterUrl: string | null;
  note: string | null;
  status: RequestStatus;
  origin: RequestOrigin;
  fulfilledAt: number | null;
  fulfillmentMode: FulfillmentMode | null;
  fulfillmentNote: string | null;
  declineReason: string | null;
  version: number;
  counts: RequestCounts;
  progress: number;
  items: RequestItemDTO[];
  notifyTargets: RequestNotificationTargetDTO[];
  hidden: boolean;
  createdAt: number;
  updatedAt: number;
  hasOverlap?: boolean;
  overlappingRequests?: RequestOverlapInfo[];
}

export type RequestVisibility = 'active' | 'hidden';

export type RequestSortBy =
  | 'createdAt'
  | 'fulfilledAt'
  | 'updatedAt'
  | 'title'
  | 'status'
  | 'username'
  | 'hiddenAt';

export type RequestSortDir = 'asc' | 'desc';

export const VALID_REQUEST_SORT_BY: readonly RequestSortBy[] = [
  'createdAt',
  'fulfilledAt',
  'updatedAt',
  'title',
  'status',
  'username',
  'hiddenAt',
];

export const VALID_REQUEST_SORT_DIR: readonly RequestSortDir[] = ['asc', 'desc'];

export const MAX_BULK_VISIBILITY_IDS = 200;

export interface RequestVisibilityResult {
  requestId: number;
  hidden: boolean;
  hiddenCount: number;
}

export interface BulkHideResult {
  hiddenIds: number[];
  skippedIds: number[];
  hiddenCount: number;
}

export interface BulkUnhideResult {
  unhiddenIds: number[];
  hiddenCount: number;
}

export interface CreateRequestEpisodeInput {
  season: number;
  episode: number;
  title?: string | null;
  episodeTitle?: string | null;
}

export interface CreateRequestInput {
  mediaType: MediaType;
  imdbId: string;
  title: string;
  year?: string | number | null;
  posterUrl?: string | null;
  note?: string | null;
  episodes?: CreateRequestEpisodeInput[];
  items?: CreateRequestEpisodeInput[];
  notifyTargets?: RequestNotificationTargetDTO[];
}

export interface CreateRequestResult {
  statusCode: 200 | 201;
  body: {
    request: RequestDTO | null;
    addedCount: number;
    skippedDuplicateCount: number;
    skippedLibraryCount: number;
    creditSummary: CreditSummaryDTO;
  };
}

export interface FulfillStreamInput {
  url?: string | null;
  sourceRef?: DownloadSourceRef | null;
  sourceProvider?: DownloadSourceProvider;
  skipRedirectResolve?: boolean;
  splitOverride?: number | null;
  headers?: Record<string, string> | null;
  sourceName?: string | null;
  expectedBytes?: number | null;
  fingerprint?: Record<string, unknown> | null;
  originalFilename?: string | null;
  extension?: string | null;
}

export interface FulfillDestinationInput {
  dir: string;
  useJellyfinNaming?: boolean;
  smartNaming?: boolean;
  collisionPolicy?: CollisionPolicy;
}

export interface FulfillDispositionInput {
  requestItemId: number;
  action: 'download' | 'external' | 'decline' | 'pending';
  stream?: FulfillStreamInput;
  destination?: FulfillDestinationInput;
  subtitles?: SubtitleSelectionInput[];
  externalSubtitles?: ExternalSubtitleInput[];
  note?: string | null;
  reason?: string | null;
}

export interface FulfillRequestInput {
  expectedVersion?: number;
  triggerJellyfinRefresh?: boolean;
  dispositions: FulfillDispositionInput[];
}

export interface FulfillRequestResult {
  request: RequestDTO;
  queuedDownloads: DownloadDTO[];
  subtitleWarnings?: SubtitleWarningDTO[];
}

export interface FulfillExternalInput {
  expectedVersion?: number;
  requestItemIds?: number[];
  note?: string | null;
  triggerJellyfinRefresh?: boolean;
}

export interface DeclineRequestInput {
  expectedVersion?: number;
  requestItemIds?: number[];
  reason: string;
}

export interface ReopenRequestInput {
  expectedVersion?: number;
  requestItemIds?: number[];
}

export interface RequestStatusCounts {
  all: number;
  pending: number;
  active: number;
  partialFailed: number;
  completed: number;
  declined: number;
}

export interface PaginatedRequestsResult {
  requests: RequestDTO[];
  pagination: PaginationMeta;
  statusCounts: RequestStatusCounts;
  hiddenCount: number;
}

export interface RequestsServiceOptions {
  db: Database;
  config: AppConfig;
  downloadManager: DownloadManager;
  eventBus: DomainEventBus;
  creditsService?: CreditsService;
  subtitlesService?: SubtitlesService;
  openlistService?: OpenListService;
  providerRegistry?: FulfillmentProviderRegistry;
  externalSubtitleFetch?: typeof fetch;
  jellyfinFetch?: typeof fetch;
  jellyfinAvailabilityCache?: JellyfinAvailabilityCache;
  jellyfinDebounceMs?: number;
  denylistedSystemRoots?: readonly string[];
  now?: () => number;
}

interface RequestItemWithProgressRow extends RequestItemRow {
  dl_downloaded_bytes: number | null;
  dl_total_bytes: number | null;
}

interface RequestWithUserRow extends RequestRow {
  username: string;
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) {
        sorted[key] = canonicalizeValue(v);
      }
    }
    return sorted;
  }
  return value;
}

function hashRequestPayload(payload: unknown): string {
  const canonical = JSON.stringify(canonicalizeValue(payload));
  return new Bun.CryptoHasher('sha256').update(canonical).digest('hex');
}

function normalizeIdempotencyKey(rawKey: string | null | undefined): string | null {
  if (!rawKey) return null;
  const trimmed = rawKey.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > 256) {
    throw new RequestError('INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key must be at most 256 characters', 400);
  }
  return trimmed;
}

function computeItemProgress(row: RequestItemWithProgressRow): number {
  if (row.status === 'available') {
    return 100;
  }
  if (
    (row.status === 'downloading' || row.status === 'queued') &&
    row.dl_total_bytes !== null &&
    row.dl_total_bytes > 0 &&
    row.dl_downloaded_bytes !== null
  ) {
    return Math.min(
      99,
      Math.max(0, Math.round((row.dl_downloaded_bytes / row.dl_total_bytes) * 100)),
    );
  }
  return 0;
}

function computeAggregateProgress(items: readonly RequestItemDTO[]): number {
  const actionable = items.filter(
    (item) => item.status !== 'cancelled' && item.status !== 'declined',
  );
  if (actionable.length === 0) {
    return 0;
  }
  const sum = actionable.reduce((acc, item) => acc + item.progress, 0);
  return Math.round(sum / actionable.length);
}

const FULFILLED_AT_JOIN_SQL = `LEFT JOIN (
  SELECT request_id, MAX(resolved_at) AS fulfilled_at
  FROM request_items
  WHERE status = 'available'
  GROUP BY request_id
) fa ON fa.request_id = r.id`;

const STATUS_WORKFLOW_RANK_CASE_SQL = `CASE r.status
  WHEN 'pending' THEN 1
  WHEN 'downloading' THEN 2
  WHEN 'partial' THEN 3
  WHEN 'failed' THEN 4
  WHEN 'available' THEN 5
  WHEN 'declined' THEN 6
  WHEN 'cancelled' THEN 7
  ELSE 8
END`;

function buildRequestsOrderBy(
  sortBy: RequestSortBy,
  sortDir: RequestSortDir,
): { orderBySql: string; needsFulfilledJoin: boolean } {
  const dir = sortDir === 'asc' ? 'ASC' : 'DESC';
  switch (sortBy) {
    case 'createdAt':
      return { orderBySql: `r.created_at ${dir}, r.id DESC`, needsFulfilledJoin: false };
    case 'fulfilledAt':
      return {
        orderBySql: `fa.fulfilled_at ${dir} NULLS LAST, r.id DESC`,
        needsFulfilledJoin: true,
      };
    case 'updatedAt':
      return { orderBySql: `r.updated_at ${dir}, r.id DESC`, needsFulfilledJoin: false };
    case 'title':
      return { orderBySql: `r.title COLLATE NOCASE ${dir}, r.id DESC`, needsFulfilledJoin: false };
    case 'status':
      return {
        orderBySql: `${STATUS_WORKFLOW_RANK_CASE_SQL} ${dir}, r.id DESC`,
        needsFulfilledJoin: false,
      };
    case 'username':
      return {
        orderBySql: `u.username COLLATE NOCASE ${dir}, r.id DESC`,
        needsFulfilledJoin: false,
      };
    case 'hiddenAt':
      return { orderBySql: `uhr.hidden_at ${dir}, r.id DESC`, needsFulfilledJoin: false };
    default: {
      const _exhaustive: never = sortBy;
      throw new RequestError('INVALID_SORT', `Unsupported sortBy: ${String(_exhaustive)}`, 400);
    }
  }
}

function normalizeBulkRequestIds(rawIds: readonly number[]): number[] {
  if (rawIds.length === 0 || rawIds.length > MAX_BULK_VISIBILITY_IDS) {
    throw new RequestError(
      'INVALID_REQUEST_IDS',
      `requestIds must contain between 1 and ${MAX_BULK_VISIBILITY_IDS} positive integers`,
      400,
    );
  }

  const unique: number[] = [];
  const seen = new Set<number>();
  for (const id of rawIds) {
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new RequestError(
        'INVALID_REQUEST_IDS',
        'requestIds must contain only positive integers',
        400,
      );
    }
    if (!seen.has(id)) {
      seen.add(id);
      unique.push(id);
    }
  }
  return unique;
}

export class RequestsService {
  private readonly db: Database;
  private readonly config: AppConfig;
  private readonly downloadManager: DownloadManager;
  private readonly eventBus: DomainEventBus;
  private readonly creditsService: CreditsService;
  private readonly subtitlesService?: SubtitlesService;
  private readonly openlistService?: OpenListService;
  private readonly providerRegistry?: FulfillmentProviderRegistry;
  private readonly externalSubtitleFetch?: typeof fetch;
  private readonly jellyfinFetch?: typeof fetch;
  private readonly jellyfinAvailabilityCache?: JellyfinAvailabilityCache;
  private readonly jellyfinDebounceMs: number;
  private readonly denylistedSystemRoots?: readonly string[];
  private readonly now: () => number;

  constructor(options: RequestsServiceOptions) {
    this.db = options.db;
    this.config = options.config;
    this.downloadManager = options.downloadManager;
    this.eventBus = options.eventBus;
    this.now = options.now ?? (() => Date.now());
    this.creditsService =
      options.creditsService ??
      new CreditsService({
        db: options.db,
        config: options.config,
        eventBus: options.eventBus,
        now: this.now,
      });
    this.subtitlesService = options.subtitlesService;
    this.openlistService = options.openlistService;
    this.providerRegistry = options.providerRegistry;
    this.externalSubtitleFetch = options.externalSubtitleFetch;
    this.jellyfinFetch = options.jellyfinFetch;
    this.jellyfinAvailabilityCache = options.jellyfinAvailabilityCache;
    this.jellyfinDebounceMs = options.jellyfinDebounceMs ?? DEFAULT_JELLYFIN_DEBOUNCE_MS;
    this.denylistedSystemRoots = options.denylistedSystemRoots;
  }

  private redactUserText(text: string | null | undefined): string | null {
    if (text === undefined || text === null) return null;
    const trimmed = text.trim();
    if (trimmed.length === 0) return null;
    return redactSecrets(trimmed, getKnownSecrets(this.db, this.config));
  }

  private lookupIdempotencyInTx<T>(
    scopedKey: string,
    requestHash: string,
    now: number,
  ): { statusCode: number; body: T } | null {
    const existing = this.db
      .query<IdempotencyKeyRow, [string]>('SELECT * FROM idempotency_keys WHERE key = ?')
      .get(scopedKey);
    if (!existing) return null;

    if (existing.expires_at <= now) {
      this.db.query('DELETE FROM idempotency_keys WHERE key = ?').run(scopedKey);
      return null;
    }

    if (existing.request_hash !== requestHash) {
      throw new RequestError(
        'IDEMPOTENCY_CONFLICT',
        'Idempotency-Key was already used with a different request payload',
        409,
      );
    }

    return {
      statusCode: existing.status_code,
      body: JSON.parse(existing.response_json) as T,
    };
  }

  private storeIdempotencyInTx(
    scopedKey: string,
    route: string,
    userId: number,
    requestHash: string,
    statusCode: number,
    body: unknown,
    now: number,
  ): void {
    this.db
      .query(
        `INSERT INTO idempotency_keys
         (key, route, user_id, request_hash, status_code, response_json, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           status_code = excluded.status_code,
           response_json = excluded.response_json`,
      )
      .run(
        scopedKey,
        route,
        userId,
        requestHash,
        statusCode,
        JSON.stringify(body),
        now,
        now + IDEMPOTENCY_TTL_MS,
      );
  }

  private loadItemsForRequestIds(
    requestIds: readonly number[],
  ): Map<number, RequestItemWithProgressRow[]> {
    const byRequest = new Map<number, RequestItemWithProgressRow[]>();
    if (requestIds.length === 0) return byRequest;

    const placeholders = requestIds.map(() => '?').join(', ');
    const rows = this.db
      .query<RequestItemWithProgressRow, number[]>(
        `SELECT ri.*, d.downloaded_bytes AS dl_downloaded_bytes, d.total_bytes AS dl_total_bytes
         FROM request_items ri
         LEFT JOIN downloads d ON d.id = ri.download_id
         WHERE ri.request_id IN (${placeholders})
         ORDER BY ri.season_key ASC, ri.episode_key ASC, ri.id ASC`,
      )
      .all(...requestIds);

    for (const row of rows) {
      let list = byRequest.get(row.request_id);
      if (!list) {
        list = [];
        byRequest.set(row.request_id, list);
      }
      list.push(row);
    }
    return byRequest;
  }

  private computeCrossUserOverlaps(
    requests: readonly RequestWithUserRow[],
    itemsByRequest: Map<number, RequestItemWithProgressRow[]>,
  ): Map<number, RequestOverlapInfo[]> {
    const result = new Map<number, RequestOverlapInfo[]>();
    if (requests.length === 0) return result;

    const imdbIds = Array.from(new Set(requests.map((r) => r.imdb_id.toLowerCase())));
    const placeholders = imdbIds.map(() => '?').join(', ');

    interface PeerItemRow {
      request_id: number;
      user_id: number;
      username: string;
      imdb_id: string;
      request_status: RequestStatus;
      season_key: number;
      episode_key: number;
    }

    const peerRows = this.db
      .query<PeerItemRow, string[]>(
        `SELECT r.id AS request_id, r.user_id, u.username, LOWER(r.imdb_id) AS imdb_id,
                r.status AS request_status, ri.season_key, ri.episode_key
         FROM request_items ri
         INNER JOIN requests r ON r.id = ri.request_id
         INNER JOIN users u ON u.id = r.user_id
         WHERE LOWER(r.imdb_id) IN (${placeholders})
           AND ri.status IN ('pending', 'queued', 'downloading')
         ORDER BY r.id ASC, ri.season_key ASC, ri.episode_key ASC`,
      )
      .all(...imdbIds);

    const peersByImdb = new Map<string, PeerItemRow[]>();
    for (const peer of peerRows) {
      let list = peersByImdb.get(peer.imdb_id);
      if (!list) {
        list = [];
        peersByImdb.set(peer.imdb_id, list);
      }
      list.push(peer);
    }

    for (const req of requests) {
      const ownItems = itemsByRequest.get(req.id) ?? [];
      const ownActiveKeys = new Set<string>();
      for (const item of ownItems) {
        if (item.status !== 'cancelled' && item.status !== 'declined') {
          ownActiveKeys.add(`${item.season_key}:${item.episode_key}`);
        }
      }

      if (ownActiveKeys.size === 0) {
        result.set(req.id, []);
        continue;
      }

      const peers = peersByImdb.get(req.imdb_id.toLowerCase()) ?? [];
      const overlapMap = new Map<number, RequestOverlapInfo>();

      for (const peer of peers) {
        if (peer.request_id === req.id || peer.user_id === req.user_id) {
          continue;
        }
        const key = `${peer.season_key}:${peer.episode_key}`;
        if (!ownActiveKeys.has(key)) {
          continue;
        }

        let info = overlapMap.get(peer.request_id);
        if (!info) {
          info = {
            requestId: peer.request_id,
            userId: peer.user_id,
            username: peer.username,
            status: peer.request_status,
            overlappingItems: [],
          };
          overlapMap.set(peer.request_id, info);
        }
        info.overlappingItems.push({
          season: peer.season_key,
          episode: peer.episode_key,
        });
      }

      result.set(req.id, Array.from(overlapMap.values()));
    }

    return result;
  }

  private buildRequestDTO(
    req: RequestWithUserRow,
    rawItems: readonly RequestItemWithProgressRow[],
    isAdmin: boolean,
    overlaps?: RequestOverlapInfo[],
    notifyTargets?: RequestNotificationTargetDTO[],
    hidden: boolean = false,
  ): RequestDTO {
    const items: RequestItemDTO[] = rawItems.map((row) => {
      const base: RequestItemDTO = {
        id: row.id,
        requestId: row.request_id,
        season: row.season_key,
        episode: row.episode_key,
        episodeTitle: row.episode_title,
        status: row.status,
        fulfillmentMethod: row.fulfillment_method,
        fulfillmentNote: row.fulfillment_note,
        declineReason: row.decline_reason,
        resolvedBy: row.resolved_by,
        resolvedAt: row.resolved_at,
        progress: computeItemProgress(row),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
      if (isAdmin) {
        base.downloadId = row.download_id;
      }
      return base;
    });

    const calculated = calculateRequestRollup(rawItems, req.status);
    const progress = computeAggregateProgress(items);
    let fulfilledAt: number | null = null;
    for (const row of rawItems) {
      if (row.status === 'available' && row.resolved_at !== null) {
        if (fulfilledAt === null || row.resolved_at > fulfilledAt) {
          fulfilledAt = row.resolved_at;
        }
      }
    }

    const dto: RequestDTO = {
      id: req.id,
      userId: req.user_id,
      mediaType: req.media_type,
      imdbId: req.imdb_id,
      title: req.title,
      year: req.year,
      posterUrl: req.poster_url,
      note: req.note,
      status: req.status,
      origin: req.origin,
      fulfilledAt,
      fulfillmentMode: req.fulfillment_mode,
      fulfillmentNote: req.fulfillment_note,
      declineReason: req.decline_reason,
      version: req.version,
      counts: calculated.counts,
      progress,
      items,
      notifyTargets: notifyTargets ?? [],
      hidden,
      createdAt: req.created_at,
      updatedAt: req.updated_at,
    };

    if (isAdmin) {
      dto.username = req.username;
      const list = overlaps ?? [];
      dto.hasOverlap = list.length > 0;
      dto.overlappingRequests = list;
    }

    return dto;
  }

  private isRequestHiddenByUser(userId: number, requestId: number): boolean {
    const row = this.db
      .query<{ found: number }, [number, number]>(
        'SELECT 1 AS found FROM user_hidden_requests WHERE user_id = ? AND request_id = ?',
      )
      .get(userId, requestId);
    return row?.found === 1;
  }

  private loadRequestDTOById(
    requestId: number,
    isAdmin: boolean,
    viewerUserId?: number,
  ): RequestDTO | null {
    const req = this.db
      .query<RequestWithUserRow, [number]>(
        `SELECT r.*, u.username
         FROM requests r
         INNER JOIN users u ON u.id = r.user_id
         WHERE r.id = ?`,
      )
      .get(requestId);
    if (!req) return null;

    const itemsByReq = this.loadItemsForRequestIds([requestId]);
    const rawItems = itemsByReq.get(requestId) ?? [];
    const targetsByReq = loadRequestNotificationTargetsMap(this.db, [requestId]);
    const overlaps = isAdmin
      ? this.computeCrossUserOverlaps([req], itemsByReq).get(requestId)
      : undefined;
    const hidden =
      viewerUserId !== undefined ? this.isRequestHiddenByUser(viewerUserId, requestId) : false;

    return this.buildRequestDTO(req, rawItems, isAdmin, overlaps, targetsByReq.get(requestId), hidden);
  }

  async createRequest(
    actor: AuthUser,
    input: CreateRequestInput,
    rawIdempotencyKey?: string | null,
  ): Promise<CreateRequestResult> {
    const idempotencyKey = normalizeIdempotencyKey(rawIdempotencyKey);
    const route = 'POST:/api/requests';
    const scopedKey = idempotencyKey ? `${actor.id}:${route}:${idempotencyKey}` : null;
    const requestHash = scopedKey ? hashRequestPayload(input) : '';

    // Fast-path idempotency check before async Jellyfin lookup
    if (scopedKey) {
      const cached = this.lookupIdempotencyInTx<CreateRequestResult['body']>(
        scopedKey,
        requestHash,
        this.now(),
      );
      if (cached) {
        return {
          statusCode: cached.statusCode as 200 | 201,
          body: cached.body,
        };
      }
    }

    const normalizedImdbId = input.imdbId.trim().toLowerCase();
    const rawEpisodes = input.episodes ?? input.items ?? [];

    const candidateItems: Array<{
      seasonKey: number;
      episodeKey: number;
      episodeTitle: string | null;
    }> =
      input.mediaType === 'movie'
        ? [{ seasonKey: -1, episodeKey: -1, episodeTitle: null }]
        : rawEpisodes.map((ep) => ({
            seasonKey: Math.max(0, Math.floor(ep.season)),
            episodeKey: Math.max(0, Math.floor(ep.episode)),
            episodeTitle: this.redactUserText(ep.episodeTitle ?? ep.title ?? null),
          }));

    if (input.mediaType === 'series' && candidateItems.length === 0) {
      throw new RequestError('EPISODES_REQUIRED', 'At least one episode is required for a series request', 400);
    }

    // Async cached Jellyfin + local library availability check before opening sync SQLite tx
    const availabilityEval = await evaluateJellyfinAvailability(this.db, normalizedImdbId, {
      fetchFn: this.jellyfinFetch,
      cache: this.jellyfinAvailabilityCache,
    });
    const availability = availabilityEval.result;

    const externalLibraryEpisodes = new Set<string>(
      availability.episodes.map((e) => `${e.season}:${e.episode}`),
    );
    const externalMovieAvailable = availability.movieAvailable;

    const now = this.now();
    const safeTitle = input.title.trim();
    const safeYear =
      input.year !== undefined && input.year !== null && String(input.year).trim().length > 0
        ? String(input.year).trim()
        : null;
    const safePoster =
      input.posterUrl && input.posterUrl.trim().length > 0 ? input.posterUrl.trim() : null;
    const safeNote = this.redactUserText(input.note);

    const txOutcome = withImmediateTx(this.db, () => {
      if (scopedKey) {
        const cached = this.lookupIdempotencyInTx<CreateRequestResult['body']>(
          scopedKey,
          requestHash,
          now,
        );
        if (cached) {
          return {
            replayed: true,
            statusCode: cached.statusCode as 200 | 201,
            body: cached.body,
            createdRequestId: null as number | null,
            creditSummaryChanged: false,
            creditSummary: null as CreditSummaryDTO | null,
          };
        }
      }

      const emailEnabled = getRawSettings(this.db).emailEnabled;
      let validatedNotifyTargets: RequestNotificationTargetDTO[] = [];
      if (emailEnabled) {
        try {
          validatedNotifyTargets = validateSavedNotificationTargetsInTx(
            this.db,
            actor.id,
            input.notifyTargets,
          );
        } catch (err) {
          if (err instanceof NotificationError) {
            throw new RequestError(err.code, err.message, err.statusCode, err.details);
          }
          throw err;
        }
      }

      // Re-check local available items inside the transaction so concurrent completions are seen,
      // while never leaking items explicitly hidden by Jellyfin library/tag exclusion filters.
      const localAvailableRows = this.db
        .query<{ season_key: number; episode_key: number }, [string]>(
          `SELECT ri.season_key, ri.episode_key
           FROM request_items ri
           INNER JOIN requests r ON r.id = ri.request_id
           WHERE LOWER(r.imdb_id) = LOWER(?) AND ri.status = 'available'`,
        )
        .all(normalizedImdbId);

      let movieInLibrary = externalMovieAvailable;
      const libraryEpisodeKeys = new Set<string>(externalLibraryEpisodes);
      for (const row of localAvailableRows) {
        if (row.season_key === -1 && row.episode_key === -1) {
          if (!availabilityEval.suppressLocalMovie) {
            movieInLibrary = true;
          }
        } else {
          const epKey = `${row.season_key}:${row.episode_key}`;
          if (
            !availabilityEval.suppressAllLocalEpisodes &&
            !availabilityEval.suppressedEpisodeKeys.has(epKey)
          ) {
            libraryEpisodeKeys.add(epKey);
          }
        }
      }

      // Check user's own active/available requested items for this IMDb ID
      const userExistingRows = this.db
        .query<{ season_key: number; episode_key: number }, [number, string]>(
          `SELECT ri.season_key, ri.episode_key
           FROM request_items ri
           INNER JOIN requests r ON r.id = ri.request_id
           WHERE r.user_id = ?
             AND r.origin = 'request'
             AND LOWER(r.imdb_id) = LOWER(?)
             AND ri.status IN ('pending', 'queued', 'downloading', 'available')`,
        )
        .all(actor.id, normalizedImdbId);

      const userActiveKeys = new Set<string>(
        userExistingRows.map((row) => `${row.season_key}:${row.episode_key}`),
      );

      let skippedLibraryCount = 0;
      let skippedDuplicateCount = 0;
      const seenInPayload = new Set<string>();
      const netNewItems: Array<{
        seasonKey: number;
        episodeKey: number;
        episodeTitle: string | null;
      }> = [];

      for (const item of candidateItems) {
        const key = `${item.seasonKey}:${item.episodeKey}`;

        // Precedence: already in library counts ONLY under skippedLibraryCount (no double-counting!)
        const inLibrary =
          input.mediaType === 'movie' ? movieInLibrary : libraryEpisodeKeys.has(key);
        if (inLibrary) {
          skippedLibraryCount += 1;
          continue;
        }

        if (userActiveKeys.has(key) || seenInPayload.has(key)) {
          skippedDuplicateCount += 1;
          continue;
        }

        seenInPayload.add(key);
        netNewItems.push(item);
      }

      if (netNewItems.length === 0) {
        const creditState = this.creditsService.getUserCreditSummaryInTx(actor, now);
        const body: CreateRequestResult['body'] = {
          request: null,
          addedCount: 0,
          skippedDuplicateCount,
          skippedLibraryCount,
          creditSummary: creditState.summary,
        };
        if (scopedKey) {
          this.storeIdempotencyInTx(scopedKey, route, actor.id, requestHash, 200, body, now);
        }
        return {
          replayed: false,
          statusCode: 200 as const,
          body,
          createdRequestId: null as number | null,
          creditSummaryChanged: creditState.refilled,
          creditSummary: creditState.summary,
        };
      }

      let preRefilled = false;
      try {
        const preCheck = this.creditsService.assertSufficientCreditsInTx(actor, now);
        preRefilled = preCheck.refilled;
      } catch (err) {
        if (err instanceof CreditError) {
          throw new RequestError(err.code, err.message, err.statusCode, err.details);
        }
        throw err;
      }

      const insertReq = this.db
        .query(
          `INSERT INTO requests (
            user_id, media_type, imdb_id, title, year, poster_url,
            status, version, note, fulfillment_mode, fulfillment_note, decline_reason,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'pending', 1, ?, NULL, NULL, NULL, ?, ?)`,
        )
        .run(
          actor.id,
          input.mediaType,
          normalizedImdbId,
          safeTitle,
          safeYear,
          safePoster,
          safeNote,
          now,
          now,
        );

      const requestId = Number(insertReq.lastInsertRowid);
      const insertItemStmt = this.db.query(
        `INSERT INTO request_items (
          request_id, season_key, episode_key, episode_title,
          status, download_id, fulfillment_method, fulfillment_note, decline_reason,
          resolved_by, resolved_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'pending', NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
      );

      for (const item of netNewItems) {
        insertItemStmt.run(
          requestId,
          item.seasonKey,
          item.episodeKey,
          item.episodeTitle,
          now,
          now,
        );
      }

      persistRequestNotificationTargetsInTx(this.db, requestId, validatedNotifyTargets, now);

      let spendOutcome;
      try {
        spendOutcome = this.creditsService.spendForRequestInTx(actor, requestId, now);
      } catch (err) {
        if (err instanceof CreditError) {
          throw new RequestError(err.code, err.message, err.statusCode, err.details);
        }
        throw err;
      }

      const createdDto = this.loadRequestDTOById(requestId, actor.role === 'admin', actor.id)!;
      const body: CreateRequestResult['body'] = {
        request: createdDto,
        addedCount: netNewItems.length,
        skippedDuplicateCount,
        skippedLibraryCount,
        creditSummary: spendOutcome.summary,
      };

      if (scopedKey) {
        this.storeIdempotencyInTx(scopedKey, route, actor.id, requestHash, 201, body, now);
      }

      return {
        replayed: false,
        statusCode: 201 as const,
        body,
        createdRequestId: requestId,
        creditSummaryChanged: spendOutcome.spent || preRefilled || spendOutcome.refilled,
        creditSummary: spendOutcome.summary,
      };
    });

    if (!txOutcome.replayed && txOutcome.createdRequestId !== null) {
      this.eventBus.emit('request.created', {
        requestId: txOutcome.createdRequestId,
        userId: actor.id,
        title: safeTitle,
        mediaType: input.mediaType,
      });
    }

    if (!txOutcome.replayed && txOutcome.creditSummaryChanged && txOutcome.creditSummary) {
      this.eventBus.emit('credits.updated', {
        userId: actor.id,
        creditSummary: txOutcome.creditSummary,
      });
    }

    return {
      statusCode: txOutcome.statusCode,
      body: txOutcome.body,
    };
  }

  listRequests(
    actor: AuthUser,
    options?: {
      statuses?: RequestStatus[];
      visibility?: RequestVisibility;
      sortBy?: RequestSortBy;
      sortDir?: RequestSortDir;
      limit?: number;
      offset?: number;
    },
  ): RequestDTO[] {
    const pageSize = Math.max(1, Math.min(MAX_LEGACY_LIMIT, Math.floor(options?.limit ?? 100)));
    const offset = Math.max(0, Math.floor(options?.offset ?? 0));
    return this.listRequestsPaginated(actor, {
      statuses: options?.statuses,
      visibility: options?.visibility,
      sortBy: options?.sortBy,
      sortDir: options?.sortDir,
      page: Math.floor(offset / pageSize) + 1,
      pageSize,
      offset,
    }).requests;
  }

  listRequestsPaginated(
    actor: AuthUser,
    options?: {
      statuses?: RequestStatus[];
      visibility?: RequestVisibility;
      sortBy?: RequestSortBy;
      sortDir?: RequestSortDir;
      page?: number;
      pageSize?: number;
      offset?: number;
    },
  ): PaginatedRequestsResult {
    const isAdmin = actor.role === 'admin';
    const visibility: RequestVisibility = options?.visibility ?? 'active';
    const sortBy: RequestSortBy = options?.sortBy ?? 'createdAt';
    const sortDir: RequestSortDir = options?.sortDir ?? 'desc';

    if (sortBy === 'username' && !isAdmin) {
      throw new RequestError('FORBIDDEN', 'Only admins can sort requests by username', 403);
    }
    if (sortBy === 'hiddenAt' && visibility !== 'hidden') {
      throw new RequestError(
        'INVALID_SORT',
        'sortBy=hiddenAt is only valid when visibility=hidden',
        400,
      );
    }

    const { orderBySql, needsFulfilledJoin } = buildRequestsOrderBy(sortBy, sortDir);
    const fulfilledJoinSql = needsFulfilledJoin ? FULFILLED_AT_JOIN_SQL : '';

    const pageSize = Math.max(
      1,
      Math.min(MAX_LEGACY_LIMIT, Math.floor(options?.pageSize ?? DEFAULT_PAGE_SIZE)),
    );
    const page = Math.max(1, Math.floor(options?.page ?? 1));
    const offset =
      options?.offset !== undefined
        ? Math.max(0, Math.floor(options.offset))
        : (page - 1) * pageSize;
    const statuses =
      visibility === 'active' && options?.statuses && options.statuses.length > 0
        ? options.statuses
        : null;

    let total: number;
    let rows: RequestWithUserRow[];

    if (visibility === 'hidden') {
      const hiddenWhere = isAdmin ? '' : "WHERE r.user_id = ? AND r.origin = 'request'";
      const hiddenParams: number[] = isAdmin ? [actor.id] : [actor.id, actor.id];

      const countRow = this.db
        .query<{ count: number }, number[]>(
          `SELECT COUNT(*) AS count
           FROM requests r
           INNER JOIN user_hidden_requests uhr ON uhr.request_id = r.id AND uhr.user_id = ?
           ${hiddenWhere}`,
        )
        .get(...hiddenParams);
      total = Number(countRow?.count ?? 0);

      rows = this.db
        .query<RequestWithUserRow, number[]>(
          `SELECT r.*, u.username
           FROM requests r
           INNER JOIN users u ON u.id = r.user_id
           INNER JOIN user_hidden_requests uhr ON uhr.request_id = r.id AND uhr.user_id = ?
           ${fulfilledJoinSql}
           ${hiddenWhere}
           ORDER BY ${orderBySql}
           LIMIT ? OFFSET ?`,
        )
        .all(...hiddenParams, pageSize, offset);
    } else {
      const whereClauses: string[] = [
        'NOT EXISTS (SELECT 1 FROM user_hidden_requests uhr WHERE uhr.user_id = ? AND uhr.request_id = r.id)',
      ];
      const whereParams: Array<number | RequestStatus> = [actor.id];

      if (!isAdmin) {
        whereClauses.push('r.user_id = ?');
        whereClauses.push("r.origin = 'request'");
        whereParams.push(actor.id);
      }
      if (statuses) {
        const placeholders = statuses.map(() => '?').join(', ');
        whereClauses.push(`r.status IN (${placeholders})`);
        whereParams.push(...statuses);
      }

      const whereSql = `WHERE ${whereClauses.join(' AND ')}`;

      const countRow = this.db
        .query<{ count: number }, Array<number | RequestStatus>>(
          `SELECT COUNT(*) AS count FROM requests r ${whereSql}`,
        )
        .get(...whereParams);
      total = Number(countRow?.count ?? 0);

      rows = this.db
        .query<RequestWithUserRow, Array<number | RequestStatus>>(
          `SELECT r.*, u.username
           FROM requests r
           INNER JOIN users u ON u.id = r.user_id
           ${fulfilledJoinSql}
           ${whereSql}
           ORDER BY ${orderBySql}
           LIMIT ? OFFSET ?`,
        )
        .all(...whereParams, pageSize, offset);
    }

    const statusRows = isAdmin
      ? this.db
          .query<{ status: RequestStatus; count: number }, [number]>(
            `SELECT r.status, COUNT(*) AS count
             FROM requests r
             WHERE NOT EXISTS (
               SELECT 1 FROM user_hidden_requests uhr
               WHERE uhr.user_id = ? AND uhr.request_id = r.id
             )
             GROUP BY r.status`,
          )
          .all(actor.id)
      : this.db
          .query<{ status: RequestStatus; count: number }, [number, number]>(
            `SELECT r.status, COUNT(*) AS count
             FROM requests r
             WHERE r.user_id = ?
               AND r.origin = 'request'
               AND NOT EXISTS (
                 SELECT 1 FROM user_hidden_requests uhr
                 WHERE uhr.user_id = ? AND uhr.request_id = r.id
               )
             GROUP BY r.status`,
          )
          .all(actor.id, actor.id);

    const statusCounts: RequestStatusCounts = {
      all: 0,
      pending: 0,
      active: 0,
      partialFailed: 0,
      completed: 0,
      declined: 0,
    };
    for (const row of statusRows) {
      const count = Number(row.count) || 0;
      statusCounts.all += count;
      switch (row.status) {
        case 'pending':
          statusCounts.pending += count;
          break;
        case 'downloading':
          statusCounts.active += count;
          break;
        case 'partial':
        case 'failed':
          statusCounts.partialFailed += count;
          break;
        case 'available':
          statusCounts.completed += count;
          break;
        case 'declined':
        case 'cancelled':
          statusCounts.declined += count;
          break;
      }
    }

    const hiddenCount = countHiddenRequestsForUser(this.db, actor.id, actor.role);

    const requestIds = rows.map((r) => r.id);
    const itemsByReq = this.loadItemsForRequestIds(requestIds);
    const targetsByReq = loadRequestNotificationTargetsMap(this.db, requestIds);
    const overlapsByReq = isAdmin ? this.computeCrossUserOverlaps(rows, itemsByReq) : null;

    const requests = rows.map((row) =>
      this.buildRequestDTO(
        row,
        itemsByReq.get(row.id) ?? [],
        isAdmin,
        overlapsByReq?.get(row.id),
        targetsByReq.get(row.id),
        visibility === 'hidden',
      ),
    );

    return {
      requests,
      pagination: buildPaginationMeta(page, pageSize, total),
      statusCounts,
      hiddenCount,
    };
  }

  getRequest(actor: AuthUser, requestId: number): RequestDTO {
    const req = this.db
      .query<RequestWithUserRow, [number]>(
        `SELECT r.*, u.username
         FROM requests r
         INNER JOIN users u ON u.id = r.user_id
         WHERE r.id = ?`,
      )
      .get(requestId);

    if (!req) {
      throw new RequestError('NOT_FOUND', 'Request not found', 404);
    }

    const isAdmin = actor.role === 'admin';
    if (!isAdmin && (req.user_id !== actor.id || req.origin !== 'request')) {
      throw new RequestError('FORBIDDEN', 'You do not have access to this request', 403);
    }

    const itemsByReq = this.loadItemsForRequestIds([requestId]);
    const targetsByReq = loadRequestNotificationTargetsMap(this.db, [requestId]);
    const overlaps = isAdmin
      ? this.computeCrossUserOverlaps([req], itemsByReq).get(requestId)
      : undefined;
    const hidden = this.isRequestHiddenByUser(actor.id, requestId);

    return this.buildRequestDTO(
      req,
      itemsByReq.get(requestId) ?? [],
      isAdmin,
      overlaps,
      targetsByReq.get(requestId),
      hidden,
    );
  }

  hideRequest(actor: AuthUser, requestId: number): RequestVisibilityResult {
    const now = this.now();
    const outcome = withImmediateTx(this.db, () => {
      const req = this.db
        .query<Pick<RequestRow, 'id' | 'user_id' | 'status' | 'origin'>, [number]>(
          'SELECT id, user_id, status, origin FROM requests WHERE id = ?',
        )
        .get(requestId);

      if (!req) {
        throw new RequestError('NOT_FOUND', 'Request not found', 404);
      }

      if (actor.role !== 'admin' && (req.user_id !== actor.id || req.origin !== 'request')) {
        throw new RequestError('FORBIDDEN', 'You do not have access to this request', 403);
      }

      const items = this.db
        .query<Pick<RequestItemRow, 'status' | 'fulfillment_method'>, [number]>(
          'SELECT status, fulfillment_method FROM request_items WHERE request_id = ?',
        )
        .all(requestId);

      const calculated = calculateRequestRollup(items, req.status);
      if (!canHideRequest(calculated.counts)) {
        throw new RequestError(
          'REQUEST_NOT_HIDEABLE',
          'Cannot hide a request while items are pending or downloading',
          409,
          { counts: calculated.counts },
        );
      }

      const insertResult = this.db
        .query(
          `INSERT OR IGNORE INTO user_hidden_requests (user_id, request_id, hidden_at)
           VALUES (?, ?, ?)`,
        )
        .run(actor.id, requestId, now);

      const hiddenCount = countHiddenRequestsForUser(this.db, actor.id, actor.role);
      return {
        changed: insertResult.changes > 0,
        result: {
          requestId,
          hidden: true,
          hiddenCount,
        } satisfies RequestVisibilityResult,
      };
    });

    if (outcome.changed) {
      this.eventBus.emit('request.visibility_updated', {
        userId: actor.id,
        requestId,
        hidden: true,
        hiddenCount: outcome.result.hiddenCount,
      });
    }

    return outcome.result;
  }

  unhideRequest(actor: AuthUser, requestId: number): RequestVisibilityResult {
    const outcome = withImmediateTx(this.db, () => {
      const req = this.db
        .query<Pick<RequestRow, 'id' | 'user_id' | 'origin'>, [number]>(
          'SELECT id, user_id, origin FROM requests WHERE id = ?',
        )
        .get(requestId);

      if (!req) {
        throw new RequestError('NOT_FOUND', 'Request not found', 404);
      }

      if (actor.role !== 'admin' && (req.user_id !== actor.id || req.origin !== 'request')) {
        throw new RequestError('FORBIDDEN', 'You do not have access to this request', 403);
      }

      const deleteResult = this.db
        .query('DELETE FROM user_hidden_requests WHERE user_id = ? AND request_id = ?')
        .run(actor.id, requestId);

      const hiddenCount = countHiddenRequestsForUser(this.db, actor.id, actor.role);
      return {
        changed: deleteResult.changes > 0,
        result: {
          requestId,
          hidden: false,
          hiddenCount,
        } satisfies RequestVisibilityResult,
      };
    });

    if (outcome.changed) {
      this.eventBus.emit('request.visibility_updated', {
        userId: actor.id,
        requestId,
        hidden: false,
        hiddenCount: outcome.result.hiddenCount,
      });
    }

    return outcome.result;
  }

  bulkHideRequests(actor: AuthUser, rawRequestIds: readonly number[]): BulkHideResult {
    const uniqueIds = normalizeBulkRequestIds(rawRequestIds);
    const now = this.now();
    const isAdmin = actor.role === 'admin';

    const outcome = withImmediateTx(this.db, () => {
      const placeholders = uniqueIds.map(() => '?').join(', ');
      const reqRows = this.db
        .query<Pick<RequestRow, 'id' | 'user_id' | 'status' | 'origin'>, number[]>(
          `SELECT id, user_id, status, origin FROM requests WHERE id IN (${placeholders})`,
        )
        .all(...uniqueIds);
      const reqById = new Map(reqRows.map((row) => [row.id, row]));

      const authorizedIds = reqRows
        .filter((row) => isAdmin || (row.user_id === actor.id && row.origin === 'request'))
        .map((row) => row.id);

      const itemsByReq = new Map<
        number,
        Array<Pick<RequestItemRow, 'status' | 'fulfillment_method'>>
      >();
      if (authorizedIds.length > 0) {
        const authPlaceholders = authorizedIds.map(() => '?').join(', ');
        const itemRows = this.db
          .query<Pick<RequestItemRow, 'request_id' | 'status' | 'fulfillment_method'>, number[]>(
            `SELECT request_id, status, fulfillment_method
             FROM request_items
             WHERE request_id IN (${authPlaceholders})`,
          )
          .all(...authorizedIds);
        for (const item of itemRows) {
          let list = itemsByReq.get(item.request_id);
          if (!list) {
            list = [];
            itemsByReq.set(item.request_id, list);
          }
          list.push(item);
        }
      }

      const insertStmt = this.db.query(
        `INSERT OR IGNORE INTO user_hidden_requests (user_id, request_id, hidden_at)
         VALUES (?, ?, ?)`,
      );

      const hiddenIds: number[] = [];
      const changedIds: number[] = [];
      const skippedIds: number[] = [];

      for (const id of uniqueIds) {
        const req = reqById.get(id);
        if (!req || (!isAdmin && (req.user_id !== actor.id || req.origin !== 'request'))) {
          skippedIds.push(id);
          continue;
        }

        const calculated = calculateRequestRollup(itemsByReq.get(id) ?? [], req.status);
        if (!canHideRequest(calculated.counts)) {
          skippedIds.push(id);
          continue;
        }

        const insertResult = insertStmt.run(actor.id, id, now);
        hiddenIds.push(id);
        if (insertResult.changes > 0) {
          changedIds.push(id);
        }
      }

      const hiddenCount = countHiddenRequestsForUser(this.db, actor.id, actor.role);
      return {
        changedIds,
        result: {
          hiddenIds,
          skippedIds,
          hiddenCount,
        } satisfies BulkHideResult,
      };
    });

    if (outcome.changedIds.length > 0) {
      this.eventBus.emit('request.visibility_updated', {
        userId: actor.id,
        requestId: outcome.changedIds[0]!,
        requestIds: outcome.changedIds,
        hidden: true,
        hiddenCount: outcome.result.hiddenCount,
      });
    }

    return outcome.result;
  }

  bulkUnhideRequests(actor: AuthUser, rawRequestIds: readonly number[]): BulkUnhideResult {
    const uniqueIds = normalizeBulkRequestIds(rawRequestIds);
    const isAdmin = actor.role === 'admin';

    const outcome = withImmediateTx(this.db, () => {
      const placeholders = uniqueIds.map(() => '?').join(', ');
      const authorizedRows = isAdmin
        ? this.db
            .query<{ id: number }, number[]>(
              `SELECT id FROM requests WHERE id IN (${placeholders})`,
            )
            .all(...uniqueIds)
        : this.db
            .query<{ id: number }, [number, ...number[]]>(
              `SELECT id FROM requests WHERE user_id = ? AND origin = 'request' AND id IN (${placeholders})`,
            )
            .all(actor.id, ...uniqueIds);
      const authorizedSet = new Set(authorizedRows.map((row) => row.id));

      const deleteStmt = this.db.query(
        'DELETE FROM user_hidden_requests WHERE user_id = ? AND request_id = ?',
      );

      const unhiddenIds: number[] = [];
      for (const id of uniqueIds) {
        if (!authorizedSet.has(id)) {
          continue;
        }
        const deleteResult = deleteStmt.run(actor.id, id);
        if (deleteResult.changes > 0) {
          unhiddenIds.push(id);
        }
      }

      const hiddenCount = countHiddenRequestsForUser(this.db, actor.id, actor.role);
      return {
        result: {
          unhiddenIds,
          hiddenCount,
        } satisfies BulkUnhideResult,
      };
    });

    if (outcome.result.unhiddenIds.length > 0) {
      this.eventBus.emit('request.visibility_updated', {
        userId: actor.id,
        requestId: outcome.result.unhiddenIds[0]!,
        requestIds: outcome.result.unhiddenIds,
        hidden: false,
        hiddenCount: outcome.result.hiddenCount,
      });
    }

    return outcome.result;
  }

  private async executeAtomicFulfill(
    admin: AuthUser,
    requestId: number,
    options: {
      expectedVersion?: number;
      triggerJellyfinRefresh?: boolean;
      resolveDispositions: (
        reqRow: RequestRow,
        items: RequestItemRow[],
      ) => FulfillDispositionInput[];
      idempotencyRoute: string;
      idempotencyKey?: string | null;
      idempotencyPayload: unknown;
    },
  ): Promise<FulfillRequestResult> {
    if (admin.role !== 'admin') {
      throw new RequestError('FORBIDDEN', 'Admin access required', 403);
    }

    const normalizedKey = normalizeIdempotencyKey(options.idempotencyKey);
    const scopedKey = normalizedKey
      ? `${admin.id}:${options.idempotencyRoute}:${normalizedKey}`
      : null;
    const requestHash = scopedKey ? hashRequestPayload(options.idempotencyPayload) : '';
    const now = this.now();

    interface PreparedDownloadEntry extends PreparedDownloadRecord {
      requestItemId: number;
      subtitles?: SubtitleSelectionInput[];
      externalSubtitles?: ExternalSubtitleInput[];
    }

    const txOutcome = withImmediateTx(this.db, () => {
      if (scopedKey) {
        const cached = this.lookupIdempotencyInTx<FulfillRequestResult>(
          scopedKey,
          requestHash,
          now,
        );
        if (cached) {
          return {
            replayed: true as const,
            result: cached.body,
          };
        }
      }

      const reqRow = this.db
        .query<RequestRow, [number]>('SELECT * FROM requests WHERE id = ?')
        .get(requestId);
      if (!reqRow) {
        throw new RequestError('NOT_FOUND', 'Request not found', 404);
      }

      if (
        options.expectedVersion !== undefined &&
        reqRow.version !== options.expectedVersion
      ) {
        throw new RequestError(
          'VERSION_CONFLICT',
          'Request was modified concurrently; refresh and retry',
          409,
          {
            currentVersion: reqRow.version,
            expectedVersion: options.expectedVersion,
          },
        );
      }

      if (reqRow.status === 'cancelled') {
        throw new RequestError(
          'CONFLICTING_TRANSITION',
          'Cannot fulfill a cancelled request',
          409,
        );
      }

      const allItems = this.db
        .query<RequestItemRow, [number]>(
          'SELECT * FROM request_items WHERE request_id = ? ORDER BY season_key ASC, episode_key ASC, id ASC',
        )
        .all(requestId);
      const prevSnapshot: RequestRollupSnapshot = {
        requestId,
        userId: reqRow.user_id,
        title: reqRow.title,
        mediaType: reqRow.media_type,
        status: reqRow.status,
        counts: calculateRequestRollup(allItems, reqRow.status).counts,
      };
      const itemMap = new Map<number, RequestItemRow>(allItems.map((item) => [item.id, item]));

      const dispositions = options.resolveDispositions(reqRow, allItems);
      if (dispositions.length === 0) {
        throw new RequestError(
          'CONFLICTING_TRANSITION',
          'No eligible request items to update',
          409,
        );
      }

      // Validate uniqueness and state transitions for EVERY disposition before mutating
      const seenItemIds = new Set<number>();
      for (const disp of dispositions) {
        if (seenItemIds.has(disp.requestItemId)) {
          throw new RequestError(
            'DUPLICATE_ITEM_DISPOSITION',
            `Duplicate disposition for request item ${disp.requestItemId}`,
            400,
          );
        }
        seenItemIds.add(disp.requestItemId);

        const item = itemMap.get(disp.requestItemId);
        if (!item) {
          throw new RequestError(
            'ITEM_NOT_FOUND',
            `Request item ${disp.requestItemId} does not belong to request ${requestId}`,
            400,
          );
        }

        if (item.status === 'cancelled') {
          throw new RequestError(
            'CONFLICTING_TRANSITION',
            `Cannot modify cancelled item ${item.id}`,
            409,
          );
        }
        if (item.status === 'queued' || item.status === 'downloading') {
          throw new RequestError(
            'CONFLICTING_TRANSITION',
            `Cannot apply "${disp.action}" to item ${item.id} while status is "${item.status}"; cancel active download first`,
            409,
          );
        }
        if (item.status === 'available') {
          throw new RequestError(
            'CONFLICTING_TRANSITION',
            `Cannot apply "${disp.action}" to item ${item.id} because it is already available`,
            409,
          );
        }

        if (disp.action === 'download') {
          const hasStreamSource =
            Boolean(disp.stream?.sourceRef) ||
            (typeof disp.stream?.url === 'string' && disp.stream.url.trim().length > 0);
          if (!hasStreamSource || !disp.destination?.dir) {
            throw new RequestError(
              'INVALID_DISPOSITION',
              `Download disposition for item ${item.id} requires stream.url (or stream.sourceRef) and destination.dir`,
              400,
            );
          }
        } else if (disp.action === 'decline') {
          if (!disp.reason || disp.reason.trim().length === 0) {
            throw new RequestError(
              'INVALID_DISPOSITION',
              `Decline disposition for item ${item.id} requires a non-empty reason`,
              400,
            );
          }
        }
      }

      const preparedDownloads: PreparedDownloadEntry[] = [];
      const downloadItemIds: number[] = [];
      const externalItemIds: number[] = [];
      const declinedItemIds: number[] = [];
      const externalNotes: string[] = [];
      const declineReasons: string[] = [];

      for (const disp of dispositions) {
        const item = itemMap.get(disp.requestItemId)!;

        if (disp.action === 'download') {
          const stream = disp.stream!;
          const destination = disp.destination!;
          let prepared;
          try {
            prepared = this.downloadManager.createDownloadRecordInTx({
              requestId,
              requestItemId: item.id,
              mediaType: reqRow.media_type,
              imdbId: reqRow.imdb_id,
              title: reqRow.title,
              year: reqRow.year,
              season: reqRow.media_type === 'series' ? item.season_key : null,
              episode: reqRow.media_type === 'series' ? item.episode_key : null,
              episodeTitle: reqRow.media_type === 'series' ? item.episode_title : null,
              sourceUrl: stream.url ?? null,
              sourceRef: stream.sourceRef ?? null,
              sourceProvider: stream.sourceProvider,
              skipRedirectResolve: stream.skipRedirectResolve,
              splitOverride: stream.splitOverride,
              sourceHeaders: stream.headers,
              sourceFingerprint:
                stream.fingerprint ??
                (stream.sourceName ? { sourceName: stream.sourceName } : null),
              destinationBaseDir: destination.dir,
              originalFilename: stream.originalFilename ?? stream.sourceName ?? null,
              extension: stream.extension ?? null,
              useJellyfinNaming: destination.useJellyfinNaming,
              smartNaming: destination.smartNaming,
              collisionPolicy: destination.collisionPolicy,
              expectedBytes: stream.expectedBytes ?? null,
              createdBy: admin.id,
              skipRequestRollup: true,
            });
          } catch (err) {
            if (err instanceof DownloadError) {
              throw new RequestError(err.code, err.message, err.statusCode, err.details);
            }
            throw err;
          }

          this.db
            .query(
              `UPDATE request_items
               SET status = 'queued',
                   download_id = ?,
                   fulfillment_method = 'download',
                   fulfillment_note = NULL,
                   decline_reason = NULL,
                   resolved_by = ?,
                   resolved_at = NULL,
                   updated_at = ?
               WHERE id = ?`,
            )
            .run(prepared.download.id, admin.id, now, item.id);

          preparedDownloads.push({
            ...prepared,
            requestItemId: item.id,
            ...(disp.subtitles && disp.subtitles.length > 0 ? { subtitles: disp.subtitles } : {}),
            ...(disp.externalSubtitles && disp.externalSubtitles.length > 0
              ? { externalSubtitles: disp.externalSubtitles }
              : {}),
          });
          downloadItemIds.push(item.id);
        } else if (disp.action === 'external') {
          const safeNote = this.redactUserText(disp.note);
          this.db
            .query(
              `UPDATE request_items
               SET status = 'available',
                   download_id = NULL,
                   fulfillment_method = 'external',
                   fulfillment_note = ?,
                   decline_reason = NULL,
                   resolved_by = ?,
                   resolved_at = ?,
                   updated_at = ?
               WHERE id = ?`,
            )
            .run(safeNote, admin.id, now, now, item.id);

          externalItemIds.push(item.id);
          if (safeNote) externalNotes.push(safeNote);
        } else if (disp.action === 'decline') {
          const safeReason = this.redactUserText(disp.reason) ?? 'Declined by admin';
          this.db
            .query(
              `UPDATE request_items
               SET status = 'declined',
                   download_id = NULL,
                   fulfillment_method = NULL,
                   fulfillment_note = NULL,
                   decline_reason = ?,
                   resolved_by = ?,
                   resolved_at = ?,
                   updated_at = ?
               WHERE id = ?`,
            )
            .run(safeReason, admin.id, now, now, item.id);

          declinedItemIds.push(item.id);
          declineReasons.push(safeReason);
        } else if (disp.action === 'pending') {
          if (item.status !== 'pending') {
            this.db
              .query(
                `UPDATE request_items
                 SET status = 'pending',
                     download_id = NULL,
                     fulfillment_method = NULL,
                     fulfillment_note = NULL,
                     decline_reason = NULL,
                     resolved_by = NULL,
                     resolved_at = NULL,
                     updated_at = ?
                 WHERE id = ?`,
              )
              .run(now, item.id);
          }
        }
      }

      // Authoritative in-transaction parent rollup (single version bump)
      const rollup = recomputeRequestSummary(this.db, requestId, now)!;

      // Sync parent-level summary note/reason cleanly
      if (rollup.status === 'declined' && declineReasons.length > 0) {
        this.db
          .query('UPDATE requests SET decline_reason = ? WHERE id = ?')
          .run(declineReasons[0]!, requestId);
      } else if (rollup.status !== 'declined' && reqRow.decline_reason !== null) {
        this.db
          .query('UPDATE requests SET decline_reason = NULL WHERE id = ?')
          .run(requestId);
      }

      if (externalItemIds.length > 0 && externalNotes.length > 0) {
        this.db
          .query('UPDATE requests SET fulfillment_note = ? WHERE id = ?')
          .run(externalNotes[0]!, requestId);
      }

      const refundOutcome =
        rollup.status === 'declined'
          ? this.creditsService.refundForRequestInTx(
              requestId,
              admin.id,
              declineReasons[0] ?? 'Request declined',
              now,
            )
          : { refunded: false, userId: null, summary: null };

      const resolvedEvent = buildRequestResolvedEventInTx(this.db, prevSnapshot, rollup, {
        creditRefunded: refundOutcome.refunded,
        cancelledByAdmin: false,
      });

      // Optional coalesced Jellyfin refresh outbox job inside the SAME transaction
      let jellyfinRefreshQueuedInTx = false;
      if (externalItemIds.length > 0 && options.triggerJellyfinRefresh === true) {
        const settings = getRawSettings(this.db);
        if (settings.jellyfinEnabled) {
          const effectiveRoots = getEffectiveMediaRoots(
            this.db,
            this.config,
            this.denylistedSystemRoots,
          );
          const refreshRoot = settings.libraryRoots[0]?.containerPath ?? effectiveRoots[0];
          if (refreshRoot) {
            enqueueJellyfinRefresh(this.db, {
              containerPath: refreshRoot,
              mountRoot: refreshRoot,
              debounceMs: this.jellyfinDebounceMs,
              now,
            });
            jellyfinRefreshQueuedInTx = true;
          }
        }
      }

      const requestDto = this.loadRequestDTOById(requestId, true, admin.id)!;
      const result: FulfillRequestResult = {
        request: requestDto,
        queuedDownloads: preparedDownloads.map((p) => p.download),
      };

      if (scopedKey) {
        this.storeIdempotencyInTx(
          scopedKey,
          options.idempotencyRoute,
          admin.id,
          requestHash,
          200,
          result,
          now,
        );
      }

      return {
        replayed: false as const,
        result,
        userId: reqRow.user_id,
        rollup,
        preparedDownloads,
        downloadItemIds,
        externalItemIds,
        declinedItemIds,
        declineReasons,
        jellyfinRefreshQueuedInTx,
        refundOutcome,
        resolvedEvent,
      };
    });

    if (txOutcome.replayed) {
      return txOutcome.result;
    }

    emitAutoUnhideEvents(this.db, this.eventBus, [
      txOutcome.rollup,
      ...txOutcome.preparedDownloads.flatMap((p) => p.linkedRequestUpdates.map((u) => u.rollup)),
    ]);

    const dispatchedDownloads: DownloadDTO[] = [];
    const overlappingUpdates: LinkedRequestUpdate[] = [];
    const subtitleWarnings: SubtitleWarningDTO[] = [];
    let dispatchChanged = false;

    if (txOutcome.preparedDownloads.length > 0) {
      const batchDispatched = await this.downloadManager.dispatchPreparedBatch(
        txOutcome.preparedDownloads.map((prepared) => ({
          downloadId: prepared.download.id,
          payload: {
            url: prepared.sourceUrl,
            sourceRef: prepared.sourceRef,
            headers: prepared.headers,
            skipRedirectResolve: prepared.skipRedirectResolve,
            splitOverride: prepared.splitOverride,
          },
        })),
      );
      dispatchChanged = true;

      for (let i = 0; i < txOutcome.preparedDownloads.length; i++) {
        const prepared = txOutcome.preparedDownloads[i]!;
        const dispatched =
          batchDispatched[i] ??
          this.downloadManager.getDownload(prepared.download.id) ??
          prepared.download;
        dispatchedDownloads.push(dispatched);
        if (dispatched.status === 'failed' || dispatched.status === 'cancelled') {
          continue;
        }
        overlappingUpdates.push(...prepared.linkedRequestUpdates);

        if (this.subtitlesService && prepared.subtitles && prepared.subtitles.length > 0) {
          const warnings = await this.subtitlesService.attachSubtitlesToDownload(
            dispatched.id,
            prepared.subtitles,
            { requestItemId: prepared.requestItemId },
          );
          subtitleWarnings.push(...warnings);
        }

        if (prepared.externalSubtitles && prepared.externalSubtitles.length > 0) {
          const warnings = await attachExternalSubtitlesToDownload(
            dispatched.id,
            prepared.externalSubtitles,
            {
              db: this.db,
              config: this.config,
              openlistService: this.openlistService,
              providerRegistry: this.providerRegistry,
              fetchFn: this.externalSubtitleFetch,
              jellyfinDebounceMs: this.jellyfinDebounceMs,
              denylistedSystemRoots: this.denylistedSystemRoots,
              now: this.now,
            },
            { requestItemId: prepared.requestItemId },
          );
          subtitleWarnings.push(...warnings);
        }
      }
    }

    const finalRequest = dispatchChanged
      ? this.loadRequestDTOById(requestId, true, admin.id) ?? txOutcome.result.request
      : txOutcome.result.request;
    const finalResult: FulfillRequestResult = {
      request: finalRequest,
      queuedDownloads: dispatchedDownloads,
      ...(subtitleWarnings.length > 0 ? { subtitleWarnings } : {}),
    };

    if (scopedKey && (dispatchChanged || subtitleWarnings.length > 0)) {
      withImmediateTx(this.db, () => {
        this.storeIdempotencyInTx(
          scopedKey,
          options.idempotencyRoute,
          admin.id,
          requestHash,
          200,
          finalResult,
          this.now(),
        );
      });
    }

    // Emit post-commit domain events
    const fulfilledItemIds = [...txOutcome.downloadItemIds, ...txOutcome.externalItemIds];
    if (fulfilledItemIds.length > 0) {
      const method: 'download' | 'external' | 'mixed' =
        txOutcome.downloadItemIds.length > 0 && txOutcome.externalItemIds.length > 0
          ? 'mixed'
          : txOutcome.externalItemIds.length > 0
            ? 'external'
            : 'download';
      this.eventBus.emit('request.fulfilled', {
        requestId,
        userId: txOutcome.userId,
        origin: txOutcome.rollup.origin,
        itemIds: fulfilledItemIds,
        method,
        triggerJellyfinRefresh: Boolean(
          options.triggerJellyfinRefresh && txOutcome.externalItemIds.length > 0,
        ),
        jellyfinRefreshQueuedInTx: txOutcome.jellyfinRefreshQueuedInTx,
      });
    }

    if (txOutcome.declinedItemIds.length > 0) {
      this.eventBus.emit('request.declined', {
        requestId,
        userId: txOutcome.userId,
        origin: txOutcome.rollup.origin,
        itemIds: txOutcome.declinedItemIds,
        reason: txOutcome.declineReasons[0] ?? null,
      });
    }

    this.eventBus.emit('request.updated', {
      requestId,
      userId: txOutcome.userId,
      origin: txOutcome.rollup.origin,
      status: finalRequest.status,
      counts: { ...finalRequest.counts },
    });

    if (txOutcome.resolvedEvent) {
      this.eventBus.emit('request.resolved', txOutcome.resolvedEvent);
    }

    if (
      txOutcome.refundOutcome.refunded &&
      txOutcome.refundOutcome.userId !== null &&
      txOutcome.refundOutcome.summary
    ) {
      this.eventBus.emit('credits.updated', {
        userId: txOutcome.refundOutcome.userId,
        creditSummary: txOutcome.refundOutcome.summary,
      });
    }

    // Emit post-commit events for any overlapping requests auto-linked to these downloads
    if (overlappingUpdates.length > 0) {
      const aggregated = new Map<
        number,
        { rollup: LinkedRequestUpdate['rollup']; itemIds: Set<number> }
      >();
      for (const update of overlappingUpdates) {
        const existing = aggregated.get(update.rollup.requestId);
        if (existing) {
          existing.rollup = update.rollup;
          for (const itemId of update.itemIds) {
            existing.itemIds.add(itemId);
          }
        } else {
          aggregated.set(update.rollup.requestId, {
            rollup: update.rollup,
            itemIds: new Set(update.itemIds),
          });
        }
      }
      for (const entry of aggregated.values()) {
        const itemIds = Array.from(entry.itemIds);
        if (itemIds.length > 0) {
          this.eventBus.emit('request.fulfilled', {
            requestId: entry.rollup.requestId,
            userId: entry.rollup.userId,
            origin: entry.rollup.origin,
            itemIds,
            method: 'download',
          });
        }
        this.eventBus.emit('request.updated', {
          requestId: entry.rollup.requestId,
          userId: entry.rollup.userId,
          origin: entry.rollup.origin,
          status: entry.rollup.status,
          counts: { ...entry.rollup.counts },
        });
      }
    }

    return finalResult;
  }

  async fulfillRequestAtomic(
    admin: AuthUser,
    requestId: number,
    input: FulfillRequestInput,
    rawIdempotencyKey?: string | null,
  ): Promise<FulfillRequestResult> {
    return this.executeAtomicFulfill(admin, requestId, {
      expectedVersion: input.expectedVersion,
      triggerJellyfinRefresh: input.triggerJellyfinRefresh,
      resolveDispositions: () => input.dispositions,
      idempotencyRoute: `POST:/api/requests/${requestId}/fulfill`,
      idempotencyKey: rawIdempotencyKey,
      idempotencyPayload: input,
    });
  }

  async fulfillExternal(
    admin: AuthUser,
    requestId: number,
    input: FulfillExternalInput,
    rawIdempotencyKey?: string | null,
  ): Promise<RequestDTO> {
    const result = await this.executeAtomicFulfill(admin, requestId, {
      expectedVersion: input.expectedVersion,
      triggerJellyfinRefresh: input.triggerJellyfinRefresh,
      resolveDispositions: (_reqRow, allItems) => {
        const targetIds =
          input.requestItemIds && input.requestItemIds.length > 0
            ? input.requestItemIds
            : allItems
                .filter(
                  (item) =>
                    item.status === 'pending' ||
                    item.status === 'failed' ||
                    item.status === 'declined',
                )
                .map((item) => item.id);

        return targetIds.map((itemId) => ({
          requestItemId: itemId,
          action: 'external' as const,
          note: input.note ?? null,
        }));
      },
      idempotencyRoute: `POST:/api/requests/${requestId}/fulfill-external`,
      idempotencyKey: rawIdempotencyKey,
      idempotencyPayload: input,
    });
    return result.request;
  }

  async declineRequest(
    admin: AuthUser,
    requestId: number,
    input: DeclineRequestInput,
    rawIdempotencyKey?: string | null,
  ): Promise<RequestDTO> {
    const result = await this.executeAtomicFulfill(admin, requestId, {
      expectedVersion: input.expectedVersion,
      resolveDispositions: (_reqRow, allItems) => {
        const targetIds =
          input.requestItemIds && input.requestItemIds.length > 0
            ? input.requestItemIds
            : allItems
                .filter((item) => item.status === 'pending' || item.status === 'failed')
                .map((item) => item.id);

        return targetIds.map((itemId) => ({
          requestItemId: itemId,
          action: 'decline' as const,
          reason: input.reason,
        }));
      },
      idempotencyRoute: `POST:/api/requests/${requestId}/decline`,
      idempotencyKey: rawIdempotencyKey,
      idempotencyPayload: input,
    });
    return result.request;
  }

  reopenRequestItems(
    admin: AuthUser,
    requestId: number,
    input: ReopenRequestInput = {},
  ): RequestDTO {
    if (admin.role !== 'admin') {
      throw new RequestError('FORBIDDEN', 'Admin access required', 403);
    }

    const now = this.now();
    const outcome = withImmediateTx(this.db, () => {
      const reqRow = this.db
        .query<RequestRow, [number]>('SELECT * FROM requests WHERE id = ?')
        .get(requestId);
      if (!reqRow) {
        throw new RequestError('NOT_FOUND', 'Request not found', 404);
      }

      if (input.expectedVersion !== undefined && reqRow.version !== input.expectedVersion) {
        throw new RequestError(
          'VERSION_CONFLICT',
          'Request was modified concurrently; refresh and retry',
          409,
          {
            currentVersion: reqRow.version,
            expectedVersion: input.expectedVersion,
          },
        );
      }

      if (reqRow.status === 'cancelled') {
        throw new RequestError(
          'CONFLICTING_TRANSITION',
          'Cannot reopen items on a cancelled request',
          409,
        );
      }

      const allItems = this.db
        .query<RequestItemRow, [number]>('SELECT * FROM request_items WHERE request_id = ?')
        .all(requestId);
      const itemMap = new Map<number, RequestItemRow>(allItems.map((item) => [item.id, item]));

      let targetIds: number[];
      if (input.requestItemIds && input.requestItemIds.length > 0) {
        targetIds = Array.from(new Set(input.requestItemIds));
        for (const itemId of targetIds) {
          const item = itemMap.get(itemId);
          if (!item) {
            throw new RequestError(
              'ITEM_NOT_FOUND',
              `Request item ${itemId} does not belong to request ${requestId}`,
              400,
            );
          }
          if (item.status !== 'declined') {
            throw new RequestError(
              'CONFLICTING_TRANSITION',
              `Cannot reopen item ${itemId} in "${item.status}" state; only declined items can be reopened`,
              409,
            );
          }
        }
      } else {
        targetIds = allItems
          .filter((item) => item.status === 'declined')
          .map((item) => item.id);
        if (targetIds.length === 0) {
          throw new RequestError(
            'CONFLICTING_TRANSITION',
            'No declined items available to reopen',
            409,
          );
        }
      }

      const stmt = this.db.query(
        `UPDATE request_items
         SET status = 'pending',
             decline_reason = NULL,
             resolved_by = NULL,
             resolved_at = NULL,
             updated_at = ?
         WHERE id = ?`,
      );
      for (const itemId of targetIds) {
        stmt.run(now, itemId);
      }

      this.db
        .query('UPDATE requests SET decline_reason = NULL WHERE id = ?')
        .run(requestId);

      const rollup = recomputeRequestSummary(this.db, requestId, now)!;
      const dto = this.loadRequestDTOById(requestId, true, admin.id)!;
      return { dto, rollup, userId: reqRow.user_id };
    });

    this.eventBus.emit('request.updated', {
      requestId,
      userId: outcome.userId,
      origin: outcome.rollup.origin,
      status: outcome.rollup.status,
      counts: { ...outcome.rollup.counts },
    });
    emitAutoUnhideEvents(this.db, this.eventBus, [outcome.rollup]);

    return outcome.dto;
  }

  async cancelRequest(actor: AuthUser, requestId: number): Promise<RequestDTO> {
    const existing = this.db
      .query<RequestRow, [number]>('SELECT * FROM requests WHERE id = ?')
      .get(requestId);
    if (!existing) {
      throw new RequestError('NOT_FOUND', 'Request not found', 404);
    }

    const isAdmin = actor.role === 'admin';
    if (!isAdmin) {
      if (existing.user_id !== actor.id || existing.origin !== 'request') {
        throw new RequestError('FORBIDDEN', 'You can only cancel your own requests', 403);
      }

      const now = this.now();
      const outcome = withImmediateTx(this.db, () => {
        const reqRow = this.db
          .query<RequestRow, [number]>('SELECT * FROM requests WHERE id = ?')
          .get(requestId);
        if (!reqRow) {
          throw new RequestError('NOT_FOUND', 'Request not found', 404);
        }
        const items = this.db
          .query<RequestItemRow, [number]>('SELECT * FROM request_items WHERE request_id = ?')
          .all(requestId);
        const allPending = items.every((item) => item.status === 'pending');

        if (reqRow.status !== 'pending' || !allPending) {
          throw new RequestError(
            'CONFLICTING_TRANSITION',
            'Only pending requests can be cancelled by the requester',
            409,
          );
        }

        this.db
          .query("UPDATE request_items SET status = 'cancelled', updated_at = ? WHERE request_id = ?")
          .run(now, requestId);

        const rollup = recomputeRequestSummary(this.db, requestId, now, {
          forceCancelled: true,
        })!;
        const refundOutcome = this.creditsService.refundForRequestInTx(
          requestId,
          actor.id,
          'Request cancelled by requester',
          now,
        );
        const dto = this.loadRequestDTOById(requestId, false, actor.id)!;
        return { dto, rollup, userId: reqRow.user_id, refundOutcome };
      });

      this.eventBus.emit('request.updated', {
        requestId,
        userId: outcome.userId,
        origin: outcome.rollup.origin,
        status: outcome.rollup.status,
        counts: { ...outcome.rollup.counts },
      });

      if (
        outcome.refundOutcome.refunded &&
        outcome.refundOutcome.userId !== null &&
        outcome.refundOutcome.summary
      ) {
        this.eventBus.emit('credits.updated', {
          userId: outcome.refundOutcome.userId,
          creditSummary: outcome.refundOutcome.summary,
        });
      }

      return outcome.dto;
    }

    // Admin cancellation: reject already-terminal requests
    if (existing.status === 'cancelled' || existing.status === 'available') {
      throw new RequestError(
        'CONFLICTING_TRANSITION',
        `Cannot cancel request in "${existing.status}" state`,
        409,
      );
    }

    // Stop linked active downloads cleanly (only if no other active request shares the download)
    const placeholders = ACTIVE_DOWNLOAD_STATUSES.map(() => '?').join(', ');
    const activeDownloads = this.db
      .query<Pick<DownloadRow, 'id'>, [number, number, ...DownloadStatus[]]>(
        `SELECT DISTINCT d.id
         FROM downloads d
         LEFT JOIN request_items ri ON ri.download_id = d.id
         WHERE (d.request_id = ? OR ri.request_id = ?)
           AND d.status IN (${placeholders})`,
      )
      .all(requestId, requestId, ...ACTIVE_DOWNLOAD_STATUSES);

    for (const dl of activeDownloads) {
      const otherPeer = this.db
        .query<{ id: number; request_id: number }, [number, number]>(
          `SELECT id, request_id
           FROM request_items
           WHERE download_id = ?
             AND request_id != ?
             AND status IN ('queued', 'downloading')
           ORDER BY id ASC
           LIMIT 1`,
        )
        .get(dl.id, requestId);

      if (otherPeer) {
        // Reassign primary link on the shared download so other user's fulfillment continues uninterrupted
        withImmediateTx(this.db, () => {
          this.db
            .query(
              'UPDATE downloads SET request_id = ?, request_item_id = ? WHERE id = ? AND request_id = ?',
            )
            .run(otherPeer.request_id, otherPeer.id, dl.id, requestId);
        });
        continue;
      }

      try {
        await this.downloadManager.cancelDownload(dl.id, { skipRequestItemUpdate: true });
      } catch (err) {
        if (err instanceof DownloadError && err.statusCode === 409) {
          // Download already transitioned to completed/cancelled concurrently
          continue;
        }
        throw err;
      }
    }

    const now = this.now();
    const outcome = withImmediateTx(this.db, () => {
      const reqRow = this.db
        .query<RequestRow, [number]>('SELECT * FROM requests WHERE id = ?')
        .get(requestId);
      if (!reqRow) {
        throw new RequestError('NOT_FOUND', 'Request not found', 404);
      }
      if (reqRow.status === 'cancelled' || reqRow.status === 'available') {
        throw new RequestError(
          'CONFLICTING_TRANSITION',
          `Cannot cancel request in "${reqRow.status}" state`,
          409,
        );
      }

      const prevSnapshot = snapshotRequestRollupInTx(this.db, requestId)!;

      // Preserve already-available items and finished media files; mark non-available items cancelled
      this.db
        .query(
          `UPDATE request_items
           SET status = 'cancelled', download_id = NULL, updated_at = ?
           WHERE request_id = ? AND status != 'available'`,
        )
        .run(now, requestId);

      const rollup = recomputeRequestSummary(this.db, requestId, now, {
        forceCancelled: true,
      })!;
      const refundOutcome =
        rollup.counts.available === 0
          ? this.creditsService.refundForRequestInTx(
              requestId,
              actor.id,
              'Request cancelled by admin',
              now,
            )
          : { refunded: false, userId: null, summary: null };
      const cancelledByAdmin = actor.role === 'admin' && actor.id !== reqRow.user_id;
      const resolvedEvent: RequestResolvedEvent | null = buildRequestResolvedEventInTx(
        this.db,
        prevSnapshot,
        rollup,
        {
          creditRefunded: refundOutcome.refunded,
          cancelledByAdmin,
        },
      );
      const dto = this.loadRequestDTOById(requestId, true, actor.id)!;
      return { dto, rollup, userId: reqRow.user_id, refundOutcome, resolvedEvent };
    });

    this.eventBus.emit('request.updated', {
      requestId,
      userId: outcome.userId,
      origin: outcome.rollup.origin,
      status: outcome.rollup.status,
      counts: { ...outcome.rollup.counts },
    });

    if (outcome.resolvedEvent) {
      this.eventBus.emit('request.resolved', outcome.resolvedEvent);
    }

    if (
      outcome.refundOutcome.refunded &&
      outcome.refundOutcome.userId !== null &&
      outcome.refundOutcome.summary
    ) {
      this.eventBus.emit('credits.updated', {
        userId: outcome.refundOutcome.userId,
        creditSummary: outcome.refundOutcome.summary,
      });
    }

    return outcome.dto;
  }
}
