import type {
  CatalogMediaType,
  CollisionPolicy,
  DownloadDTO,
  DownloadSourceProvider,
  DownloadSourceRef,
  EnqueueDownloadPayload,
  EpisodeMapFileInput,
  EpisodeMapRequest,
  EpisodeMapResponse,
  EpisodeMapTargetEpisode,
  EpisodeMapperAction,
  EpisodeMapperConfidence,
  EpisodeMapperRole,
  EpisodeMapperSkipReason,
  ExternalSubtitleInput,
  FulfillDispositionPayload,
  FulfillRequestPayload,
  FulfillmentProviderDTO,
  OpenListEntryDTO,
  ProviderRetryStrategy,
  RetryDownloadPayload,
  StandaloneExternalSubtitleItemInput,
  StandaloneExternalSubtitlesRequest,
  UrlProbeItemInput,
  UrlProbeItemResult,
} from '../../core/models';
import { sortProvidersByOrder } from '../../core/provider-settings.utils';
import type { BatchEpisodeSelection } from './source-picker.utils';

export const ALLOWED_VIDEO_EXTENSIONS = new Set<string>([
  '.mkv',
  '.mp4',
  '.m4v',
  '.avi',
  '.mov',
  '.webm',
  '.ts',
  '.m2ts',
  '.mpg',
  '.mpeg',
  '.flv',
  '.wmv',
  '.ogv',
  '.3gp',
]);

export const ALLOWED_SUBTITLE_EXTENSIONS = new Set<string>([
  '.srt',
  '.ass',
  '.ssa',
  '.vtt',
  '.sub',
]);

export const DIRECT_URL_VIDEO_EXTENSION_CHOICES: readonly string[] = [
  '.mp4',
  '.mkv',
  '.webm',
  '.mov',
  '.ts',
  '.avi',
] as const;

export const MAX_PROBE_URL_BATCH = 50;
export const MAX_DIRECT_DOWNLOAD_BATCH = 100;
export const MAX_STANDALONE_SUBTITLE_BATCH = 100;
export const MAX_MAP_EPISODES_FILES = 500;
export const MAX_EXTERNAL_SUBTITLES_PER_VIDEO = 20;

export const EXTERNAL_SUBTITLE_LANGUAGE_CHOICES: readonly string[] = [
  'zh-cn',
  'zh-tw',
  'zh',
  'en',
  'ja',
  'ko',
  'fr',
  'de',
  'es',
  'pt',
  'ru',
  'it',
] as const;

const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const SUBTITLE_LANGUAGE_PATTERN = /^[a-z]{2,3}(?:-[a-z0-9]{2,4})?$/;
const EXTENSION_PATTERN = /^\.[a-z0-9]{1,10}$/;

export interface ExternalSourceCandidate {
  id: string;
  sourceProvider: DownloadSourceProvider;
  filename: string;
  sizeBytes: number | null;
  extension: string | null;
  sourceRef?: DownloadSourceRef | null;
  sourceUrl?: string | null;
  sourceHeaders?: Record<string, string> | null;
  skipRedirectResolve?: boolean;
  splitOverride?: number | null;
  detectedRole?: EpisodeMapperRole;
}

export interface DirectUrlDraftEntry {
  id: string;
  lineNumber: number;
  url: string;
  explicitLabel: string | null;
  filename: string;
  extension: string | null;
  extensionOverride: string | null;
  sizeBytes: number | null;
  contentType: string | null;
  probeStatus: 'idle' | 'ok' | 'error';
  probeError: string | null;
}

export interface DirectUrlParseResult {
  entries: DirectUrlDraftEntry[];
  errors: string[];
}

export interface ParsedHeadersResult {
  headers: Record<string, string> | null;
  errors: string[];
}

export interface OpenListBreadcrumb {
  label: string;
  path: string;
}

export interface EditableExternalMapperRow {
  id: string;
  sourceProvider: DownloadSourceProvider;
  sourceRef?: DownloadSourceRef | null;
  sourceUrl?: string | null;
  sourceHeaders?: Record<string, string> | null;
  skipRedirectResolve?: boolean;
  splitOverride?: number | null;
  filename: string;
  sizeBytes: number | null;
  extension: string | null;
  role: EpisodeMapperRole;
  season: number | null;
  episode: number | null;
  rawParsedEpisode: number | null;
  subtitleLanguage: string | null;
  requestItemId: number | null;
  confidence: EpisodeMapperConfidence;
  inLibrary: boolean;
  alreadyDownloaded: boolean;
  skipReason: EpisodeMapperSkipReason;
  action: EpisodeMapperAction;
}

export interface ExternalMapperContextInfo {
  mediaType: CatalogMediaType;
  imdbId: string;
  title: string;
  year?: string | null;
  posterUrl?: string | null;
  episodes: readonly BatchEpisodeSelection[];
  requestId?: number | null;
  expectedVersion?: number | null;
}

export interface ExternalMapperSubmissionOptions {
  destinationDir: string;
  useJellyfinNaming: boolean;
  smartNaming?: boolean;
  collisionPolicy: CollisionPolicy;
}

export interface ExternalMapperCounts {
  keptVideos: number;
  pairedSubtitles: number;
  standaloneSubtitles: number;
  keptUncategorized: number;
  removed: number;
  actionableTotal: number;
}

export interface ExternalMapperSubmissionPlan {
  fulfillPayload: FulfillRequestPayload | null;
  directDownloads: EnqueueDownloadPayload[];
  standaloneSubtitlesRequest: StandaloneExternalSubtitlesRequest | null;
  counts: ExternalMapperCounts;
  errors: string[];
}

export function normalizeExtensionWithDot(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  const withDot = trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
  return EXTENSION_PATTERN.test(withDot) ? withDot : null;
}

export function extractDotExtension(filename: string | null | undefined): string | null {
  if (typeof filename !== 'string') return null;
  const trimmed = filename.trim();
  const lastSlash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  const leaf = lastSlash >= 0 ? trimmed.slice(lastSlash + 1) : trimmed;
  const lastDot = leaf.lastIndexOf('.');
  if (lastDot <= 0 || lastDot === leaf.length - 1) return null;
  return normalizeExtensionWithDot(leaf.slice(lastDot));
}

export function isAllowedVideoExtension(ext: string | null | undefined): boolean {
  const normalized = normalizeExtensionWithDot(ext);
  return normalized !== null && ALLOWED_VIDEO_EXTENSIONS.has(normalized);
}

export function isAllowedSubtitleExtension(ext: string | null | undefined): boolean {
  const normalized = normalizeExtensionWithDot(ext);
  return normalized !== null && ALLOWED_SUBTITLE_EXTENSIONS.has(normalized);
}

export function isValidSubtitleLanguageCode(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim().toLowerCase();
  return trimmed.length >= 2 && trimmed.length <= 12 && SUBTITLE_LANGUAGE_PATTERN.test(trimmed);
}

export function isValidHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function extractFilenameFromHttpUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const segments = parsed.pathname.split('/').filter((seg) => seg.length > 0);
    const last = segments[segments.length - 1];
    if (!last) return null;
    try {
      const decoded = decodeURIComponent(last).trim();
      return decoded || null;
    } catch {
      return last.trim() || null;
    }
  } catch {
    return null;
  }
}

export function getEffectiveDirectUrlExtension(entry: Pick<DirectUrlDraftEntry, 'extension' | 'extensionOverride' | 'filename'>): string | null {
  return (
    normalizeExtensionWithDot(entry.extensionOverride) ??
    normalizeExtensionWithDot(entry.extension) ??
    extractDotExtension(entry.filename)
  );
}

export function chunkArray<T>(items: readonly T[], maxChunkSize: number): T[][] {
  const size = Math.max(1, Math.floor(maxChunkSize));
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

export function toPositiveExpectedBytes(sizeBytes: number | null | undefined): number | null {
  if (typeof sizeBytes !== 'number' || !Number.isFinite(sizeBytes)) return null;
  const floored = Math.floor(sizeBytes);
  return floored > 0 ? floored : null;
}

export function directUrlNeedsVideoExtensionWarning(entry: Pick<DirectUrlDraftEntry, 'extension' | 'extensionOverride' | 'filename'>): boolean {
  const effectiveExt = getEffectiveDirectUrlExtension(entry);
  return effectiveExt === null;
}

export function parseDirectUrlLines(rawText: string): DirectUrlParseResult {
  const lines = rawText.split(/\r?\n/);
  const entries: DirectUrlDraftEntry[] = [];
  const errors: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!.trim();
    if (!rawLine) continue;
    const lineNumber = i + 1;

    let explicitLabel: string | null = null;
    let urlPart = rawLine;

    const pipeIdx = rawLine.indexOf('|');
    if (pipeIdx > 0) {
      const left = rawLine.slice(0, pipeIdx).trim();
      const right = rawLine.slice(pipeIdx + 1).trim();
      if (isValidHttpUrl(right)) {
        explicitLabel = left || null;
        urlPart = right;
      }
    }

    if (!isValidHttpUrl(urlPart)) {
      errors.push(`Line ${lineNumber}: Enter a valid http:// or https:// URL (or "filename | url").`);
      continue;
    }

    const derivedFromUrl = extractFilenameFromHttpUrl(urlPart);
    const filename = explicitLabel || derivedFromUrl || `direct-file-${entries.length + 1}`;
    const extension =
      extractDotExtension(explicitLabel) ??
      extractDotExtension(derivedFromUrl) ??
      null;

    entries.push({
      id: `url-${lineNumber}-${entries.length + 1}`,
      lineNumber,
      url: urlPart,
      explicitLabel,
      filename,
      extension,
      extensionOverride: null,
      sizeBytes: null,
      contentType: null,
      probeStatus: 'idle',
      probeError: null,
    });
  }

  return { entries, errors };
}

export function parseHeaderLines(input: {
  userAgent?: string;
  cookie?: string;
  referer?: string;
  customLines?: string;
}): ParsedHeadersResult {
  const headers: Record<string, string> = {};
  const errors: string[] = [];

  const setSimple = (name: string, rawVal: string | undefined) => {
    if (typeof rawVal !== 'string') return;
    const trimmed = rawVal.trim();
    if (!trimmed) return;
    if (/[\r\n]/.test(trimmed)) {
      errors.push(`${name} header must not contain line breaks.`);
      return;
    }
    headers[name] = trimmed;
  };

  setSimple('User-Agent', input.userAgent);
  setSimple('Cookie', input.cookie);
  setSimple('Referer', input.referer);

  if (typeof input.customLines === 'string' && input.customLines.trim().length > 0) {
    const lines = input.customLines.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i]!.trim();
      if (!trimmed) continue;
      const colonIdx = trimmed.indexOf(':');
      if (colonIdx <= 0) {
        errors.push(`Header line ${i + 1}: expected "Header-Name: value".`);
        continue;
      }
      const name = trimmed.slice(0, colonIdx).trim();
      const value = trimmed.slice(colonIdx + 1).trim();
      if (!HEADER_NAME_PATTERN.test(name)) {
        errors.push(`Header line ${i + 1}: invalid header name "${name}".`);
        continue;
      }
      if (!value) {
        errors.push(`Header line ${i + 1}: header "${name}" value cannot be empty.`);
        continue;
      }
      headers[name] = value;
    }
  }

  return {
    headers: Object.keys(headers).length > 0 ? headers : null,
    errors,
  };
}

export function chunkProbeUrlItems(
  entries: readonly Pick<DirectUrlDraftEntry, 'id' | 'url'>[],
  headers: Record<string, string> | null,
  maxBatchSize = MAX_PROBE_URL_BATCH,
): UrlProbeItemInput[][] {
  const size = Math.max(1, Math.min(MAX_PROBE_URL_BATCH, Math.floor(maxBatchSize)));
  const items: UrlProbeItemInput[] = entries.map((entry) => ({
    id: entry.id,
    url: entry.url,
    ...(headers ? { headers } : {}),
  }));

  const chunks: UrlProbeItemInput[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

export function applyProbeResultsToDirectEntries(
  entries: readonly DirectUrlDraftEntry[],
  results: readonly UrlProbeItemResult[],
): DirectUrlDraftEntry[] {
  const byId = new Map<string, UrlProbeItemResult>();
  for (const res of results) {
    byId.set(res.id, res);
  }

  return entries.map((entry) => {
    const res = byId.get(entry.id);
    if (!res) return entry;
    if (!res.ok) {
      return {
        ...entry,
        probeStatus: 'error',
        probeError: res.error || 'Probe failed',
      };
    }

    const nextFilename = entry.explicitLabel
      ? entry.explicitLabel
      : res.filename?.trim() || entry.filename;
    const probedExt =
      normalizeExtensionWithDot(res.extension) ??
      extractDotExtension(res.filename) ??
      entry.extension;

    return {
      ...entry,
      filename: nextFilename,
      extension: probedExt,
      sizeBytes: toPositiveExpectedBytes(res.sizeBytes) ?? entry.sizeBytes,
      contentType: res.contentType ?? entry.contentType,
      probeStatus: 'ok',
      probeError: null,
    };
  });
}

export function buildDirectUrlCandidates(
  entries: readonly DirectUrlDraftEntry[],
  options: {
    headers: Record<string, string> | null;
    skipRedirectResolve: boolean;
    providerId?: DownloadSourceProvider;
  },
): ExternalSourceCandidate[] {
  const providerId = options.providerId?.trim() || 'direct_url';
  return entries.map((entry) => {
    const effectiveExt = getEffectiveDirectUrlExtension(entry);
    return {
      id: entry.id,
      sourceProvider: providerId,
      filename: entry.filename,
      sizeBytes: entry.sizeBytes,
      extension: effectiveExt,
      sourceUrl: entry.url,
      sourceHeaders: options.headers,
      skipRedirectResolve: options.skipRedirectResolve,
    };
  });
}

export function buildOpenListCandidates(
  entries: readonly OpenListEntryDTO[],
  providerId: DownloadSourceProvider = 'openlist',
): ExternalSourceCandidate[] {
  const resolvedProviderId = providerId.trim() || 'openlist';
  const idPrefix =
    resolvedProviderId === 'openlist'
      ? 'ol'
      : resolvedProviderId.replace(/[^a-zA-Z0-9_-]+/g, '').slice(0, 16) || 'rb';
  return entries
    .filter((entry) => !entry.isDir)
    .map((entry, idx) => {
      const compactLeaf = entry.name
        .replace(/[^a-zA-Z0-9._-]+/g, '_')
        .slice(0, 64);
      const id = `${idPrefix}-${idx + 1}-${compactLeaf || 'file'}`;
      return {
        id,
        sourceProvider: resolvedProviderId,
        filename: entry.name,
        sizeBytes: toPositiveExpectedBytes(entry.sizeBytes),
        extension: normalizeExtensionWithDot(entry.extension) ?? extractDotExtension(entry.name),
        sourceRef: { kind: resolvedProviderId, path: entry.path },
        skipRedirectResolve: true,
        detectedRole: entry.detectedRole === 'directory' ? 'uncategorized' : entry.detectedRole,
      };
    });
}

export function buildOpenListBreadcrumbs(currentPath: string): OpenListBreadcrumb[] {
  const trimmed = currentPath.trim();
  const normalized = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  const segments = normalized.split('/').filter((s) => s.length > 0);
  const crumbs: OpenListBreadcrumb[] = [{ label: '/', path: '/' }];
  let acc = '';
  for (const seg of segments) {
    acc += `/${seg}`;
    crumbs.push({ label: seg, path: acc });
  }
  return crumbs;
}

export function buildEpisodeMapRequest(
  ctx: ExternalMapperContextInfo,
  candidates: readonly ExternalSourceCandidate[],
  options: {
    seasonHint?: number | null;
    episodeOffset?: number;
  } = {},
): EpisodeMapRequest {
  const files: EpisodeMapFileInput[] = candidates.map((cand) => ({
    id: cand.id,
    filename: cand.filename,
    ...(cand.sizeBytes !== null ? { sizeBytes: cand.sizeBytes } : {}),
    ...(cand.extension ? { extension: cand.extension } : {}),
  }));

  let targetEpisodes: EpisodeMapTargetEpisode[] | undefined;
  if (ctx.mediaType === 'movie') {
    const movieItemId = ctx.episodes[0]?.requestItemId;
    if (typeof movieItemId === 'number' && movieItemId > 0) {
      targetEpisodes = [
        {
          season: 0,
          episode: 0,
          title: ctx.title,
          requestItemId: movieItemId,
        },
      ];
    }
  } else {
    const validTargets: EpisodeMapTargetEpisode[] = [];
    for (const ep of ctx.episodes) {
      if (ep.season >= 0 && ep.episode >= 0) {
        validTargets.push({
          season: ep.season,
          episode: ep.episode,
          title: ep.episodeTitle ?? null,
          ...(typeof ep.requestItemId === 'number' && ep.requestItemId > 0
            ? { requestItemId: ep.requestItemId }
            : {}),
        });
      }
    }
    if (validTargets.length > 0) {
      targetEpisodes = validTargets;
    }
  }

  const seasonHint =
    ctx.mediaType === 'series' &&
    typeof options.seasonHint === 'number' &&
    Number.isInteger(options.seasonHint) &&
    options.seasonHint >= 0
      ? options.seasonHint
      : undefined;

  const episodeOffset =
    typeof options.episodeOffset === 'number' &&
    Number.isInteger(options.episodeOffset) &&
    options.episodeOffset >= -9999 &&
    options.episodeOffset <= 9999
      ? options.episodeOffset
      : undefined;

  return {
    mediaType: ctx.mediaType,
    imdbId: ctx.imdbId,
    ...(seasonHint !== undefined ? { seasonHint } : {}),
    ...(episodeOffset !== undefined ? { episodeOffset } : {}),
    files,
    ...(targetEpisodes ? { targetEpisodes } : {}),
  };
}

export function mergeMappedEpisodeRows(
  candidates: readonly ExternalSourceCandidate[],
  response: EpisodeMapResponse,
): EditableExternalMapperRow[] {
  const candidateById = new Map<string, ExternalSourceCandidate>();
  for (const cand of candidates) {
    candidateById.set(cand.id, cand);
  }

  return response.items.map((item) => {
    const cand = candidateById.get(item.id);
    const effectiveExt =
      normalizeExtensionWithDot(item.extension) ??
      normalizeExtensionWithDot(cand?.extension) ??
      extractDotExtension(item.filename);

    return {
      id: item.id,
      sourceProvider: cand?.sourceProvider ?? 'direct_url',
      sourceRef: cand?.sourceRef ?? null,
      sourceUrl: cand?.sourceUrl ?? null,
      sourceHeaders: cand?.sourceHeaders ?? null,
      skipRedirectResolve: cand?.skipRedirectResolve ?? true,
      splitOverride: cand?.splitOverride ?? null,
      filename: item.filename,
      sizeBytes: item.sizeBytes ?? cand?.sizeBytes ?? null,
      extension: effectiveExt,
      role: item.role,
      season: item.season,
      episode: item.episode,
      rawParsedEpisode: item.rawParsedEpisode,
      subtitleLanguage: item.subtitleLanguage,
      requestItemId: item.requestItemId,
      confidence: item.confidence,
      inLibrary: item.inLibrary,
      alreadyDownloaded: item.alreadyDownloaded,
      skipReason: item.skipReason,
      action: item.action,
    };
  });
}

export function applyMapperRowRoleChange(
  row: EditableExternalMapperRow,
  nextRole: EpisodeMapperRole,
  options: {
    mediaType: CatalogMediaType;
    defaultSubtitleLanguage?: string;
    defaultSeason?: number;
  },
): EditableExternalMapperRow {
  const fallbackLang = isValidSubtitleLanguageCode(options.defaultSubtitleLanguage)
    ? options.defaultSubtitleLanguage!.trim().toLowerCase()
    : 'zh-cn';

  if (nextRole === 'uncategorized') {
    return {
      ...row,
      role: 'uncategorized',
      action: 'remove',
      skipReason: 'uncategorized',
    };
  }

  if (nextRole === 'subtitle') {
    return {
      ...row,
      role: 'subtitle',
      action: 'download',
      subtitleLanguage: isValidSubtitleLanguageCode(row.subtitleLanguage)
        ? row.subtitleLanguage
        : fallbackLang,
      season:
        options.mediaType === 'series'
          ? (row.season ?? options.defaultSeason ?? 1)
          : null,
      skipReason: null,
    };
  }

  // Switching to 'video'
  return {
    ...row,
    role: 'video',
    action: 'download',
    season:
      options.mediaType === 'series'
        ? (row.season ?? options.defaultSeason ?? 1)
        : null,
    skipReason: row.inLibrary
      ? 'in_library'
      : row.alreadyDownloaded
        ? 'already_downloaded'
        : null,
  };
}

function hasValidSourceRef(
  ref: DownloadSourceRef | null | undefined,
): ref is DownloadSourceRef {
  return Boolean(ref && ref.kind.trim().length > 0 && ref.path.trim().length > 0);
}

export function buildExternalSubtitleInput(
  row: EditableExternalMapperRow,
): ExternalSubtitleInput {
  const language = (row.subtitleLanguage ?? '').trim().toLowerCase();
  const extension = normalizeExtensionWithDot(row.extension) ?? extractDotExtension(row.filename);
  const base: ExternalSubtitleInput = {
    language,
    ...(extension ? { extension } : {}),
    originalFilename: row.filename,
  };

  if (hasValidSourceRef(row.sourceRef)) {
    return {
      ...base,
      sourceRef: { kind: row.sourceRef.kind, path: row.sourceRef.path },
    };
  }

  return {
    ...base,
    sourceUrl: row.sourceUrl ?? null,
    ...(row.sourceHeaders && Object.keys(row.sourceHeaders).length > 0
      ? { sourceHeaders: row.sourceHeaders }
      : {}),
  };
}

function targetKeyForRow(
  mediaType: CatalogMediaType,
  season: number | null,
  episode: number | null,
): string | null {
  if (mediaType === 'movie') return 'movie';
  if (
    typeof season === 'number' &&
    Number.isInteger(season) &&
    season >= 0 &&
    typeof episode === 'number' &&
    Number.isInteger(episode) &&
    episode >= 0
  ) {
    return `${season}:${episode}`;
  }
  return null;
}

export function resolveSubtitlePairingStatus(
  rows: readonly EditableExternalMapperRow[],
  mediaType: CatalogMediaType,
): Map<string, 'paired' | 'standalone'> {
  const keptVideoKeys = new Set<string>();
  for (const row of rows) {
    if (row.role === 'video' && row.action === 'download') {
      const key = targetKeyForRow(mediaType, row.season, row.episode);
      if (key) keptVideoKeys.add(key);
    }
  }

  const pairing = new Map<string, 'paired' | 'standalone'>();
  for (const row of rows) {
    if (row.role !== 'subtitle' || row.action !== 'download') continue;
    const key = targetKeyForRow(mediaType, row.season, row.episode);
    pairing.set(row.id, key && keptVideoKeys.has(key) ? 'paired' : 'standalone');
  }
  return pairing;
}

export function partitionExternalMapperSubmission(
  rows: readonly EditableExternalMapperRow[],
  ctx: ExternalMapperContextInfo,
  options: ExternalMapperSubmissionOptions,
): ExternalMapperSubmissionPlan {
  const errors: string[] = [];
  const destinationDir = options.destinationDir.trim();
  const normalizedPosterUrl =
    typeof ctx.posterUrl === 'string' && ctx.posterUrl.trim().length > 0
      ? ctx.posterUrl.trim()
      : null;

  const keptVideos: EditableExternalMapperRow[] = [];
  const keptSubtitles: EditableExternalMapperRow[] = [];
  const keptUncategorized: EditableExternalMapperRow[] = [];
  let removedCount = 0;

  for (const row of rows) {
    if (row.action === 'remove') {
      removedCount += 1;
      continue;
    }
    if (row.role === 'video') {
      keptVideos.push(row);
    } else if (row.role === 'subtitle') {
      keptSubtitles.push(row);
    } else {
      keptUncategorized.push(row);
    }
  }

  const actionableTotal = keptVideos.length + keptSubtitles.length + keptUncategorized.length;

  if (actionableTotal === 0) {
    errors.push('Select at least one video, subtitle, or extra file to download.');
  }

  if (actionableTotal > 0 && !destinationDir) {
    errors.push('Choose a destination folder before submitting.');
  }

  // Validate video targets and check for duplicate episode/movie mappings
  const seenVideoTargetKeys = new Map<string, string>();
  for (const row of keptVideos) {
    const ext = normalizeExtensionWithDot(row.extension) ?? extractDotExtension(row.filename);
    if (!isAllowedVideoExtension(ext)) {
      errors.push(
        `"${row.filename}" needs a supported video container extension (e.g. .mp4 or .mkv).`,
      );
    }
    const key = targetKeyForRow(ctx.mediaType, row.season, row.episode);
    if (!key) {
      errors.push(`Video "${row.filename}" must be mapped to a valid season and episode.`);
      continue;
    }
    if (seenVideoTargetKeys.has(key)) {
      errors.push(
        ctx.mediaType === 'movie'
          ? 'Only one video file can be kept for a movie download at a time.'
          : `Multiple videos are mapped to S${String(row.season).padStart(2, '0')}E${String(row.episode).padStart(2, '0')}.`,
      );
    } else {
      seenVideoTargetKeys.set(key, row.id);
    }
  }

  // Validate subtitles and partition into paired vs standalone
  const pairedSubtitlesByKey = new Map<string, ExternalSubtitleInput[]>();
  const standaloneSubtitleItems: StandaloneExternalSubtitleItemInput[] = [];

  const episodeTitleLookup = new Map<string, string>();
  const eligibleRequestItemByKey = new Map<string, number>();
  const allEligibleRequestItemIds: number[] = [];

  if (ctx.requestId) {
    for (const ep of ctx.episodes) {
      if (typeof ep.requestItemId === 'number' && ep.requestItemId > 0) {
        allEligibleRequestItemIds.push(ep.requestItemId);
        if (ctx.mediaType === 'movie') {
          eligibleRequestItemByKey.set('movie', ep.requestItemId);
        } else if (ep.season >= 0 && ep.episode >= 0) {
          eligibleRequestItemByKey.set(`${ep.season}:${ep.episode}`, ep.requestItemId);
        }
      }
      if (ctx.mediaType === 'series' && ep.season >= 0 && ep.episode >= 0 && ep.episodeTitle) {
        episodeTitleLookup.set(`${ep.season}:${ep.episode}`, ep.episodeTitle);
      }
    }
  } else {
    for (const ep of ctx.episodes) {
      if (ctx.mediaType === 'series' && ep.season >= 0 && ep.episode >= 0 && ep.episodeTitle) {
        episodeTitleLookup.set(`${ep.season}:${ep.episode}`, ep.episodeTitle);
      }
    }
  }

  let pairedSubtitlesCount = 0;
  for (const row of keptSubtitles) {
    if (!isValidSubtitleLanguageCode(row.subtitleLanguage)) {
      errors.push(
        `Subtitle "${row.filename}" requires a valid language tag (for example zh-cn, zh-tw, en, ja).`,
      );
    }
    const subExt = normalizeExtensionWithDot(row.extension) ?? extractDotExtension(row.filename);
    if (!isAllowedSubtitleExtension(subExt)) {
      errors.push(
        `Subtitle "${row.filename}" has an unsupported subtitle extension (expected .srt, .ass, .ssa, .vtt, or .sub).`,
      );
    }

    const key = targetKeyForRow(ctx.mediaType, row.season, row.episode);
    if (!key) {
      errors.push(`Subtitle "${row.filename}" must be mapped to a valid season and episode.`);
      continue;
    }

    const subInput = buildExternalSubtitleInput(row);
    if (seenVideoTargetKeys.has(key)) {
      const existing = pairedSubtitlesByKey.get(key) ?? [];
      if (existing.length >= MAX_EXTERNAL_SUBTITLES_PER_VIDEO) {
        errors.push(`At most ${MAX_EXTERNAL_SUBTITLES_PER_VIDEO} subtitles can attach to one video.`);
      } else {
        existing.push(subInput);
        pairedSubtitlesByKey.set(key, existing);
        pairedSubtitlesCount += 1;
      }
    } else {
      standaloneSubtitleItems.push({
        ...subInput,
        ...(ctx.mediaType === 'series'
          ? {
              season: row.season,
              episode: row.episode,
              episodeTitle: episodeTitleLookup.get(key) ?? null,
            }
          : {}),
      });
    }
  }

  // Build request fulfillment dispositions (V11, V13) and direct download payloads
  const actionableDispositions: FulfillDispositionPayload[] = [];
  const handledRequestItemIds = new Set<number>();
  const directDownloads: EnqueueDownloadPayload[] = [];

  for (const row of keptVideos) {
    const key = targetKeyForRow(ctx.mediaType, row.season, row.episode);
    const pairedSubs = key ? (pairedSubtitlesByKey.get(key) ?? []) : [];
    const ext = normalizeExtensionWithDot(row.extension) ?? extractDotExtension(row.filename);
    const epTitle =
      ctx.mediaType === 'series' && key ? (episodeTitleLookup.get(key) ?? null) : null;

    const matchedRequestItemId =
      ctx.requestId && key ? (eligibleRequestItemByKey.get(key) ?? null) : null;

    if (ctx.requestId && matchedRequestItemId !== null && !handledRequestItemIds.has(matchedRequestItemId)) {
      handledRequestItemIds.add(matchedRequestItemId);
      const useSourceRef = hasValidSourceRef(row.sourceRef);
      actionableDispositions.push({
        requestItemId: matchedRequestItemId,
        action: 'download',
        stream: {
          ...(useSourceRef
            ? { sourceRef: { kind: row.sourceRef!.kind, path: row.sourceRef!.path } }
            : { url: row.sourceUrl ?? '' }),
          sourceProvider: row.sourceProvider,
          skipRedirectResolve: row.skipRedirectResolve ?? true,
          ...(row.splitOverride != null ? { splitOverride: row.splitOverride } : {}),
          ...(!useSourceRef && row.sourceHeaders && Object.keys(row.sourceHeaders).length > 0
            ? { headers: row.sourceHeaders }
            : {}),
          sourceName: row.filename,
          expectedBytes: toPositiveExpectedBytes(row.sizeBytes),
          originalFilename: row.filename,
          extension: ext,
        },
        destination: {
          dir: destinationDir,
          useJellyfinNaming: options.useJellyfinNaming,
          ...(ctx.mediaType === 'series' && options.smartNaming !== undefined
            ? { smartNaming: options.smartNaming }
            : {}),
          collisionPolicy: options.collisionPolicy,
        },
        ...(pairedSubs.length > 0 ? { externalSubtitles: pairedSubs } : {}),
      });
    } else {
      const useSourceRef = hasValidSourceRef(row.sourceRef);
      directDownloads.push({
        mediaType: ctx.mediaType,
        imdbId: ctx.imdbId,
        title: ctx.title,
        year: ctx.year ?? null,
        ...(normalizedPosterUrl ? { posterUrl: normalizedPosterUrl } : {}),
        season: ctx.mediaType === 'series' ? row.season : null,
        episode: ctx.mediaType === 'series' ? row.episode : null,
        episodeTitle: epTitle,
        ...(useSourceRef
          ? { sourceRef: { kind: row.sourceRef!.kind, path: row.sourceRef!.path } }
          : { sourceUrl: row.sourceUrl ?? '' }),
        sourceProvider: row.sourceProvider,
        fileRole: 'video',
        skipRedirectResolve: row.skipRedirectResolve ?? true,
        ...(row.splitOverride != null ? { splitOverride: row.splitOverride } : {}),
        ...(!useSourceRef && row.sourceHeaders && Object.keys(row.sourceHeaders).length > 0
          ? { sourceHeaders: row.sourceHeaders }
          : {}),
        destinationBaseDir: destinationDir,
        originalFilename: row.filename,
        extension: ext,
        useJellyfinNaming: options.useJellyfinNaming,
        ...(ctx.mediaType === 'series' && options.smartNaming !== undefined
          ? { smartNaming: options.smartNaming }
          : {}),
        collisionPolicy: options.collisionPolicy,
        expectedBytes: toPositiveExpectedBytes(row.sizeBytes),
        ...(pairedSubs.length > 0 ? { externalSubtitles: pairedSubs } : {}),
      });
    }
  }

  // Uncategorized kept rows ALWAYS enqueue via POST /api/downloads with fileRole: 'uncategorized' (D14, V11)
  for (const row of keptUncategorized) {
    const useSourceRef = hasValidSourceRef(row.sourceRef);
    const ext = normalizeExtensionWithDot(row.extension) ?? extractDotExtension(row.filename);
    directDownloads.push({
      mediaType: ctx.mediaType,
      imdbId: ctx.imdbId,
      title: ctx.title,
      year: ctx.year ?? null,
      ...(normalizedPosterUrl ? { posterUrl: normalizedPosterUrl } : {}),
      season: null,
      episode: null,
      episodeTitle: null,
      ...(useSourceRef
        ? { sourceRef: { kind: row.sourceRef!.kind, path: row.sourceRef!.path } }
        : { sourceUrl: row.sourceUrl ?? '' }),
      sourceProvider: row.sourceProvider,
      fileRole: 'uncategorized',
      skipRedirectResolve: row.skipRedirectResolve ?? true,
      ...(row.splitOverride != null ? { splitOverride: row.splitOverride } : {}),
      ...(!useSourceRef && row.sourceHeaders && Object.keys(row.sourceHeaders).length > 0
        ? { sourceHeaders: row.sourceHeaders }
        : {}),
      destinationBaseDir: destinationDir,
      originalFilename: row.filename,
      extension: ext,
      useJellyfinNaming: options.useJellyfinNaming,
      ...(ctx.mediaType === 'series' && options.smartNaming !== undefined
        ? { smartNaming: options.smartNaming }
        : {}),
      collisionPolicy: options.collisionPolicy,
      expectedBytes: toPositiveExpectedBytes(row.sizeBytes),
    });
  }

  // V13: Skip POST /api/requests/:id/fulfill completely when zero actionable dispositions exist,
  // and restrict 'pending' dispositions strictly to remaining eligible request items.
  let fulfillPayload: FulfillRequestPayload | null = null;
  if (ctx.requestId && actionableDispositions.length > 0) {
    const dispositions: FulfillDispositionPayload[] = [...actionableDispositions];
    const seenPending = new Set<number>();
    for (const itemId of allEligibleRequestItemIds) {
      if (!handledRequestItemIds.has(itemId) && !seenPending.has(itemId)) {
        seenPending.add(itemId);
        dispositions.push({
          requestItemId: itemId,
          action: 'pending',
        });
      }
    }
    fulfillPayload = {
      ...(ctx.expectedVersion != null ? { expectedVersion: ctx.expectedVersion } : {}),
      dispositions,
    };
  }

  const standaloneSubtitlesRequest: StandaloneExternalSubtitlesRequest | null =
    standaloneSubtitleItems.length > 0
      ? {
          mediaType: ctx.mediaType,
          imdbId: ctx.imdbId,
          title: ctx.title,
          year: ctx.year ?? null,
          destinationBaseDir: destinationDir,
          useJellyfinNaming: options.useJellyfinNaming,
          ...(ctx.mediaType === 'series' && options.smartNaming !== undefined
            ? { smartNaming: options.smartNaming }
            : {}),
          items: standaloneSubtitleItems,
        }
      : null;

  return {
    fulfillPayload,
    directDownloads,
    standaloneSubtitlesRequest,
    counts: {
      keptVideos: keptVideos.length,
      pairedSubtitles: pairedSubtitlesCount,
      standaloneSubtitles: standaloneSubtitleItems.length,
      keptUncategorized: keptUncategorized.length,
      removed: removedCount,
      actionableTotal,
    },
    errors,
  };
}

export interface DownloadProviderBadgeInfo {
  providerId: string;
  label: string;
  iconName: string;
  badgeClasses: string;
}

export interface DownloadsProviderFilterOption {
  id: string;
  label: string;
  iconName: string;
  activeCount: number;
}

export function normalizeDownloadSourceProvider(
  provider: DownloadSourceProvider | null | undefined,
): string {
  const trimmed = typeof provider === 'string' ? provider.trim() : '';
  return trimmed.length > 0 ? trimmed : 'aiostreams';
}

export function formatFallbackProviderLabel(providerId: string): string {
  const trimmed = providerId.trim();
  if (trimmed === 'aiostreams') return 'AIOStreams';
  if (trimmed === 'openlist') return 'OpenList';
  if (trimmed === 'direct_url') return 'Direct URL';
  const words = trimmed
    .split(/[_-]+/)
    .filter((seg) => seg.length > 0)
    .map((seg) => seg.charAt(0).toUpperCase() + seg.slice(1));
  return words.length > 0 ? words.join(' ') : trimmed;
}

export function resolveProviderIconName(icon: string | null | undefined): string {
  switch (icon) {
    case 'sparkles':
      return 'lucideSparkles';
    case 'cloud':
      return 'lucideCloud';
    case 'link':
      return 'lucideLink';
    case 'folder':
      return 'lucideFolder';
    case 'globe':
      return 'lucideGlobe';
    default:
      return 'lucideGlobe';
  }
}

export function resolveProviderAccentBadgeClasses(accentToken: string | null | undefined): string {
  switch (accentToken) {
    case 'cyan':
      return 'bg-cyan-500/15 text-cyan-600 dark:text-cyan-400';
    case 'teal':
      return 'bg-teal-500/15 text-teal-600 dark:text-teal-400';
    case 'amber':
      return 'bg-amber-500/15 text-amber-600 dark:text-amber-400';
    case 'indigo':
      return 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-400';
    default:
      return 'bg-muted text-muted-foreground';
  }
}

function resolveFallbackProviderIconKey(providerId: string): string {
  if (providerId === 'aiostreams') return 'sparkles';
  if (providerId === 'openlist') return 'cloud';
  if (providerId === 'direct_url') return 'link';
  return 'globe';
}

function resolveFallbackProviderAccentToken(providerId: string): string {
  if (providerId === 'aiostreams') return 'cyan';
  if (providerId === 'openlist') return 'teal';
  if (providerId === 'direct_url') return 'amber';
  return 'default';
}

export function resolveDownloadProviderBadge(
  provider: DownloadSourceProvider | null | undefined,
  providerMap?: ReadonlyMap<string, FulfillmentProviderDTO>,
): DownloadProviderBadgeInfo | null {
  const trimmed = typeof provider === 'string' ? provider.trim() : '';
  if (!trimmed) return null;

  const meta = providerMap?.get(trimmed);
  if (meta) {
    if (!meta.showBadge) return null;
    return {
      providerId: trimmed,
      label: meta.shortLabel || meta.displayName || formatFallbackProviderLabel(trimmed),
      iconName: resolveProviderIconName(meta.icon),
      badgeClasses: resolveProviderAccentBadgeClasses(meta.accentToken),
    };
  }

  return {
    providerId: trimmed,
    label: formatFallbackProviderLabel(trimmed),
    iconName: resolveProviderIconName(resolveFallbackProviderIconKey(trimmed)),
    badgeClasses: resolveProviderAccentBadgeClasses(resolveFallbackProviderAccentToken(trimmed)),
  };
}

export function resolveDownloadProviderBadgeLabel(
  provider: DownloadSourceProvider | undefined,
  providerMap?: ReadonlyMap<string, FulfillmentProviderDTO>,
): string | null {
  return resolveDownloadProviderBadge(provider, providerMap)?.label ?? null;
}

export function resolveDownloadRetryStrategy(
  dl: Pick<DownloadDTO, 'sourceProvider'>,
  providerMap?: ReadonlyMap<string, FulfillmentProviderDTO>,
): ProviderRetryStrategy {
  const id = normalizeDownloadSourceProvider(dl.sourceProvider);
  const meta = providerMap?.get(id);
  if (meta) return meta.retryStrategy;
  if (id === 'direct_url') return 'fresh_url_required';
  if (id === 'openlist') return 'auto_resolve_ref';
  return 'auto_refetch_stream';
}

export function resolveDownloadRetryButtonLabel(strategy: ProviderRetryStrategy): string {
  switch (strategy) {
    case 'fresh_url_required':
      return 'Retry with Fresh URL';
    case 'auto_resolve_ref':
      return 'Retry (Re-resolve)';
    case 'auto_refetch_stream':
    default:
      return 'Retry (Re-fetch URL)';
  }
}

export function buildDownloadsProviderFilterOptions(
  providers: readonly FulfillmentProviderDTO[],
  activeDownloads: readonly Pick<DownloadDTO, 'sourceProvider'>[],
  selectedProviderId?: string,
): DownloadsProviderFilterOption[] {
  const activeCounts = new Map<string, number>();
  for (const dl of activeDownloads) {
    const id = normalizeDownloadSourceProvider(dl.sourceProvider);
    activeCounts.set(id, (activeCounts.get(id) ?? 0) + 1);
  }

  const orderedProviders = sortProvidersByOrder(providers);
  const seen = new Set<string>();
  const options: DownloadsProviderFilterOption[] = [];

  for (const provider of orderedProviders) {
    seen.add(provider.id);
    options.push({
      id: provider.id,
      label: provider.shortLabel || provider.displayName || formatFallbackProviderLabel(provider.id),
      iconName: resolveProviderIconName(provider.icon),
      activeCount: activeCounts.get(provider.id) ?? 0,
    });
  }

  const unknownIds = new Set<string>();
  for (const id of activeCounts.keys()) {
    if (!seen.has(id)) {
      unknownIds.add(id);
    }
  }
  if (selectedProviderId && selectedProviderId !== 'all' && !seen.has(selectedProviderId)) {
    unknownIds.add(selectedProviderId);
  }

  for (const id of [...unknownIds].sort((a, b) => a.localeCompare(b))) {
    options.push({
      id,
      label: formatFallbackProviderLabel(id),
      iconName: resolveProviderIconName(resolveFallbackProviderIconKey(id)),
      activeCount: activeCounts.get(id) ?? 0,
    });
  }

  return options;
}

export function isDirectUrlDownload(
  dl: Pick<DownloadDTO, 'sourceProvider'>,
  providerMap?: ReadonlyMap<string, FulfillmentProviderDTO>,
): boolean {
  return resolveDownloadRetryStrategy(dl, providerMap) === 'fresh_url_required';
}

export function isOpenListDownload(
  dl: Pick<DownloadDTO, 'sourceProvider'>,
  providerMap?: ReadonlyMap<string, FulfillmentProviderDTO>,
): boolean {
  return resolveDownloadRetryStrategy(dl, providerMap) === 'auto_resolve_ref';
}

export function isUncategorizedDownload(dl: Pick<DownloadDTO, 'fileRole'>): boolean {
  return dl.fileRole === 'uncategorized';
}

export interface DirectUrlRetryDraft {
  url: string;
  userAgent?: string;
  cookie?: string;
  referer?: string;
  customHeaders?: string;
  skipRedirectResolve: boolean;
}

export function buildDirectUrlRetryPayload(draft: DirectUrlRetryDraft): {
  payload: RetryDownloadPayload | null;
  errors: string[];
} {
  const errors: string[] = [];
  const trimmedUrl = draft.url.trim();
  if (!isValidHttpUrl(trimmedUrl)) {
    errors.push('Enter a valid replacement http:// or https:// URL.');
  }

  const parsedHeaders = parseHeaderLines({
    userAgent: draft.userAgent,
    cookie: draft.cookie,
    referer: draft.referer,
    customLines: draft.customHeaders,
  });
  errors.push(...parsedHeaders.errors);

  if (errors.length > 0) {
    return { payload: null, errors };
  }

  return {
    payload: {
      url: trimmedUrl,
      ...(parsedHeaders.headers ? { headers: parsedHeaders.headers } : {}),
      skipRedirectResolve: draft.skipRedirectResolve,
    },
    errors: [],
  };
}
