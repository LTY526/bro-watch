import type { Database } from 'bun:sqlite';
import { existsSync, lstatSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../config';
import {
  withImmediateTx,
  type CollisionPolicy,
  type DownloadRow,
  type DownloadStatus,
  type MediaType,
  type RequestItemRow,
  type RequestOrigin,
  type TitleDownloadPreferenceRow,
} from '../db';
import { isSeasonFolderName } from './naming-detector';
import {
  buildRequestResolvedEventInTx,
  emitAutoUnhideEvents,
  recomputeRequestSummary,
  snapshotRequestRollupInTx,
  type RequestResolvedEvent,
  type RequestRollup,
  type RequestRollupSnapshot,
} from './request-rollup';
import type { DomainEventBus } from '../events/bus';
import { DEFAULT_JELLYFIN_DEBOUNCE_MS, enqueueJellyfinRefresh } from '../listeners/jellyfin';
import { getKnownSecrets, getRawSettings } from '../routes/settings';
import {
  DEFAULT_PAGE_SIZE,
  MAX_LEGACY_LIMIT,
  buildPaginationMeta,
  type PaginationMeta,
} from '../routes/pagination';
import { redactSecrets, sanitizeErrorMessage } from '../security/redact';
import {
  Aria2Adapter,
  validateProxyHeaders,
  type DownloaderAdapter,
  type DownloadTaskStatus,
} from './aria2';
import {
  DownloadRateLimitError,
  classifyAria2TransientError,
  extractHostname,
  isAria2ExpiredLinkError,
  isAria2ResumeMismatchError,
  resolveDownloadUrl,
} from './url-resolver';
import {
  FilesystemError,
  buildDestinationPath,
  buildUncategorizedDestinationPath,
  checkDestinationCollision,
  getEffectiveMediaRoots,
  getEffectiveMediaRootsWithRowRoot,
  getStagingDir,
  moveStagedFileSafely,
  resolveSafeMediaPath,
  type BuiltDestinationPath,
  type MoveFsOps,
  type MoveStagedFileResult,
} from './filesystem';
import {
  DEFAULT_MIN_MEDIA_BYTES,
  validateStagedMedia,
  validateStagedRawFile,
  type MediaValidationResult,
} from './media-validator';
import {
  buildPersistedFingerprint,
  extractDownloadProvenance,
  mergeFingerprintPreservingProvenance,
  type DownloadFileRole,
  type DownloadSourceProvider,
  type DownloadSourceRef,
} from './download-provenance';
import { OpenListError, normalizeOpenListPath } from './openlist';
import {
  computeTaskSpeedLimitBytes,
  formatBytesForAria2SpeedLimit,
  parseSpeedLimitToBytesPerSec,
  readStoredProviderLimits,
  type FulfillmentProviderRegistry,
} from './providers/registry';
import { ProviderError, type ProviderDownloadLimitsDTO } from './providers/types';
import { cleanupStagedSubtitles, finalizeStagedSubtitles } from './subtitles/staging';

export type { DownloadFileRole, DownloadSourceProvider, DownloadSourceRef };

export const ACTIVE_DOWNLOAD_STATUSES: readonly DownloadStatus[] = [
  'queued',
  'downloading',
  'paused',
  'validating',
  'moving',
];

export const TERMINAL_DOWNLOAD_STATUSES: readonly DownloadStatus[] = [
  'completed',
  'failed',
  'cancelled',
];

export class DownloadError extends Error {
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
    this.name = 'DownloadError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export interface DownloadDTO {
  id: number;
  requestId: number | null;
  requestItemId: number | null;
  mediaType: MediaType;
  imdbId: string;
  title: string;
  seasonKey: number;
  episodeKey: number;
  status: DownloadStatus;
  aria2Gid: string | null;
  sourceUrlRedacted: string | null;
  sourceFingerprint: Record<string, unknown> | null;
  sourceProvider: DownloadSourceProvider;
  fileRole: DownloadFileRole;
  destinationRoot: string;
  destinationBaseDir: string | null;
  destinationPath: string;
  stagingDir: string;
  collisionPolicy: CollisionPolicy;
  jellyfinNaming: boolean;
  expectedBytes: number | null;
  downloadedBytes: number;
  totalBytes: number;
  speedBytes: number;
  etaSeconds: number | null;
  errorMessage: string | null;
  createdBy: number | null;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

export interface EnqueueDownloadInput {
  requestId?: number | null;
  requestItemId?: number | null;
  mediaType: MediaType;
  imdbId: string;
  title: string;
  year?: string | number | null;
  posterUrl?: string | null;
  season?: number | null;
  episode?: number | null;
  episodeTitle?: string | null;
  sourceUrl?: string | null;
  sourceRef?: DownloadSourceRef | null;
  sourceProvider?: DownloadSourceProvider;
  fileRole?: DownloadFileRole;
  skipRedirectResolve?: boolean;
  splitOverride?: number | null;
  sourceHeaders?: Record<string, string> | null;
  sourceFingerprint?: Record<string, unknown> | null;
  destinationBaseDir: string;
  originalFilename?: string | null;
  extension?: string | null;
  useJellyfinNaming?: boolean;
  smartNaming?: boolean;
  collisionPolicy?: CollisionPolicy;
  expectedBytes?: number | null;
  createdBy?: number | null;
  skipRequestRollup?: boolean;
}

export interface RetryDownloadInput {
  url?: string;
  headers?: Record<string, string> | null;
  expectedBytes?: number | null;
  collisionPolicy?: CollisionPolicy;
  sourceFingerprint?: Record<string, unknown> | null;
  skipRedirectResolve?: boolean;
  splitOverride?: number | null;
  resumePartial?: boolean;
}

export interface ResolvedFreshStream {
  url: string;
  headers?: Record<string, string> | null;
  expectedBytes?: number | null;
}

export type FreshStreamUrlResolver = (download: DownloadDTO) => Promise<ResolvedFreshStream | null>;

export interface DownloadSourceResolver {
  readonly provider: DownloadSourceProvider;
  resolveRef?: (ref: DownloadSourceRef, download: DownloadDTO) => Promise<ResolvedFreshStream>;
  resolveRetry?: (download: DownloadDTO) => Promise<ResolvedFreshStream | null>;
}

export class DownloadSourceResolverRegistry {
  private readonly resolvers = new Map<DownloadSourceProvider, DownloadSourceResolver>();

  register(resolver: DownloadSourceResolver): void {
    this.resolvers.set(resolver.provider, resolver);
  }

  get(provider: DownloadSourceProvider): DownloadSourceResolver | undefined {
    return this.resolvers.get(provider);
  }
}

export interface PreparedDownloadRecord {
  download: DownloadDTO;
  sourceUrl: string | null;
  sourceRef: DownloadSourceRef | null;
  headers: Record<string, string>;
  skipRedirectResolve: boolean;
  splitOverride: number | null;
  linkedRequestUpdates: LinkedRequestUpdate[];
}

export interface DispatchDownloadPayload {
  url?: string | null;
  sourceRef?: DownloadSourceRef | null;
  headers?: Record<string, string>;
  skipRedirectResolve?: boolean;
  splitOverride?: number | null;
  allowResume?: boolean;
  lastProgressBytes?: number;
}

export interface ReconcileSummary {
  total: number;
  completed: number;
  active: number;
  failed: number;
}

export interface DownloadManagerOptions {
  db: Database;
  config: AppConfig;
  adapter: DownloaderAdapter;
  eventBus: DomainEventBus;
  pollIntervalMs?: number;
  sseThrottleMs?: number;
  dbCheckpointMs?: number;
  minMediaBytes?: number;
  jellyfinDebounceMs?: number;
  denylistedSystemRoots?: readonly string[];
  resolveFreshStreamUrl?: FreshStreamUrlResolver;
  sourceResolverRegistry?: DownloadSourceResolverRegistry;
  providerRegistry?: FulfillmentProviderRegistry;
  resolveRedirects?: boolean;
  redirectFetchFn?: typeof fetch;
  hostDispatchIntervalMs?: number;
  maxRateLimitRetries?: number;
  maxTotalTransientRetries?: number;
  maxExpiredLinkRetries?: number;
  rateLimitBaseBackoffMs?: number;
  rateLimitMaxBackoffMs?: number;
  failedStagingRetentionMs?: number;
  maxRetainedFailedStagingDirs?: number;
  fsOps?: MoveFsOps;
  now?: () => number;
}

interface PendingDispatchEntry {
  url?: string;
  sourceRef?: DownloadSourceRef;
  headers?: Record<string, string>;
  notBeforeMs: number;
  retryCount: number;
  totalRetryCount?: number;
  expiredLinkRetryCount?: number;
  lastProgressBytes?: number;
  splitOverride?: number;
  skipRedirectResolve?: boolean;
  allowResume?: boolean;
  resumeFallbackUsed?: boolean;
}

interface DispatchedSourceMeta {
  url?: string;
  sourceRef?: DownloadSourceRef;
  headers?: Record<string, string>;
  resolvedUrl: string;
  splitUsed: number;
  retryCount: number;
  totalRetryCount: number;
  expiredLinkRetryCount: number;
  lastProgressBytes: number;
  maxObservedCompletedBytes: number;
  resumedBaselineBytes?: number;
  skipRedirectResolve?: boolean;
  resuming?: boolean;
  resumeFallbackUsed?: boolean;
}

const DEFAULT_FAILED_STAGING_RETENTION_MS = 72 * 60 * 60 * 1000;
const DEFAULT_MAX_RETAINED_FAILED_STAGING_DIRS = 10;

const RATE_LIMIT_FAILED_MESSAGE =
  'Rate limited by upstream server (HTTP 429) — try lowering concurrent downloads or connections per file in Settings, then retry.';

export type LinkedRequestRollup = RequestRollup;

export interface LinkedRequestUpdate {
  rollup: LinkedRequestRollup;
  itemIds: number[];
  emitFulfilled?: boolean;
}

export interface DirectRequestBatchGroup {
  requestId: number;
  usedKeys: Set<string>;
}

export type DirectRequestGroupTracker = Map<string, DirectRequestBatchGroup[]>;

export interface LastDestinationInfo {
  destinationBaseDir: string;
  useJellyfinNaming: boolean;
  smartNaming: boolean;
  updatedAt: number;
}

export interface PaginatedDownloadsResult {
  downloads: DownloadDTO[];
  pagination: PaginationMeta;
}

export function toDownloadDTO(row: DownloadRow): DownloadDTO {
  let fingerprint: Record<string, unknown> | null = null;
  if (row.source_fingerprint_json) {
    try {
      const parsed = JSON.parse(row.source_fingerprint_json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        fingerprint = parsed as Record<string, unknown>;
      }
    } catch {
      fingerprint = null;
    }
  }

  const rowProvider =
    typeof row.source_provider === 'string' && row.source_provider.trim().length > 0
      ? row.source_provider.trim()
      : undefined;
  const provenance = extractDownloadProvenance(fingerprint, rowProvider);
  const sourceProvider = rowProvider ?? provenance.sourceProvider;

  return {
    id: row.id,
    requestId: row.request_id,
    requestItemId: row.request_item_id,
    mediaType: row.media_type,
    imdbId: row.imdb_id,
    title: row.title,
    seasonKey: row.season_key,
    episodeKey: row.episode_key,
    status: row.status,
    aria2Gid: row.aria2_gid,
    sourceUrlRedacted: row.source_url_redacted,
    sourceFingerprint: fingerprint,
    sourceProvider,
    fileRole: provenance.fileRole,
    destinationRoot: row.destination_root,
    destinationBaseDir: row.destination_base_dir ?? null,
    destinationPath: row.destination_path,
    stagingDir: row.staging_dir,
    collisionPolicy: row.collision_policy,
    jellyfinNaming: row.jellyfin_naming === 1,
    expectedBytes: row.expected_bytes,
    downloadedBytes: row.downloaded_bytes,
    totalBytes: row.total_bytes,
    speedBytes: row.speed_bytes,
    etaSeconds: row.eta_seconds,
    errorMessage: row.error_message,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}

export function recomputeLinkedRequestInTx(
  db: Database,
  requestId: number,
  now: number = Date.now(),
): LinkedRequestRollup | null {
  return recomputeRequestSummary(db, requestId, now);
}

function validateHttpUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new DownloadError('INVALID_SOURCE_URL', 'Source URL must be a valid http(s) URL', 400);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new DownloadError('INVALID_SOURCE_URL', 'Source URL must use http:// or https://', 400);
  }
  return trimmed;
}

export class DownloadManager {
  private readonly db: Database;
  private readonly config: AppConfig;
  private readonly adapter: DownloaderAdapter;
  private readonly eventBus: DomainEventBus;
  private readonly pollIntervalMs: number;
  private readonly sseThrottleMs: number;
  private readonly dbCheckpointMs: number;
  private readonly minMediaBytes: number;
  private readonly jellyfinDebounceMs: number;
  private readonly denylistedSystemRoots?: readonly string[];
  private readonly resolveFreshStreamUrl?: FreshStreamUrlResolver;
  private readonly sourceResolverRegistry?: DownloadSourceResolverRegistry;
  private readonly providerRegistry?: FulfillmentProviderRegistry;
  private readonly resolveRedirects: boolean;
  private readonly redirectFetchFn?: typeof fetch;
  private readonly hostDispatchIntervalMs: number;
  private readonly maxRateLimitRetries: number;
  private readonly maxTotalTransientRetries: number;
  private readonly maxExpiredLinkRetries: number;
  private readonly rateLimitBaseBackoffMs: number;
  private readonly rateLimitMaxBackoffMs: number;
  private readonly failedStagingRetentionMs: number;
  private readonly maxRetainedFailedStagingDirs: number;
  private readonly fsOps?: MoveFsOps;
  private readonly now: () => number;

  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private drainingPending = false;
  private engineSettingsSynced = false;
  private rebalanceChain: Promise<void> = Promise.resolve();
  private readonly finalizingIds = new Set<number>();
  private readonly dispatchingIds = new Set<number>();
  private readonly dispatchingProviders = new Map<number, string>();
  private readonly pendingDispatch = new Map<number, PendingDispatchEntry>();
  private readonly dispatchedMeta = new Map<number, DispatchedSourceMeta>();
  private readonly hostNextAllowedAt = new Map<string, number>();
  private readonly lastSseBroadcastAt = new Map<number, number>();
  private readonly lastDbPersistAt = new Map<number, number>();

  constructor(options: DownloadManagerOptions) {
    this.db = options.db;
    this.config = options.config;
    this.adapter = options.adapter;
    this.eventBus = options.eventBus;
    this.pollIntervalMs = options.pollIntervalMs ?? 1000;
    this.sseThrottleMs = options.sseThrottleMs ?? 1000;
    this.dbCheckpointMs = options.dbCheckpointMs ?? 10_000;
    this.minMediaBytes = options.minMediaBytes ?? DEFAULT_MIN_MEDIA_BYTES;
    this.jellyfinDebounceMs = options.jellyfinDebounceMs ?? DEFAULT_JELLYFIN_DEBOUNCE_MS;
    this.denylistedSystemRoots = options.denylistedSystemRoots;
    this.resolveFreshStreamUrl = options.resolveFreshStreamUrl;
    this.sourceResolverRegistry = options.sourceResolverRegistry;
    this.providerRegistry = options.providerRegistry;
    this.resolveRedirects =
      options.resolveRedirects ??
      (options.redirectFetchFn !== undefined || options.adapter instanceof Aria2Adapter);
    this.redirectFetchFn = options.redirectFetchFn;
    this.hostDispatchIntervalMs =
      options.hostDispatchIntervalMs !== undefined
        ? Math.max(0, options.hostDispatchIntervalMs)
        : this.resolveRedirects
          ? 1_500
          : 0;
    this.maxRateLimitRetries = Math.max(0, Math.floor(options.maxRateLimitRetries ?? 5));
    this.maxTotalTransientRetries =
      options.maxTotalTransientRetries !== undefined
        ? Math.max(0, Math.floor(options.maxTotalTransientRetries))
        : this.maxRateLimitRetries > 0
          ? Math.max(this.maxRateLimitRetries, 30)
          : 0;
    this.maxExpiredLinkRetries =
      options.maxExpiredLinkRetries !== undefined
        ? Math.max(0, Math.floor(options.maxExpiredLinkRetries))
        : this.maxRateLimitRetries > 0
          ? 3
          : 0;
    this.rateLimitBaseBackoffMs = Math.max(50, options.rateLimitBaseBackoffMs ?? 5_000);
    this.rateLimitMaxBackoffMs = Math.max(
      this.rateLimitBaseBackoffMs,
      options.rateLimitMaxBackoffMs ?? 120_000,
    );
    this.failedStagingRetentionMs = Math.max(
      0,
      options.failedStagingRetentionMs ?? DEFAULT_FAILED_STAGING_RETENTION_MS,
    );
    this.maxRetainedFailedStagingDirs = Math.max(
      0,
      Math.floor(options.maxRetainedFailedStagingDirs ?? DEFAULT_MAX_RETAINED_FAILED_STAGING_DIRS),
    );
    this.fsOps = options.fsOps;
    this.now = options.now ?? (() => Date.now());
  }

  getAdapter(): DownloaderAdapter {
    return this.adapter;
  }

  private getEffectiveMediaRoots(): string[] {
    return getEffectiveMediaRoots(this.db, this.config, this.denylistedSystemRoots);
  }

  private getMediaRootsForRow(destinationRoot: string | null | undefined): string[] {
    return getEffectiveMediaRootsWithRowRoot(
      this.db,
      this.config,
      destinationRoot,
      this.denylistedSystemRoots,
    );
  }

  private validateStagedForRow(row: DownloadRow): MediaValidationResult {
    const prov = extractDownloadProvenance(row.source_fingerprint_json);
    if (prov.validationMode === 'raw' || prov.fileRole === 'uncategorized') {
      return validateStagedRawFile(row.staging_dir);
    }
    return validateStagedMedia(row.staging_dir, {
      minSizeBytes: this.minMediaBytes,
      expectedBytes: row.expected_bytes,
    });
  }

  private getProviderLimits(providerId: string): ProviderDownloadLimitsDTO {
    if (this.providerRegistry) {
      return this.providerRegistry.getDownloadLimits(this.db, providerId);
    }
    return readStoredProviderLimits(this.db, providerId);
  }

  private getPendingHostKey(
    providerId: string,
    entry: {
      url?: string;
      sourceRef?: DownloadSourceRef;
    },
  ): string | null {
    const def = this.providerRegistry?.get(providerId);
    if (def?.hostPacingKey) {
      return def.hostPacingKey(entry);
    }
    if (entry.sourceRef) {
      return entry.sourceRef.kind;
    }
    if (entry.url) {
      return extractHostname(entry.url);
    }
    return null;
  }

  private countActiveSlots(): { total: number; byProvider: Map<string, number> } {
    const rows = this.db
      .query<{ id: number; source_provider: string }, []>(
        "SELECT id, source_provider FROM downloads WHERE status = 'downloading' AND aria2_gid IS NOT NULL",
      )
      .all();

    const occupied = new Map<number, string>();
    for (const row of rows) {
      occupied.set(row.id, row.source_provider || 'aiostreams');
    }
    for (const [id, providerId] of this.dispatchingProviders.entries()) {
      occupied.set(id, providerId || 'aiostreams');
    }

    const byProvider = new Map<string, number>();
    for (const providerId of occupied.values()) {
      byProvider.set(providerId, (byProvider.get(providerId) ?? 0) + 1);
    }

    return { total: occupied.size, byProvider };
  }

  private hasCapacityForProvider(
    slots: { total: number; byProvider: Map<string, number> },
    providerId: string,
    globalMaxConcurrent: number,
  ): boolean {
    if (slots.total >= globalMaxConcurrent) {
      return false;
    }
    const providerLimits = this.getProviderLimits(providerId);
    if (
      providerLimits.maxConcurrentDownloads !== null &&
      (slots.byProvider.get(providerId) ?? 0) >= providerLimits.maxConcurrentDownloads
    ) {
      return false;
    }
    return true;
  }

  private computeInitialSpeedLimitForProvider(
    providerId: string,
    excludeDownloadId: number,
    rawSettings: ReturnType<typeof getRawSettings>,
  ): {
    addUriMaxDownloadLimit: string | undefined;
    existingActiveCount: number;
    providerMaxSpeedBytes: number;
  } {
    const existingRows = this.db
      .query<{ id: number }, [string, number]>(
        "SELECT id FROM downloads WHERE status = 'downloading' AND aria2_gid IS NOT NULL AND source_provider = ? AND id != ?",
      )
      .all(providerId, excludeDownloadId);

    const occupiedIds = new Set<number>(existingRows.map((r) => r.id));
    for (const [id, pid] of this.dispatchingProviders.entries()) {
      if (id !== excludeDownloadId && (pid || 'aiostreams') === providerId) {
        occupiedIds.add(id);
      }
    }
    const existingActiveCount = occupiedIds.size;

    const providerLimits = this.getProviderLimits(providerId);
    const providerMaxSpeedBytes = parseSpeedLimitToBytesPerSec(providerLimits.maxSpeedLimit);
    const globalPerFileBytes = parseSpeedLimitToBytesPerSec(rawSettings.downloadPerFileSpeedLimit);

    const computed = computeTaskSpeedLimitBytes({
      providerMaxSpeedBytes,
      providerPerFileLimit: providerLimits.perFileSpeedLimit,
      globalPerFileBytes,
      activeCountForProvider: existingActiveCount + 1,
    });

    let addUriMaxDownloadLimit: string | undefined;
    if (computed.limitBytes > 0) {
      addUriMaxDownloadLimit = formatBytesForAria2SpeedLimit(computed.limitBytes);
    } else if (computed.explicitUnlimited) {
      addUriMaxDownloadLimit = '0';
    }

    return { addUriMaxDownloadLimit, existingActiveCount, providerMaxSpeedBytes };
  }

  async rebalanceProviderSpeedLimits(providerId?: string): Promise<void> {
    if (typeof this.adapter.changeOption !== 'function') {
      return;
    }

    // Serialize speed-limit rebalances so an older slow `changeOption` RPC can never
    // complete out of order after a newer rebalance and restore a stale higher cap (R09).
    const run = this.rebalanceChain.then(
      () => this.executeRebalanceProviderSpeedLimits(providerId),
      () => this.executeRebalanceProviderSpeedLimits(providerId),
    );
    this.rebalanceChain = run.catch(() => {});
    await run;
  }

  private async executeRebalanceProviderSpeedLimits(providerId?: string): Promise<void> {
    if (typeof this.adapter.changeOption !== 'function') {
      return;
    }

    const rawSettings = getRawSettings(this.db);
    const globalPerFileBytes = parseSpeedLimitToBytesPerSec(rawSettings.downloadPerFileSpeedLimit);

    const rows = providerId
      ? this.db
          .query<Pick<DownloadRow, 'id' | 'aria2_gid' | 'source_provider'>, [string]>(
            "SELECT id, aria2_gid, source_provider FROM downloads WHERE status = 'downloading' AND aria2_gid IS NOT NULL AND source_provider = ? ORDER BY created_at ASC, id ASC",
          )
          .all(providerId)
      : this.db
          .query<Pick<DownloadRow, 'id' | 'aria2_gid' | 'source_provider'>, []>(
            "SELECT id, aria2_gid, source_provider FROM downloads WHERE status = 'downloading' AND aria2_gid IS NOT NULL ORDER BY created_at ASC, id ASC",
          )
          .all();

    const byProvider = new Map<string, Array<{ id: number; gid: string }>>();
    for (const row of rows) {
      if (!row.aria2_gid) continue;
      const pid = row.source_provider || 'aiostreams';
      const list = byProvider.get(pid) ?? [];
      list.push({ id: row.id, gid: row.aria2_gid });
      byProvider.set(pid, list);
    }

    for (const [pid, items] of byProvider.entries()) {
      const providerLimits = this.getProviderLimits(pid);
      const providerMaxSpeedBytes = parseSpeedLimitToBytesPerSec(providerLimits.maxSpeedLimit);
      const computed = computeTaskSpeedLimitBytes({
        providerMaxSpeedBytes,
        providerPerFileLimit: providerLimits.perFileSpeedLimit,
        globalPerFileBytes,
        activeCountForProvider: items.length,
      });
      const limitStr =
        computed.limitBytes > 0 ? formatBytesForAria2SpeedLimit(computed.limitBytes) : '0';

      for (const item of items) {
        try {
          await this.adapter.changeOption(item.gid, {
            maxDownloadLimit: limitStr,
          });
        } catch {
          // Best-effort per-task sync
        }
      }
    }
  }

  /**
   * Synchronizes persisted downloader settings (`maxConcurrentDownloads`, `downloadSpeedLimit`,
   * and per-provider limits) to the live download engine so changes affect ongoing downloads immediately.
   */
  async syncEngineSettings(options?: {
    enforceConcurrency?: boolean;
    drainPending?: boolean;
  }): Promise<void> {
    const rawSettings = getRawSettings(this.db);
    try {
      await this.adapter.changeGlobalOption({
        maxConcurrentDownloads: rawSettings.maxConcurrentDownloads,
        maxOverallDownloadLimit: rawSettings.downloadSpeedLimit,
        maxDownloadLimit: rawSettings.downloadPerFileSpeedLimit,
      });

      if (options?.enforceConcurrency) {
        const downloadingRows = this.db
          .query<
            Pick<
              DownloadRow,
              'id' | 'aria2_gid' | 'source_provider' | 'request_id' | 'request_item_id' | 'title'
            >,
            []
          >(
            "SELECT id, aria2_gid, source_provider, request_id, request_item_id, title FROM downloads WHERE status = 'downloading' AND aria2_gid IS NOT NULL ORDER BY created_at ASC, id ASC",
          )
          .all();

        const runningRows: Array<{
          id: number;
          gid: string;
          providerId: string;
          requestId: number | null;
          requestItemId: number | null;
          title: string;
        }> = [];
        for (const row of downloadingRows) {
          if (!row.aria2_gid) continue;
          try {
            const task = await this.adapter.tellStatus(row.aria2_gid);
            if (task?.status === 'active') {
              runningRows.push({
                id: row.id,
                gid: row.aria2_gid,
                providerId: row.source_provider || 'aiostreams',
                requestId: row.request_id,
                requestItemId: row.request_item_id,
                title: row.title,
              });
            }
          } catch {
            // Best-effort status check
          }
        }

        const trimmedIds = new Set<number>();
        const now = this.now();
        const pauseAndQueueItem = async (item: (typeof runningRows)[number]): Promise<void> => {
          try {
            await this.adapter.pause(item.gid);
            const outcome = withImmediateTx(this.db, () => {
              const res = this.db
                .query(
                  "UPDATE downloads SET status = 'queued', speed_bytes = 0, eta_seconds = NULL, updated_at = ? WHERE id = ? AND status = 'downloading'",
                )
                .run(now, item.id);
              if (res.changes === 0) {
                return { changed: false, rollups: [] as LinkedRequestRollup[] };
              }
              return {
                changed: true,
                rollups: this.syncLinkedRequestItemsStatusInTx(
                  item.id,
                  item.requestItemId,
                  'queued',
                  now,
                ),
              };
            });
            if (outcome.changed) {
              trimmedIds.add(item.id);
              this.lastDbPersistAt.delete(item.id);
              this.lastSseBroadcastAt.delete(item.id);
              this.eventBus.emit('download.queued', {
                downloadId: item.id,
                requestId: item.requestId,
                requestItemId: item.requestItemId,
                title: item.title,
              });
              this.emitRequestRollups(outcome.rollups);
            }
          } catch {
            // Best-effort pause-and-queue
          }
        };

        // 1. Trim per-provider excess first (pause ONLY — never unpause immediately; V01, Proof 5)
        const byProvider = new Map<string, Array<(typeof runningRows)[number]>>();
        for (const item of runningRows) {
          const list = byProvider.get(item.providerId) ?? [];
          list.push(item);
          byProvider.set(item.providerId, list);
        }

        for (const [pid, items] of byProvider.entries()) {
          const cap = this.getProviderLimits(pid).maxConcurrentDownloads;
          if (cap !== null && items.length > cap) {
            const excess = items.slice(cap);
            for (const item of excess) {
              await pauseAndQueueItem(item);
            }
          }
        }

        // 2. Trim remaining global excess (pause ONLY)
        const remainingRunning = runningRows.filter((item) => !trimmedIds.has(item.id));
        if (remainingRunning.length > rawSettings.maxConcurrentDownloads) {
          const globalExcess = remainingRunning.slice(rawSettings.maxConcurrentDownloads);
          for (const item of globalExcess) {
            await pauseAndQueueItem(item);
          }
        }
      }

      await this.rebalanceProviderSpeedLimits();

      this.engineSettingsSynced = true;
      if (options?.drainPending !== false) {
        await this.drainPendingDispatches();
      }
    } catch (err) {
      this.engineSettingsSynced = false;
      const safeError = sanitizeErrorMessage(err, this.collectSecrets());
      console.error(`[downloader] Failed to sync engine settings: ${safeError}`);
    }
  }

  private findMatchingActionableRequestItemsInTx(
    mediaType: MediaType,
    imdbId: string,
    seasonKey: number,
    episodeKey: number,
    excludeRequestId?: number | null,
  ): Array<{ id: number; request_id: number }> {
    if (excludeRequestId != null) {
      return this.db
        .query<{ id: number; request_id: number }, [string, MediaType, number, number, number]>(
          `SELECT ri.id, ri.request_id
           FROM request_items ri
           INNER JOIN requests r ON r.id = ri.request_id
           WHERE LOWER(r.imdb_id) = LOWER(?)
             AND r.media_type = ?
             AND r.origin = 'request'
             AND ri.season_key = ?
             AND ri.episode_key = ?
             AND ri.status IN ('pending', 'failed')
             AND r.status != 'cancelled'
             AND ri.request_id != ?
           ORDER BY r.created_at ASC, r.id ASC, ri.id ASC`,
        )
        .all(imdbId, mediaType, seasonKey, episodeKey, excludeRequestId);
    }

    return this.db
      .query<{ id: number; request_id: number }, [string, MediaType, number, number]>(
        `SELECT ri.id, ri.request_id
         FROM request_items ri
         INNER JOIN requests r ON r.id = ri.request_id
         WHERE LOWER(r.imdb_id) = LOWER(?)
           AND r.media_type = ?
           AND r.origin = 'request'
           AND ri.season_key = ?
           AND ri.episode_key = ?
           AND ri.status IN ('pending', 'failed')
           AND r.status != 'cancelled'
         ORDER BY r.created_at ASC, r.id ASC, ri.id ASC`,
      )
      .all(imdbId, mediaType, seasonKey, episodeKey);
  }

  private getRequestOriginsInTx(requestIds: Iterable<number>): Map<number, RequestOrigin> {
    const uniqueIds = Array.from(new Set(requestIds));
    const map = new Map<number, RequestOrigin>();
    if (uniqueIds.length === 0) return map;

    const placeholders = uniqueIds.map(() => '?').join(', ');
    const rows = this.db
      .query<{ id: number; origin: RequestOrigin }, number[]>(
        `SELECT id, origin FROM requests WHERE id IN (${placeholders})`,
      )
      .all(...uniqueIds);
    for (const row of rows) {
      map.set(row.id, row.origin);
    }
    return map;
  }

  private getLinkedRequestItemsInTx(
    downloadId: number,
    primaryRequestItemId: number | null,
  ): RequestItemRow[] {
    if (primaryRequestItemId != null) {
      return this.db
        .query<RequestItemRow, [number, number]>(
          'SELECT * FROM request_items WHERE download_id = ? OR id = ? ORDER BY id ASC',
        )
        .all(downloadId, primaryRequestItemId);
    }
    return this.db
      .query<RequestItemRow, [number]>(
        'SELECT * FROM request_items WHERE download_id = ? ORDER BY id ASC',
      )
      .all(downloadId);
  }

  private recomputeRequestIdsInTx(
    requestIds: Iterable<number>,
    now: number,
  ): LinkedRequestRollup[] {
    const uniqueIds = Array.from(new Set(requestIds));
    const rollups: LinkedRequestRollup[] = [];
    for (const reqId of uniqueIds) {
      const rollup = recomputeLinkedRequestInTx(this.db, reqId, now);
      if (rollup) {
        rollups.push(rollup);
      }
    }
    return rollups;
  }

  private syncLinkedRequestItemsStatusInTx(
    downloadId: number,
    requestItemId: number | null,
    targetStatus: 'queued' | 'downloading',
    now: number,
  ): LinkedRequestRollup[] {
    const linkedItems = this.getLinkedRequestItemsInTx(downloadId, requestItemId);
    const affectedRequestIds = new Set<number>();
    const fromStatus = targetStatus === 'downloading' ? 'queued' : 'downloading';
    for (const item of linkedItems) {
      if (item.status === fromStatus) {
        this.db
          .query('UPDATE request_items SET status = ?, updated_at = ? WHERE id = ?')
          .run(targetStatus, now, item.id);
        affectedRequestIds.add(item.request_id);
      }
    }
    return this.recomputeRequestIdsInTx(affectedRequestIds, now);
  }

  private snapshotRequestRollupsInTx(
    requestIds: Iterable<number>,
  ): Map<number, RequestRollupSnapshot> {
    const snapshots = new Map<number, RequestRollupSnapshot>();
    for (const reqId of new Set(requestIds)) {
      const snap = snapshotRequestRollupInTx(this.db, reqId);
      if (snap) {
        snapshots.set(reqId, snap);
      }
    }
    return snapshots;
  }

  private collectResolvedEventsInTx(
    prevSnapshots: Map<number, RequestRollupSnapshot>,
    rollups: readonly LinkedRequestRollup[],
  ): RequestResolvedEvent[] {
    const events: RequestResolvedEvent[] = [];
    for (const rollup of rollups) {
      const prev = prevSnapshots.get(rollup.requestId);
      if (!prev) continue;
      const evt = buildRequestResolvedEventInTx(this.db, prev, rollup, {
        creditRefunded: false,
        cancelledByAdmin: false,
      });
      if (evt) {
        events.push(evt);
      }
    }
    return events;
  }

  private emitRequestRollups(
    rollups: readonly LinkedRequestRollup[],
    options?: { emitAutoUnhide?: boolean },
  ): void {
    for (const rollup of rollups) {
      this.eventBus.emit('request.updated', {
        requestId: rollup.requestId,
        userId: rollup.userId,
        origin: rollup.origin,
        status: rollup.status,
        counts: rollup.counts,
      });
    }
    if (options?.emitAutoUnhide !== false) {
      emitAutoUnhideEvents(this.db, this.eventBus, rollups);
    }
  }

  private emitResolvedEvents(events: readonly RequestResolvedEvent[]): void {
    for (const evt of events) {
      this.eventBus.emit('request.resolved', evt);
    }
  }

  private emitLinkedRequestUpdates(updates: readonly LinkedRequestUpdate[]): void {
    if (updates.length === 0) return;

    const aggregated = new Map<
      number,
      { rollup: LinkedRequestRollup; itemIds: Set<number>; emitFulfilled: boolean }
    >();
    for (const update of updates) {
      const shouldEmitFulfilled = update.emitFulfilled !== false;
      const existing = aggregated.get(update.rollup.requestId);
      if (existing) {
        existing.rollup = update.rollup;
        existing.emitFulfilled = existing.emitFulfilled || shouldEmitFulfilled;
        for (const itemId of update.itemIds) {
          existing.itemIds.add(itemId);
        }
      } else {
        aggregated.set(update.rollup.requestId, {
          rollup: update.rollup,
          itemIds: new Set(update.itemIds),
          emitFulfilled: shouldEmitFulfilled,
        });
      }
    }

    for (const entry of aggregated.values()) {
      const itemIds = Array.from(entry.itemIds);
      if (entry.emitFulfilled && itemIds.length > 0) {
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
        counts: entry.rollup.counts,
      });
    }
  }

  private collectSecrets(extra?: string[]): string[] {
    const list = getKnownSecrets(this.db, this.config);
    if (extra) list.push(...extra);
    return list;
  }

  private getActiveReservedDestinationPaths(excludeDownloadId?: number): Set<string> {
    const placeholders = ACTIVE_DOWNLOAD_STATUSES.map(() => '?').join(', ');
    const rows =
      excludeDownloadId !== undefined
        ? this.db
            .query<{ destination_path: string }, [...DownloadStatus[], number]>(
              `SELECT destination_path FROM downloads WHERE status IN (${placeholders}) AND id != ?`,
            )
            .all(...ACTIVE_DOWNLOAD_STATUSES, excludeDownloadId)
        : this.db
            .query<{ destination_path: string }, DownloadStatus[]>(
              `SELECT destination_path FROM downloads WHERE status IN (${placeholders})`,
            )
            .all(...ACTIVE_DOWNLOAD_STATUSES);

    return new Set(rows.map((r) => r.destination_path));
  }

  /**
   * Creates a `queued` download record inside the caller's active SQLite transaction
   * (or starts one). Useful for T05 atomic request fulfillment; call
   * `dispatchPreparedDownload()` after the transaction commits.
   */
  createDownloadRecordInTx(
    input: EnqueueDownloadInput,
    options?: { directGroupTracker?: DirectRequestGroupTracker },
  ): PreparedDownloadRecord {
    const fileRole: DownloadFileRole =
      input.fileRole === 'uncategorized' ? 'uncategorized' : 'video';
    const validationMode = fileRole === 'uncategorized' ? 'raw' : 'media';

    let sourceUrl: string | null = null;
    let sourceRef: DownloadSourceRef | null = null;
    let openlistPath: string | null = null;
    let sourceRefPath: string | null = null;
    let defaultRefFilename: string | null = null;
    let sourceUrlRedacted: string;
    let sourceProvider: DownloadSourceProvider;
    let headers: Record<string, string>;

    if (input.sourceRef) {
      sourceProvider = input.sourceRef.kind.trim();
    } else {
      const fpProvider =
        typeof input.sourceFingerprint?.provider === 'string' &&
        input.sourceFingerprint.provider.trim().length > 0
          ? input.sourceFingerprint.provider.trim()
          : null;
      sourceProvider =
        (typeof input.sourceProvider === 'string' && input.sourceProvider.trim().length > 0
          ? input.sourceProvider.trim()
          : null) ??
        fpProvider ??
        'aiostreams';
    }

    const providerDef = this.providerRegistry?.get(sourceProvider);
    if (this.providerRegistry) {
      if (!providerDef) {
        throw new DownloadError(
          'UNKNOWN_PROVIDER',
          `Unknown fulfillment provider "${sourceProvider}"`,
          400,
        );
      }
      if (!this.providerRegistry.isEnabled(this.db, providerDef.id)) {
        throw new DownloadError(
          'PROVIDER_DISABLED',
          `Provider "${providerDef.displayName}" is disabled`,
          400,
        );
      }
    }

    if (input.sourceRef) {
      if (providerDef?.normalizeSourceRef) {
        try {
          const normalized = providerDef.normalizeSourceRef(input.sourceRef);
          sourceRef = normalized.sourceRef;
          sourceUrlRedacted = normalized.redactedUrl;
          defaultRefFilename = normalized.defaultFilename;
          sourceRefPath = normalized.persistedPath;
          if (sourceProvider === 'openlist') {
            openlistPath = normalized.persistedPath;
          }
        } catch (err) {
          if (err instanceof ProviderError) {
            throw new DownloadError(
              err.code,
              err.message,
              err.statusCode === 401 ? 403 : err.statusCode,
              err.details,
            );
          }
          throw err;
        }
      } else if (input.sourceRef.kind === 'openlist') {
        try {
          openlistPath = normalizeOpenListPath(input.sourceRef.path);
        } catch (err) {
          if (err instanceof OpenListError) {
            throw new DownloadError(
              err.code,
              err.message,
              err.statusCode === 401 ? 403 : err.statusCode,
            );
          }
          throw err;
        }
        sourceRef = { kind: 'openlist', path: openlistPath };
        sourceRefPath = openlistPath;
        sourceUrlRedacted = `openlist:${openlistPath}`;
        defaultRefFilename = path.posix.basename(openlistPath) || null;
      } else {
        throw new DownloadError(
          'SOURCE_RESOLVER_UNAVAILABLE',
          `No source reference resolver configured for provider "${sourceProvider}"`,
          400,
        );
      }
      headers = {};
    } else {
      if (!input.sourceUrl || input.sourceUrl.trim().length === 0) {
        throw new DownloadError(
          'INVALID_SOURCE_URL',
          'Either sourceUrl or sourceRef is required',
          400,
        );
      }
      sourceUrl = validateHttpUrl(input.sourceUrl);
      sourceUrlRedacted = redactSecrets(sourceUrl, this.collectSecrets());
      try {
        headers = validateProxyHeaders(input.sourceHeaders);
      } catch (err) {
        throw new DownloadError(
          'INVALID_HEADERS',
          err instanceof Error ? err.message : 'Invalid request headers',
          400,
        );
      }
    }

    const skipRedirectResolve =
      input.skipRedirectResolve ??
      (providerDef ? providerDef.defaultSkipRedirectResolve : sourceProvider !== 'aiostreams');
    const splitOverride =
      typeof input.splitOverride === 'number' &&
      Number.isInteger(input.splitOverride) &&
      input.splitOverride >= 1 &&
      input.splitOverride <= 16
        ? input.splitOverride
        : null;

    const rawSettings = getRawSettings(this.db);
    const useJellyfinNaming = input.useJellyfinNaming ?? rawSettings.jellyfinNamingEnabled;
    const collisionPolicy: CollisionPolicy = input.collisionPolicy ?? 'error';

    let built: BuiltDestinationPath;
    try {
      const pathInput = {
        baseDir: input.destinationBaseDir,
        mediaRoots: this.getEffectiveMediaRoots(),
        mediaType: input.mediaType,
        title: input.title,
        year: input.year,
        season: input.season,
        episode: input.episode,
        episodeTitle: input.episodeTitle,
        originalFilename: input.originalFilename ?? defaultRefFilename,
        extension: input.extension,
        useJellyfinNaming,
        smartNaming: input.smartNaming,
      };
      built =
        fileRole === 'uncategorized'
          ? buildUncategorizedDestinationPath(pathInput)
          : buildDestinationPath(pathInput);
    } catch (err) {
      if (err instanceof FilesystemError) {
        throw new DownloadError(err.code, err.message, err.statusCode, err.details);
      }
      throw err;
    }

    const now = this.now();
    const isUncategorized = fileRole === 'uncategorized';
    const seasonKey =
      isUncategorized || input.mediaType !== 'series'
        ? -1
        : Math.max(0, Math.floor(input.season ?? 1));
    const episodeKey =
      isUncategorized || input.mediaType !== 'series'
        ? -1
        : Math.max(0, Math.floor(input.episode ?? 1));
    const persistedFingerprint = buildPersistedFingerprint(input.sourceFingerprint, {
      sourceProvider,
      fileRole,
      validationMode,
      openlistPath,
      sourceRefPath,
      skipRedirectResolve,
      splitOverride,
    });
    const fingerprintJson = persistedFingerprint ? JSON.stringify(persistedFingerprint) : null;

    const txResult = withImmediateTx(this.db, () => {
      const reservedPaths = this.getActiveReservedDestinationPaths();
      let finalDestPath: string;
      try {
        const collision = checkDestinationCollision(built.fullPath, collisionPolicy, reservedPaths);
        finalDestPath = collision.targetPath;
      } catch (err) {
        if (err instanceof FilesystemError) {
          throw new DownloadError(err.code, err.message, err.statusCode, err.details);
        }
        throw err;
      }

      let effectiveRequestId = isUncategorized ? null : (input.requestId ?? null);
      let effectiveRequestItemId = isUncategorized ? null : (input.requestItemId ?? null);

      // Auto-link direct video downloads (or overlapping requests from other users) to pending/failed request items.
      // Uncategorized raw downloads stay completely isolated from requests (`D14`, `V02`, Proof 6).
      const autoMatchedItems = isUncategorized
        ? []
        : effectiveRequestItemId == null
          ? this.findMatchingActionableRequestItemsInTx(
              input.mediaType,
              input.imdbId,
              seasonKey,
              episodeKey,
            )
          : this.findMatchingActionableRequestItemsInTx(
              input.mediaType,
              input.imdbId,
              seasonKey,
              episodeKey,
              effectiveRequestId,
            );

      if (!isUncategorized && effectiveRequestItemId == null && autoMatchedItems.length > 0) {
        effectiveRequestId = autoMatchedItems[0]!.request_id;
        effectiveRequestItemId = autoMatchedItems[0]!.id;
      }

      let createdDirectRequestId: number | null = null;
      let createdDirectItemId: number | null = null;

      if (
        !isUncategorized &&
        effectiveRequestId == null &&
        effectiveRequestItemId == null &&
        input.createdBy != null
      ) {
        const normalizedImdbId = input.imdbId.trim().toLowerCase();
        const groupKey = `${input.mediaType}:${normalizedImdbId}`;
        const itemKey = `${seasonKey}:${episodeKey}`;
        const safeYear =
          input.year !== undefined && input.year !== null && String(input.year).trim().length > 0
            ? String(input.year).trim()
            : null;
        const safePoster =
          input.posterUrl && input.posterUrl.trim().length > 0 ? input.posterUrl.trim() : null;
        const safeEpisodeTitle =
          input.mediaType === 'series' && input.episodeTitle && input.episodeTitle.trim().length > 0
            ? redactSecrets(input.episodeTitle.trim(), this.collectSecrets())
            : null;

        let targetGroup: DirectRequestBatchGroup | undefined;
        if (options?.directGroupTracker) {
          const existingGroups = options.directGroupTracker.get(groupKey) ?? [];
          targetGroup = existingGroups.find((g) => !g.usedKeys.has(itemKey));
        }

        if (targetGroup) {
          createdDirectRequestId = targetGroup.requestId;
          targetGroup.usedKeys.add(itemKey);
          if (safePoster !== null) {
            this.db
              .query('UPDATE requests SET poster_url = COALESCE(poster_url, ?) WHERE id = ?')
              .run(safePoster, createdDirectRequestId);
          }
        } else {
          const insertedReq = this.db
            .query(
              `INSERT INTO requests (
                user_id, media_type, imdb_id, title, year, poster_url,
                status, version, origin, note, fulfillment_mode, fulfillment_note, decline_reason,
                created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, 'downloading', 1, 'direct', NULL, NULL, NULL, NULL, ?, ?)`,
            )
            .run(
              input.createdBy,
              input.mediaType,
              normalizedImdbId,
              input.title.trim(),
              safeYear,
              safePoster,
              now,
              now,
            );
          createdDirectRequestId = Number(insertedReq.lastInsertRowid);
          if (options?.directGroupTracker) {
            const existingGroups = options.directGroupTracker.get(groupKey) ?? [];
            existingGroups.push({
              requestId: createdDirectRequestId,
              usedKeys: new Set([itemKey]),
            });
            options.directGroupTracker.set(groupKey, existingGroups);
          }
        }

        const insertedItem = this.db
          .query(
            `INSERT INTO request_items (
              request_id, season_key, episode_key, episode_title,
              status, download_id, fulfillment_method, fulfillment_note, decline_reason,
              resolved_by, resolved_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, 'queued', NULL, 'download', NULL, NULL, ?, NULL, ?, ?)`,
          )
          .run(
            createdDirectRequestId,
            seasonKey,
            episodeKey,
            safeEpisodeTitle,
            input.createdBy,
            now,
            now,
          );
        createdDirectItemId = Number(insertedItem.lastInsertRowid);
        effectiveRequestId = createdDirectRequestId;
        effectiveRequestItemId = createdDirectItemId;
      }

      const result = this.db
        .query(
          `INSERT INTO downloads (
            request_id, request_item_id, media_type, imdb_id, title, season_key, episode_key,
            status, aria2_gid, source_url_redacted, source_fingerprint_json, source_provider,
            destination_root, destination_base_dir, destination_path, staging_dir, collision_policy, jellyfin_naming,
            expected_bytes, downloaded_bytes, total_bytes, speed_bytes, eta_seconds,
            error_message, created_by, created_at, updated_at, completed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, NULL, NULL, ?, ?, ?, NULL)`,
        )
        .run(
          effectiveRequestId,
          effectiveRequestItemId,
          input.mediaType,
          input.imdbId,
          input.title,
          seasonKey,
          episodeKey,
          sourceUrlRedacted,
          fingerprintJson,
          sourceProvider,
          built.mountRoot,
          built.baseDir,
          finalDestPath,
          '',
          collisionPolicy,
          useJellyfinNaming ? 1 : 0,
          input.expectedBytes ?? null,
          input.expectedBytes ?? 0,
          input.createdBy ?? null,
          now,
          now,
        );

      const downloadId = Number(result.lastInsertRowid);
      const stagingDir = getStagingDir(built.mountRoot, downloadId);

      this.db
        .query('UPDATE downloads SET staging_dir = ? WHERE id = ?')
        .run(stagingDir, downloadId);

      // Persist per-title (show/movie) destination & naming preference durably in SQLite
      // for video downloads only (uncategorized downloads must not overwrite show preferences per V10).
      if (!isUncategorized) {
        const preferredBaseDir =
          built.detectedNaming && isSeasonFolderName(path.basename(built.baseDir))
            ? built.detectedNaming.showDir
            : built.baseDir;
        const smartNamingPref = input.mediaType === 'series' ? (input.smartNaming ?? true) : false;

        this.db
          .query(
            `INSERT INTO title_download_preferences (
               media_type, imdb_id, destination_base_dir, use_jellyfin_naming, smart_naming, updated_at
             ) VALUES (?, LOWER(?), ?, ?, ?, ?)
             ON CONFLICT(media_type, imdb_id) DO UPDATE SET
               destination_base_dir = excluded.destination_base_dir,
               use_jellyfin_naming = excluded.use_jellyfin_naming,
               smart_naming = excluded.smart_naming,
               updated_at = excluded.updated_at`,
          )
          .run(
            input.mediaType,
            input.imdbId.trim(),
            preferredBaseDir,
            useJellyfinNaming ? 1 : 0,
            smartNamingPref ? 1 : 0,
            now,
          );
      }

      const linkedItemIdsByRequest = new Map<number, number[]>();
      const linkItemStmt = this.db.query(
        `UPDATE request_items
         SET status = 'queued',
             download_id = ?,
             fulfillment_method = 'download',
             fulfillment_note = NULL,
             decline_reason = NULL,
             resolved_by = COALESCE(?, resolved_by),
             resolved_at = NULL,
             updated_at = ?
         WHERE id = ?`,
      );

      if (!isUncategorized && input.requestItemId != null && !input.skipRequestRollup) {
        linkItemStmt.run(downloadId, input.createdBy ?? null, now, input.requestItemId);
        if (input.requestId != null) {
          linkedItemIdsByRequest.set(input.requestId, [input.requestItemId]);
        }
      }

      for (const matched of autoMatchedItems) {
        linkItemStmt.run(downloadId, input.createdBy ?? null, now, matched.id);
        const list = linkedItemIdsByRequest.get(matched.request_id) ?? [];
        list.push(matched.id);
        linkedItemIdsByRequest.set(matched.request_id, list);
      }

      const linkedRequestUpdates: LinkedRequestUpdate[] = [];
      for (const [reqId, itemIds] of linkedItemIdsByRequest.entries()) {
        const rollup = recomputeLinkedRequestInTx(this.db, reqId, now);
        if (rollup) {
          linkedRequestUpdates.push({ rollup, itemIds });
        }
      }

      if (createdDirectRequestId !== null && createdDirectItemId !== null) {
        this.db
          .query('UPDATE request_items SET download_id = ? WHERE id = ?')
          .run(downloadId, createdDirectItemId);
        const directRollup = recomputeRequestSummary(this.db, createdDirectRequestId, now, {
          onlyIfChanged: true,
        });
        if (directRollup) {
          linkedRequestUpdates.push({
            rollup: directRollup,
            itemIds: [createdDirectItemId],
            emitFulfilled: false,
          });
        }
      }

      const inserted = this.db
        .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
        .get(downloadId)!;
      return { inserted, linkedRequestUpdates };
    });

    return {
      download: toDownloadDTO(txResult.inserted),
      sourceUrl,
      sourceRef,
      headers,
      skipRedirectResolve,
      splitOverride,
      linkedRequestUpdates: txResult.linkedRequestUpdates,
    };
  }

  private computeRateLimitBackoffMs(attempt: number, retryAfterMs: number | null): number {
    const expDelay = Math.min(
      this.rateLimitMaxBackoffMs,
      this.rateLimitBaseBackoffMs * Math.pow(2, Math.max(0, attempt - 1)),
    );
    if (retryAfterMs !== null && retryAfterMs > expDelay) {
      return Math.min(this.rateLimitMaxBackoffMs, retryAfterMs);
    }
    return expDelay;
  }

  private recordHostCooldown(host: string | null | undefined, delayMs: number): void {
    if (!host || delayMs <= 0) return;
    const key = host.toLowerCase();
    const until = this.now() + delayMs;
    const existing = this.hostNextAllowedAt.get(key) ?? 0;
    if (until > existing) {
      this.hostNextAllowedAt.set(key, until);
    }
  }

  private reserveHostDispatchSlot(host: string | null, nowMs: number): void {
    if (!host || this.hostDispatchIntervalMs <= 0) return;
    const until = nowMs + this.hostDispatchIntervalMs;
    const existing = this.hostNextAllowedAt.get(host) ?? 0;
    if (until > existing) {
      this.hostNextAllowedAt.set(host, until);
    }
  }

  private isHostReady(host: string | null, nowMs: number): boolean {
    if (!host) return true;
    return (this.hostNextAllowedAt.get(host) ?? 0) <= nowMs;
  }

  private async dispatchPendingEntry(
    downloadId: number,
    options: { propagateFatalError: boolean },
  ): Promise<DownloadDTO | null> {
    if (this.dispatchingIds.has(downloadId)) {
      return this.getDownload(downloadId);
    }
    const entry = this.pendingDispatch.get(downloadId);
    if (!entry) {
      return this.getDownload(downloadId);
    }

    const row = this.db
      .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
      .get(downloadId);
    if (!row || row.status !== 'queued' || row.aria2_gid !== null) {
      if (!row || row.status !== 'paused') {
        this.pendingDispatch.delete(downloadId);
      }
      return row ? toDownloadDTO(row) : null;
    }

    const providerId = row.source_provider || 'aiostreams';
    this.dispatchingIds.add(downloadId);
    this.dispatchingProviders.set(downloadId, providerId);
    const sourceHost = this.getPendingHostKey(providerId, entry);
    const dynamicSecrets: string[] = [
      ...(entry.url ? [entry.url] : []),
      ...Object.values(entry.headers ?? {}),
    ];

    try {
      mkdirSync(row.staging_dir, { recursive: true });
      if (!this.engineSettingsSynced) {
        await this.syncEngineSettings({ drainPending: false });
      }
      const rawSettings = getRawSettings(this.db);
      const startNow = this.now();
      this.reserveHostDispatchSlot(sourceHost, startNow);

      let targetUrl: string;
      let targetHeaders: Record<string, string> | undefined = entry.headers;

      if (entry.sourceRef) {
        const providerDef = this.providerRegistry?.get(entry.sourceRef.kind);
        let resolvedRef: {
          url: string;
          headers?: Record<string, string> | null;
          expectedBytes?: number | null;
        };

        if (providerDef?.resolveRef) {
          try {
            // Pass allowWhenDisabled: true so already-queued transfers complete even if toggled off (`V05`)
            resolvedRef = await providerDef.resolveRef(entry.sourceRef, {
              allowWhenDisabled: true,
              download: toDownloadDTO(row),
            });
          } catch (err) {
            if (err instanceof ProviderError) {
              throw new DownloadError(
                err.code,
                err.message,
                err.statusCode === 401 ? 403 : err.statusCode,
                err.details,
              );
            }
            throw err;
          }
        } else {
          const resolver = this.sourceResolverRegistry?.get(entry.sourceRef.kind);
          if (!resolver?.resolveRef) {
            throw new DownloadError(
              'SOURCE_RESOLVER_UNAVAILABLE',
              `No resolver configured for source provider "${entry.sourceRef.kind}"`,
              400,
            );
          }
          resolvedRef = await resolver.resolveRef(entry.sourceRef, toDownloadDTO(row));
        }

        targetUrl = validateHttpUrl(resolvedRef.url);
        targetHeaders = validateProxyHeaders(resolvedRef.headers);
        dynamicSecrets.push(targetUrl, ...Object.values(targetHeaders));

        const resolvedBytes =
          resolvedRef.expectedBytes !== undefined &&
          resolvedRef.expectedBytes !== null &&
          resolvedRef.expectedBytes > 0
            ? resolvedRef.expectedBytes
            : null;
        const prevKnownBytes =
          row.expected_bytes !== null && row.expected_bytes > 0
            ? row.expected_bytes
            : row.total_bytes > 0
              ? row.total_bytes
              : null;

        if (
          entry.allowResume &&
          (prevKnownBytes === null || resolvedBytes === null || resolvedBytes !== prevKnownBytes)
        ) {
          // Fail closed (#77): wipe staging and restart cleanly at 0% whenever remote size is
          // missing/unverifiable or changed since the partial download was created.
          console.warn(
            `[downloader] Download #${downloadId} skipped .aria2 resume on ${providerId} dispatch (prevKnownBytes=${prevKnownBytes}, resolvedBytes=${resolvedBytes}); wiping staging to restart cleanly from 0%`,
          );
          this.cleanupStagingDir(row.staging_dir);
          mkdirSync(row.staging_dir, { recursive: true });
          entry.allowResume = false;
          entry.lastProgressBytes = 0;
          if (resolvedBytes !== null) {
            this.db
              .query(
                'UPDATE downloads SET downloaded_bytes = 0, expected_bytes = ?, total_bytes = ? WHERE id = ?',
              )
              .run(resolvedBytes, resolvedBytes, downloadId);
          } else {
            this.db.query('UPDATE downloads SET downloaded_bytes = 0 WHERE id = ?').run(downloadId);
          }
        } else if (resolvedBytes !== null && row.expected_bytes === null) {
          this.db
            .query(
              'UPDATE downloads SET expected_bytes = ?, total_bytes = CASE WHEN total_bytes = 0 THEN ? ELSE total_bytes END WHERE id = ?',
            )
            .run(resolvedBytes, resolvedBytes, downloadId);
        }
      } else if (entry.url) {
        targetUrl = entry.url;
      } else {
        throw new DownloadError(
          'INVALID_SOURCE_URL',
          'Download has neither sourceUrl nor sourceRef for dispatch',
          400,
        );
      }

      if (this.resolveRedirects && !entry.skipRedirectResolve) {
        try {
          const resolved = await resolveDownloadUrl(targetUrl, {
            headers: targetHeaders,
            fetchFn: this.redirectFetchFn,
            now: this.now,
            secrets: this.collectSecrets(dynamicSecrets),
          });
          targetUrl = resolved.url;
          targetHeaders = resolved.headers;
          dynamicSecrets.push(targetUrl, ...Object.values(targetHeaders ?? {}));
        } catch (err) {
          if (err instanceof DownloadRateLimitError) {
            if (entry.retryCount < this.maxRateLimitRetries) {
              const nextRetryCount = entry.retryCount + 1;
              const backoffMs = this.computeRateLimitBackoffMs(nextRetryCount, err.retryAfterMs);
              this.recordHostCooldown(err.host, backoffMs);
              if (sourceHost && sourceHost !== err.host) {
                this.recordHostCooldown(sourceHost, backoffMs);
              }
              this.pendingDispatch.set(downloadId, {
                ...entry,
                retryCount: nextRetryCount,
                notBeforeMs: this.now() + backoffMs,
              });
              console.warn(
                `[downloader] Download #${downloadId} rate-limited (HTTP 429) on ${err.host}; backing off ${Math.ceil(backoffMs / 1000)}s (attempt ${nextRetryCount}/${this.maxRateLimitRetries})`,
              );
              const current = this.db
                .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
                .get(downloadId);
              return current ? toDownloadDTO(current) : null;
            }

            this.pendingDispatch.delete(downloadId);
            const partialOn429 = this.canPreservePartialStaging(row);
            if (!partialOn429.preserve) {
              this.cleanupStagingDir(row.staging_dir);
            }
            this.markDownloadFailed(row, RATE_LIMIT_FAILED_MESSAGE);
            if (partialOn429.preserve) {
              this.pruneStaleFailedStagingDirs();
            }
            if (options.propagateFatalError) {
              throw new DownloadError('DOWNLOAD_DISPATCH_FAILED', RATE_LIMIT_FAILED_MESSAGE, 502);
            }
            return this.getDownload(downloadId);
          }
          throw err;
        }
      }

      // Re-check row state after async resolution (may have been cancelled or paused)
      const latestBeforeAdd = this.db
        .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
        .get(downloadId);
      if (!latestBeforeAdd || latestBeforeAdd.status !== 'queued') {
        if (!latestBeforeAdd || latestBeforeAdd.status !== 'paused') {
          this.pendingDispatch.delete(downloadId);
          this.cleanupStagingDir(row.staging_dir);
        }
        return latestBeforeAdd ? toDownloadDTO(latestBeforeAdd) : null;
      }

      const providerLimits = this.getProviderLimits(providerId);
      const baseSplit = providerLimits.split ?? rawSettings.downloadSplit;
      const effectiveSplit =
        entry.splitOverride !== undefined
          ? Math.max(1, Math.min(baseSplit, entry.splitOverride))
          : baseSplit;

      const { addUriMaxDownloadLimit, existingActiveCount, providerMaxSpeedBytes } =
        this.computeInitialSpeedLimitForProvider(providerId, downloadId, rawSettings);

      const resumableCheck =
        entry.allowResume === true
          ? this.hasResumableStaging(latestBeforeAdd)
          : { resumable: false, partialBytes: 0, reason: undefined };
      const shouldResume = entry.allowResume === true && resumableCheck.resumable;
      if (entry.allowResume === true && !resumableCheck.resumable) {
        console.warn(
          `[downloader] Download #${downloadId} skipped .aria2 resume on ${providerId} dispatch (${resumableCheck.reason ?? 'no resumable staging'}); starting from 0%`,
        );
      }

      const gid = await this.adapter.addUri({
        url: targetUrl,
        dir: row.staging_dir,
        out: path.basename(row.destination_path),
        headers: targetHeaders,
        split: effectiveSplit,
        maxConnectionPerServer: effectiveSplit,
        ...(shouldResume ? { continue: true } : {}),
        ...(addUriMaxDownloadLimit !== undefined
          ? { maxDownloadLimit: addUriMaxDownloadLimit }
          : {}),
      });

      // V01 / D09: transition freshly dispatched rows to 'downloading' immediately on addUri success
      // so `status = 'queued' AND aria2_gid IS NOT NULL` exclusively marks scheduler-held paused GIDs.
      const now = this.now();
      const txOutcome = withImmediateTx(this.db, () => {
        const updateRes = this.db
          .query(
            "UPDATE downloads SET aria2_gid = ?, status = 'downloading', updated_at = ? WHERE id = ? AND status = 'queued'",
          )
          .run(gid, now, downloadId);
        const current = this.db
          .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
          .get(downloadId);
        return { attached: updateRes.changes > 0, current };
      });

      if (!txOutcome.attached) {
        // Download was cancelled or paused while addUri was in-flight
        void this.adapter.forceRemove(gid).catch(() => {});
        if (!txOutcome.current || txOutcome.current.status !== 'paused') {
          this.pendingDispatch.delete(downloadId);
          this.cleanupStagingDir(row.staging_dir);
        }
        return txOutcome.current ? toDownloadDTO(txOutcome.current) : null;
      }

      const resumeBaseline = shouldResume
        ? Math.max(latestBeforeAdd.downloaded_bytes, entry.lastProgressBytes ?? 0)
        : 0;
      this.pendingDispatch.delete(downloadId);
      this.dispatchedMeta.set(downloadId, {
        url: entry.url,
        sourceRef: entry.sourceRef,
        headers: entry.headers,
        resolvedUrl: targetUrl,
        splitUsed: effectiveSplit,
        retryCount: entry.retryCount,
        totalRetryCount: entry.totalRetryCount ?? 0,
        expiredLinkRetryCount: entry.expiredLinkRetryCount ?? 0,
        lastProgressBytes: resumeBaseline,
        maxObservedCompletedBytes: resumeBaseline,
        ...(resumeBaseline > 0 ? { resumedBaselineBytes: resumeBaseline } : {}),
        skipRedirectResolve: entry.skipRedirectResolve,
        resuming: shouldResume,
        resumeFallbackUsed: entry.resumeFallbackUsed === true,
      });

      // Rebalance all active tasks of this provider after addUri commits (`D04`, `D10`, R09).
      // Always rebalance when the provider has an aggregate cap or peer tasks are active so
      // concurrent same-provider dispatches converge to the exact per-task share.
      if (providerMaxSpeedBytes > 0 || existingActiveCount > 0) {
        await this.rebalanceProviderSpeedLimits(providerId);
      }

      return toDownloadDTO(txOutcome.current!);
    } catch (err) {
      if (
        !options.propagateFatalError &&
        entry.retryCount < this.maxRateLimitRetries &&
        this.isTransientDispatchError(err)
      ) {
        const latestOnTransient = this.db
          .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
          .get(downloadId);
        if (latestOnTransient && latestOnTransient.status === 'queued') {
          const nextRetryCount = entry.retryCount + 1;
          const backoffMs = this.computeRateLimitBackoffMs(nextRetryCount, null);
          this.recordHostCooldown(sourceHost, backoffMs);
          this.pendingDispatch.set(downloadId, {
            ...entry,
            retryCount: nextRetryCount,
            notBeforeMs: this.now() + backoffMs,
          });
          const safeTransient = sanitizeErrorMessage(err, this.collectSecrets(dynamicSecrets));
          console.warn(
            `[downloader] Download #${downloadId} hit transient dispatch error (${safeTransient}); backing off ${Math.ceil(backoffMs / 1000)}s (attempt ${nextRetryCount}/${this.maxRateLimitRetries})`,
          );
          return toDownloadDTO(latestOnTransient);
        }
      }

      this.pendingDispatch.delete(downloadId);
      this.dispatchedMeta.delete(downloadId);
      const latestOnFail = this.db
        .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
        .get(downloadId);
      const partialOnFail =
        latestOnFail && latestOnFail.status !== 'cancelled'
          ? this.canPreservePartialStaging(latestOnFail)
          : { preserve: false, partialBytes: 0 };
      if (!partialOnFail.preserve) {
        this.cleanupStagingDir(row.staging_dir);
      }
      const safeError = sanitizeErrorMessage(err, this.collectSecrets(dynamicSecrets));
      const markedFailed = this.markDownloadFailed(row, safeError);
      if (markedFailed) {
        if (partialOnFail.preserve) {
          this.pruneStaleFailedStagingDirs();
        }
        await this.rebalanceProviderSpeedLimits(providerId);
      }
      if (markedFailed && options.propagateFatalError) {
        if (err instanceof DownloadError) {
          throw new DownloadError(err.code, safeError, err.statusCode, err.details);
        }
        throw new DownloadError('DOWNLOAD_DISPATCH_FAILED', safeError, 502);
      }
      return this.getDownload(downloadId);
    } finally {
      this.dispatchingIds.delete(downloadId);
      this.dispatchingProviders.delete(downloadId);
    }
  }

  /**
   * Dispatches queued downloads (both scheduler-held paused GIDs and undispatched pending entries)
   * up to global and per-provider `maxConcurrentDownloads`, scanning past capped providers
   * so other providers are never starved (`V01`, `R08`).
   */
  async drainPendingDispatches(): Promise<void> {
    if (this.drainingPending) return;
    this.drainingPending = true;

    try {
      const rawSettings = getRawSettings(this.db);
      const maxConcurrent = rawSettings.maxConcurrentDownloads;
      let slots = this.countActiveSlots();
      if (slots.total >= maxConcurrent) return;

      const queuedRows = this.db
        .query<
          {
            id: number;
            source_provider: string;
            aria2_gid: string | null;
            request_id: number | null;
            request_item_id: number | null;
            downloaded_bytes: number;
            total_bytes: number;
          },
          []
        >(
          "SELECT id, source_provider, aria2_gid, request_id, request_item_id, downloaded_bytes, total_bytes FROM downloads WHERE status = 'queued' ORDER BY created_at ASC, id ASC",
        )
        .all();

      for (const row of queuedRows) {
        if (slots.total >= maxConcurrent) break;
        if (this.dispatchingIds.has(row.id)) continue;

        const providerId = row.source_provider || 'aiostreams';
        if (!this.hasCapacityForProvider(slots, providerId, maxConcurrent)) {
          // Never break on per-provider cap — continue so other providers are not starved
          continue;
        }

        if (row.aria2_gid !== null) {
          // Scheduler-held paused GID waiting for a concurrency slot
          try {
            await this.adapter.unpause(row.aria2_gid);
            const now = this.now();
            const outcome = withImmediateTx(this.db, () => {
              const res = this.db
                .query(
                  "UPDATE downloads SET status = 'downloading', updated_at = ? WHERE id = ? AND status = 'queued' AND aria2_gid = ?",
                )
                .run(now, row.id, row.aria2_gid);
              if (res.changes === 0) {
                return { resumed: false, rollups: [] as LinkedRequestRollup[] };
              }
              return {
                resumed: true,
                rollups: this.syncLinkedRequestItemsStatusInTx(
                  row.id,
                  row.request_item_id,
                  'downloading',
                  now,
                ),
              };
            });
            if (outcome.resumed) {
              this.lastDbPersistAt.delete(row.id);
              this.lastSseBroadcastAt.set(row.id, now);
              this.eventBus.emit('download.progress', {
                downloadId: row.id,
                requestId: row.request_id,
                requestItemId: row.request_item_id,
                downloadedBytes: row.downloaded_bytes,
                totalBytes: row.total_bytes,
                speedBytes: 0,
                etaSeconds: null,
              });
              this.emitRequestRollups(outcome.rollups);
              await this.rebalanceProviderSpeedLimits(providerId);
            }
          } catch {
            // Best-effort unpause; will retry on next poll tick
          }
          slots = this.countActiveSlots();
          continue;
        }

        const entry = this.pendingDispatch.get(row.id);
        if (!entry) continue;

        const now = this.now();
        if (entry.notBeforeMs > now) continue;

        const sourceHost = this.getPendingHostKey(providerId, entry);
        if (!this.isHostReady(sourceHost, now)) continue;

        await this.dispatchPendingEntry(row.id, { propagateFatalError: false });
        slots = this.countActiveSlots();
      }
    } finally {
      this.drainingPending = false;
    }
  }

  private registerPendingDispatch(
    row: DownloadRow,
    payload: DispatchDownloadPayload,
  ): PendingDispatchEntry {
    this.dispatchedMeta.delete(row.id);
    const entry: PendingDispatchEntry = {
      ...(payload.url ? { url: payload.url } : {}),
      ...(payload.sourceRef ? { sourceRef: payload.sourceRef } : {}),
      headers: payload.headers,
      notBeforeMs: 0,
      retryCount: 0,
      ...(payload.skipRedirectResolve !== undefined
        ? { skipRedirectResolve: payload.skipRedirectResolve }
        : {}),
      ...(payload.splitOverride !== undefined && payload.splitOverride !== null
        ? { splitOverride: payload.splitOverride }
        : {}),
      ...(payload.allowResume === true ? { allowResume: true } : {}),
      ...(payload.lastProgressBytes !== undefined && payload.lastProgressBytes > 0
        ? { lastProgressBytes: payload.lastProgressBytes }
        : {}),
    };
    this.pendingDispatch.set(row.id, entry);

    this.eventBus.emit('download.queued', {
      downloadId: row.id,
      requestId: row.request_id,
      requestItemId: row.request_item_id,
      title: row.title,
    });
    return entry;
  }

  async dispatchPreparedDownload(
    downloadId: number,
    payload: DispatchDownloadPayload,
  ): Promise<DownloadDTO> {
    const row = this.db
      .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
      .get(downloadId);
    if (!row) {
      throw new DownloadError('NOT_FOUND', 'Download not found', 404);
    }

    const entry = this.registerPendingDispatch(row, payload);
    const rawSettings = getRawSettings(this.db);
    const now = this.now();
    const providerId = row.source_provider || 'aiostreams';
    const sourceHost = this.getPendingHostKey(providerId, entry);
    const slots = this.countActiveSlots();

    if (
      this.hasCapacityForProvider(slots, providerId, rawSettings.maxConcurrentDownloads) &&
      this.isHostReady(sourceHost, now)
    ) {
      const dispatched = await this.dispatchPendingEntry(downloadId, {
        propagateFatalError: true,
      });
      if (dispatched) {
        return dispatched;
      }
    }

    const latest = this.db
      .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
      .get(downloadId);
    return toDownloadDTO(latest ?? row);
  }

  /**
   * Registers ALL batch items into `pendingDispatch` up front, then dispatches available slots
   * with per-item error isolation (`V03`) so a failure on item 1 never strands items 2..N.
   */
  async dispatchPreparedBatch(
    items: ReadonlyArray<{ downloadId: number; payload: DispatchDownloadPayload }>,
  ): Promise<DownloadDTO[]> {
    const registered: Array<{ downloadId: number; row: DownloadRow; entry: PendingDispatchEntry }> =
      [];

    for (const item of items) {
      const row = this.db
        .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
        .get(item.downloadId);
      if (!row) continue;
      const entry = this.registerPendingDispatch(row, item.payload);
      registered.push({ downloadId: item.downloadId, row, entry });
    }

    const rawSettings = getRawSettings(this.db);
    for (const item of registered) {
      const slots = this.countActiveSlots();
      const now = this.now();
      const providerId = item.row.source_provider || 'aiostreams';
      const sourceHost = this.getPendingHostKey(providerId, item.entry);
      if (
        this.hasCapacityForProvider(slots, providerId, rawSettings.maxConcurrentDownloads) &&
        this.isHostReady(sourceHost, now)
      ) {
        await this.dispatchPendingEntry(item.downloadId, {
          propagateFatalError: false,
        });
      }
    }

    return registered.map((item) => {
      const latest = this.db
        .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
        .get(item.downloadId);
      return toDownloadDTO(latest ?? item.row);
    });
  }

  async enqueueDownload(input: EnqueueDownloadInput): Promise<DownloadDTO> {
    const prepared = this.createDownloadRecordInTx(input);
    emitAutoUnhideEvents(
      this.db,
      this.eventBus,
      prepared.linkedRequestUpdates.map((u) => u.rollup),
    );
    const dispatched = await this.dispatchPreparedDownload(prepared.download.id, {
      url: prepared.sourceUrl,
      sourceRef: prepared.sourceRef,
      headers: prepared.headers,
      skipRedirectResolve: prepared.skipRedirectResolve,
      splitOverride: prepared.splitOverride,
    });
    this.emitLinkedRequestUpdates(prepared.linkedRequestUpdates);
    return dispatched;
  }

  async enqueueBatch(inputs: EnqueueDownloadInput[]): Promise<DownloadDTO[]> {
    const preparedList = withImmediateTx(this.db, () => {
      const directGroupTracker: DirectRequestGroupTracker = new Map();
      return inputs.map((input) => this.createDownloadRecordInTx(input, { directGroupTracker }));
    });
    emitAutoUnhideEvents(
      this.db,
      this.eventBus,
      preparedList.flatMap((p) => p.linkedRequestUpdates.map((u) => u.rollup)),
    );

    const allLinkedUpdates = preparedList.flatMap((p) => p.linkedRequestUpdates);
    try {
      return await this.dispatchPreparedBatch(
        preparedList.map((prepared) => ({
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
    } finally {
      this.emitLinkedRequestUpdates(allLinkedUpdates);
    }
  }

  listDownloads(options?: {
    status?: DownloadStatus[];
    sourceProviders?: string[];
    limit?: number;
    offset?: number;
  }): DownloadDTO[] {
    const pageSize = Math.max(1, Math.min(MAX_LEGACY_LIMIT, Math.floor(options?.limit ?? 200)));
    const offset = Math.max(0, Math.floor(options?.offset ?? 0));
    return this.listDownloadsPaginated({
      status: options?.status,
      sourceProviders: options?.sourceProviders,
      page: Math.floor(offset / pageSize) + 1,
      pageSize,
      offset,
    }).downloads;
  }

  listDownloadsPaginated(options?: {
    status?: DownloadStatus[];
    sourceProviders?: string[];
    page?: number;
    pageSize?: number;
    offset?: number;
  }): PaginatedDownloadsResult {
    const pageSize = Math.max(
      1,
      Math.min(MAX_LEGACY_LIMIT, Math.floor(options?.pageSize ?? DEFAULT_PAGE_SIZE)),
    );
    const page = Math.max(1, Math.floor(options?.page ?? 1));
    const offset =
      options?.offset !== undefined
        ? Math.max(0, Math.floor(options.offset))
        : (page - 1) * pageSize;
    const statuses = options?.status && options.status.length > 0 ? options.status : null;
    const sourceProviders =
      options?.sourceProviders && options.sourceProviders.length > 0
        ? options.sourceProviders
        : null;

    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (sourceProviders) {
      clauses.push(`source_provider IN (${sourceProviders.map(() => '?').join(', ')})`);
      params.push(...sourceProviders);
    }
    if (statuses) {
      clauses.push(`status IN (${statuses.map(() => '?').join(', ')})`);
      params.push(...statuses);
    }

    const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

    const countRow = this.db
      .query<{ count: number }, (string | number)[]>(
        `SELECT COUNT(*) AS count FROM downloads ${whereClause}`,
      )
      .get(...params);
    const total = Number(countRow?.count ?? 0);

    const rows = this.db
      .query<DownloadRow, (string | number)[]>(
        `SELECT * FROM downloads ${whereClause} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, pageSize, offset);

    return {
      downloads: rows.map(toDownloadDTO),
      pagination: buildPaginationMeta(page, pageSize, total),
    };
  }

  getDownload(downloadId: number): DownloadDTO | null {
    const row = this.db
      .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
      .get(downloadId);
    return row ? toDownloadDTO(row) : null;
  }

  /**
   * Returns the saved show/title-level destination & naming preferences (persisted in
   * `title_download_preferences`, falling back to legacy `downloads` history rows).
   */
  getLastDestinationForTitle(mediaType: MediaType, imdbId: string): LastDestinationInfo | null {
    const trimmedImdb = imdbId.trim();
    if (!trimmedImdb) return null;

    // 1. Authoritative per-title preference row (survives clearing download history)
    const pref = this.db
      .query<TitleDownloadPreferenceRow, [MediaType, string]>(
        `SELECT * FROM title_download_preferences
         WHERE media_type = ? AND LOWER(imdb_id) = LOWER(?)`,
      )
      .get(mediaType, trimmedImdb);

    const effectiveRoots = this.getEffectiveMediaRoots();

    if (pref?.destination_base_dir) {
      try {
        const verified = resolveSafeMediaPath(pref.destination_base_dir, effectiveRoots);
        return {
          destinationBaseDir: verified.resolvedPath,
          useJellyfinNaming: pref.use_jellyfin_naming === 1,
          smartNaming: mediaType === 'series' ? pref.smart_naming === 1 : false,
          updatedAt: pref.updated_at,
        };
      } catch {
        // Configured mount root may have changed; fall through to download history
      }
    }

    // 2. Fallback to historical downloads rows (for shows downloaded before preferences table existed)
    const rows = this.db
      .query<
        Pick<
          DownloadRow,
          | 'destination_base_dir'
          | 'destination_path'
          | 'jellyfin_naming'
          | 'media_type'
          | 'updated_at'
          | 'source_fingerprint_json'
        >,
        [MediaType, string]
      >(
        `SELECT destination_base_dir, destination_path, jellyfin_naming, media_type, updated_at, source_fingerprint_json
         FROM downloads
         WHERE media_type = ?
           AND LOWER(imdb_id) = LOWER(?)
           AND status != 'cancelled'
         ORDER BY created_at DESC, id DESC
         LIMIT 20`,
      )
      .all(mediaType, trimmedImdb);

    for (const row of rows) {
      if (extractDownloadProvenance(row.source_fingerprint_json).fileRole === 'uncategorized') {
        continue;
      }
      const useJellyfinNaming = row.jellyfin_naming === 1;
      let candidateBaseDir = row.destination_base_dir?.trim() || null;

      if (!candidateBaseDir && row.destination_path) {
        if (useJellyfinNaming) {
          // Series: <baseDir>/<Title (Year)>/Season XX/<file>; Movie: <baseDir>/<Title (Year)>/<file>
          const parent1 = path.dirname(row.destination_path);
          const parent2 = path.dirname(parent1);
          candidateBaseDir = row.media_type === 'series' ? path.dirname(parent2) : parent2;
        } else {
          candidateBaseDir = path.dirname(row.destination_path);
        }
      }

      if (!candidateBaseDir) continue;

      try {
        const verified = resolveSafeMediaPath(candidateBaseDir, effectiveRoots);
        return {
          destinationBaseDir: verified.resolvedPath,
          useJellyfinNaming,
          smartNaming: mediaType === 'series',
          updatedAt: row.updated_at,
        };
      } catch {
        // Previous mount root may no longer be configured; check older rows or fall back to defaults
        continue;
      }
    }

    return null;
  }

  async pauseDownload(downloadId: number): Promise<DownloadDTO> {
    const row = this.db
      .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
      .get(downloadId);
    if (!row) {
      throw new DownloadError('NOT_FOUND', 'Download not found', 404);
    }
    if (row.status !== 'queued' && row.status !== 'downloading') {
      throw new DownloadError(
        'INVALID_STATE',
        `Cannot pause download in "${row.status}" state`,
        409,
      );
    }

    const wasDownloading = row.status === 'downloading' && Boolean(row.aria2_gid);
    if (row.aria2_gid) {
      await this.adapter.pause(row.aria2_gid);
    }

    const now = this.now();
    const updated = withImmediateTx(this.db, () => {
      this.db
        .query(
          `UPDATE downloads
           SET status = 'paused', speed_bytes = 0, eta_seconds = NULL, updated_at = ?
           WHERE id = ?`,
        )
        .run(now, downloadId);
      return this.db
        .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
        .get(downloadId)!;
    });

    // V03: pausing an active download frees a slot and increases peer shares
    if (wasDownloading) {
      await this.rebalanceProviderSpeedLimits(row.source_provider || 'aiostreams');
      await this.drainPendingDispatches();
    }

    return toDownloadDTO(updated);
  }

  async resumeDownload(downloadId: number): Promise<DownloadDTO> {
    const row = this.db
      .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
      .get(downloadId);
    if (!row) {
      throw new DownloadError('NOT_FOUND', 'Download not found', 404);
    }
    if (row.status !== 'paused') {
      throw new DownloadError(
        'INVALID_STATE',
        `Cannot resume download in "${row.status}" state`,
        409,
      );
    }

    const providerId = row.source_provider || 'aiostreams';

    if (!row.aria2_gid) {
      if (this.pendingDispatch.has(downloadId)) {
        const now = this.now();
        withImmediateTx(this.db, () => {
          this.db
            .query("UPDATE downloads SET status = 'queued', updated_at = ? WHERE id = ?")
            .run(now, downloadId);
        });
        await this.drainPendingDispatches();
        const latest = this.db
          .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
          .get(downloadId)!;
        return toDownloadDTO(latest);
      }
      throw new DownloadError(
        'NO_ACTIVE_GID',
        'Download has no active engine handle; use retry with a fresh URL',
        409,
      );
    }

    const rawSettings = getRawSettings(this.db);
    const slots = this.countActiveSlots();
    const hasCapacity = this.hasCapacityForProvider(
      slots,
      providerId,
      rawSettings.maxConcurrentDownloads,
    );

    if (!hasCapacity) {
      // D09 / Proof 3: hold paused GID in DB 'queued' state until a global & per-provider slot opens
      const now = this.now();
      const { queued, rollups } = withImmediateTx(this.db, () => {
        this.db
          .query(
            "UPDATE downloads SET status = 'queued', speed_bytes = 0, eta_seconds = NULL, updated_at = ? WHERE id = ?",
          )
          .run(now, downloadId);
        const computedRollups = this.syncLinkedRequestItemsStatusInTx(
          downloadId,
          row.request_item_id,
          'queued',
          now,
        );
        const latest = this.db
          .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
          .get(downloadId)!;
        return { queued: latest, rollups: computedRollups };
      });
      this.lastDbPersistAt.delete(downloadId);
      this.lastSseBroadcastAt.delete(downloadId);
      this.eventBus.emit('download.queued', {
        downloadId: queued.id,
        requestId: queued.request_id,
        requestItemId: queued.request_item_id,
        title: queued.title,
      });
      this.emitRequestRollups(rollups);
      return toDownloadDTO(queued);
    }

    await this.adapter.unpause(row.aria2_gid);

    const now = this.now();
    const { updated, rollups } = withImmediateTx(this.db, () => {
      this.db
        .query("UPDATE downloads SET status = 'downloading', updated_at = ? WHERE id = ?")
        .run(now, downloadId);
      const computedRollups = this.syncLinkedRequestItemsStatusInTx(
        downloadId,
        row.request_item_id,
        'downloading',
        now,
      );
      const latest = this.db
        .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
        .get(downloadId)!;
      return { updated: latest, rollups: computedRollups };
    });
    this.lastDbPersistAt.delete(downloadId);
    this.lastSseBroadcastAt.delete(downloadId);
    this.emitRequestRollups(rollups);

    await this.rebalanceProviderSpeedLimits(providerId);

    return toDownloadDTO(updated);
  }

  async cancelDownload(
    downloadId: number,
    options?: { skipRequestItemUpdate?: boolean },
  ): Promise<DownloadDTO> {
    const row = this.db
      .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
      .get(downloadId);
    if (!row) {
      throw new DownloadError('NOT_FOUND', 'Download not found', 404);
    }
    if (row.status === 'completed' || row.status === 'cancelled') {
      throw new DownloadError(
        'INVALID_STATE',
        `Cannot cancel download in "${row.status}" state`,
        409,
      );
    }

    this.pendingDispatch.delete(downloadId);
    this.dispatchedMeta.delete(downloadId);

    const hadEngineGid = Boolean(row.aria2_gid);
    if (row.aria2_gid) {
      try {
        await this.adapter.forceRemove(row.aria2_gid);
      } catch {
        // Best-effort engine stop; proceed with staging cleanup and DB cancellation
      }
    }

    this.cleanupStagingDir(row.staging_dir);
    cleanupStagedSubtitles(
      this.getMediaRootsForRow(row.destination_root),
      downloadId,
      row.destination_root,
    );
    this.lastSseBroadcastAt.delete(downloadId);
    this.lastDbPersistAt.delete(downloadId);

    const now = this.now();
    const outcome = withImmediateTx(this.db, () => {
      this.db
        .query(
          `UPDATE downloads
           SET status = 'cancelled', aria2_gid = NULL, speed_bytes = 0, eta_seconds = NULL, updated_at = ?
           WHERE id = ?`,
        )
        .run(now, downloadId);

      this.db
        .query("DELETE FROM download_subtitles WHERE download_id = ? AND status = 'staged'")
        .run(downloadId);

      // If this cancelled video download wrote the current show preference (e.g. accidental wrong folder),
      // revert the preference to the prior non-cancelled video download (or clear if none exist).
      const cancelledFileRole = extractDownloadProvenance(row.source_fingerprint_json).fileRole;
      const currentPref =
        cancelledFileRole === 'uncategorized'
          ? null
          : this.db
              .query<TitleDownloadPreferenceRow, [MediaType, string]>(
                'SELECT * FROM title_download_preferences WHERE media_type = ? AND LOWER(imdb_id) = LOWER(?)',
              )
              .get(row.media_type, row.imdb_id);
      if (currentPref && currentPref.updated_at <= row.created_at) {
        const priorCandidates = this.db
          .query<
            Pick<
              DownloadRow,
              | 'destination_base_dir'
              | 'destination_path'
              | 'jellyfin_naming'
              | 'media_type'
              | 'created_at'
              | 'source_fingerprint_json'
            >,
            [MediaType, string, number]
          >(
            `SELECT destination_base_dir, destination_path, jellyfin_naming, media_type, created_at, source_fingerprint_json
             FROM downloads
             WHERE media_type = ?
               AND LOWER(imdb_id) = LOWER(?)
               AND id != ?
               AND status != 'cancelled'
             ORDER BY created_at DESC, id DESC
             LIMIT 20`,
          )
          .all(row.media_type, row.imdb_id, downloadId);
        const prior = priorCandidates.find(
          (candidate) =>
            extractDownloadProvenance(candidate.source_fingerprint_json).fileRole !==
            'uncategorized',
        );

        if (prior?.destination_base_dir) {
          this.db
            .query(
              `UPDATE title_download_preferences
               SET destination_base_dir = ?, use_jellyfin_naming = ?, updated_at = ?
               WHERE media_type = ? AND LOWER(imdb_id) = LOWER(?)`,
            )
            .run(
              prior.destination_base_dir,
              prior.jellyfin_naming,
              prior.created_at,
              row.media_type,
              row.imdb_id,
            );
        } else if (!prior) {
          this.db
            .query(
              'DELETE FROM title_download_preferences WHERE media_type = ? AND LOWER(imdb_id) = LOWER(?)',
            )
            .run(row.media_type, row.imdb_id);
        }
      }

      let requestRollups: LinkedRequestRollup[] = [];
      if (!options?.skipRequestItemUpdate) {
        const linkedItems = this.getLinkedRequestItemsInTx(downloadId, row.request_item_id);
        const originByReqId = this.getRequestOriginsInTx(
          linkedItems.map((item) => item.request_id),
        );
        const affectedRequestIds = new Set<number>();
        for (const item of linkedItems) {
          if (item.status === 'queued' || item.status === 'downloading') {
            const nextItemStatus =
              originByReqId.get(item.request_id) === 'direct' ? 'cancelled' : 'pending';
            this.db
              .query(
                `UPDATE request_items
                 SET status = ?, download_id = NULL, updated_at = ?
                 WHERE id = ?`,
              )
              .run(nextItemStatus, now, item.id);
            affectedRequestIds.add(item.request_id);
          }
        }
        requestRollups = this.recomputeRequestIdsInTx(affectedRequestIds, now);
      }

      const updated = this.db
        .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
        .get(downloadId)!;
      return { updated, requestRollups };
    });

    this.eventBus.emit('download.cancelled', {
      downloadId: outcome.updated.id,
      requestId: outcome.updated.request_id,
      requestItemId: outcome.updated.request_item_id,
    });

    this.emitRequestRollups(outcome.requestRollups);

    if (hadEngineGid || row.status === 'downloading') {
      await this.rebalanceProviderSpeedLimits(row.source_provider || 'aiostreams');
      await this.drainPendingDispatches();
    }

    return toDownloadDTO(outcome.updated);
  }

  async retryDownload(downloadId: number, input: RetryDownloadInput = {}): Promise<DownloadDTO> {
    const row = this.db
      .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
      .get(downloadId);
    if (!row) {
      throw new DownloadError('NOT_FOUND', 'Download not found', 404);
    }
    if (row.status !== 'failed' && row.status !== 'cancelled') {
      throw new DownloadError(
        'INVALID_STATE',
        `Only failed or cancelled downloads can be retried (current: "${row.status}")`,
        409,
      );
    }

    const rowProvider =
      typeof row.source_provider === 'string' && row.source_provider.trim().length > 0
        ? row.source_provider.trim()
        : undefined;
    const provenance = extractDownloadProvenance(row.source_fingerprint_json, rowProvider);
    const sourceProvider = rowProvider ?? provenance.sourceProvider;
    const providerDef = this.providerRegistry?.get(sourceProvider);

    if (this.providerRegistry) {
      if (!providerDef) {
        throw new DownloadError(
          'UNKNOWN_PROVIDER',
          `Unknown fulfillment provider "${sourceProvider}"`,
          400,
        );
      }
      if (!this.providerRegistry.isEnabled(this.db, providerDef.id)) {
        throw new DownloadError(
          'PROVIDER_DISABLED',
          `Provider "${providerDef.displayName}" is disabled`,
          400,
        );
      }
    }

    const isUncategorized = provenance.fileRole === 'uncategorized';
    const effectiveSkipRedirectResolve =
      input.skipRedirectResolve ?? provenance.skipRedirectResolve;
    const effectiveSplitOverride =
      input.splitOverride !== undefined ? input.splitOverride : provenance.splitOverride;

    let dispatchPayload: DispatchDownloadPayload;
    let redactedUrl: string;
    const explicitReplacementUrlProvided = Boolean(input.url && input.url.trim().length > 0);
    let freshVerifiedExpectedBytes: number | null =
      explicitReplacementUrlProvided &&
      input.expectedBytes !== undefined &&
      input.expectedBytes !== null &&
      input.expectedBytes > 0
        ? input.expectedBytes
        : null;
    let expectedBytes = input.expectedBytes ?? row.expected_bytes;

    if (explicitReplacementUrlProvided) {
      const freshUrl = validateHttpUrl(input.url!);
      let freshHeaders: Record<string, string>;
      try {
        freshHeaders = validateProxyHeaders(input.headers);
      } catch (err) {
        throw new DownloadError(
          'INVALID_HEADERS',
          err instanceof Error ? err.message : 'Invalid request headers',
          400,
        );
      }
      redactedUrl = redactSecrets(freshUrl, this.collectSecrets());
      dispatchPayload = {
        url: freshUrl,
        headers: freshHeaders,
        skipRedirectResolve: effectiveSkipRedirectResolve,
        splitOverride: effectiveSplitOverride,
      };
    } else if (providerDef) {
      if (providerDef.retryStrategy === 'auto_resolve_ref') {
        if (!providerDef.buildRetrySourceRef) {
          throw new DownloadError(
            'SOURCE_RESOLVER_UNAVAILABLE',
            `Provider "${providerDef.displayName}" cannot build a retry reference`,
            400,
          );
        }
        try {
          const builtRef = providerDef.buildRetrySourceRef(provenance);
          if (!builtRef) {
            throw new DownloadError(
              'SOURCE_REF_MISSING',
              `Download is missing its ${providerDef.displayName} path and cannot be retried automatically`,
              400,
            );
          }
          redactedUrl = builtRef.redactedUrl;
          dispatchPayload = {
            sourceRef: builtRef.sourceRef,
            headers: {},
            skipRedirectResolve: effectiveSkipRedirectResolve,
            splitOverride: effectiveSplitOverride,
          };
        } catch (err) {
          if (err instanceof ProviderError) {
            throw new DownloadError(
              err.code,
              err.message,
              err.statusCode === 401 ? 403 : err.statusCode,
              err.details,
            );
          }
          throw err;
        }
      } else if (providerDef.retryStrategy === 'fresh_url_required') {
        throw new DownloadError(
          'FRESH_URL_REQUIRED',
          `A fresh download URL is required to retry a ${providerDef.displayName} download`,
          400,
        );
      } else {
        const retryResolver =
          providerDef.resolveRetry ??
          this.sourceResolverRegistry?.get(sourceProvider)?.resolveRetry ??
          this.resolveFreshStreamUrl;
        if (!retryResolver) {
          throw new DownloadError(
            'FRESH_URL_REQUIRED',
            'A fresh stream URL is required to retry this download',
            400,
          );
        }
        let resolved: ResolvedFreshStream | null;
        try {
          resolved = await retryResolver(toDownloadDTO(row));
        } catch (err) {
          if (err instanceof ProviderError) {
            throw new DownloadError(
              err.code,
              err.message,
              err.statusCode === 401 ? 403 : err.statusCode,
              err.details,
            );
          }
          throw err;
        }
        if (!resolved || !resolved.url) {
          throw new DownloadError(
            'FRESH_URL_UNAVAILABLE',
            'Could not resolve a fresh stream URL for retry',
            400,
          );
        }
        const freshUrl = validateHttpUrl(resolved.url);
        const freshHeaders = validateProxyHeaders(resolved.headers);
        if (resolved.expectedBytes !== undefined) {
          expectedBytes = resolved.expectedBytes;
          freshVerifiedExpectedBytes =
            resolved.expectedBytes !== null && resolved.expectedBytes > 0
              ? resolved.expectedBytes
              : null;
        }
        redactedUrl = redactSecrets(freshUrl, this.collectSecrets());
        dispatchPayload = {
          url: freshUrl,
          headers: freshHeaders,
          skipRedirectResolve: effectiveSkipRedirectResolve,
          splitOverride: effectiveSplitOverride,
        };
      }
    } else if (sourceProvider === 'openlist') {
      if (!provenance.openlistPath) {
        throw new DownloadError(
          'OPENLIST_PATH_MISSING',
          'OpenList download is missing its logical path and cannot be retried automatically',
          400,
        );
      }
      let canonicalPath: string;
      try {
        canonicalPath = normalizeOpenListPath(provenance.openlistPath);
      } catch (err) {
        if (err instanceof OpenListError) {
          throw new DownloadError(
            err.code,
            err.message,
            err.statusCode === 401 ? 403 : err.statusCode,
          );
        }
        throw err;
      }
      redactedUrl = `openlist:${canonicalPath}`;
      dispatchPayload = {
        sourceRef: { kind: 'openlist', path: canonicalPath },
        headers: {},
        skipRedirectResolve: effectiveSkipRedirectResolve,
        splitOverride: effectiveSplitOverride,
      };
    } else if (sourceProvider === 'direct_url') {
      throw new DownloadError(
        'FRESH_URL_REQUIRED',
        'A fresh download URL is required to retry a direct URL download',
        400,
      );
    } else {
      const retryResolver =
        this.sourceResolverRegistry?.get(sourceProvider)?.resolveRetry ??
        this.resolveFreshStreamUrl;
      if (!retryResolver) {
        throw new DownloadError(
          'FRESH_URL_REQUIRED',
          'A fresh stream URL is required to retry this download',
          400,
        );
      }
      const resolved = await retryResolver(toDownloadDTO(row));
      if (!resolved || !resolved.url) {
        throw new DownloadError(
          'FRESH_URL_UNAVAILABLE',
          'Could not resolve a fresh stream URL for retry',
          400,
        );
      }
      const freshUrl = validateHttpUrl(resolved.url);
      const freshHeaders = validateProxyHeaders(resolved.headers);
      if (resolved.expectedBytes !== undefined) {
        expectedBytes = resolved.expectedBytes;
        freshVerifiedExpectedBytes =
          resolved.expectedBytes !== null && resolved.expectedBytes > 0
            ? resolved.expectedBytes
            : null;
      }
      redactedUrl = redactSecrets(freshUrl, this.collectSecrets());
      dispatchPayload = {
        url: freshUrl,
        headers: freshHeaders,
        skipRedirectResolve: effectiveSkipRedirectResolve,
        splitOverride: effectiveSplitOverride,
      };
    }

    // Re-validate destination confinement and collision before clean restart
    const collisionPolicy: CollisionPolicy = input.collisionPolicy ?? row.collision_policy;
    let nextDestPath: string;
    try {
      const verified = resolveSafeMediaPath(row.destination_path, this.getEffectiveMediaRoots(), {
        rejectSymlinkLeaf: true,
      });
      const reserved = this.getActiveReservedDestinationPaths(downloadId);
      const checked = checkDestinationCollision(verified.resolvedPath, collisionPolicy, reserved);
      nextDestPath = checked.targetPath;
    } catch (err) {
      if (err instanceof FilesystemError) {
        throw new DownloadError(err.code, err.message, err.statusCode, err.details);
      }
      throw err;
    }

    // Preserve partial .aria2 staging on safe same-file retries of failed downloads (#77);
    // otherwise wipe staging cleanly (never blind --continue across changed/cancelled files).
    const resumeDecision = this.evaluateFailedDownloadRetryResume(
      row,
      sourceProvider,
      nextDestPath,
      freshVerifiedExpectedBytes,
      explicitReplacementUrlProvided,
      input.resumePartial === true,
    );
    const canResumeOnRetry = resumeDecision.canResume;
    if (canResumeOnRetry) {
      dispatchPayload.allowResume = true;
      dispatchPayload.lastProgressBytes = row.downloaded_bytes;
    } else {
      if (row.status === 'failed' && resumeDecision.reason) {
        console.warn(
          `[downloader] Download #${downloadId} manual retry (${sourceProvider}) starting from 0%: ${resumeDecision.reason}`,
        );
      }
      this.cleanupStagingDir(row.staging_dir);
      mkdirSync(row.staging_dir, { recursive: true });
    }
    const nextDownloadedBytes = canResumeOnRetry ? row.downloaded_bytes : 0;
    const nextTotalBytes = canResumeOnRetry
      ? row.total_bytes > 0
        ? row.total_bytes
        : (expectedBytes ?? 0)
      : (expectedBytes ?? 0);

    const now = this.now();
    // Preserve server-owned provenance keys across retries (`V06`)
    const mergedFingerprint = mergeFingerprintPreservingProvenance(
      row.source_fingerprint_json,
      input.sourceFingerprint,
      {
        skipRedirectResolve: input.skipRedirectResolve,
        splitOverride: input.splitOverride,
        fallbackProvider: sourceProvider,
      },
    );
    const fingerprintJson = mergedFingerprint ? JSON.stringify(mergedFingerprint) : null;

    const retryLinkedRollups = withImmediateTx(this.db, () => {
      const itemsToLink = new Map<number, number>();
      let nextRequestId = isUncategorized ? null : row.request_id;
      let nextRequestItemId = isUncategorized ? null : row.request_item_id;

      // Uncategorized downloads stay completely isolated from requests on retry (`V02`)
      if (!isUncategorized) {
        const allLinked = this.getLinkedRequestItemsInTx(downloadId, row.request_item_id);
        const originByReqId = this.getRequestOriginsInTx(allLinked.map((item) => item.request_id));
        const existingLinked = allLinked.filter(
          (item) =>
            item.status === 'pending' ||
            item.status === 'failed' ||
            (item.status === 'cancelled' && originByReqId.get(item.request_id) === 'direct'),
        );
        const matchingItems = this.findMatchingActionableRequestItemsInTx(
          row.media_type,
          row.imdb_id,
          row.season_key,
          row.episode_key,
        );

        for (const item of existingLinked) {
          itemsToLink.set(item.id, item.request_id);
        }
        for (const item of matchingItems) {
          itemsToLink.set(item.id, item.request_id);
        }

        if (nextRequestItemId == null && itemsToLink.size > 0) {
          const first = itemsToLink.entries().next().value as [number, number];
          nextRequestItemId = first[0];
          nextRequestId = first[1];
        }
      }

      this.db
        .query(
          `UPDATE downloads
           SET request_id = ?, request_item_id = ?,
               status = 'queued', aria2_gid = NULL, source_url_redacted = ?, source_fingerprint_json = ?, source_provider = ?,
               destination_path = ?, collision_policy = ?, expected_bytes = ?,
               downloaded_bytes = ?, total_bytes = ?, speed_bytes = 0, eta_seconds = NULL,
               error_message = NULL, completed_at = NULL, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextRequestId,
          nextRequestItemId,
          redactedUrl,
          fingerprintJson,
          sourceProvider,
          nextDestPath,
          collisionPolicy,
          expectedBytes ?? null,
          nextDownloadedBytes,
          nextTotalBytes,
          now,
          downloadId,
        );

      const affectedRequestIds = new Set<number>();
      for (const [itemId, reqId] of itemsToLink.entries()) {
        this.db
          .query(
            `UPDATE request_items
             SET status = 'queued',
                 download_id = ?,
                 fulfillment_method = 'download',
                 resolved_at = NULL,
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(downloadId, now, itemId);
        affectedRequestIds.add(reqId);
      }

      return this.recomputeRequestIdsInTx(affectedRequestIds, now);
    });

    emitAutoUnhideEvents(this.db, this.eventBus, retryLinkedRollups);

    const dispatched = await this.dispatchPreparedDownload(downloadId, dispatchPayload);
    this.emitRequestRollups(retryLinkedRollups, { emitAutoUnhide: false });
    return dispatched;
  }

  deleteDownloadHistory(downloadId: number): boolean {
    const row = this.db
      .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
      .get(downloadId);
    if (!row) {
      return false;
    }

    if (!TERMINAL_DOWNLOAD_STATUSES.includes(row.status)) {
      throw new DownloadError(
        'CANNOT_DELETE_ACTIVE',
        `Cannot delete active download in "${row.status}" state; cancel it first`,
        409,
      );
    }

    cleanupStagedSubtitles(
      this.getMediaRootsForRow(row.destination_root),
      downloadId,
      row.destination_root,
    );

    // Clean any preserved partial staging dir when deleting a failed history entry (#77)
    // — NEVER touches final media files in media roots!
    if (this.isExpectedStagingPath(row)) {
      this.cleanupStagingDir(row.staging_dir);
    }

    // History-only DB delete — NEVER touches final media files in media roots!
    const result = this.db.query('DELETE FROM downloads WHERE id = ?').run(downloadId);
    return result.changes > 0;
  }

  async pollOnce(): Promise<void> {
    const activeRows = this.db
      .query<DownloadRow, []>(
        "SELECT * FROM downloads WHERE status IN ('queued', 'downloading', 'paused') ORDER BY id ASC",
      )
      .all();

    if (!this.engineSettingsSynced && activeRows.length > 0) {
      await this.syncEngineSettings();
    }

    const providersToRebalance = new Set<string>();

    for (const row of activeRows) {
      if (this.finalizingIds.has(row.id)) continue;
      if (!row.aria2_gid) continue;

      const rowProviderId = row.source_provider || 'aiostreams';

      let taskStatus: DownloadTaskStatus | null;
      try {
        taskStatus = await this.adapter.tellStatus(row.aria2_gid);
      } catch {
        // Transient RPC error — wait for next poll tick
        continue;
      }

      if (!taskStatus) {
        // GID missing in aria2: check if a valid completed file already sits in staging
        const check = this.validateStagedForRow(row);
        if (check.ok) {
          await this.finalizeDownload(row);
        } else {
          const partial = this.canPreservePartialStaging(row);
          if (!partial.preserve) {
            this.cleanupStagingDir(row.staging_dir);
          }
          this.markDownloadFailed(
            row,
            partial.preserve
              ? 'Download session was lost in download engine; retry to resume from partial file'
              : 'Download session was lost in download engine; retry required',
            partial.preserve ? { downloadedBytes: partial.partialBytes } : undefined,
          );
          if (partial.preserve) {
            this.pruneStaleFailedStagingDirs();
          }
          providersToRebalance.add(rowProviderId);
        }
        continue;
      }

      const now = this.now();

      if (taskStatus.status === 'complete') {
        await this.finalizeDownload(row);
        continue;
      }

      if (taskStatus.status === 'error') {
        const meta = this.dispatchedMeta.get(row.id);
        const observedCompleted = Math.max(
          taskStatus.completedLength,
          meta?.maxObservedCompletedBytes ?? 0,
        );

        // #77: One-shot clean fallback if resuming a mismatched/corrupt .aria2 control file
        // or a server that rejects Range resume (code 8) fails.
        if (meta?.resuming && !meta.resumeFallbackUsed && isAria2ResumeMismatchError(taskStatus)) {
          if (row.aria2_gid) {
            void this.adapter.forceRemove(row.aria2_gid).catch(() => {});
          }
          this.cleanupStagingDir(row.staging_dir);
          this.dispatchedMeta.delete(row.id);

          const fallbackOutcome = withImmediateTx(this.db, () => {
            const res = this.db
              .query(
                `UPDATE downloads
                 SET status = 'queued', aria2_gid = NULL, downloaded_bytes = 0,
                     speed_bytes = 0, eta_seconds = NULL, error_message = NULL, updated_at = ?
                 WHERE id = ? AND status IN ('queued', 'downloading')`,
              )
              .run(now, row.id);
            if (res.changes === 0) {
              return { changed: false, rollups: [] as LinkedRequestRollup[] };
            }
            return {
              changed: true,
              rollups: this.syncLinkedRequestItemsStatusInTx(
                row.id,
                row.request_item_id,
                'queued',
                now,
              ),
            };
          });

          if (fallbackOutcome.changed) {
            this.pendingDispatch.set(row.id, {
              ...(meta.url ? { url: meta.url } : {}),
              ...(meta.sourceRef ? { sourceRef: meta.sourceRef } : {}),
              headers: meta.headers,
              notBeforeMs: 0,
              retryCount: meta.retryCount,
              totalRetryCount: meta.totalRetryCount,
              expiredLinkRetryCount: meta.expiredLinkRetryCount,
              lastProgressBytes: 0,
              splitOverride: taskStatus.errorCode === '8' ? 1 : meta.splitUsed,
              skipRedirectResolve: meta.skipRedirectResolve,
              allowResume: false,
              resumeFallbackUsed: true,
            });
            this.lastDbPersistAt.delete(row.id);
            this.lastSseBroadcastAt.delete(row.id);
            this.eventBus.emit('download.queued', {
              downloadId: row.id,
              requestId: row.request_id,
              requestItemId: row.request_item_id,
              title: row.title,
            });
            this.emitRequestRollups(fallbackOutcome.rollups);
          }
          providersToRebalance.add(rowProviderId);

          console.warn(
            `[downloader] Download #${row.id} failed .aria2 resume check (${taskStatus.errorMessage || taskStatus.errorCode}); wiped staging and restarting cleanly from 0%`,
          );
          continue;
        }

        // #78 + hotfix: Auto-retry transient HTTP 429, 5xx (500/502/503/504), Got EOF, network drops,
        // and expired signed links (401/403/410/code 24) for auto_resolve_ref providers (e.g. OpenList)
        // with progress-based consecutive budget reset, 429-only split step-down, fresh URL resolution,
        // and `.aria2` partial resume (#77).
        const transientKind = classifyAria2TransientError(taskStatus);
        const rateLimited = transientKind === 'rate_limit';
        const expiredLinkRefresh =
          transientKind === null && Boolean(meta?.sourceRef) && isAria2ExpiredLinkError(taskStatus);

        const prevProgressBytes = meta?.lastProgressBytes ?? 0;
        const madeProgress = observedCompleted > prevProgressBytes;
        const baseRetryCount = madeProgress ? 0 : (meta?.retryCount ?? 0);
        const baseExpiredLinkCount = madeProgress ? 0 : (meta?.expiredLinkRetryCount ?? 0);
        const currentTotalRetries = meta?.totalRetryCount ?? 0;

        const canAutoRetryTransient =
          transientKind !== null &&
          this.maxRateLimitRetries > 0 &&
          baseRetryCount < this.maxRateLimitRetries &&
          currentTotalRetries < this.maxTotalTransientRetries;
        const canAutoRefreshExpired =
          expiredLinkRefresh &&
          this.maxExpiredLinkRetries > 0 &&
          baseExpiredLinkCount < this.maxExpiredLinkRetries &&
          currentTotalRetries < this.maxTotalTransientRetries;

        if (meta && (canAutoRetryTransient || canAutoRefreshExpired)) {
          if (row.aria2_gid) {
            void this.adapter.forceRemove(row.aria2_gid).catch(() => {});
          }
          const partial = this.canPreservePartialStaging(row, observedCompleted);
          if (!partial.preserve) {
            if (observedCompleted > 0 || row.downloaded_bytes > 0) {
              console.warn(
                `[downloader] Download #${row.id} could not preserve .aria2 staging on auto-retry (${partial.reason ?? 'unknown'}); next attempt will start from 0%`,
              );
            }
            this.cleanupStagingDir(row.staging_dir);
          }
          this.dispatchedMeta.delete(row.id);

          const nextRetryCount = canAutoRetryTransient ? baseRetryCount + 1 : baseRetryCount;
          const nextExpiredLinkCount = canAutoRefreshExpired
            ? baseExpiredLinkCount + 1
            : baseExpiredLinkCount;
          const nextTotalRetryCount = currentTotalRetries + 1;
          const backoffAttempt = canAutoRefreshExpired ? nextExpiredLinkCount : nextRetryCount;
          const backoffMs = this.computeRateLimitBackoffMs(backoffAttempt, null);
          // Only halve connection count on explicit HTTP 429 rate limits; preserve split on
          // EOF/5xx/network/expired-link drops so throttled cloud drives stay fast.
          const nextSplit = rateLimited
            ? Math.max(1, Math.floor(meta.splitUsed / 2))
            : meta.splitUsed;
          const sourceHost = this.getPendingHostKey(rowProviderId, meta);
          const resolvedHost = extractHostname(meta.resolvedUrl);
          this.recordHostCooldown(sourceHost, backoffMs);
          if (resolvedHost && resolvedHost !== sourceHost) {
            this.recordHostCooldown(resolvedHost, backoffMs);
          }

          const nextTotalBytes = taskStatus.totalLength || row.total_bytes;
          const preservedDownloadedBytes = partial.preserve
            ? nextTotalBytes > 0
              ? Math.min(nextTotalBytes, partial.partialBytes)
              : partial.partialBytes
            : 0;

          const requeueOutcome = withImmediateTx(this.db, () => {
            const res = this.db
              .query(
                `UPDATE downloads
                 SET status = 'queued', aria2_gid = NULL, downloaded_bytes = ?, total_bytes = ?,
                     speed_bytes = 0, eta_seconds = NULL, error_message = NULL, updated_at = ?
                 WHERE id = ? AND status IN ('queued', 'downloading')`,
              )
              .run(preservedDownloadedBytes, nextTotalBytes, now, row.id);
            if (res.changes === 0) {
              return { changed: false, rollups: [] as LinkedRequestRollup[] };
            }
            return {
              changed: true,
              rollups: this.syncLinkedRequestItemsStatusInTx(
                row.id,
                row.request_item_id,
                'queued',
                now,
              ),
            };
          });

          if (requeueOutcome.changed) {
            this.pendingDispatch.set(row.id, {
              ...(meta.url ? { url: meta.url } : {}),
              ...(meta.sourceRef ? { sourceRef: meta.sourceRef } : {}),
              headers: meta.headers,
              notBeforeMs: now + backoffMs,
              retryCount: nextRetryCount,
              totalRetryCount: nextTotalRetryCount,
              expiredLinkRetryCount: nextExpiredLinkCount,
              lastProgressBytes: preservedDownloadedBytes,
              splitOverride: nextSplit,
              skipRedirectResolve: meta.skipRedirectResolve,
              allowResume: partial.preserve,
              resumeFallbackUsed: meta.resumeFallbackUsed === true,
            });
            this.lastDbPersistAt.delete(row.id);
            this.lastSseBroadcastAt.delete(row.id);
            this.eventBus.emit('download.queued', {
              downloadId: row.id,
              requestId: row.request_id,
              requestItemId: row.request_item_id,
              title: row.title,
            });
            this.emitRequestRollups(requeueOutcome.rollups);
          }
          providersToRebalance.add(rowProviderId);

          const reasonLabel = rateLimited
            ? 'HTTP 429'
            : canAutoRefreshExpired
              ? `expired link (${sanitizeErrorMessage(
                  taskStatus.errorMessage || `error code ${taskStatus.errorCode ?? 'unknown'}`,
                  this.collectSecrets(),
                )})`
              : sanitizeErrorMessage(
                  taskStatus.errorMessage ||
                    `transient error code ${taskStatus.errorCode ?? 'unknown'}`,
                  this.collectSecrets(),
                );
          console.warn(
            `[downloader] Download #${row.id} hit ${reasonLabel} in aria2; backing off ${Math.ceil(backoffMs / 1000)}s and retrying with split=${nextSplit} (resume=${partial.preserve}, consecutive=${backoffAttempt}/${canAutoRefreshExpired ? this.maxExpiredLinkRetries : this.maxRateLimitRetries}, total=${nextTotalRetryCount}/${this.maxTotalTransientRetries})`,
          );
          continue;
        }

        if (row.aria2_gid) {
          void this.adapter.forceRemove(row.aria2_gid).catch(() => {});
        }
        this.dispatchedMeta.delete(row.id);
        this.pendingDispatch.delete(row.id);
        const partialOnFinalFail = this.canPreservePartialStaging(row, observedCompleted);
        if (!partialOnFinalFail.preserve) {
          if (observedCompleted > 0 || row.downloaded_bytes > 0) {
            console.warn(
              `[downloader] Download #${row.id} failed without resumable .aria2 staging (${partialOnFinalFail.reason ?? 'unknown'}); next retry will start from 0%`,
            );
          }
          this.cleanupStagingDir(row.staging_dir);
        }
        const errMsg = rateLimited
          ? RATE_LIMIT_FAILED_MESSAGE
          : sanitizeErrorMessage(
              taskStatus.errorMessage ||
                `Download engine error code ${taskStatus.errorCode ?? 'unknown'}`,
              this.collectSecrets(),
            );
        const finalTotalBytes = taskStatus.totalLength || row.total_bytes;
        const finalDownloadedBytes = partialOnFinalFail.preserve
          ? finalTotalBytes > 0
            ? Math.min(finalTotalBytes, partialOnFinalFail.partialBytes)
            : partialOnFinalFail.partialBytes
          : undefined;
        this.markDownloadFailed(
          row,
          errMsg,
          partialOnFinalFail.preserve
            ? { downloadedBytes: finalDownloadedBytes, totalBytes: finalTotalBytes }
            : undefined,
        );
        if (partialOnFinalFail.preserve) {
          this.pruneStaleFailedStagingDirs();
        }
        providersToRebalance.add(rowProviderId);
        continue;
      }

      if (taskStatus.status === 'removed') {
        this.dispatchedMeta.delete(row.id);
        this.pendingDispatch.delete(row.id);
        this.cleanupStagingDir(row.staging_dir);
        cleanupStagedSubtitles(
          this.getMediaRootsForRow(row.destination_root),
          row.id,
          row.destination_root,
        );
        const removedRollups = withImmediateTx(this.db, () => {
          this.db
            .query(
              "UPDATE downloads SET status = 'cancelled', aria2_gid = NULL, speed_bytes = 0, eta_seconds = NULL, updated_at = ? WHERE id = ?",
            )
            .run(now, row.id);

          this.db
            .query("DELETE FROM download_subtitles WHERE download_id = ? AND status = 'staged'")
            .run(row.id);

          const linkedItems = this.getLinkedRequestItemsInTx(row.id, row.request_item_id);
          const originByReqId = this.getRequestOriginsInTx(
            linkedItems.map((item) => item.request_id),
          );
          const affectedRequestIds = new Set<number>();
          for (const item of linkedItems) {
            if (item.status === 'queued' || item.status === 'downloading') {
              const nextItemStatus =
                originByReqId.get(item.request_id) === 'direct' ? 'cancelled' : 'pending';
              this.db
                .query(
                  'UPDATE request_items SET status = ?, download_id = NULL, updated_at = ? WHERE id = ?',
                )
                .run(nextItemStatus, now, item.id);
              affectedRequestIds.add(item.request_id);
            }
          }
          return this.recomputeRequestIdsInTx(affectedRequestIds, now);
        });
        this.eventBus.emit('download.cancelled', {
          downloadId: row.id,
          requestId: row.request_id,
          requestItemId: row.request_item_id,
        });
        this.emitRequestRollups(removedRollups);
        providersToRebalance.add(rowProviderId);
        continue;
      }

      // V01: preserve DB 'queued' for scheduler-held paused GIDs (`status = 'queued' AND aria2_gid IS NOT NULL`)
      const nextStatus: DownloadStatus =
        taskStatus.status === 'paused'
          ? row.status === 'queued'
            ? 'queued'
            : 'paused'
          : taskStatus.status === 'active'
            ? 'downloading'
            : 'queued';

      const activeMeta = this.dispatchedMeta.get(row.id);
      if (activeMeta && taskStatus.completedLength > 0) {
        activeMeta.maxObservedCompletedBytes = Math.max(
          activeMeta.maxObservedCompletedBytes,
          taskStatus.completedLength,
        );
        activeMeta.resumedBaselineBytes = undefined;
      }

      const totalBytes = taskStatus.totalLength || row.total_bytes;
      const preserveConnectBaseline = Boolean(
        activeMeta?.resuming &&
          taskStatus.status === 'active' &&
          taskStatus.completedLength === 0 &&
          (activeMeta.resumedBaselineBytes ?? row.downloaded_bytes) > 0,
      );
      const downloadedBytes = preserveConnectBaseline
        ? Math.max(row.downloaded_bytes, activeMeta?.resumedBaselineBytes ?? 0)
        : taskStatus.completedLength;
      const speedBytes = nextStatus === 'downloading' ? taskStatus.downloadSpeed : 0;
      const etaSeconds =
        speedBytes > 0 && totalBytes > downloadedBytes
          ? Math.ceil((totalBytes - downloadedBytes) / speedBytes)
          : null;

      const statusChanged = nextStatus !== row.status;
      if (statusChanged && (row.status === 'downloading' || nextStatus === 'downloading')) {
        providersToRebalance.add(rowProviderId);
      }

      const lastPersisted = this.lastDbPersistAt.get(row.id) ?? 0;

      if (
        !this.lastDbPersistAt.has(row.id) ||
        statusChanged ||
        now - lastPersisted >= this.dbCheckpointMs
      ) {
        const requestRollups = withImmediateTx(this.db, () => {
          this.db
            .query(
              `UPDATE downloads
               SET status = ?, downloaded_bytes = ?, total_bytes = ?, speed_bytes = ?, eta_seconds = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run(nextStatus, downloadedBytes, totalBytes, speedBytes, etaSeconds, now, row.id);

          if (nextStatus !== 'downloading' && nextStatus !== 'queued') {
            return [] as LinkedRequestRollup[];
          }

          return this.syncLinkedRequestItemsStatusInTx(
            row.id,
            row.request_item_id,
            nextStatus,
            now,
          );
        });
        this.lastDbPersistAt.set(row.id, now);

        this.emitRequestRollups(requestRollups);
      }

      const lastBroadcast = this.lastSseBroadcastAt.get(row.id) ?? 0;
      if (nextStatus === 'downloading') {
        if (statusChanged || now - lastBroadcast >= this.sseThrottleMs) {
          this.lastSseBroadcastAt.set(row.id, now);
          this.eventBus.emit('download.progress', {
            downloadId: row.id,
            requestId: row.request_id,
            requestItemId: row.request_item_id,
            downloadedBytes,
            totalBytes,
            speedBytes,
            etaSeconds,
          });
        }
      } else if (statusChanged && nextStatus === 'queued') {
        this.lastSseBroadcastAt.set(row.id, now);
        this.eventBus.emit('download.queued', {
          downloadId: row.id,
          requestId: row.request_id,
          requestItemId: row.request_item_id,
          title: row.title,
        });
      }
    }

    for (const pid of providersToRebalance) {
      await this.rebalanceProviderSpeedLimits(pid);
    }

    await this.drainPendingDispatches();
  }

  /**
   * DB-authoritative startup reconciliation across all active rows without relying on
   * volatile `aria2.session` files.
   */
  async reconcileOnStartup(): Promise<ReconcileSummary> {
    const placeholders = ACTIVE_DOWNLOAD_STATUSES.map(() => '?').join(', ');
    const rows = this.db
      .query<DownloadRow, DownloadStatus[]>(
        `SELECT * FROM downloads WHERE status IN (${placeholders}) ORDER BY id ASC`,
      )
      .all(...ACTIVE_DOWNLOAD_STATUSES);

    const summary: ReconcileSummary = {
      total: rows.length,
      completed: 0,
      active: 0,
      failed: 0,
    };

    for (const row of rows) {
      if (row.status === 'moving' || row.status === 'validating') {
        const stagingHasFiles = existsSync(row.staging_dir);
        if (!stagingHasFiles && existsSync(row.destination_path)) {
          try {
            resolveSafeMediaPath(
              row.destination_path,
              this.getMediaRootsForRow(row.destination_root),
              {
                rejectSymlinkLeaf: true,
              },
            );
            // Crash occurred right after atomic rename before DB commit
            this.completeAlreadyMovedRow(row);
            summary.completed += 1;
            continue;
          } catch {
            this.markDownloadFailed(
              row,
              'Destination path failed safety validation during startup reconciliation',
            );
            summary.failed += 1;
            continue;
          }
        }

        const validation = this.validateStagedForRow(row);
        if (validation.ok) {
          const ok = await this.finalizeDownload(row);
          if (ok) {
            summary.completed += 1;
          } else {
            summary.failed += 1;
          }
        } else {
          this.cleanupStagingDir(row.staging_dir);
          this.markDownloadFailed(
            row,
            'Interrupted during media validation/move on restart; retry required',
          );
          summary.failed += 1;
        }
        continue;
      }

      // queued, downloading, paused
      if (!row.aria2_gid) {
        const rowProvider =
          typeof row.source_provider === 'string' && row.source_provider.trim().length > 0
            ? row.source_provider.trim()
            : undefined;
        const prov = extractDownloadProvenance(row.source_fingerprint_json, rowProvider);
        const providerDef = this.providerRegistry?.get(prov.sourceProvider);

        if (row.status === 'queued' || row.status === 'paused') {
          let recoveredRef: DownloadSourceRef | null = null;
          if (providerDef?.buildStartupPendingSourceRef) {
            recoveredRef = providerDef.buildStartupPendingSourceRef(prov);
          } else if (
            !this.providerRegistry &&
            prov.sourceProvider === 'openlist' &&
            prov.openlistPath
          ) {
            try {
              recoveredRef = {
                kind: 'openlist',
                path: normalizeOpenListPath(prov.openlistPath),
              };
            } catch {
              recoveredRef = null;
            }
          }

          if (recoveredRef) {
            const recoveredPartial = this.canPreservePartialStaging(row);
            if (
              !recoveredPartial.preserve &&
              this.isExpectedStagingPath(row) &&
              existsSync(row.staging_dir)
            ) {
              this.cleanupStagingDir(row.staging_dir);
              if (row.downloaded_bytes > 0) {
                this.db
                  .query('UPDATE downloads SET downloaded_bytes = 0, updated_at = ? WHERE id = ?')
                  .run(this.now(), row.id);
              }
            }
            this.pendingDispatch.set(row.id, {
              sourceRef: recoveredRef,
              headers: {},
              notBeforeMs: 0,
              retryCount: 0,
              skipRedirectResolve: prov.skipRedirectResolve,
              ...(prov.splitOverride !== null ? { splitOverride: prov.splitOverride } : {}),
              ...(recoveredPartial.preserve ? { allowResume: true } : {}),
            });
            summary.active += 1;
            continue;
          }
        }
        this.cleanupStagingDir(row.staging_dir);
        this.markDownloadFailed(
          row,
          'Download was not dispatched before server restart; retry required',
        );
        summary.failed += 1;
        continue;
      }

      let taskStatus = null;
      try {
        taskStatus = await this.adapter.tellStatus(row.aria2_gid);
      } catch {
        taskStatus = null;
      }

      if (taskStatus) {
        if (taskStatus.status === 'complete') {
          const ok = await this.finalizeDownload(row);
          if (ok) summary.completed += 1;
          else summary.failed += 1;
          continue;
        }
        if (taskStatus.status === 'error') {
          const partial = this.canPreservePartialStaging(row, taskStatus.completedLength);
          if (!partial.preserve) {
            this.cleanupStagingDir(row.staging_dir);
          }
          const finalTotal = taskStatus.totalLength || row.total_bytes;
          this.markDownloadFailed(
            row,
            sanitizeErrorMessage(
              taskStatus.errorMessage || 'Download failed',
              this.collectSecrets(),
            ),
            partial.preserve
              ? {
                  downloadedBytes:
                    finalTotal > 0
                      ? Math.min(finalTotal, partial.partialBytes)
                      : partial.partialBytes,
                  totalBytes: finalTotal,
                }
              : undefined,
          );
          summary.failed += 1;
          continue;
        }
        if (
          taskStatus.status === 'active' ||
          taskStatus.status === 'waiting' ||
          taskStatus.status === 'paused'
        ) {
          // V01: preserve DB 'queued' for scheduler-held paused GIDs across restart
          const nextStatus: DownloadStatus =
            taskStatus.status === 'paused'
              ? row.status === 'queued'
                ? 'queued'
                : 'paused'
              : taskStatus.status === 'active'
                ? 'downloading'
                : 'queued';
          const now = this.now();
          const rollups = withImmediateTx(this.db, () => {
            this.db
              .query('UPDATE downloads SET status = ?, updated_at = ? WHERE id = ?')
              .run(nextStatus, now, row.id);
            if (nextStatus === 'queued' || nextStatus === 'downloading') {
              return this.syncLinkedRequestItemsStatusInTx(
                row.id,
                row.request_item_id,
                nextStatus,
                now,
              );
            }
            return [] as LinkedRequestRollup[];
          });
          this.emitRequestRollups(rollups);
          summary.active += 1;
          continue;
        }
      }

      // GID no longer exists in aria2: check if staging already holds a valid completed file
      const validation = this.validateStagedForRow(row);
      if (validation.ok) {
        const ok = await this.finalizeDownload(row);
        if (ok) summary.completed += 1;
        else summary.failed += 1;
      } else {
        const partial = this.canPreservePartialStaging(row);
        if (!partial.preserve) {
          this.cleanupStagingDir(row.staging_dir);
        }
        this.markDownloadFailed(
          row,
          partial.preserve
            ? 'Download interrupted by server restart; retry to resume from partial file'
            : 'Download interrupted by server restart; retry with a fresh stream URL',
          partial.preserve ? { downloadedBytes: partial.partialBytes } : undefined,
        );
        summary.failed += 1;
      }
    }

    this.pruneStaleFailedStagingDirs();
    await this.syncEngineSettings({ enforceConcurrency: true });

    return summary;
  }

  start(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      if (this.polling) return;
      this.polling = true;
      void this.pollOnce().finally(() => {
        this.polling = false;
      });
    }, this.pollIntervalMs);
  }

  stop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private async finalizeDownload(row: DownloadRow): Promise<boolean> {
    if (this.finalizingIds.has(row.id)) return false;
    this.finalizingIds.add(row.id);

    try {
      const validatingAt = this.now();
      this.db
        .query(
          "UPDATE downloads SET status = 'validating', speed_bytes = 0, updated_at = ? WHERE id = ?",
        )
        .run(validatingAt, row.id);

      const validation = this.validateStagedForRow(row);

      if (!validation.ok) {
        this.cleanupStagingDir(row.staging_dir);
        const safeReason = sanitizeErrorMessage(validation.reason, this.collectSecrets());
        this.markDownloadFailed(row, safeReason);
        return false;
      }

      this.db
        .query("UPDATE downloads SET status = 'moving', updated_at = ? WHERE id = ?")
        .run(this.now(), row.id);

      const rowMediaRoots = this.getMediaRootsForRow(row.destination_root);
      let moved: MoveStagedFileResult;
      try {
        moved = moveStagedFileSafely({
          sourcePath: validation.filePath,
          destinationPath: row.destination_path,
          mediaRoots: rowMediaRoots,
          collisionPolicy: row.collision_policy,
          fsOps: this.fsOps,
        });
      } catch (err) {
        this.cleanupStagingDir(row.staging_dir);
        const safeReason = sanitizeErrorMessage(err, this.collectSecrets());
        this.markDownloadFailed(row, safeReason);
        return false;
      }

      this.cleanupStagingDir(row.staging_dir);
      if (row.aria2_gid) {
        void this.adapter.forceRemove(row.aria2_gid).catch(() => {});
      }

      finalizeStagedSubtitles(this.db, rowMediaRoots, row.id, moved.finalPath, {
        destinationRoot: row.destination_root,
        fsOps: this.fsOps,
        now: this.now,
      });

      const completedAt = this.now();
      const outcome = withImmediateTx(this.db, () => {
        this.db
          .query(
            `UPDATE downloads
             SET status = 'completed', destination_path = ?, downloaded_bytes = ?, total_bytes = ?,
                 speed_bytes = 0, eta_seconds = 0, error_message = NULL,
                 completed_at = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            moved.finalPath,
            validation.sizeBytes,
            validation.sizeBytes,
            completedAt,
            completedAt,
            row.id,
          );

        const linkedItems = this.getLinkedRequestItemsInTx(row.id, row.request_item_id);
        const itemsToUpdate = linkedItems.filter(
          (item) => item.status !== 'available' && item.status !== 'cancelled',
        );
        const affectedRequestIds = new Set<number>(itemsToUpdate.map((item) => item.request_id));
        const prevSnapshots = this.snapshotRequestRollupsInTx(affectedRequestIds);

        for (const item of itemsToUpdate) {
          this.db
            .query(
              `UPDATE request_items
               SET status = 'available', fulfillment_method = 'download', resolved_at = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run(completedAt, completedAt, item.id);
        }
        const requestRollups = this.recomputeRequestIdsInTx(affectedRequestIds, completedAt);
        const resolvedEvents = this.collectResolvedEventsInTx(prevSnapshots, requestRollups);

        const settings = getRawSettings(this.db);
        if (settings.jellyfinEnabled) {
          enqueueJellyfinRefresh(this.db, {
            containerPath: moved.finalPath,
            mountRoot: moved.mountRoot,
            debounceMs: this.jellyfinDebounceMs,
            now: completedAt,
          });
        }

        return { requestRollups, resolvedEvents };
      });

      this.dispatchedMeta.delete(row.id);
      this.pendingDispatch.delete(row.id);
      this.lastSseBroadcastAt.delete(row.id);
      this.lastDbPersistAt.delete(row.id);

      this.eventBus.emit('download.completed', {
        downloadId: row.id,
        requestId: row.request_id,
        requestItemId: row.request_item_id,
        destinationPath: moved.finalPath,
      });

      this.emitRequestRollups(outcome.requestRollups);
      this.emitResolvedEvents(outcome.resolvedEvents);

      return true;
    } finally {
      this.finalizingIds.delete(row.id);
      await this.rebalanceProviderSpeedLimits(row.source_provider || 'aiostreams');
    }
  }

  private completeAlreadyMovedRow(row: DownloadRow): void {
    finalizeStagedSubtitles(
      this.db,
      this.getMediaRootsForRow(row.destination_root),
      row.id,
      row.destination_path,
      {
        destinationRoot: row.destination_root,
        fsOps: this.fsOps,
        now: this.now,
      },
    );

    const completedAt = this.now();
    const outcome = withImmediateTx(this.db, () => {
      this.db
        .query(
          `UPDATE downloads
           SET status = 'completed', speed_bytes = 0, eta_seconds = 0, error_message = NULL,
               completed_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(completedAt, completedAt, row.id);

      const linkedItems = this.getLinkedRequestItemsInTx(row.id, row.request_item_id);
      const itemsToUpdate = linkedItems.filter(
        (item) => item.status !== 'available' && item.status !== 'cancelled',
      );
      const affectedRequestIds = new Set<number>(itemsToUpdate.map((item) => item.request_id));
      const prevSnapshots = this.snapshotRequestRollupsInTx(affectedRequestIds);

      for (const item of itemsToUpdate) {
        this.db
          .query(
            `UPDATE request_items
             SET status = 'available', fulfillment_method = 'download', resolved_at = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(completedAt, completedAt, item.id);
      }
      const requestRollups = this.recomputeRequestIdsInTx(affectedRequestIds, completedAt);
      const resolvedEvents = this.collectResolvedEventsInTx(prevSnapshots, requestRollups);

      const settings = getRawSettings(this.db);
      if (settings.jellyfinEnabled) {
        enqueueJellyfinRefresh(this.db, {
          containerPath: row.destination_path,
          mountRoot: row.destination_root,
          debounceMs: this.jellyfinDebounceMs,
          now: completedAt,
        });
      }

      return { requestRollups, resolvedEvents };
    });

    this.eventBus.emit('download.completed', {
      downloadId: row.id,
      requestId: row.request_id,
      requestItemId: row.request_item_id,
      destinationPath: row.destination_path,
    });

    this.emitRequestRollups(outcome.requestRollups);
    this.emitResolvedEvents(outcome.resolvedEvents);
  }

  private markDownloadFailed(
    row: DownloadRow,
    redactedError: string,
    progressOverride?: { downloadedBytes?: number; totalBytes?: number },
  ): boolean {
    const now = this.now();
    const outcome = withImmediateTx(this.db, () => {
      const current = this.db
        .query<Pick<DownloadRow, 'status' | 'downloaded_bytes' | 'total_bytes'>, [number]>(
          'SELECT status, downloaded_bytes, total_bytes FROM downloads WHERE id = ?',
        )
        .get(row.id);
      if (
        !current ||
        current.status === 'cancelled' ||
        current.status === 'completed' ||
        current.status === 'failed'
      ) {
        return null;
      }

      const nextDownloadedBytes =
        progressOverride?.downloadedBytes !== undefined
          ? Math.max(0, Math.floor(progressOverride.downloadedBytes))
          : current.downloaded_bytes;
      const nextTotalBytes =
        progressOverride?.totalBytes !== undefined && progressOverride.totalBytes > 0
          ? Math.floor(progressOverride.totalBytes)
          : current.total_bytes;

      const updateRes = this.db
        .query(
          `UPDATE downloads
           SET status = 'failed', aria2_gid = NULL, downloaded_bytes = ?, total_bytes = ?,
               speed_bytes = 0, eta_seconds = NULL, error_message = ?, updated_at = ?
           WHERE id = ? AND status NOT IN ('cancelled', 'completed', 'failed')`,
        )
        .run(nextDownloadedBytes, nextTotalBytes, redactedError, now, row.id);
      if (updateRes.changes === 0) {
        return null;
      }

      const linkedItems = this.getLinkedRequestItemsInTx(row.id, row.request_item_id);
      const itemsToUpdate = linkedItems.filter(
        (item) => item.status === 'queued' || item.status === 'downloading',
      );
      const affectedRequestIds = new Set<number>(itemsToUpdate.map((item) => item.request_id));
      const prevSnapshots = this.snapshotRequestRollupsInTx(affectedRequestIds);

      for (const item of itemsToUpdate) {
        this.db
          .query("UPDATE request_items SET status = 'failed', updated_at = ? WHERE id = ?")
          .run(now, item.id);
      }
      const requestRollups = this.recomputeRequestIdsInTx(affectedRequestIds, now);
      const resolvedEvents = this.collectResolvedEventsInTx(prevSnapshots, requestRollups);

      return { requestRollups, resolvedEvents };
    });

    this.dispatchedMeta.delete(row.id);
    this.pendingDispatch.delete(row.id);
    this.lastSseBroadcastAt.delete(row.id);
    this.lastDbPersistAt.delete(row.id);

    if (!outcome) {
      return false;
    }

    this.eventBus.emit('download.failed', {
      downloadId: row.id,
      requestId: row.request_id,
      requestItemId: row.request_item_id,
      error: redactedError,
    });

    this.emitRequestRollups(outcome.requestRollups);
    this.emitResolvedEvents(outcome.resolvedEvents);
    return true;
  }

  private isExpectedStagingPath(
    row: Pick<DownloadRow, 'id' | 'staging_dir' | 'destination_root'>,
  ): boolean {
    if (!row.staging_dir || !row.destination_root) return false;
    try {
      const expected = path.resolve(getStagingDir(row.destination_root, row.id));
      const actual = path.resolve(row.staging_dir);
      if (actual !== expected) return false;
      // Reject symlinked `.incomplete` parent container if it exists
      const incompleteParent = path.dirname(actual);
      if (existsSync(incompleteParent)) {
        const parentStat = lstatSync(incompleteParent);
        if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
          return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Verifies that `row.staging_dir` safely holds a non-symlink partial payload AND matching
   * `.aria2` control file for `destPathOverride ?? row.destination_path` (#77).
   */
  private hasResumableStaging(
    row: Pick<DownloadRow, 'id' | 'staging_dir' | 'destination_root' | 'destination_path'>,
    destPathOverride?: string,
  ): { resumable: boolean; partialBytes: number; reason?: string } {
    if (!this.isExpectedStagingPath(row)) {
      return { resumable: false, partialBytes: 0, reason: 'staging path failed safety check' };
    }
    try {
      const dirStat = lstatSync(row.staging_dir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        return {
          resumable: false,
          partialBytes: 0,
          reason: 'staging directory is missing or symlinked',
        };
      }

      const filename = path.basename(destPathOverride ?? row.destination_path);
      if (!filename || filename === '.' || filename === '..') {
        return { resumable: false, partialBytes: 0, reason: 'invalid destination filename' };
      }

      const payloadPath = path.join(row.staging_dir, filename);
      const controlPath = `${payloadPath}.aria2`;
      if (!existsSync(payloadPath)) {
        return { resumable: false, partialBytes: 0, reason: 'partial payload file missing' };
      }
      if (!existsSync(controlPath)) {
        return {
          resumable: false,
          partialBytes: 0,
          reason:
            'missing .aria2 control file (upstream may have omitted Content-Length or used chunked transfer)',
        };
      }
      const payloadStat = lstatSync(payloadPath);
      const controlStat = lstatSync(controlPath);

      if (
        payloadStat.isSymbolicLink() ||
        !payloadStat.isFile() ||
        payloadStat.size <= 0 ||
        controlStat.isSymbolicLink() ||
        !controlStat.isFile() ||
        controlStat.size <= 0
      ) {
        return {
          resumable: false,
          partialBytes: 0,
          reason: 'partial payload or .aria2 control file is empty or unsafe',
        };
      }

      return { resumable: true, partialBytes: payloadStat.size };
    } catch {
      return { resumable: false, partialBytes: 0, reason: 'staging directory unreadable' };
    }
  }

  /**
   * Returns whether a partial `.aria2` staging directory has verifiable same-file identity
   * and should be preserved on error/restart for safe resume (#77).
   */
  private canPreservePartialStaging(
    row: Pick<
      DownloadRow,
      | 'id'
      | 'staging_dir'
      | 'destination_root'
      | 'destination_path'
      | 'source_provider'
      | 'expected_bytes'
      | 'total_bytes'
      | 'downloaded_bytes'
    >,
    completedLengthHint = 0,
  ): { preserve: boolean; partialBytes: number; reason?: string } {
    const staged = this.hasResumableStaging(row);
    if (!staged.resumable) {
      return { preserve: false, partialBytes: 0, reason: staged.reason };
    }

    const hasKnownSize =
      (row.expected_bytes !== null && row.expected_bytes > 0) || row.total_bytes > 0;
    if (!hasKnownSize) {
      return { preserve: false, partialBytes: 0, reason: 'unknown total byte size' };
    }

    // Prefer actual completed bytes reported by aria2/DB over `payloadStat.size`, because
    // `--file-allocation=none` creates sparse files whose stat size reflects the highest
    // written chunk offset rather than actual downloaded bytes.
    const trackedBytes = Math.max(row.downloaded_bytes, completedLengthHint);
    return {
      preserve: true,
      partialBytes: trackedBytes > 0 ? trackedBytes : staged.partialBytes,
    };
  }

  /**
   * Decides whether a manual `retryDownload()` can safely resume an existing `.aria2` partial file (#77).
   * Prevents silent byte-mixing across different files:
   * - Always requires `row.status === 'failed'`, matching basename, valid non-symlink `.aria2` staging,
   *   and previously known byte length (`expected_bytes` or `total_bytes > 0`).
   * - `auto_resolve_ref` (e.g. OpenList) with no explicit URL override: same logical cloud path;
   *   dispatch-time `resolvedRef.expectedBytes` is also checked against prior size.
   * - Explicit replacement URL (`input.url`, including `direct_url`): wipes staging by default so
   *   an arbitrary pasted URL can never splice bytes into a prior file unless `resumePartial: true`
   *   is explicitly requested and any supplied `expectedBytes` matches prior size.
   * - `auto_refetch_stream` (e.g. AIOStreams): only resumes when the fresh stream resolver itself
   *   returns a positive `expectedBytes` strictly matching the prior known byte size.
   */
  private evaluateFailedDownloadRetryResume(
    row: DownloadRow,
    sourceProvider: string,
    nextDestPath: string,
    freshVerifiedExpectedBytes: number | null,
    explicitReplacementUrlProvided: boolean,
    explicitResumePartial: boolean,
  ): { canResume: boolean; reason?: string } {
    if (row.status !== 'failed') {
      return { canResume: false, reason: `download status is "${row.status}"` };
    }
    if (path.basename(nextDestPath) !== path.basename(row.destination_path)) {
      return { canResume: false, reason: 'destination filename changed on retry' };
    }
    const staged = this.hasResumableStaging(row, nextDestPath);
    if (!staged.resumable) {
      return { canResume: false, reason: staged.reason ?? 'no resumable .aria2 staging found' };
    }

    const prevExpected =
      row.expected_bytes !== null && row.expected_bytes > 0 ? row.expected_bytes : null;
    const prevTotal = row.total_bytes > 0 ? row.total_bytes : null;
    const prevKnownBytes = prevExpected ?? prevTotal;
    if (prevKnownBytes === null) {
      return { canResume: false, reason: 'previous total byte size is unknown' };
    }

    if (freshVerifiedExpectedBytes !== null) {
      if (prevExpected !== null && freshVerifiedExpectedBytes !== prevExpected) {
        return {
          canResume: false,
          reason: `remote size changed (${prevExpected} -> ${freshVerifiedExpectedBytes})`,
        };
      }
      if (prevTotal !== null && freshVerifiedExpectedBytes !== prevTotal) {
        return {
          canResume: false,
          reason: `remote size changed (${prevTotal} -> ${freshVerifiedExpectedBytes})`,
        };
      }
    }

    if (explicitReplacementUrlProvided) {
      return explicitResumePartial
        ? { canResume: true }
        : { canResume: false, reason: 'replacement URL provided without resumePartial=true' };
    }

    const providerDef = this.providerRegistry?.get(sourceProvider);
    const isSameLogicalRefProvider =
      sourceProvider === 'openlist' || providerDef?.retryStrategy === 'auto_resolve_ref';

    if (isSameLogicalRefProvider) {
      return { canResume: true };
    }

    // For auto_refetch_stream providers (e.g., AIOStreams), only resume when the fresh
    // resolver explicitly returned a matching byte size (never inherited from old row)
    if (
      freshVerifiedExpectedBytes !== null &&
      freshVerifiedExpectedBytes > 0 &&
      (freshVerifiedExpectedBytes === prevExpected || freshVerifiedExpectedBytes === prevTotal)
    ) {
      return { canResume: true };
    }
    return {
      canResume: false,
      reason: 'fresh stream did not provide a matching byte size for safe resume',
    };
  }

  private isTransientDispatchError(err: unknown): boolean {
    if (err instanceof DownloadRateLimitError) {
      return true;
    }
    if (err instanceof ProviderError || err instanceof OpenListError) {
      const code = Number(err.statusCode);
      return code >= 500 || code === 429;
    }
    if (err instanceof DownloadError) {
      return err.statusCode >= 500;
    }
    const msg = err instanceof Error ? err.message : String(err ?? '');
    return /timed?\s*out|econnreset|etimedout|econnrefused|fetch failed|got eof|socket.*closed|broken pipe|http\s*50[0234]/i.test(
      msg,
    );
  }

  /**
   * Bounds disk retention for preserved failed `.aria2` staging directories (#77):
   * wipes any failed staging dir older than `failedStagingRetentionMs` or beyond
   * the `maxRetainedFailedStagingDirs` most recent failed downloads.
   */
  private pruneStaleFailedStagingDirs(): void {
    const now = this.now();
    const failedRows = this.db
      .query<Pick<DownloadRow, 'id' | 'staging_dir' | 'destination_root' | 'updated_at'>, []>(
        "SELECT id, staging_dir, destination_root, updated_at FROM downloads WHERE status = 'failed' ORDER BY updated_at DESC, id DESC",
      )
      .all();

    let retainedCount = 0;
    for (const row of failedRows) {
      if (!this.isExpectedStagingPath(row) || !existsSync(row.staging_dir)) {
        continue;
      }
      const expired =
        this.failedStagingRetentionMs >= 0 && now - row.updated_at > this.failedStagingRetentionMs;
      if (expired || retainedCount >= this.maxRetainedFailedStagingDirs) {
        this.cleanupStagingDir(row.staging_dir);
      } else {
        retainedCount += 1;
      }
    }
  }

  private cleanupStagingDir(stagingDir: string): void {
    if (!stagingDir) return;
    try {
      rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  }
}
