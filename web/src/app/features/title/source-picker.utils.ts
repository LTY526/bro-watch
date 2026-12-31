import type {
  BatchConfidence,
  BatchDownloadResponse,
  BatchMatchEpisodeResult,
  CatalogMediaType,
  CollisionPolicy,
  DownloadResponse,
  EnqueueDownloadPayload,
  FulfillAction,
  FulfillDispositionPayload,
  FulfillRequestPayload,
  ParsedStreamDTO,
  RequestOrigin,
  SourcePickerPreferencesDTO,
  SourcePickerResolution,
  SourcePickerSortOrder,
  SubtitleSelectionInput,
  UnsupportedReason,
  UpdateSourcePickerPreferencesPayload,
} from '../../core/models';

export type StreamSortOrder = SourcePickerSortOrder;
export type SourcePickerPreferenceField = 'resolution' | 'sortOrder' | 'cachedOnly';

export const SOURCE_PICKER_RESOLUTIONS: readonly SourcePickerResolution[] = [
  'all',
  '2160p',
  '1080p',
  '720p',
  '480p',
] as const;

export const SOURCE_PICKER_SORT_ORDERS: readonly SourcePickerSortOrder[] = [
  'addon',
  'size_desc',
  'size_asc',
] as const;

export const SOURCE_PICKER_PREFS_STORAGE_PREFIX = 'bro-watch:source-picker-prefs:';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const VALID_RESOLUTIONS = new Set<string>(SOURCE_PICKER_RESOLUTIONS);
const VALID_SORT_ORDERS = new Set<string>(SOURCE_PICKER_SORT_ORDERS);

export function getSourcePickerPrefsStorageKey(userId: number | null | undefined): string | null {
  if (typeof userId !== 'number' || !Number.isSafeInteger(userId) || userId <= 0) {
    return null;
  }
  return `${SOURCE_PICKER_PREFS_STORAGE_PREFIX}${userId}`;
}

export function parseStoredSourcePickerPreferences(
  raw: string | null | undefined,
): UpdateSourcePickerPreferencesPayload | null {
  if (typeof raw !== 'string' || raw.trim().length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (
    typeof record['resolution'] !== 'string' ||
    !VALID_RESOLUTIONS.has(record['resolution']) ||
    typeof record['sortOrder'] !== 'string' ||
    !VALID_SORT_ORDERS.has(record['sortOrder']) ||
    typeof record['cachedOnly'] !== 'boolean'
  ) {
    return null;
  }
  return {
    resolution: record['resolution'] as SourcePickerResolution,
    sortOrder: record['sortOrder'] as SourcePickerSortOrder,
    cachedOnly: record['cachedOnly'],
  };
}

function resolveDefaultStorage(): StorageLike | null {
  try {
    return typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

export function readLocalSourcePickerPreferences(
  userId: number | null | undefined,
  storage?: StorageLike | null,
): UpdateSourcePickerPreferencesPayload | null {
  const key = getSourcePickerPrefsStorageKey(userId);
  if (!key) return null;
  const targetStorage = storage === undefined ? resolveDefaultStorage() : storage;
  if (!targetStorage) return null;
  try {
    return parseStoredSourcePickerPreferences(targetStorage.getItem(key));
  } catch {
    return null;
  }
}

export function writeLocalSourcePickerPreferences(
  userId: number | null | undefined,
  prefs: UpdateSourcePickerPreferencesPayload,
  storage?: StorageLike | null,
): void {
  const key = getSourcePickerPrefsStorageKey(userId);
  if (!key) return;
  const targetStorage = storage === undefined ? resolveDefaultStorage() : storage;
  if (!targetStorage) return;
  const payload: UpdateSourcePickerPreferencesPayload = {
    resolution: VALID_RESOLUTIONS.has(prefs.resolution) ? prefs.resolution : 'all',
    sortOrder: VALID_SORT_ORDERS.has(prefs.sortOrder) ? prefs.sortOrder : 'addon',
    cachedOnly: Boolean(prefs.cachedOnly),
  };
  try {
    targetStorage.setItem(key, JSON.stringify(payload));
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

export function resolveSourcePickerPreferencesMerge(options: {
  local: UpdateSourcePickerPreferencesPayload | null;
  remote: SourcePickerPreferencesDTO | null;
  cachedOnlyDefault: boolean;
  userEditedFields: ReadonlySet<SourcePickerPreferenceField>;
  current: UpdateSourcePickerPreferencesPayload;
}): UpdateSourcePickerPreferencesPayload {
  let base: UpdateSourcePickerPreferencesPayload;

  if (
    options.remote &&
    VALID_RESOLUTIONS.has(options.remote.resolution) &&
    VALID_SORT_ORDERS.has(options.remote.sortOrder) &&
    typeof options.remote.cachedOnly === 'boolean'
  ) {
    base = {
      resolution: options.remote.resolution,
      sortOrder: options.remote.sortOrder,
      cachedOnly: options.remote.cachedOnly,
    };
  } else if (options.local) {
    base = { ...options.local };
  } else {
    base = {
      resolution: 'all',
      sortOrder: 'addon',
      cachedOnly: options.cachedOnlyDefault,
    };
  }

  return {
    resolution: options.userEditedFields.has('resolution')
      ? options.current.resolution
      : base.resolution,
    sortOrder: options.userEditedFields.has('sortOrder')
      ? options.current.sortOrder
      : base.sortOrder,
    cachedOnly: options.userEditedFields.has('cachedOnly')
      ? options.current.cachedOnly
      : base.cachedOnly,
  };
}

export const SOURCE_PICKER_BATCH_SIZE = 25;

export interface StreamBatchSlice {
  items: ParsedStreamDTO[];
  visibleCount: number;
  totalCount: number;
  remainingCount: number;
  hasMore: boolean;
}

export function sliceVisibleStreams(
  streams: readonly ParsedStreamDTO[],
  limit: number,
  batchSize = SOURCE_PICKER_BATCH_SIZE,
): StreamBatchSlice {
  const safeBatch = Math.max(
    1,
    Math.floor(Number.isFinite(batchSize) ? batchSize : SOURCE_PICKER_BATCH_SIZE),
  );
  const safeLimit = Math.max(safeBatch, Math.floor(Number.isFinite(limit) ? limit : safeBatch));
  const items = streams.slice(0, safeLimit);
  const remainingCount = Math.max(0, streams.length - items.length);
  return {
    items,
    visibleCount: items.length,
    totalCount: streams.length,
    remainingCount,
    hasMore: remainingCount > 0,
  };
}

export function nextStreamBatchLimit(
  currentLimit: number,
  totalCount: number,
  batchSize = SOURCE_PICKER_BATCH_SIZE,
): number {
  const safeBatch = Math.max(
    1,
    Math.floor(Number.isFinite(batchSize) ? batchSize : SOURCE_PICKER_BATCH_SIZE),
  );
  const base = Math.max(
    safeBatch,
    Math.floor(Number.isFinite(currentLimit) ? currentLimit : safeBatch),
  );
  const safeTotal = Math.max(0, Math.floor(Number.isFinite(totalCount) ? totalCount : 0));
  if (safeTotal <= 0) return safeBatch;
  return Math.min(safeTotal, base + safeBatch);
}

export interface StreamFilterCriteria {
  resolution: string;
  cachedOnly: boolean;
  query: string;
  sort: StreamSortOrder;
}

export interface BatchEpisodeSelection {
  season: number;
  episode: number;
  episodeTitle?: string | null;
  requestItemId?: number;
}

export interface BatchReviewRow {
  season: number;
  episode: number;
  episodeTitle: string;
  requestItemId?: number;
  confidence: BatchConfidence;
  selectedStream: ParsedStreamDTO | null;
  alternatives: ParsedStreamDTO[];
  action: FulfillAction;
  note: string;
  reason: string;
  loadingStreams?: boolean;
  error?: string;
}

export function normalizeResolutionTag(res: string | null | undefined): string {
  if (!res) return '';
  const lower = res.trim().toLowerCase();
  if (lower === '4k' || lower === 'uhd' || lower === '2160p') return '2160p';
  if (lower === '1080p' || lower === 'fhd') return '1080p';
  if (lower === '720p' || lower === 'hd') return '720p';
  if (lower === '480p' || lower === 'sd') return '480p';
  return lower;
}

export function filterAndSortStreams(
  streams: readonly ParsedStreamDTO[],
  criteria: StreamFilterCriteria,
): ParsedStreamDTO[] {
  const targetRes =
    criteria.resolution === 'all' ? 'all' : normalizeResolutionTag(criteria.resolution);
  const query = criteria.query.trim().toLowerCase();

  const filtered = streams.filter((stream) => {
    if (criteria.cachedOnly && stream.playable && stream.cacheStatus !== 'cached') {
      return false;
    }

    if (targetRes !== 'all') {
      if (!stream.playable) return false;
      if (normalizeResolutionTag(stream.resolution) !== targetRes) {
        return false;
      }
    }

    if (query.length > 0) {
      const haystack = [
        stream.filename,
        stream.releaseGroup,
        stream.rawName,
        stream.rawDescription,
        stream.addonName,
        stream.resolution,
        stream.codec,
        ...stream.hdr,
        ...stream.audio,
        ...(stream.audioChannels ?? []),
        ...(stream.languages ?? []),
        ...(stream.subtitles ?? []),
      ]
        .filter((part): part is string => typeof part === 'string' && part.length > 0)
        .join(' ')
        .toLowerCase();

      if (!haystack.includes(query)) {
        return false;
      }
    }

    return true;
  });

  if (criteria.sort === 'addon') {
    return filtered;
  }

  return [...filtered].sort((a, b) => {
    // Keep playable items before unsupported/error entries when sorting by size
    if (a.playable !== b.playable) {
      return a.playable ? -1 : 1;
    }
    const sizeA = a.sizeBytes ?? -1;
    const sizeB = b.sizeBytes ?? -1;
    if (sizeA === -1 && sizeB === -1) return 0;
    if (sizeA === -1) return 1;
    if (sizeB === -1) return -1;
    return criteria.sort === 'size_desc' ? sizeB - sizeA : sizeA - sizeB;
  });
}

export function requiresUncachedConfirmation(stream: ParsedStreamDTO | null | undefined): boolean {
  return Boolean(stream && stream.playable && stream.cacheStatus === 'uncached');
}

export function formatStreamAudioSummary(
  stream: Pick<ParsedStreamDTO, 'audio' | 'audioChannels'>,
): string | null {
  const parts: string[] = [];
  if (stream.audio.length > 0) {
    parts.push(stream.audio.join(' / '));
  }
  const channels = stream.audioChannels ?? [];
  if (channels.length > 0) {
    parts.push(channels.join(' / '));
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function formatStreamMetadataSummary(
  stream: Pick<ParsedStreamDTO, 'audio' | 'audioChannels' | 'languages' | 'subtitles'>,
): string | null {
  const parts: string[] = [];
  const audio = formatStreamAudioSummary(stream);
  if (audio) parts.push(audio);
  if ((stream.languages?.length ?? 0) > 0) {
    parts.push(stream.languages!.join(', '));
  }
  if ((stream.subtitles?.length ?? 0) > 0) {
    parts.push(`Sub: ${stream.subtitles!.join(', ')}`);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function formatUnsupportedReason(reason: UnsupportedReason): string {
  switch (reason) {
    case 'infoHash':
      return 'Direct HTTP stream required (non-HTTP source cannot be queued)';
    case 'nzb':
      return 'Direct HTTP stream required (newsgroup link cannot be queued)';
    case 'youtube':
      return 'External video link cannot be queued as a media file';
    case 'external':
      return 'External web link (not a direct HTTP stream)';
    case 'archive':
      return 'Compressed archive streams are not supported';
    case 'error_row':
      return 'Stream addon returned an informational or error row';
    case 'invalid_url':
      return 'Missing or invalid HTTP stream URL';
    default:
      return 'Unsupported stream entry';
  }
}

export function extractFileExtension(filename: string | null | undefined): string | null {
  if (!filename) return null;
  const trimmed = filename.trim();
  const lastDot = trimmed.lastIndexOf('.');
  if (lastDot <= 0 || lastDot === trimmed.length - 1) return null;
  const ext = trimmed.slice(lastDot + 1).toLowerCase();
  return /^[a-z0-9]{1,8}$/.test(ext) ? ext : null;
}

export function groupSelectionsBySeason(
  selections: readonly BatchEpisodeSelection[],
): Map<number, BatchEpisodeSelection[]> {
  const grouped = new Map<number, BatchEpisodeSelection[]>();
  const sorted = [...selections].sort((a, b) => {
    if (a.season !== b.season) {
      if (a.season === 0) return 1;
      if (b.season === 0) return -1;
      return a.season - b.season;
    }
    return a.episode - b.episode;
  });

  for (const item of sorted) {
    const list = grouped.get(item.season) ?? [];
    if (!list.some((existing) => existing.episode === item.episode)) {
      list.push(item);
      grouped.set(item.season, list);
    }
  }
  return grouped;
}

export function createBatchReviewRows(
  season: number,
  episodes: readonly BatchEpisodeSelection[],
  anchorEpisode: number,
  anchorStream: ParsedStreamDTO,
  anchorAlternatives: readonly ParsedStreamDTO[],
  matchResults: readonly BatchMatchEpisodeResult[],
  isRequestFulfillment: boolean,
): BatchReviewRow[] {
  const resultMap = new Map<number, BatchMatchEpisodeResult>();
  for (const res of matchResults) {
    resultMap.set(res.episode, res);
  }

  return [...episodes]
    .sort((a, b) => a.episode - b.episode)
    .map((ep) => {
      const epTitle = ep.episodeTitle?.trim() || `Episode ${ep.episode}`;

      if (ep.episode === anchorEpisode) {
        const playableAlts = anchorAlternatives.filter((s) => s.playable && s.url);
        const dedupedAlts = playableAlts.some((s) => s.id === anchorStream.id)
          ? playableAlts
          : [anchorStream, ...playableAlts];
        return {
          season,
          episode: ep.episode,
          episodeTitle: epTitle,
          requestItemId: ep.requestItemId,
          confidence: 'high' as BatchConfidence,
          selectedStream: anchorStream,
          alternatives: dedupedAlts,
          action: 'download' as FulfillAction,
          note: '',
          reason: '',
        };
      }

      const match = resultMap.get(ep.episode);
      const matchedStream =
        match?.matchedStream && match.matchedStream.playable && match.matchedStream.url
          ? match.matchedStream
          : null;
      const playableAlts = (match?.alternatives ?? []).filter((s) => s.playable && s.url);
      if (matchedStream && !playableAlts.some((s) => s.id === matchedStream.id)) {
        playableAlts.unshift(matchedStream);
      }

      return {
        season,
        episode: ep.episode,
        episodeTitle: epTitle,
        requestItemId: ep.requestItemId,
        confidence: matchedStream ? (match?.confidence ?? 'medium') : 'none',
        selectedStream: matchedStream,
        alternatives: playableAlts,
        action: matchedStream ? 'download' : isRequestFulfillment ? 'pending' : 'pending',
        note: '',
        reason: '',
        error: match?.error,
      };
    });
}

export function shouldShowAlternativeSelector(
  row: Pick<BatchReviewRow, 'selectedStream' | 'alternatives'>,
): boolean {
  return row.alternatives.length > 1 || (!row.selectedStream && row.alternatives.length === 1);
}

export function applyAlternativeSelection(row: BatchReviewRow, streamId: string): BatchReviewRow {
  const nextStream = streamId ? (row.alternatives.find((a) => a.id === streamId) ?? null) : null;
  return {
    ...row,
    selectedStream: nextStream,
    action: nextStream ? 'download' : row.action === 'download' ? 'pending' : row.action,
  };
}

export function buildFulfillRequestPayload(
  rows: readonly BatchReviewRow[],
  options: {
    expectedVersion?: number;
    destinationDir: string;
    useJellyfinNaming: boolean;
    smartNaming?: boolean;
    collisionPolicy: CollisionPolicy;
    triggerJellyfinRefresh?: boolean;
    subtitlesByEpisode?: ReadonlyMap<string, readonly SubtitleSelectionInput[]>;
  },
): FulfillRequestPayload {
  const dispositions: FulfillDispositionPayload[] = [];

  for (const row of rows) {
    if (typeof row.requestItemId !== 'number' || row.requestItemId <= 0) {
      continue;
    }

    if (row.action === 'download') {
      if (!row.selectedStream?.url) {
        throw new Error(
          `Episode S${String(row.season).padStart(2, '0')}E${String(row.episode).padStart(2, '0')} has no playable stream selected`,
        );
      }
      const stream = row.selectedStream;
      const attachedSubtitles =
        options.subtitlesByEpisode?.get(`${row.season}:${row.episode}`) ?? [];
      dispositions.push({
        requestItemId: row.requestItemId,
        action: 'download',
        stream: {
          url: stream.url!,
          headers: stream.proxyHeaders ?? null,
          sourceName: stream.filename ?? stream.rawName,
          expectedBytes: stream.sizeBytes ?? null,
          fingerprint: stream.sourceFingerprint as unknown as Record<string, unknown>,
          originalFilename: stream.filename ?? null,
          extension: extractFileExtension(stream.filename),
        },
        destination: {
          dir: options.destinationDir,
          useJellyfinNaming: options.useJellyfinNaming,
          ...(options.smartNaming !== undefined ? { smartNaming: options.smartNaming } : {}),
          collisionPolicy: options.collisionPolicy,
        },
        ...(attachedSubtitles.length > 0 ? { subtitles: [...attachedSubtitles] } : {}),
      });
    } else if (row.action === 'external') {
      dispositions.push({
        requestItemId: row.requestItemId,
        action: 'external',
        note: row.note.trim() || null,
      });
    } else if (row.action === 'decline') {
      const reason = row.reason.trim();
      if (!reason) {
        throw new Error(
          `Please enter a rejection reason for S${String(row.season).padStart(2, '0')}E${String(row.episode).padStart(2, '0')}`,
        );
      }
      dispositions.push({
        requestItemId: row.requestItemId,
        action: 'decline',
        reason,
      });
    } else {
      dispositions.push({
        requestItemId: row.requestItemId,
        action: 'pending',
      });
    }
  }

  return {
    ...(options.expectedVersion !== undefined ? { expectedVersion: options.expectedVersion } : {}),
    ...(options.triggerJellyfinRefresh !== undefined
      ? { triggerJellyfinRefresh: options.triggerJellyfinRefresh }
      : {}),
    dispositions,
  };
}

export interface DirectDownloadToastSummary {
  message: string;
  detail?: string;
}

export function formatSingleDirectDownloadToast(
  title: string,
  res: Pick<DownloadResponse, 'download' | 'request'>,
): DirectDownloadToastSummary {
  const message = `Queued ${title} for download`;
  if (res.request) {
    if (res.request.origin === 'direct') {
      return { message, detail: 'Tracked in Requests' };
    }
    return { message, detail: 'Linked to pending request' };
  }
  if (res.download.requestId != null) {
    return { message, detail: 'Linked to pending request' };
  }
  return { message };
}

export function formatBatchDirectDownloadToast(
  itemCount: number,
  res: Pick<BatchDownloadResponse, 'downloads' | 'requests'>,
): DirectDownloadToastSummary {
  const message = `Queued ${itemCount} episode download${itemCount === 1 ? '' : 's'}`;
  const originByRequestId = new Map<number, RequestOrigin>();
  for (const req of res.requests ?? []) {
    if (req.origin) {
      originByRequestId.set(req.id, req.origin);
    }
  }

  let linkedUserCount = 0;
  let directTrackedCount = 0;
  for (const dl of res.downloads ?? []) {
    if (dl.requestId == null) continue;
    const origin = originByRequestId.get(dl.requestId);
    if (origin === 'direct') {
      directTrackedCount += 1;
    } else {
      linkedUserCount += 1;
    }
  }

  if (linkedUserCount > 0 && directTrackedCount > 0) {
    return {
      message,
      detail: `Linked ${linkedUserCount} to pending request${linkedUserCount === 1 ? '' : 's'} · ${directTrackedCount} tracked directly`,
    };
  }
  if (linkedUserCount > 0) {
    return {
      message,
      detail: `Linked ${linkedUserCount} to pending request${linkedUserCount === 1 ? '' : 's'}`,
    };
  }
  if (directTrackedCount > 0) {
    return { message, detail: 'Tracked in Requests' };
  }
  return { message };
}

export function buildDirectDownloadPayloads(
  rows: readonly BatchReviewRow[],
  options: {
    mediaType: CatalogMediaType;
    imdbId: string;
    title: string;
    year?: string | null;
    posterUrl?: string | null;
    destinationDir: string;
    useJellyfinNaming: boolean;
    smartNaming?: boolean;
    collisionPolicy: CollisionPolicy;
    subtitlesByEpisode?: ReadonlyMap<string, readonly SubtitleSelectionInput[]>;
  },
): EnqueueDownloadPayload[] {
  const normalizedPosterUrl =
    typeof options.posterUrl === 'string' && options.posterUrl.trim().length > 0
      ? options.posterUrl.trim()
      : null;
  const payloads: EnqueueDownloadPayload[] = [];
  for (const row of rows) {
    if (row.action !== 'download' || !row.selectedStream?.url) continue;
    const stream = row.selectedStream;
    const attachedSubtitles = options.subtitlesByEpisode?.get(`${row.season}:${row.episode}`) ?? [];
    payloads.push({
      mediaType: options.mediaType,
      imdbId: options.imdbId,
      title: options.title,
      year: options.year ?? null,
      ...(normalizedPosterUrl ? { posterUrl: normalizedPosterUrl } : {}),
      season: options.mediaType === 'series' ? row.season : null,
      episode: options.mediaType === 'series' ? row.episode : null,
      episodeTitle: options.mediaType === 'series' ? row.episodeTitle : null,
      sourceUrl: stream.url!,
      sourceHeaders: stream.proxyHeaders ?? null,
      sourceFingerprint: stream.sourceFingerprint as unknown as Record<string, unknown>,
      destinationBaseDir: options.destinationDir,
      originalFilename: stream.filename ?? null,
      extension: extractFileExtension(stream.filename),
      useJellyfinNaming: options.useJellyfinNaming,
      ...(options.smartNaming !== undefined ? { smartNaming: options.smartNaming } : {}),
      collisionPolicy: options.collisionPolicy,
      expectedBytes: stream.sizeBytes ?? null,
      ...(attachedSubtitles.length > 0 ? { subtitles: [...attachedSubtitles] } : {}),
    });
  }
  return payloads;
}
