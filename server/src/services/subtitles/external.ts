import type { Database } from 'bun:sqlite';
import crypto from 'node:crypto';
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type Dirent,
} from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../../config';
import { withImmediateTx, type DownloadRow, type MediaType } from '../../db';
import { DEFAULT_JELLYFIN_DEBOUNCE_MS, enqueueJellyfinRefresh } from '../../listeners/jellyfin';
import { getKnownSecrets, getRawSettings } from '../../routes/settings';
import { sanitizeErrorMessage } from '../../security/redact';
import { validateProxyHeaders } from '../aria2';
import type { DownloadSourceRef, ExternalSubtitleInput } from '../download-provenance';
import { parseEpisodeFromFilename } from '../episode-mapper';
import {
  FilesystemError,
  buildDestinationPath,
  getCanonicalMediaRoots,
  getEffectiveMediaRoots,
  getEffectiveMediaRootsWithRowRoot,
  resolveSafeMediaPath,
  type BuiltDestinationPath,
  type ResolvedMediaPath,
  type MoveFsOps,
} from '../filesystem';
import { ALLOWED_MEDIA_EXTENSIONS } from '../media-validator';
import { OpenListError, normalizeOpenListPath, type OpenListService } from '../openlist';
import type { FulfillmentProviderRegistry } from '../providers/registry';
import { ProviderError } from '../providers/types';
import {
  buildSubtitleFilename,
  extractSubtitleExtensionFromFilename,
  extractVideoStem,
  normalizeSubtitleExtension,
  normalizeSubtitleLanguage,
} from './naming';
import { SubtitleError } from './provider';
import type { SubtitleWarningDTO } from './service';
import {
  MAX_SUBTITLE_COLLISION_COUNTER,
  writeSubtitleNextToVideoSync,
  writeSubtitleToStagingSync,
  type WrittenSubtitleFile,
} from './staging';

export const MAX_EXTERNAL_SUBTITLE_BYTES = 25 * 1024 * 1024; // 25 MiB
export const EXTERNAL_SUBTITLE_TIMEOUT_MS = 20_000;

export interface StandaloneExternalSubtitleItemInput extends ExternalSubtitleInput {
  season?: number | null;
  episode?: number | null;
  episodeTitle?: string | null;
}

export interface InstallStandaloneExternalSubtitlesInput {
  mediaType: MediaType;
  imdbId: string;
  title: string;
  year?: string | number | null;
  destinationBaseDir: string;
  useJellyfinNaming?: boolean;
  smartNaming?: boolean;
  items: StandaloneExternalSubtitleItemInput[];
}

export interface StandaloneExternalSubtitleItemResult {
  status: 'saved' | 'failed';
  season: number | null;
  episode: number | null;
  language: string;
  extension?: string;
  matchedExistingVideo?: boolean;
  finalPath?: string;
  filename?: string;
  code?: string;
  error?: string;
}

export interface ExternalSubtitlesDeps {
  db: Database;
  config: AppConfig;
  openlistService?: OpenListService;
  providerRegistry?: FulfillmentProviderRegistry;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  jellyfinDebounceMs?: number;
  denylistedSystemRoots?: readonly string[];
  fsOps?: MoveFsOps;
  now?: () => number;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_EXTERNAL_SUBTITLE_REDIRECTS = 5;
const CROSS_ORIGIN_STRIPPED_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization']);

function stripCrossOriginHeaders(headers: Record<string, string>): Record<string, string> {
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (CROSS_ORIGIN_STRIPPED_HEADERS.has(key.toLowerCase())) continue;
    filtered[key] = value;
  }
  return filtered;
}

function getErrCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function safeLstat(targetPath: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(targetPath);
  } catch {
    return null;
  }
}

function isWithinRoot(targetPath: string, rootPath: string): boolean {
  if (rootPath === path.sep) return targetPath.startsWith(path.sep);
  return targetPath === rootPath || targetPath.startsWith(`${rootPath}${path.sep}`);
}

/**
 * Derives a collision-free 64-character lowercase SHA-256 hex digest as `providerFileId` (`V04`).
 * Avoids ASCII stripping collisions on CJK filenames and never leaks raw URLs in `StagedSubtitleDTO`.
 */
export function deriveExternalSubtitleProviderFileId(input: {
  sourceRef?: DownloadSourceRef | null;
  sourceUrl?: string | null;
  language: string;
  extension: string;
}): string {
  const canonicalSource = input.sourceRef
    ? input.sourceRef.kind === 'openlist'
      ? `openlist:${normalizeOpenListPath(input.sourceRef.path)}`
      : `${input.sourceRef.kind}:${input.sourceRef.path.trim()}`
    : `url:${(input.sourceUrl ?? '').trim()}`;
  return crypto
    .createHash('sha256')
    .update(`${canonicalSource}\0${input.language}\0${input.extension}`)
    .digest('hex');
}

function isHtmlErrorPayload(bytes: Buffer, contentType: string | null): boolean {
  if (contentType && contentType.toLowerCase().includes('text/html')) {
    return true;
  }
  let offset = 0;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    offset = 3;
  }
  while (
    offset < bytes.length &&
    (bytes[offset] === 0x20 ||
      bytes[offset] === 0x09 ||
      bytes[offset] === 0x0a ||
      bytes[offset] === 0x0d)
  ) {
    offset += 1;
  }
  const head = bytes
    .subarray(offset, offset + 64)
    .toString('utf8')
    .toLowerCase();
  return (
    head.startsWith('<!doctype html') ||
    head.startsWith('<html') ||
    head.startsWith('<head') ||
    head.startsWith('<body') ||
    head.startsWith('<script')
  );
}

async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  if (signal?.aborted) {
    void response.body?.cancel().catch(() => {});
    throw new SubtitleError('SUBTITLE_FETCH_TIMEOUT', 'External subtitle download timed out', 502);
  }

  const contentLength = response.headers.get('content-length');
  if (contentLength && /^\d+$/.test(contentLength.trim())) {
    const declared = Number.parseInt(contentLength.trim(), 10);
    if (declared > maxBytes) {
      void response.body?.cancel().catch(() => {});
      throw new SubtitleError(
        'SUBTITLE_TOO_LARGE',
        `External subtitle exceeds maximum size of ${maxBytes} bytes`,
        400,
      );
    }
  }

  if (!response.body) {
    const arr = await response.arrayBuffer();
    if (signal?.aborted) {
      throw new SubtitleError(
        'SUBTITLE_FETCH_TIMEOUT',
        'External subtitle download timed out',
        502,
      );
    }
    if (arr.byteLength > maxBytes) {
      throw new SubtitleError(
        'SUBTITLE_TOO_LARGE',
        `External subtitle exceeds maximum size of ${maxBytes} bytes`,
        400,
      );
    }
    return Buffer.from(arr);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  let onAbort: (() => void) | undefined;
  const abortPromise = signal
    ? new Promise<never>((_, reject) => {
        onAbort = () => {
          reject(
            new SubtitleError(
              'SUBTITLE_FETCH_TIMEOUT',
              'External subtitle download timed out',
              502,
            ),
          );
          void reader.cancel().catch(() => {});
        };
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      })
    : null;

  try {
    while (true) {
      const readPromise = reader.read();
      const { done, value } = abortPromise
        ? await Promise.race([readPromise, abortPromise])
        : await readPromise;
      if (signal?.aborted) {
        throw new SubtitleError(
          'SUBTITLE_FETCH_TIMEOUT',
          'External subtitle download timed out',
          502,
        );
      }
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new SubtitleError(
          'SUBTITLE_TOO_LARGE',
          `External subtitle exceeds maximum size of ${maxBytes} bytes`,
          400,
        );
      }
      chunks.push(value);
    }
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
    reader.releaseLock();
  }

  return Buffer.concat(chunks, totalBytes);
}

function extractUrlExtension(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    return extractSubtitleExtensionFromFilename(decodeURIComponent(parsed.pathname));
  } catch {
    return null;
  }
}

async function fetchExternalSubtitleBytes(
  item: ExternalSubtitleInput,
  deps: ExternalSubtitlesDeps,
): Promise<{
  bytes: Buffer;
  provider: string;
  providerFileId: string;
  language: string;
  extension: string;
  releaseName: string | null;
}> {
  const language = normalizeSubtitleLanguage(item.language);
  if (!language) {
    throw new SubtitleError(
      'INVALID_LANGUAGE',
      `Invalid subtitle language "${item.language}"`,
      400,
    );
  }

  let provider: string;
  let resolvedUrl: string;
  let headers: Record<string, string>;
  let resolvedFilename: string | null = item.originalFilename?.trim() || null;

  if (item.sourceRef) {
    provider = item.sourceRef.kind;
    if (deps.providerRegistry) {
      const def = deps.providerRegistry.get(provider);
      if (!def) {
        throw new SubtitleError('UNKNOWN_PROVIDER', `Unknown provider "${provider}"`, 400);
      }
      if (!deps.providerRegistry.isEnabled(deps.db, def.id)) {
        throw new SubtitleError(
          'PROVIDER_DISABLED',
          `Provider "${def.displayName}" is disabled`,
          400,
        );
      }
      if (!def.resolveRef) {
        throw new SubtitleError(
          'SOURCE_RESOLVER_UNAVAILABLE',
          `Provider "${def.displayName}" cannot resolve external subtitle references`,
          400,
        );
      }
      try {
        const normalizedRef = def.normalizeSourceRef
          ? def.normalizeSourceRef(item.sourceRef).sourceRef
          : item.sourceRef;
        const target = await def.resolveRef(normalizedRef);
        resolvedUrl = target.url;
        headers = validateProxyHeaders(target.headers);
        if (!resolvedFilename && target.filename) {
          resolvedFilename = target.filename;
        }
      } catch (err) {
        if (err instanceof ProviderError) {
          throw new SubtitleError(err.code, err.message, err.statusCode);
        }
        if (err instanceof OpenListError) {
          throw new SubtitleError(err.code, err.message, err.statusCode);
        }
        throw err;
      }
    } else if (item.sourceRef.kind === 'openlist') {
      if (!deps.openlistService) {
        throw new SubtitleError(
          'OPENLIST_NOT_CONFIGURED',
          'OpenList service is not available',
          400,
        );
      }
      try {
        const target = await deps.openlistService.resolveDownloadTarget(item.sourceRef.path);
        resolvedUrl = target.url;
        headers = target.headers;
        if (!resolvedFilename) {
          resolvedFilename = target.filename;
        }
      } catch (err) {
        if (err instanceof OpenListError) {
          throw new SubtitleError(err.code, err.message, err.statusCode);
        }
        throw err;
      }
    } else {
      throw new SubtitleError(
        'SOURCE_RESOLVER_UNAVAILABLE',
        `No resolver configured for provider "${provider}"`,
        400,
      );
    }
  } else if (typeof item.sourceUrl === 'string' && item.sourceUrl.trim().length > 0) {
    provider = 'direct_url';
    if (deps.providerRegistry && !deps.providerRegistry.isEnabled(deps.db, 'direct_url')) {
      throw new SubtitleError('PROVIDER_DISABLED', 'Direct URLs provider is disabled', 400);
    }
    const trimmed = item.sourceUrl.trim();
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new SubtitleError('INVALID_SUBTITLE_URL', 'Subtitle URL must be valid http(s)', 400);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new SubtitleError(
        'INVALID_SUBTITLE_URL',
        'Subtitle URL must use http:// or https://',
        400,
      );
    }
    resolvedUrl = trimmed;
    try {
      headers = validateProxyHeaders(item.sourceHeaders);
    } catch (err) {
      throw new SubtitleError(
        'INVALID_HEADERS',
        err instanceof Error ? err.message : 'Invalid subtitle request headers',
        400,
      );
    }
  } else {
    throw new SubtitleError(
      'SUBTITLE_SOURCE_REQUIRED',
      'External subtitle requires sourceRef or sourceUrl',
      400,
    );
  }

  const extension =
    normalizeSubtitleExtension(item.extension) ??
    extractSubtitleExtensionFromFilename(resolvedFilename) ??
    extractUrlExtension(resolvedUrl);

  if (!extension) {
    throw new SubtitleError(
      'DISALLOWED_SUBTITLE_EXTENSION',
      `Disallowed or missing subtitle extension for "${resolvedFilename ?? 'external subtitle'}"`,
      400,
    );
  }

  const providerFileId = deriveExternalSubtitleProviderFileId({
    sourceRef: item.sourceRef,
    sourceUrl: item.sourceUrl,
    language,
    extension,
  });

  const fetchFn = deps.fetchFn ?? fetch;
  const timeoutMs = Math.max(1, deps.timeoutMs ?? EXTERNAL_SUBTITLE_TIMEOUT_MS);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const secrets = [
    ...getKnownSecrets(deps.db, deps.config),
    resolvedUrl,
    ...(item.sourceUrl ? [item.sourceUrl] : []),
    ...Object.values(headers),
  ];

  let response: Response;
  let bytes: Buffer;
  try {
    let currentUrl = resolvedUrl;
    let currentHeaders = { ...headers };
    let finalResponse: Response | null = null;

    for (let hop = 0; hop <= MAX_EXTERNAL_SUBTITLE_REDIRECTS; hop++) {
      const parsedCurrent = new URL(currentUrl);
      const res = await fetchFn(currentUrl, {
        method: 'GET',
        headers: currentHeaders,
        redirect: 'manual',
        signal: controller.signal,
      });

      if (REDIRECT_STATUSES.has(res.status)) {
        void res.body?.cancel().catch(() => {});
        const location = res.headers.get('location');
        if (!location || hop === MAX_EXTERNAL_SUBTITLE_REDIRECTS) {
          throw new SubtitleError(
            'SUBTITLE_FETCH_FAILED',
            'Too many redirects fetching subtitle',
            502,
          );
        }
        const nextParsed = new URL(location, currentUrl);
        if (nextParsed.protocol !== 'http:' && nextParsed.protocol !== 'https:') {
          throw new SubtitleError(
            'INVALID_SUBTITLE_URL',
            'Subtitle redirect must use http:// or https://',
            400,
          );
        }
        if (nextParsed.origin !== parsedCurrent.origin) {
          currentHeaders = stripCrossOriginHeaders(currentHeaders);
        }
        currentUrl = nextParsed.toString();
        secrets.push(currentUrl);
        continue;
      }

      finalResponse = res;
      break;
    }

    if (!finalResponse) {
      throw new SubtitleError('SUBTITLE_FETCH_FAILED', 'Failed to fetch external subtitle', 502);
    }
    response = finalResponse;

    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new SubtitleError(
        'SUBTITLE_FETCH_FAILED',
        `External subtitle download returned HTTP ${response.status}`,
        502,
      );
    }

    bytes = await readBoundedResponseBytes(
      response,
      MAX_EXTERNAL_SUBTITLE_BYTES,
      controller.signal,
    );
  } catch (err) {
    if (err instanceof SubtitleError) {
      throw err;
    }
    if (controller.signal.aborted) {
      throw new SubtitleError(
        'SUBTITLE_FETCH_TIMEOUT',
        'External subtitle download timed out',
        502,
      );
    }
    throw new SubtitleError(
      'SUBTITLE_FETCH_FAILED',
      sanitizeErrorMessage(err, secrets) || 'Failed to fetch external subtitle',
      502,
    );
  } finally {
    clearTimeout(timer);
  }

  if (bytes.length === 0) {
    throw new SubtitleError('EMPTY_SUBTITLE_FILE', 'Downloaded external subtitle is empty', 502);
  }

  if (isHtmlErrorPayload(bytes, response.headers.get('content-type'))) {
    throw new SubtitleError(
      'HTML_ERROR_PAGE',
      'Downloaded external subtitle is an HTML error page instead of a subtitle file',
      502,
    );
  }

  return {
    bytes,
    provider,
    providerFileId,
    language,
    extension,
    releaseName: resolvedFilename ? path.posix.basename(resolvedFilename) : null,
  };
}

/**
 * Atomically writes a standalone subtitle into a computed episode/movie directory
 * when no existing video file is present yet, avoiding clobbering existing files.
 */
function writeSubtitleInDirectorySync(options: {
  directoryPath: string;
  videoStem: string;
  bytes: Buffer;
  language: string;
  extension: string;
  mediaRoots: readonly string[];
  fsOps?: MoveFsOps;
}): WrittenSubtitleFile {
  const normalizedLang = normalizeSubtitleLanguage(options.language);
  if (!normalizedLang) {
    throw new SubtitleError(
      'INVALID_LANGUAGE',
      `Invalid subtitle language "${options.language}"`,
      400,
    );
  }
  const normalizedExt = normalizeSubtitleExtension(options.extension);
  if (!normalizedExt) {
    throw new SubtitleError(
      'DISALLOWED_SUBTITLE_EXTENSION',
      `Disallowed subtitle extension "${options.extension}"`,
      400,
    );
  }

  let verifiedDir: ResolvedMediaPath;
  try {
    verifiedDir = resolveSafeMediaPath(options.directoryPath, options.mediaRoots, {
      rejectSymlinkLeaf: true,
    });
  } catch (err) {
    if (err instanceof FilesystemError) {
      throw new SubtitleError(err.code, err.message, err.statusCode);
    }
    throw err;
  }

  mkdirSync(verifiedDir.resolvedPath, { recursive: true });
  const realDestDir = realpathSync(verifiedDir.resolvedPath);
  const canonicalRoots = getCanonicalMediaRoots(options.mediaRoots);
  if (
    !canonicalRoots.some((root) => isWithinRoot(realDestDir, root)) ||
    !isWithinRoot(realDestDir, verifiedDir.mountRoot)
  ) {
    throw new SubtitleError(
      'SYMLINK_ESCAPE',
      'Subtitle destination directory resolved outside configured media roots',
      403,
    );
  }

  const ops = {
    linkSync: options.fsOps?.linkSync ?? linkSync,
    renameSync: options.fsOps?.renameSync ?? renameSync,
    unlinkSync: options.fsOps?.unlinkSync ?? unlinkSync,
  };

  const tmpName = `.bro-watch-tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(realDestDir, tmpName);
  let tmpCreated = false;

  try {
    writeFileSync(tmpPath, options.bytes, { flag: 'wx' });
    tmpCreated = true;

    for (let attempt = 1; attempt <= MAX_SUBTITLE_COLLISION_COUNTER; attempt++) {
      const counter = attempt === 1 ? undefined : attempt;
      const filename = buildSubtitleFilename(
        options.videoStem,
        normalizedLang,
        normalizedExt,
        counter,
      );
      const candidatePath = path.join(realDestDir, filename);

      const existingStat = safeLstat(candidatePath);
      if (existingStat) {
        if (existingStat.isSymbolicLink() && attempt === 1) {
          throw new SubtitleError(
            'SYMLINK_ESCAPE',
            'Symbolic links are not allowed at subtitle destination',
            403,
          );
        }
        continue;
      }

      try {
        resolveSafeMediaPath(candidatePath, options.mediaRoots, { rejectSymlinkLeaf: true });
      } catch (err) {
        if (err instanceof FilesystemError) {
          throw new SubtitleError(err.code, err.message, err.statusCode);
        }
        throw err;
      }

      try {
        ops.linkSync(tmpPath, candidatePath);
        ops.unlinkSync(tmpPath);
        tmpCreated = false;
        return {
          finalPath: candidatePath,
          filename,
          mountRoot: verifiedDir.mountRoot,
        };
      } catch (err) {
        const code = getErrCode(err);
        if (code === 'EEXIST') {
          continue;
        }
        if (
          code === 'EPERM' ||
          code === 'ENOTSUP' ||
          code === 'EOPNOTSUPP' ||
          code === 'ENOSYS' ||
          code === 'EACCES'
        ) {
          if (safeLstat(candidatePath)) {
            continue;
          }
          ops.renameSync(tmpPath, candidatePath);
          tmpCreated = false;
          return {
            finalPath: candidatePath,
            filename,
            mountRoot: verifiedDir.mountRoot,
          };
        }
        throw err;
      }
    }

    throw new SubtitleError(
      'SUBTITLE_COLLISION_EXHAUSTED',
      'Could not find an available suffixed subtitle filename',
      409,
    );
  } finally {
    if (tmpCreated) {
      try {
        ops.unlinkSync(tmpPath);
      } catch {
        // Best-effort cleanup
      }
    }
  }
}

function findExistingMatchingVideoInDir(options: {
  directoryPath: string;
  mediaRoots: readonly string[];
  mediaType: MediaType;
  season: number | null;
  episode: number | null;
}): string | null {
  if (!existsSync(options.directoryPath)) return null;

  let entries: Dirent[];
  try {
    entries = readdirSync(options.directoryPath, { withFileTypes: true });
  } catch {
    return null;
  }

  const videoCandidates: Array<{ name: string; fullPath: string; size: number }> = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!ALLOWED_MEDIA_EXTENSIONS.has(ext)) continue;

    const fullPath = path.join(options.directoryPath, entry.name);
    const ls = safeLstat(fullPath);
    if (!ls || !ls.isFile() || ls.isSymbolicLink()) continue;

    try {
      const verified = resolveSafeMediaPath(fullPath, options.mediaRoots, {
        rejectSymlinkLeaf: true,
      });
      videoCandidates.push({
        name: entry.name,
        fullPath: verified.resolvedPath,
        size: Number(ls.size),
      });
    } catch {
      continue;
    }
  }

  if (videoCandidates.length === 0) return null;

  if (options.mediaType === 'movie') {
    videoCandidates.sort((a, b) => b.size - a.size || a.name.localeCompare(b.name));
    return videoCandidates[0]!.fullPath;
  }

  if (options.episode === null) return null;
  const targetSeason = options.season ?? 1;
  const targetEpisode = options.episode;

  // Prefer exact (season, episode) match, then episode-only match inside the season folder
  let fallbackEpisodeOnly: string | null = null;
  for (const candidate of videoCandidates) {
    const parsed = parseEpisodeFromFilename(candidate.name);
    if (!parsed) continue;
    if (parsed.season !== null) {
      if (parsed.season === targetSeason && parsed.episode === targetEpisode) {
        return candidate.fullPath;
      }
    } else if (parsed.episode === targetEpisode && !fallbackEpisodeOnly) {
      fallbackEpisodeOnly = candidate.fullPath;
    }
  }

  return fallbackEpisodeOnly;
}

function enqueueJellyfinRefreshIfEnabled(
  deps: ExternalSubtitlesDeps,
  filePath: string,
  mountRoot: string,
): void {
  const settings = getRawSettings(deps.db);
  if (!settings.jellyfinEnabled) return;
  enqueueJellyfinRefresh(deps.db, {
    containerPath: filePath,
    mountRoot,
    debounceMs: deps.jellyfinDebounceMs ?? DEFAULT_JELLYFIN_DEBOUNCE_MS,
    now: (deps.now ?? (() => Date.now()))(),
  });
}

export async function attachExternalSubtitlesToDownload(
  downloadId: number,
  externalSubtitles: readonly ExternalSubtitleInput[],
  deps: ExternalSubtitlesDeps,
  options?: { requestItemId?: number },
): Promise<SubtitleWarningDTO[]> {
  if (externalSubtitles.length === 0) return [];
  const warnings: SubtitleWarningDTO[] = [];
  const nowFn = deps.now ?? (() => Date.now());

  for (const sub of externalSubtitles) {
    const providerHint = sub.sourceRef ? sub.sourceRef.kind : 'direct_url';
    const rawLang = (sub.language ?? '').trim().toLowerCase();
    const extraSecrets = [
      ...(sub.sourceUrl ? [sub.sourceUrl] : []),
      ...Object.values(sub.sourceHeaders ?? {}),
    ];

    try {
      const preRow = deps.db
        .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
        .get(downloadId);

      if (!preRow) {
        throw new SubtitleError('DOWNLOAD_NOT_FOUND', 'Download not found', 404);
      }
      if (preRow.status === 'cancelled' || preRow.status === 'failed') {
        throw new SubtitleError(
          'DOWNLOAD_NOT_ACTIVE',
          `Cannot attach subtitle to download in "${preRow.status}" state`,
          409,
        );
      }

      const fetched = await fetchExternalSubtitleBytes(sub, deps);

      withImmediateTx(deps.db, () => {
        const currentRow = deps.db
          .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
          .get(downloadId);

        if (!currentRow) {
          throw new SubtitleError('DOWNLOAD_NOT_FOUND', 'Download not found', 404);
        }
        if (currentRow.status === 'cancelled' || currentRow.status === 'failed') {
          throw new SubtitleError(
            'DOWNLOAD_NOT_ACTIVE',
            `Cannot attach subtitle to download in "${currentRow.status}" state`,
            409,
          );
        }

        const now = nowFn();
        const rowMediaRoots = getEffectiveMediaRootsWithRowRoot(
          deps.db,
          deps.config,
          currentRow.destination_root,
          deps.denylistedSystemRoots,
        );

        if (currentRow.status === 'completed') {
          const verifiedCompleted = resolveSafeMediaPath(
            currentRow.destination_path,
            rowMediaRoots,
            { rejectSymlinkLeaf: true },
          );
          if (!existsSync(verifiedCompleted.resolvedPath)) {
            throw new SubtitleError(
              'VIDEO_FILE_NOT_FOUND',
              'Completed download video file no longer exists on disk',
              409,
            );
          }

          const written = writeSubtitleNextToVideoSync({
            videoPath: verifiedCompleted.resolvedPath,
            bytes: fetched.bytes,
            language: fetched.language,
            extension: fetched.extension,
            mediaRoots: rowMediaRoots,
            fsOps: deps.fsOps,
          });

          deps.db
            .query(
              `INSERT INTO download_subtitles (
                download_id, provider, provider_file_id, language, extension,
                release_name, staged_path, final_path, status, error_message,
                created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'moved', NULL, ?, ?)
              ON CONFLICT(download_id, provider, provider_file_id) DO UPDATE SET
                language = excluded.language,
                extension = excluded.extension,
                release_name = excluded.release_name,
                final_path = excluded.final_path,
                status = 'moved',
                error_message = NULL,
                updated_at = excluded.updated_at`,
            )
            .run(
              currentRow.id,
              fetched.provider,
              fetched.providerFileId,
              fetched.language,
              fetched.extension,
              fetched.releaseName,
              written.finalPath,
              written.finalPath,
              now,
              now,
            );

          enqueueJellyfinRefreshIfEnabled(deps, written.finalPath, written.mountRoot);
          return;
        }

        const stagedPath = writeSubtitleToStagingSync({
          mountRoot: currentRow.destination_root,
          downloadId: currentRow.id,
          provider: fetched.provider,
          providerFileId: fetched.providerFileId,
          language: fetched.language,
          extension: fetched.extension,
          bytes: fetched.bytes,
          mediaRoots: rowMediaRoots,
        });

        deps.db
          .query(
            `INSERT INTO download_subtitles (
              download_id, provider, provider_file_id, language, extension,
              release_name, staged_path, final_path, status, error_message,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'staged', NULL, ?, ?)
            ON CONFLICT(download_id, provider, provider_file_id) DO UPDATE SET
              language = excluded.language,
              extension = excluded.extension,
              release_name = excluded.release_name,
              staged_path = excluded.staged_path,
              final_path = NULL,
              status = 'staged',
              error_message = NULL,
              updated_at = excluded.updated_at`,
          )
          .run(
            currentRow.id,
            fetched.provider,
            fetched.providerFileId,
            fetched.language,
            fetched.extension,
            fetched.releaseName,
            stagedPath,
            now,
            now,
          );
      });
    } catch (err) {
      const secrets = [...getKnownSecrets(deps.db, deps.config), ...extraSecrets];
      const code = err instanceof SubtitleError ? err.code : 'EXTERNAL_SUBTITLE_FAILED';
      const message = sanitizeErrorMessage(err, secrets) || 'Failed to attach external subtitle';
      const safeFileId = crypto
        .createHash('sha256')
        .update(
          sub.sourceRef
            ? `${sub.sourceRef.kind}:${sub.sourceRef.path}`
            : `url:${sub.sourceUrl ?? ''}`,
        )
        .digest('hex');

      warnings.push({
        downloadId,
        ...(options?.requestItemId !== undefined ? { requestItemId: options.requestItemId } : {}),
        provider: providerHint,
        providerFileId: safeFileId,
        language: rawLang,
        code,
        message,
      });
    }
  }

  return warnings;
}

export async function installStandaloneExternalSubtitles(
  input: InstallStandaloneExternalSubtitlesInput,
  deps: ExternalSubtitlesDeps,
): Promise<{
  results: StandaloneExternalSubtitleItemResult[];
  warnings: SubtitleWarningDTO[];
}> {
  const effectiveRoots = getEffectiveMediaRoots(deps.db, deps.config, deps.denylistedSystemRoots);
  const rawSettings = getRawSettings(deps.db);
  const useJellyfinNaming = input.useJellyfinNaming ?? rawSettings.jellyfinNamingEnabled;
  const results: StandaloneExternalSubtitleItemResult[] = [];
  const warnings: SubtitleWarningDTO[] = [];

  for (const item of input.items) {
    const providerHint = item.sourceRef ? item.sourceRef.kind : 'direct_url';
    const rawLang = (item.language ?? '').trim().toLowerCase();
    const season = input.mediaType === 'series' ? (item.season ?? 1) : null;
    const episode = input.mediaType === 'series' ? (item.episode ?? 1) : null;
    const extraSecrets = [
      ...(item.sourceUrl ? [item.sourceUrl] : []),
      ...Object.values(item.sourceHeaders ?? {}),
    ];

    try {
      const fetched = await fetchExternalSubtitleBytes(item, deps);

      let built: BuiltDestinationPath;
      try {
        built = buildDestinationPath({
          baseDir: input.destinationBaseDir,
          mediaRoots: effectiveRoots,
          mediaType: input.mediaType,
          title: input.title,
          year: input.year,
          season,
          episode,
          episodeTitle: item.episodeTitle,
          originalFilename: null,
          extension: '.mkv',
          useJellyfinNaming,
          smartNaming: input.smartNaming,
        });
      } catch (err) {
        if (err instanceof FilesystemError) {
          throw new SubtitleError(err.code, err.message, err.statusCode);
        }
        throw err;
      }

      const existingVideoPath = findExistingMatchingVideoInDir({
        directoryPath: built.directoryPath,
        mediaRoots: effectiveRoots,
        mediaType: input.mediaType,
        season,
        episode,
      });

      let written: WrittenSubtitleFile;
      if (existingVideoPath) {
        written = writeSubtitleNextToVideoSync({
          videoPath: existingVideoPath,
          bytes: fetched.bytes,
          language: fetched.language,
          extension: fetched.extension,
          mediaRoots: effectiveRoots,
          fsOps: deps.fsOps,
        });
      } else {
        const computedStem = extractVideoStem(built.filename);
        written = writeSubtitleInDirectorySync({
          directoryPath: built.directoryPath,
          videoStem: computedStem,
          bytes: fetched.bytes,
          language: fetched.language,
          extension: fetched.extension,
          mediaRoots: effectiveRoots,
          fsOps: deps.fsOps,
        });
      }

      enqueueJellyfinRefreshIfEnabled(deps, written.finalPath, written.mountRoot);

      results.push({
        status: 'saved',
        season,
        episode,
        language: fetched.language,
        extension: fetched.extension,
        matchedExistingVideo: Boolean(existingVideoPath),
        finalPath: written.finalPath,
        filename: written.filename,
      });
    } catch (err) {
      const secrets = [...getKnownSecrets(deps.db, deps.config), ...extraSecrets];
      const code = err instanceof SubtitleError ? err.code : 'EXTERNAL_SUBTITLE_FAILED';
      const message = sanitizeErrorMessage(err, secrets) || 'Failed to install external subtitle';
      const safeFileId = crypto
        .createHash('sha256')
        .update(
          item.sourceRef
            ? `${item.sourceRef.kind}:${item.sourceRef.path}`
            : `url:${item.sourceUrl ?? ''}`,
        )
        .digest('hex');

      results.push({
        status: 'failed',
        season,
        episode,
        language: rawLang,
        code,
        error: message,
      });
      warnings.push({
        provider: providerHint,
        providerFileId: safeFileId,
        language: rawLang,
        code,
        message,
      });
    }
  }

  return { results, warnings };
}
