import type { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../config';
import {
  withImmediateTx,
  type CollisionPolicy,
  type DownloadRow,
  type DownloadStatus,
  type FulfillmentMode,
  type MediaType,
  type RequestItemRow,
  type RequestRow,
  type RequestStatus,
} from '../db';
import type { DomainEventBus } from '../events/bus';
import {
  DEFAULT_JELLYFIN_DEBOUNCE_MS,
  enqueueJellyfinRefresh,
} from '../listeners/jellyfin';
import { getKnownSecrets, getRawSettings } from '../routes/settings';
import { redactSecrets, sanitizeErrorMessage } from '../security/redact';
import {
  validateProxyHeaders,
  type DownloaderAdapter,
} from './aria2';
import {
  FilesystemError,
  buildDestinationPath,
  checkDestinationCollision,
  getStagingDir,
  moveStagedFileSafely,
  resolveSafeMediaPath,
  type MoveFsOps,
} from './filesystem';
import {
  DEFAULT_MIN_MEDIA_BYTES,
  validateStagedMedia,
} from './media-validator';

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
  destinationRoot: string;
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
  season?: number | null;
  episode?: number | null;
  sourceUrl: string;
  sourceHeaders?: Record<string, string> | null;
  sourceFingerprint?: Record<string, unknown> | null;
  destinationBaseDir: string;
  originalFilename?: string | null;
  extension?: string | null;
  useJellyfinNaming?: boolean;
  collisionPolicy?: CollisionPolicy;
  expectedBytes?: number | null;
  createdBy?: number | null;
}

export interface RetryDownloadInput {
  url?: string;
  headers?: Record<string, string> | null;
  expectedBytes?: number | null;
  collisionPolicy?: CollisionPolicy;
  sourceFingerprint?: Record<string, unknown> | null;
}

export interface ResolvedFreshStream {
  url: string;
  headers?: Record<string, string> | null;
  expectedBytes?: number | null;
}

export type FreshStreamUrlResolver = (
  download: DownloadDTO,
) => Promise<ResolvedFreshStream | null>;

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
  resolveFreshStreamUrl?: FreshStreamUrlResolver;
  fsOps?: MoveFsOps;
  now?: () => number;
}

export interface LinkedRequestRollup {
  requestId: number;
  userId: number;
  status: RequestStatus;
  fulfillmentMode: FulfillmentMode | null;
  counts: {
    total: number;
    available: number;
    downloading: number;
    pending: number;
    failed: number;
    declined: number;
    cancelled: number;
  };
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
    destinationRoot: row.destination_root,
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
  const reqRow = db
    .query<RequestRow, [number]>('SELECT * FROM requests WHERE id = ?')
    .get(requestId);
  if (!reqRow) return null;

  const items = db
    .query<RequestItemRow, [number]>('SELECT * FROM request_items WHERE request_id = ?')
    .all(requestId);

  const counts = {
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

  let status: RequestStatus;
  if (counts.total === 0) {
    status = reqRow.status;
  } else if (counts.cancelled === counts.total) {
    status = 'cancelled';
  } else if (counts.downloading > 0) {
    status = 'downloading';
  } else if (counts.available === counts.total) {
    status = 'available';
  } else if (counts.declined === counts.total) {
    status = 'declined';
  } else if (
    counts.failed > 0 &&
    counts.available === 0 &&
    counts.pending === 0 &&
    counts.downloading === 0
  ) {
    status = 'failed';
  } else if (counts.pending === counts.total) {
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

  db.query(
    `UPDATE requests
     SET status = ?, fulfillment_mode = ?, version = version + 1, updated_at = ?
     WHERE id = ?`,
  ).run(status, fulfillmentMode, now, requestId);

  return {
    requestId,
    userId: reqRow.user_id,
    status,
    fulfillmentMode,
    counts,
  };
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
  private readonly resolveFreshStreamUrl?: FreshStreamUrlResolver;
  private readonly fsOps?: MoveFsOps;
  private readonly now: () => number;

  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private readonly finalizingIds = new Set<number>();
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
    this.resolveFreshStreamUrl = options.resolveFreshStreamUrl;
    this.fsOps = options.fsOps;
    this.now = options.now ?? (() => Date.now());
  }

  getAdapter(): DownloaderAdapter {
    return this.adapter;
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
  createDownloadRecordInTx(input: EnqueueDownloadInput): {
    download: DownloadDTO;
    sourceUrl: string;
    headers: Record<string, string>;
  } {
    const sourceUrl = validateHttpUrl(input.sourceUrl);
    let headers: Record<string, string>;
    try {
      headers = validateProxyHeaders(input.sourceHeaders);
    } catch (err) {
      throw new DownloadError(
        'INVALID_HEADERS',
        err instanceof Error ? err.message : 'Invalid request headers',
        400,
      );
    }

    const rawSettings = getRawSettings(this.db);
    const useJellyfinNaming = input.useJellyfinNaming ?? rawSettings.jellyfinNamingEnabled;
    const collisionPolicy: CollisionPolicy = input.collisionPolicy ?? 'error';

    let built;
    try {
      built = buildDestinationPath({
        baseDir: input.destinationBaseDir,
        mediaRoots: this.config.mediaRoots,
        mediaType: input.mediaType,
        title: input.title,
        year: input.year,
        season: input.season,
        episode: input.episode,
        originalFilename: input.originalFilename,
        extension: input.extension,
        useJellyfinNaming,
      });
    } catch (err) {
      if (err instanceof FilesystemError) {
        throw new DownloadError(err.code, err.message, err.statusCode, err.details);
      }
      throw err;
    }

    const now = this.now();
    const seasonKey = input.mediaType === 'series' ? Math.max(0, Math.floor(input.season ?? 1)) : -1;
    const episodeKey =
      input.mediaType === 'series' ? Math.max(0, Math.floor(input.episode ?? 1)) : -1;
    const sourceUrlRedacted = redactSecrets(sourceUrl, this.collectSecrets());
    const fingerprintJson = input.sourceFingerprint ? JSON.stringify(input.sourceFingerprint) : null;

    const inserted = withImmediateTx(this.db, () => {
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

      const result = this.db
        .query(
          `INSERT INTO downloads (
            request_id, request_item_id, media_type, imdb_id, title, season_key, episode_key,
            status, aria2_gid, source_url_redacted, source_fingerprint_json,
            destination_root, destination_path, staging_dir, collision_policy, jellyfin_naming,
            expected_bytes, downloaded_bytes, total_bytes, speed_bytes, eta_seconds,
            error_message, created_by, created_at, updated_at, completed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', NULL, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, NULL, NULL, ?, ?, ?, NULL)`,
        )
        .run(
          input.requestId ?? null,
          input.requestItemId ?? null,
          input.mediaType,
          input.imdbId,
          input.title,
          seasonKey,
          episodeKey,
          sourceUrlRedacted,
          fingerprintJson,
          built.mountRoot,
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

      if (input.requestItemId != null) {
        this.db
          .query(
            `UPDATE request_items
             SET status = 'queued', download_id = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(downloadId, now, input.requestItemId);
        if (input.requestId != null) {
          recomputeLinkedRequestInTx(this.db, input.requestId, now);
        }
      }

      return this.db
        .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
        .get(downloadId)!;
    });

    return {
      download: toDownloadDTO(inserted),
      sourceUrl,
      headers,
    };
  }

  async dispatchPreparedDownload(
    downloadId: number,
    payload: { url: string; headers?: Record<string, string> },
  ): Promise<DownloadDTO> {
    const row = this.db
      .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
      .get(downloadId);
    if (!row) {
      throw new DownloadError('NOT_FOUND', 'Download not found', 404);
    }

    mkdirSync(row.staging_dir, { recursive: true });
    const rawSettings = getRawSettings(this.db);

    try {
      const gid = await this.adapter.addUri({
        url: payload.url,
        dir: row.staging_dir,
        out: path.basename(row.destination_path),
        headers: payload.headers,
        split: rawSettings.downloadSplit,
        maxConnectionPerServer: rawSettings.downloadSplit,
        maxDownloadLimit: rawSettings.downloadSpeedLimit,
      });

      const now = this.now();
      const updated = withImmediateTx(this.db, () => {
        this.db
          .query('UPDATE downloads SET aria2_gid = ?, updated_at = ? WHERE id = ?')
          .run(gid, now, downloadId);
        return this.db
          .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
          .get(downloadId)!;
      });

      this.eventBus.emit('download.queued', {
        downloadId: updated.id,
        requestId: updated.request_id,
        requestItemId: updated.request_item_id,
        title: updated.title,
      });

      return toDownloadDTO(updated);
    } catch (err) {
      this.cleanupStagingDir(row.staging_dir);
      const safeError = sanitizeErrorMessage(
        err,
        this.collectSecrets([payload.url, ...Object.values(payload.headers ?? {})]),
      );
      this.markDownloadFailed(row, safeError);
      throw new DownloadError('DOWNLOAD_DISPATCH_FAILED', safeError, 502);
    }
  }

  async enqueueDownload(input: EnqueueDownloadInput): Promise<DownloadDTO> {
    const prepared = this.createDownloadRecordInTx(input);
    return this.dispatchPreparedDownload(prepared.download.id, {
      url: prepared.sourceUrl,
      headers: prepared.headers,
    });
  }

  async enqueueBatch(inputs: EnqueueDownloadInput[]): Promise<DownloadDTO[]> {
    const preparedList = withImmediateTx(this.db, () =>
      inputs.map((input) => this.createDownloadRecordInTx(input)),
    );

    const results: DownloadDTO[] = [];
    for (const prepared of preparedList) {
      const dispatched = await this.dispatchPreparedDownload(prepared.download.id, {
        url: prepared.sourceUrl,
        headers: prepared.headers,
      });
      results.push(dispatched);
    }
    return results;
  }

  listDownloads(options?: { status?: DownloadStatus[]; limit?: number }): DownloadDTO[] {
    const safeLimit = Math.max(1, Math.min(500, Math.floor(options?.limit ?? 200)));
    if (options?.status && options.status.length > 0) {
      const placeholders = options.status.map(() => '?').join(', ');
      const rows = this.db
        .query<DownloadRow, [...DownloadStatus[], number]>(
          `SELECT * FROM downloads WHERE status IN (${placeholders}) ORDER BY created_at DESC, id DESC LIMIT ?`,
        )
        .all(...options.status, safeLimit);
      return rows.map(toDownloadDTO);
    }

    const rows = this.db
      .query<DownloadRow, [number]>(
        'SELECT * FROM downloads ORDER BY created_at DESC, id DESC LIMIT ?',
      )
      .all(safeLimit);
    return rows.map(toDownloadDTO);
  }

  getDownload(downloadId: number): DownloadDTO | null {
    const row = this.db
      .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
      .get(downloadId);
    return row ? toDownloadDTO(row) : null;
  }

  async pauseDownload(downloadId: number): Promise<DownloadDTO> {
    const row = this.db
      .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
      .get(downloadId);
    if (!row) {
      throw new DownloadError('NOT_FOUND', 'Download not found', 404);
    }
    if (row.status !== 'queued' && row.status !== 'downloading') {
      throw new DownloadError('INVALID_STATE', `Cannot pause download in "${row.status}" state`, 409);
    }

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
      throw new DownloadError('INVALID_STATE', `Cannot resume download in "${row.status}" state`, 409);
    }

    if (!row.aria2_gid) {
      throw new DownloadError(
        'NO_ACTIVE_GID',
        'Download has no active engine handle; use retry with a fresh URL',
        409,
      );
    }

    await this.adapter.unpause(row.aria2_gid);

    const now = this.now();
    const updated = withImmediateTx(this.db, () => {
      this.db
        .query("UPDATE downloads SET status = 'downloading', updated_at = ? WHERE id = ?")
        .run(now, downloadId);
      return this.db
        .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
        .get(downloadId)!;
    });

    return toDownloadDTO(updated);
  }

  async cancelDownload(downloadId: number): Promise<DownloadDTO> {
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

    if (row.aria2_gid) {
      try {
        await this.adapter.forceRemove(row.aria2_gid);
      } catch {
        // Best-effort engine stop; proceed with staging cleanup and DB cancellation
      }
    }

    this.cleanupStagingDir(row.staging_dir);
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

      let requestRollup: LinkedRequestRollup | null = null;
      if (row.request_item_id != null) {
        const item = this.db
          .query<RequestItemRow, [number]>('SELECT * FROM request_items WHERE id = ?')
          .get(row.request_item_id);
        if (item && (item.status === 'queued' || item.status === 'downloading')) {
          this.db
            .query(
              `UPDATE request_items
               SET status = 'pending', download_id = NULL, updated_at = ?
               WHERE id = ?`,
            )
            .run(now, item.id);
          requestRollup = recomputeLinkedRequestInTx(this.db, item.request_id, now);
        }
      }

      const updated = this.db
        .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
        .get(downloadId)!;
      return { updated, requestRollup };
    });

    this.eventBus.emit('download.cancelled', {
      downloadId: outcome.updated.id,
      requestId: outcome.updated.request_id,
      requestItemId: outcome.updated.request_item_id,
    });

    if (outcome.requestRollup) {
      this.eventBus.emit('request.updated', {
        requestId: outcome.requestRollup.requestId,
        userId: outcome.requestRollup.userId,
        status: outcome.requestRollup.status,
        counts: outcome.requestRollup.counts,
      });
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

    let freshUrl: string;
    let freshHeaders: Record<string, string>;
    let expectedBytes = input.expectedBytes ?? row.expected_bytes;

    if (input.url && input.url.trim().length > 0) {
      freshUrl = validateHttpUrl(input.url);
      try {
        freshHeaders = validateProxyHeaders(input.headers);
      } catch (err) {
        throw new DownloadError(
          'INVALID_HEADERS',
          err instanceof Error ? err.message : 'Invalid request headers',
          400,
        );
      }
    } else if (this.resolveFreshStreamUrl) {
      const resolved = await this.resolveFreshStreamUrl(toDownloadDTO(row));
      if (!resolved || !resolved.url) {
        throw new DownloadError(
          'FRESH_URL_UNAVAILABLE',
          'Could not resolve a fresh stream URL for retry',
          400,
        );
      }
      freshUrl = validateHttpUrl(resolved.url);
      freshHeaders = validateProxyHeaders(resolved.headers);
      if (resolved.expectedBytes !== undefined) {
        expectedBytes = resolved.expectedBytes;
      }
    } else {
      throw new DownloadError(
        'FRESH_URL_REQUIRED',
        'A fresh stream URL is required to retry this download',
        400,
      );
    }

    // Re-validate destination confinement and collision before clean restart
    const collisionPolicy: CollisionPolicy = input.collisionPolicy ?? row.collision_policy;
    let nextDestPath: string;
    try {
      const verified = resolveSafeMediaPath(row.destination_path, this.config.mediaRoots, {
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

    // Clean any stale staging files for a clean restart (never blind --continue across changed URLs)
    this.cleanupStagingDir(row.staging_dir);
    mkdirSync(row.staging_dir, { recursive: true });

    const now = this.now();
    const redactedUrl = redactSecrets(freshUrl, this.collectSecrets());
    const fingerprintJson =
      input.sourceFingerprint !== undefined
        ? input.sourceFingerprint
          ? JSON.stringify(input.sourceFingerprint)
          : null
        : row.source_fingerprint_json;

    withImmediateTx(this.db, () => {
      this.db
        .query(
          `UPDATE downloads
           SET status = 'queued', aria2_gid = NULL, source_url_redacted = ?, source_fingerprint_json = ?,
               destination_path = ?, collision_policy = ?, expected_bytes = ?,
               downloaded_bytes = 0, total_bytes = ?, speed_bytes = 0, eta_seconds = NULL,
               error_message = NULL, completed_at = NULL, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          redactedUrl,
          fingerprintJson,
          nextDestPath,
          collisionPolicy,
          expectedBytes ?? null,
          expectedBytes ?? 0,
          now,
          downloadId,
        );

      if (row.request_item_id != null) {
        this.db
          .query(
            `UPDATE request_items
             SET status = 'queued', download_id = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(downloadId, now, row.request_item_id);
        if (row.request_id != null) {
          recomputeLinkedRequestInTx(this.db, row.request_id, now);
        }
      }
    });

    return this.dispatchPreparedDownload(downloadId, {
      url: freshUrl,
      headers: freshHeaders,
    });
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

    for (const row of activeRows) {
      if (this.finalizingIds.has(row.id)) continue;
      if (!row.aria2_gid) continue;

      let taskStatus;
      try {
        taskStatus = await this.adapter.tellStatus(row.aria2_gid);
      } catch {
        // Transient RPC error — wait for next poll tick
        continue;
      }

      if (!taskStatus) {
        // GID missing in aria2: check if a valid completed file already sits in staging
        const check = validateStagedMedia(row.staging_dir, {
          minSizeBytes: this.minMediaBytes,
          expectedBytes: row.expected_bytes,
        });
        if (check.ok) {
          await this.finalizeDownload(row);
        } else {
          this.cleanupStagingDir(row.staging_dir);
          this.markDownloadFailed(row, 'Download session was lost in download engine; retry required');
        }
        continue;
      }

      const now = this.now();

      if (taskStatus.status === 'complete') {
        await this.finalizeDownload(row);
        continue;
      }

      if (taskStatus.status === 'error') {
        this.cleanupStagingDir(row.staging_dir);
        const errMsg = sanitizeErrorMessage(
          taskStatus.errorMessage || `Download engine error code ${taskStatus.errorCode ?? 'unknown'}`,
          this.collectSecrets(),
        );
        this.markDownloadFailed(row, errMsg);
        continue;
      }

      if (taskStatus.status === 'removed') {
        this.cleanupStagingDir(row.staging_dir);
        withImmediateTx(this.db, () => {
          this.db
            .query(
              "UPDATE downloads SET status = 'cancelled', aria2_gid = NULL, speed_bytes = 0, eta_seconds = NULL, updated_at = ? WHERE id = ?",
            )
            .run(now, row.id);
        });
        this.eventBus.emit('download.cancelled', {
          downloadId: row.id,
          requestId: row.request_id,
          requestItemId: row.request_item_id,
        });
        continue;
      }

      const nextStatus: DownloadStatus =
        taskStatus.status === 'paused'
          ? 'paused'
          : taskStatus.status === 'active'
            ? 'downloading'
            : 'queued';

      const totalBytes = taskStatus.totalLength || row.total_bytes;
      const downloadedBytes = taskStatus.completedLength;
      const speedBytes = nextStatus === 'downloading' ? taskStatus.downloadSpeed : 0;
      const etaSeconds =
        speedBytes > 0 && totalBytes > downloadedBytes
          ? Math.ceil((totalBytes - downloadedBytes) / speedBytes)
          : null;

      const statusChanged = nextStatus !== row.status;
      const lastPersisted = this.lastDbPersistAt.get(row.id) ?? 0;

      if (statusChanged || now - lastPersisted >= this.dbCheckpointMs) {
        const requestRollup = withImmediateTx(this.db, () => {
          this.db
            .query(
              `UPDATE downloads
               SET status = ?, downloaded_bytes = ?, total_bytes = ?, speed_bytes = ?, eta_seconds = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run(nextStatus, downloadedBytes, totalBytes, speedBytes, etaSeconds, now, row.id);

          let rollup: LinkedRequestRollup | null = null;
          if (nextStatus === 'downloading' && row.request_item_id != null) {
            const item = this.db
              .query<RequestItemRow, [number]>('SELECT * FROM request_items WHERE id = ?')
              .get(row.request_item_id);
            if (item && item.status === 'queued') {
              this.db
                .query("UPDATE request_items SET status = 'downloading', updated_at = ? WHERE id = ?")
                .run(now, item.id);
              rollup = recomputeLinkedRequestInTx(this.db, item.request_id, now);
            }
          }
          return rollup;
        });
        this.lastDbPersistAt.set(row.id, now);

        if (requestRollup) {
          this.eventBus.emit('request.updated', {
            requestId: requestRollup.requestId,
            userId: requestRollup.userId,
            status: requestRollup.status,
            counts: requestRollup.counts,
          });
        }
      }

      const lastBroadcast = this.lastSseBroadcastAt.get(row.id) ?? 0;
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
    }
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
            resolveSafeMediaPath(row.destination_path, this.config.mediaRoots, {
              rejectSymlinkLeaf: true,
            });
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

        const validation = validateStagedMedia(row.staging_dir, {
          minSizeBytes: this.minMediaBytes,
          expectedBytes: row.expected_bytes,
        });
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
          this.cleanupStagingDir(row.staging_dir);
          this.markDownloadFailed(
            row,
            sanitizeErrorMessage(taskStatus.errorMessage || 'Download failed', this.collectSecrets()),
          );
          summary.failed += 1;
          continue;
        }
        if (
          taskStatus.status === 'active' ||
          taskStatus.status === 'waiting' ||
          taskStatus.status === 'paused'
        ) {
          const nextStatus: DownloadStatus =
            taskStatus.status === 'paused'
              ? 'paused'
              : taskStatus.status === 'active'
                ? 'downloading'
                : 'queued';
          this.db
            .query('UPDATE downloads SET status = ?, updated_at = ? WHERE id = ?')
            .run(nextStatus, this.now(), row.id);
          summary.active += 1;
          continue;
        }
      }

      // GID no longer exists in aria2: check if staging already holds a valid completed file
      const validation = validateStagedMedia(row.staging_dir, {
        minSizeBytes: this.minMediaBytes,
        expectedBytes: row.expected_bytes,
      });
      if (validation.ok) {
        const ok = await this.finalizeDownload(row);
        if (ok) summary.completed += 1;
        else summary.failed += 1;
      } else {
        this.cleanupStagingDir(row.staging_dir);
        this.markDownloadFailed(
          row,
          'Download interrupted by server restart; retry with a fresh stream URL',
        );
        summary.failed += 1;
      }
    }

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
        .query("UPDATE downloads SET status = 'validating', speed_bytes = 0, updated_at = ? WHERE id = ?")
        .run(validatingAt, row.id);

      const validation = validateStagedMedia(row.staging_dir, {
        minSizeBytes: this.minMediaBytes,
        expectedBytes: row.expected_bytes,
      });

      if (!validation.ok) {
        this.cleanupStagingDir(row.staging_dir);
        const safeReason = sanitizeErrorMessage(validation.reason, this.collectSecrets());
        this.markDownloadFailed(row, safeReason);
        return false;
      }

      this.db
        .query("UPDATE downloads SET status = 'moving', updated_at = ? WHERE id = ?")
        .run(this.now(), row.id);

      let moved;
      try {
        moved = moveStagedFileSafely({
          sourcePath: validation.filePath,
          destinationPath: row.destination_path,
          mediaRoots: this.config.mediaRoots,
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

        let requestRollup: LinkedRequestRollup | null = null;
        if (row.request_item_id != null) {
          this.db
            .query(
              `UPDATE request_items
               SET status = 'available', fulfillment_method = 'download', resolved_at = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run(completedAt, completedAt, row.request_item_id);
          if (row.request_id != null) {
            requestRollup = recomputeLinkedRequestInTx(this.db, row.request_id, completedAt);
          }
        }

        const settings = getRawSettings(this.db);
        if (settings.jellyfinEnabled) {
          enqueueJellyfinRefresh(this.db, {
            containerPath: moved.finalPath,
            mountRoot: moved.mountRoot,
            debounceMs: this.jellyfinDebounceMs,
            now: completedAt,
          });
        }

        return { requestRollup };
      });

      this.lastSseBroadcastAt.delete(row.id);
      this.lastDbPersistAt.delete(row.id);

      this.eventBus.emit('download.completed', {
        downloadId: row.id,
        requestId: row.request_id,
        requestItemId: row.request_item_id,
        destinationPath: moved.finalPath,
      });

      if (outcome.requestRollup) {
        this.eventBus.emit('request.updated', {
          requestId: outcome.requestRollup.requestId,
          userId: outcome.requestRollup.userId,
          status: outcome.requestRollup.status,
          counts: outcome.requestRollup.counts,
        });
      }

      return true;
    } finally {
      this.finalizingIds.delete(row.id);
    }
  }

  private completeAlreadyMovedRow(row: DownloadRow): void {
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

      let requestRollup: LinkedRequestRollup | null = null;
      if (row.request_item_id != null) {
        this.db
          .query(
            `UPDATE request_items
             SET status = 'available', fulfillment_method = 'download', resolved_at = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(completedAt, completedAt, row.request_item_id);
        if (row.request_id != null) {
          requestRollup = recomputeLinkedRequestInTx(this.db, row.request_id, completedAt);
        }
      }

      const settings = getRawSettings(this.db);
      if (settings.jellyfinEnabled) {
        enqueueJellyfinRefresh(this.db, {
          containerPath: row.destination_path,
          mountRoot: row.destination_root,
          debounceMs: this.jellyfinDebounceMs,
          now: completedAt,
        });
      }

      return { requestRollup };
    });

    this.eventBus.emit('download.completed', {
      downloadId: row.id,
      requestId: row.request_id,
      requestItemId: row.request_item_id,
      destinationPath: row.destination_path,
    });

    if (outcome.requestRollup) {
      this.eventBus.emit('request.updated', {
        requestId: outcome.requestRollup.requestId,
        userId: outcome.requestRollup.userId,
        status: outcome.requestRollup.status,
        counts: outcome.requestRollup.counts,
      });
    }
  }

  private markDownloadFailed(row: DownloadRow, redactedError: string): void {
    const now = this.now();
    const outcome = withImmediateTx(this.db, () => {
      this.db
        .query(
          `UPDATE downloads
           SET status = 'failed', aria2_gid = NULL, speed_bytes = 0, eta_seconds = NULL,
               error_message = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(redactedError, now, row.id);

      let requestRollup: LinkedRequestRollup | null = null;
      if (row.request_item_id != null) {
        const item = this.db
          .query<RequestItemRow, [number]>('SELECT * FROM request_items WHERE id = ?')
          .get(row.request_item_id);
        if (item && (item.status === 'queued' || item.status === 'downloading')) {
          this.db
            .query("UPDATE request_items SET status = 'failed', updated_at = ? WHERE id = ?")
            .run(now, item.id);
          requestRollup = recomputeLinkedRequestInTx(this.db, item.request_id, now);
        }
      }

      return { requestRollup };
    });

    this.lastSseBroadcastAt.delete(row.id);
    this.lastDbPersistAt.delete(row.id);

    this.eventBus.emit('download.failed', {
      downloadId: row.id,
      requestId: row.request_id,
      requestItemId: row.request_item_id,
      error: redactedError,
    });

    if (outcome.requestRollup) {
      this.eventBus.emit('request.updated', {
        requestId: outcome.requestRollup.requestId,
        userId: outcome.requestRollup.userId,
        status: outcome.requestRollup.status,
        counts: outcome.requestRollup.counts,
      });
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
