import type { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../../config';
import {
  withImmediateTx,
  type DownloadRow,
  type DownloadSubtitleRow,
  type MediaType,
} from '../../db';
import { DEFAULT_JELLYFIN_DEBOUNCE_MS, enqueueJellyfinRefresh } from '../../listeners/jellyfin';
import { getKnownSecrets, getRawSettings } from '../../routes/settings';
import { sanitizeErrorMessage } from '../../security/redact';
import {
  FilesystemError,
  getEffectiveMediaRoots,
  getEffectiveMediaRootsWithRowRoot,
  resolveSafeMediaPath,
  type MoveFsOps,
  type ResolvedMediaPath,
} from '../filesystem';
import { normalizeSubtitleLanguage, normalizeSubtitlePreferredLanguages } from './naming';
import {
  SubtitleError,
  type SubtitleCandidateDTO,
  type SubtitleProvider,
  type SubtitleQuotaInfo,
} from './provider';
import { writeSubtitleNextToVideoSync, writeSubtitleToStagingSync } from './staging';
import { getSubtitleTargets, type SubtitleTargetsResponse } from './targets';

export const DEFAULT_SUBTITLE_BATCH_CONCURRENCY = 2;
export const DEFAULT_SUBTITLE_BATCH_DELAY_MS = 350;

export interface SubtitleSelectionInput {
  provider?: string;
  providerFileId: string;
  language: string;
  releaseName?: string | null;
}

export interface SubtitleWarningDTO {
  downloadId?: number;
  requestItemId?: number;
  provider: string;
  providerFileId: string;
  language: string;
  code: string;
  message: string;
}

export interface SubtitleSearchRequest {
  mediaType: MediaType;
  imdbId?: string;
  season?: number;
  episode?: number;
  query?: string;
  matchImdb?: boolean;
  languages?: string[];
  videoFilename?: string;
}

export interface SubtitleSearchResponse {
  provider: string;
  languages: string[];
  matchImdb: boolean;
  queryUsed: string | null;
  results: SubtitleCandidateDTO[];
}

export interface BatchSubtitleEpisodeInput {
  episode: number;
  videoFilename?: string;
  targetKey?: string;
  downloadId?: number;
  videoPath?: string;
}

export interface BatchSubtitleMatchRequest {
  imdbId: string;
  season: number;
  languages?: string[];
  releaseHint?: string;
  matchImdb?: boolean;
  episodes: BatchSubtitleEpisodeInput[];
}

export interface BatchSubtitleEpisodeResult {
  episode: number;
  targetKey?: string;
  matchedSubtitle: SubtitleCandidateDTO | null;
  matchedByLanguage: Record<string, SubtitleCandidateDTO | null>;
  alternatives: SubtitleCandidateDTO[];
  error?: string;
}

export interface BatchSubtitleMatchResponse {
  provider: string;
  imdbId: string;
  season: number;
  languages: string[];
  results: BatchSubtitleEpisodeResult[];
  totalMatched: number;
  quota: SubtitleQuotaInfo;
}

export interface DownloadSubtitleItemInput {
  provider?: string;
  providerFileId: string;
  language: string;
  releaseName?: string | null;
  videoPath?: string;
  downloadId?: number;
}

export interface DownloadSubtitleItemResult {
  status: 'saved' | 'staged' | 'failed';
  provider: string;
  providerFileId: string;
  language: string;
  extension?: string;
  downloadId?: number;
  finalPath?: string;
  filename?: string;
  stagedPath?: string;
  deduplicated?: boolean;
  error?: string;
  code?: string;
}

export interface SubtitlesServiceOptions {
  db: Database;
  config: AppConfig;
  provider: SubtitleProvider;
  jellyfinFetch?: typeof fetch;
  jellyfinDebounceMs?: number;
  batchConcurrency?: number;
  batchDelayMs?: number;
  denylistedSystemRoots?: readonly string[];
  fsOps?: MoveFsOps;
  now?: () => number;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class SubtitlesService {
  private readonly db: Database;
  private readonly config: AppConfig;
  private readonly provider: SubtitleProvider;
  private readonly jellyfinFetch?: typeof fetch;
  private readonly jellyfinDebounceMs: number;
  private readonly batchConcurrency: number;
  private readonly batchDelayMs: number;
  private readonly denylistedSystemRoots?: readonly string[];
  private readonly fsOps?: MoveFsOps;
  private readonly now: () => number;
  private readonly dirLocks = new Map<string, Promise<void>>();

  constructor(options: SubtitlesServiceOptions) {
    this.db = options.db;
    this.config = options.config;
    this.provider = options.provider;
    this.jellyfinFetch = options.jellyfinFetch;
    this.jellyfinDebounceMs = options.jellyfinDebounceMs ?? DEFAULT_JELLYFIN_DEBOUNCE_MS;
    this.batchConcurrency = Math.max(
      1,
      options.batchConcurrency ?? DEFAULT_SUBTITLE_BATCH_CONCURRENCY,
    );
    this.batchDelayMs = Math.max(0, options.batchDelayMs ?? DEFAULT_SUBTITLE_BATCH_DELAY_MS);
    this.denylistedSystemRoots = options.denylistedSystemRoots;
    this.fsOps = options.fsOps;
    this.now = options.now ?? (() => Date.now());
  }

  getProvider(): SubtitleProvider {
    return this.provider;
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

  private resolveLanguages(requested?: readonly string[]): string[] {
    if (requested && requested.length > 0) {
      const normalized = normalizeSubtitlePreferredLanguages(requested);
      if (normalized.length === 0) {
        throw new SubtitleError('INVALID_LANGUAGE', 'No valid subtitle languages provided', 400);
      }
      return normalized;
    }
    const raw = getRawSettings(this.db);
    return raw.subtitlePreferredLanguages.length > 0 ? raw.subtitlePreferredLanguages : ['en'];
  }

  private async withDirectoryLock<T>(targetDir: string, fn: () => T | Promise<T>): Promise<T> {
    const key = path.resolve(targetDir);
    const previous = this.dirLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    this.dirLocks.set(key, chained);

    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.dirLocks.get(key) === chained) {
        this.dirLocks.delete(key);
      }
    }
  }

  async getTargets(mediaType: MediaType, imdbId: string): Promise<SubtitleTargetsResponse> {
    return getSubtitleTargets({
      db: this.db,
      mediaRoots: this.getEffectiveMediaRoots(),
      mediaType,
      imdbId,
      jellyfinFetch: this.jellyfinFetch,
    });
  }

  async searchSubtitles(input: SubtitleSearchRequest): Promise<SubtitleSearchResponse> {
    const languages = this.resolveLanguages(input.languages);
    const matchImdb = input.matchImdb !== false;
    const queryUsed = input.query && input.query.trim().length > 0 ? input.query.trim() : null;

    const results = await this.provider.search({
      mediaType: input.mediaType,
      imdbId: input.imdbId,
      season: input.season,
      episode: input.episode,
      query: queryUsed ?? undefined,
      matchImdb,
      languages,
      videoFilename: input.videoFilename,
    });

    return {
      provider: this.provider.id,
      languages,
      matchImdb,
      queryUsed,
      results,
    };
  }

  async batchMatchSubtitles(input: BatchSubtitleMatchRequest): Promise<BatchSubtitleMatchResponse> {
    const languages = this.resolveLanguages(input.languages);
    const matchImdb = input.matchImdb !== false;
    const normalizedImdb = input.imdbId.trim().toLowerCase();
    const releaseHint = input.releaseHint?.trim() || undefined;
    const secrets = getKnownSecrets(this.db, this.config);

    const results: BatchSubtitleEpisodeResult[] = new Array(input.episodes.length);
    let nextIdx = 0;
    let lastRequestStartedAt = 0;

    const runWorker = async (): Promise<void> => {
      while (true) {
        const idx = nextIdx;
        nextIdx += 1;
        if (idx >= input.episodes.length) return;

        const ep = input.episodes[idx]!;
        if (this.batchDelayMs > 0) {
          const waitMs = Math.max(0, lastRequestStartedAt + this.batchDelayMs - Date.now());
          lastRequestStartedAt = Date.now() + waitMs;
          if (waitMs > 0) {
            await sleep(waitMs);
          }
        }

        const rankingParts = [ep.videoFilename, releaseHint].filter(
          (v): v is string => typeof v === 'string' && v.trim().length > 0,
        );
        const videoFilenameContext = rankingParts.length > 1 ? rankingParts : rankingParts[0];

        try {
          const candidates = await this.provider.search({
            mediaType: 'series',
            imdbId: normalizedImdb,
            season: input.season,
            episode: ep.episode,
            query: !matchImdb ? releaseHint : undefined,
            matchImdb,
            languages,
            videoFilename: videoFilenameContext,
          });

          const matchedByLanguage: Record<string, SubtitleCandidateDTO | null> = {};
          for (const lang of languages) {
            matchedByLanguage[lang] = candidates.find((c) => c.language === lang) ?? null;
          }

          results[idx] = {
            episode: ep.episode,
            ...(ep.targetKey ? { targetKey: ep.targetKey } : {}),
            matchedSubtitle: candidates[0] ?? null,
            matchedByLanguage,
            alternatives: candidates.slice(0, 10),
          };
        } catch (err) {
          const matchedByLanguage: Record<string, SubtitleCandidateDTO | null> = {};
          for (const lang of languages) {
            matchedByLanguage[lang] = null;
          }
          results[idx] = {
            episode: ep.episode,
            ...(ep.targetKey ? { targetKey: ep.targetKey } : {}),
            matchedSubtitle: null,
            matchedByLanguage,
            alternatives: [],
            error: sanitizeErrorMessage(err, secrets) || 'Subtitle search failed',
          };
        }
      }
    };

    const workerCount = Math.min(this.batchConcurrency, input.episodes.length);
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

    const totalMatched = results.filter((item) => item.matchedSubtitle !== null).length;
    const quota = this.provider.getLastKnownQuota?.() ?? {
      remaining: null,
      resetTimeUtc: null,
    };

    return {
      provider: this.provider.id,
      imdbId: normalizedImdb,
      season: input.season,
      languages,
      results,
      totalMatched,
      quota,
    };
  }

  private enqueueJellyfinRefreshIfEnabled(filePath: string, mountRoot: string): void {
    const settings = getRawSettings(this.db);
    if (!settings.jellyfinEnabled) return;
    enqueueJellyfinRefresh(this.db, {
      containerPath: filePath,
      mountRoot,
      debounceMs: this.jellyfinDebounceMs,
      now: this.now(),
    });
  }

  async saveSubtitleForExistingVideo(input: {
    videoPath: string;
    providerFileId: string;
    language: string;
  }): Promise<{ result: DownloadSubtitleItemResult; quota: SubtitleQuotaInfo }> {
    const normalizedLang = normalizeSubtitleLanguage(input.language);
    if (!normalizedLang) {
      throw new SubtitleError(
        'INVALID_LANGUAGE',
        `Invalid subtitle language "${input.language}"`,
        400,
      );
    }

    const effectiveRoots = this.getEffectiveMediaRoots();
    let verifiedVideo: ResolvedMediaPath;
    try {
      verifiedVideo = resolveSafeMediaPath(input.videoPath, effectiveRoots, {
        rejectSymlinkLeaf: true,
      });
    } catch (err) {
      if (err instanceof FilesystemError) {
        throw new SubtitleError(err.code, err.message, err.statusCode);
      }
      throw err;
    }

    if (!existsSync(verifiedVideo.resolvedPath)) {
      throw new SubtitleError('VIDEO_FILE_NOT_FOUND', 'Target video file does not exist', 404);
    }

    const downloaded = await this.provider.downloadFile(input.providerFileId);
    const written = await this.withDirectoryLock(path.dirname(verifiedVideo.resolvedPath), () => {
      const saved = writeSubtitleNextToVideoSync({
        videoPath: verifiedVideo.resolvedPath,
        bytes: downloaded.bytes,
        language: normalizedLang,
        extension: downloaded.extension,
        mediaRoots: effectiveRoots,
        fsOps: this.fsOps,
      });
      this.enqueueJellyfinRefreshIfEnabled(saved.finalPath, saved.mountRoot);
      return saved;
    });

    return {
      result: {
        status: 'saved',
        provider: downloaded.provider,
        providerFileId: downloaded.providerFileId,
        language: normalizedLang,
        extension: downloaded.extension,
        finalPath: written.finalPath,
        filename: written.filename,
      },
      quota: downloaded.quota,
    };
  }

  async stageSubtitleForDownload(input: {
    downloadId: number;
    providerFileId: string;
    language: string;
    releaseName?: string | null;
  }): Promise<{ result: DownloadSubtitleItemResult; quota: SubtitleQuotaInfo }> {
    const normalizedLang = normalizeSubtitleLanguage(input.language);
    if (!normalizedLang) {
      throw new SubtitleError(
        'INVALID_LANGUAGE',
        `Invalid subtitle language "${input.language}"`,
        400,
      );
    }

    const providerId = this.provider.id;
    const providerFileId = String(input.providerFileId).trim();

    // Pre-check before spending provider download quota
    const preRow = this.db
      .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
      .get(input.downloadId);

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

    if (preRow.status === 'completed') {
      let verifiedCompleted: ResolvedMediaPath;
      try {
        verifiedCompleted = resolveSafeMediaPath(
          preRow.destination_path,
          this.getMediaRootsForRow(preRow.destination_root),
          {
            rejectSymlinkLeaf: true,
          },
        );
      } catch (err) {
        if (err instanceof FilesystemError) {
          throw new SubtitleError(err.code, err.message, err.statusCode);
        }
        throw err;
      }
      if (!existsSync(verifiedCompleted.resolvedPath)) {
        throw new SubtitleError(
          'VIDEO_FILE_NOT_FOUND',
          'Completed download video file no longer exists on disk',
          409,
        );
      }
    } else {
      const existingStaged = this.db
        .query<DownloadSubtitleRow, [number, string, string]>(
          `SELECT * FROM download_subtitles
           WHERE download_id = ? AND provider = ? AND provider_file_id = ?`,
        )
        .get(input.downloadId, providerId, providerFileId);

      if (
        existingStaged &&
        existingStaged.status === 'staged' &&
        existsSync(existingStaged.staged_path)
      ) {
        const quota = this.provider.getLastKnownQuota?.() ?? {
          remaining: null,
          resetTimeUtc: null,
        };
        return {
          result: {
            status: 'staged',
            provider: existingStaged.provider,
            providerFileId: existingStaged.provider_file_id,
            language: existingStaged.language,
            extension: existingStaged.extension,
            downloadId: input.downloadId,
            stagedPath: existingStaged.staged_path,
            deduplicated: true,
          },
          quota,
        };
      }
    }

    const downloaded = await this.provider.downloadFile(providerFileId);

    const outcome = await this.withDirectoryLock(path.dirname(preRow.destination_path), () =>
      withImmediateTx(this.db, () => {
        const currentRow = this.db
          .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
          .get(input.downloadId);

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

        const now = this.now();

        const rowMediaRoots = this.getMediaRootsForRow(currentRow.destination_root);

        if (currentRow.status === 'completed') {
          let verifiedCompleted: ResolvedMediaPath;
          try {
            verifiedCompleted = resolveSafeMediaPath(currentRow.destination_path, rowMediaRoots, {
              rejectSymlinkLeaf: true,
            });
          } catch (err) {
            if (err instanceof FilesystemError) {
              throw new SubtitleError(err.code, err.message, err.statusCode);
            }
            throw err;
          }

          if (!existsSync(verifiedCompleted.resolvedPath)) {
            throw new SubtitleError(
              'VIDEO_FILE_NOT_FOUND',
              'Completed download video file no longer exists on disk',
              409,
            );
          }

          const written = writeSubtitleNextToVideoSync({
            videoPath: verifiedCompleted.resolvedPath,
            bytes: downloaded.bytes,
            language: normalizedLang,
            extension: downloaded.extension,
            mediaRoots: rowMediaRoots,
            fsOps: this.fsOps,
          });

          this.db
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
              downloaded.provider,
              downloaded.providerFileId,
              normalizedLang,
              downloaded.extension,
              input.releaseName ?? null,
              written.finalPath,
              written.finalPath,
              now,
              now,
            );

          this.enqueueJellyfinRefreshIfEnabled(written.finalPath, written.mountRoot);

          return {
            status: 'saved' as const,
            provider: downloaded.provider,
            providerFileId: downloaded.providerFileId,
            language: normalizedLang,
            extension: downloaded.extension,
            downloadId: currentRow.id,
            finalPath: written.finalPath,
            filename: written.filename,
          };
        }

        const stagedPath = writeSubtitleToStagingSync({
          mountRoot: currentRow.destination_root,
          downloadId: currentRow.id,
          provider: downloaded.provider,
          providerFileId: downloaded.providerFileId,
          language: normalizedLang,
          extension: downloaded.extension,
          bytes: downloaded.bytes,
          mediaRoots: rowMediaRoots,
        });

        this.db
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
            downloaded.provider,
            downloaded.providerFileId,
            normalizedLang,
            downloaded.extension,
            input.releaseName ?? null,
            stagedPath,
            now,
            now,
          );

        return {
          status: 'staged' as const,
          provider: downloaded.provider,
          providerFileId: downloaded.providerFileId,
          language: normalizedLang,
          extension: downloaded.extension,
          downloadId: currentRow.id,
          stagedPath,
        };
      }),
    );

    return {
      result: outcome,
      quota: downloaded.quota,
    };
  }

  async downloadSubtitleItem(
    input: DownloadSubtitleItemInput,
  ): Promise<{ result: DownloadSubtitleItemResult; quota: SubtitleQuotaInfo }> {
    if (input.downloadId !== undefined) {
      return this.stageSubtitleForDownload({
        downloadId: input.downloadId,
        providerFileId: input.providerFileId,
        language: input.language,
        releaseName: input.releaseName,
      });
    }
    if (input.videoPath) {
      return this.saveSubtitleForExistingVideo({
        videoPath: input.videoPath,
        providerFileId: input.providerFileId,
        language: input.language,
      });
    }
    throw new SubtitleError(
      'SUBTITLE_TARGET_REQUIRED',
      'Either downloadId or videoPath is required',
      400,
    );
  }

  async downloadSubtitlesBatch(items: readonly DownloadSubtitleItemInput[]): Promise<{
    results: DownloadSubtitleItemResult[];
    warnings: SubtitleWarningDTO[];
    quota: SubtitleQuotaInfo;
  }> {
    const results: DownloadSubtitleItemResult[] = [];
    const warnings: SubtitleWarningDTO[] = [];
    const secrets = getKnownSecrets(this.db, this.config);
    let lastQuota: SubtitleQuotaInfo = this.provider.getLastKnownQuota?.() ?? {
      remaining: null,
      resetTimeUtc: null,
    };

    for (const item of items) {
      try {
        const outcome = await this.downloadSubtitleItem(item);
        results.push(outcome.result);
        lastQuota = outcome.quota;
      } catch (err) {
        lastQuota = this.provider.getLastKnownQuota?.() ?? lastQuota;
        const code = err instanceof SubtitleError ? err.code : 'SUBTITLE_DOWNLOAD_FAILED';
        const message = sanitizeErrorMessage(err, secrets) || 'Failed to download subtitle';
        results.push({
          status: 'failed',
          provider: item.provider ?? this.provider.id,
          providerFileId: String(item.providerFileId),
          language: item.language.trim().toLowerCase(),
          ...(item.downloadId !== undefined ? { downloadId: item.downloadId } : {}),
          error: message,
          code,
        });
        warnings.push({
          ...(item.downloadId !== undefined ? { downloadId: item.downloadId } : {}),
          provider: item.provider ?? this.provider.id,
          providerFileId: String(item.providerFileId),
          language: item.language.trim().toLowerCase(),
          code,
          message,
        });
      }
    }

    return {
      results,
      warnings,
      quota: lastQuota,
    };
  }

  async attachSubtitlesToDownload(
    downloadId: number,
    subtitles: readonly SubtitleSelectionInput[],
    options?: { requestItemId?: number },
  ): Promise<SubtitleWarningDTO[]> {
    if (subtitles.length === 0) return [];
    const warnings: SubtitleWarningDTO[] = [];
    const secrets = getKnownSecrets(this.db, this.config);

    for (const sub of subtitles) {
      try {
        await this.stageSubtitleForDownload({
          downloadId,
          providerFileId: sub.providerFileId,
          language: sub.language,
          releaseName: sub.releaseName,
        });
      } catch (err) {
        const code = err instanceof SubtitleError ? err.code : 'SUBTITLE_STAGING_FAILED';
        const message = sanitizeErrorMessage(err, secrets) || 'Failed to stage subtitle';
        warnings.push({
          downloadId,
          ...(options?.requestItemId !== undefined ? { requestItemId: options.requestItemId } : {}),
          provider: sub.provider ?? this.provider.id,
          providerFileId: String(sub.providerFileId),
          language: sub.language.trim().toLowerCase(),
          code,
          message,
        });
      }
    }

    return warnings;
  }
}
