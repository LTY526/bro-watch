import type { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type {
  DownloadRow,
  DownloadStatus,
  DownloadSubtitleRow,
  DownloadSubtitleStatus,
  MediaType,
} from '../../db';
import { getRawSettings } from '../../routes/settings';
import { extractDownloadProvenance } from '../download-provenance';
import { resolveSafeMediaPath } from '../filesystem';
import { resolveJellyfinMediaPaths } from '../jellyfin';
import {
  scanExistingSidecarSubtitles,
  type ExistingSidecarSubtitle,
} from './naming';

export interface StagedSubtitleDTO {
  id: number;
  provider: string;
  providerFileId: string;
  language: string;
  extension: string;
  releaseName: string | null;
  status: DownloadSubtitleStatus;
  finalPath: string | null;
  errorMessage: string | null;
}

export interface SubtitleTargetDTO {
  targetKey: string;
  mediaType: MediaType;
  imdbId: string;
  season: number | null;
  episode: number | null;
  multiEpisodeRange?: { start: number; end: number };
  source: 'downloading' | 'jellyfin' | 'local';
  downloadId: number | null;
  downloadStatus: DownloadStatus | null;
  videoPath: string | null;
  videoFilename: string | null;
  pathResolved: boolean;
  pathResolutionReason?: string;
  existingSubtitles: ExistingSidecarSubtitle[];
  stagedSubtitles: StagedSubtitleDTO[];
}

export interface SubtitleTargetsResponse {
  mediaType: MediaType;
  imdbId: string;
  hasConfiguredProvider: boolean;
  preferredLanguages: string[];
  targets: SubtitleTargetDTO[];
  jellyfinWarning?: string;
}

export interface GetSubtitleTargetsOptions {
  db: Database;
  mediaRoots: readonly string[];
  mediaType: MediaType;
  imdbId: string;
  jellyfinFetch?: typeof fetch;
  timeoutMs?: number;
}

const ACTIVE_STATUS_SET = new Set<DownloadStatus>([
  'queued',
  'downloading',
  'paused',
  'validating',
  'moving',
]);

function toStagedSubtitleDTO(row: DownloadSubtitleRow): StagedSubtitleDTO {
  return {
    id: row.id,
    provider: row.provider,
    providerFileId: row.provider_file_id,
    language: row.language,
    extension: row.extension,
    releaseName: row.release_name,
    status: row.status,
    finalPath: row.final_path,
    errorMessage: row.error_message,
  };
}

function loadStagedSubtitlesMap(
  db: Database,
  downloadIds: readonly number[],
): Map<number, StagedSubtitleDTO[]> {
  const map = new Map<number, StagedSubtitleDTO[]>();
  if (downloadIds.length === 0) return map;

  const placeholders = downloadIds.map(() => '?').join(', ');
  const rows = db
    .query<DownloadSubtitleRow, number[]>(
      `SELECT * FROM download_subtitles
       WHERE download_id IN (${placeholders})
       ORDER BY id ASC`,
    )
    .all(...downloadIds);

  for (const row of rows) {
    let list = map.get(row.download_id);
    if (!list) {
      list = [];
      map.set(row.download_id, list);
    }
    list.push(toStagedSubtitleDTO(row));
  }
  return map;
}

export async function getSubtitleTargets(
  options: GetSubtitleTargetsOptions,
): Promise<SubtitleTargetsResponse> {
  const { db, mediaRoots, mediaType, jellyfinFetch, timeoutMs } = options;
  const imdbId = options.imdbId.trim().toLowerCase();
  const rawSettings = getRawSettings(db);

  const downloadRows = db
    .query<DownloadRow, [MediaType, string]>(
      `SELECT * FROM downloads
       WHERE media_type = ?
         AND LOWER(imdb_id) = LOWER(?)
         AND status IN ('queued', 'downloading', 'paused', 'validating', 'moving', 'completed')
       ORDER BY created_at DESC, id DESC`,
    )
    .all(mediaType, imdbId);

  const stagedByDownloadId = loadStagedSubtitlesMap(
    db,
    downloadRows.map((row) => row.id),
  );

  const targets: SubtitleTargetDTO[] = [];
  const onDiskTargetsByPath = new Map<string, SubtitleTargetDTO>();

  for (const row of downloadRows) {
    if (extractDownloadProvenance(row.source_fingerprint_json).fileRole === 'uncategorized') {
      continue;
    }
    const season = mediaType === 'series' && row.season_key >= 0 ? row.season_key : null;
    const episode = mediaType === 'series' && row.episode_key >= 0 ? row.episode_key : null;
    const stagedSubtitles = stagedByDownloadId.get(row.id) ?? [];

    if (ACTIVE_STATUS_SET.has(row.status)) {
      const targetKey =
        mediaType === 'series'
          ? `series:${season ?? 0}:${episode ?? 0}:download:${row.id}`
          : `movie:download:${row.id}`;
      targets.push({
        targetKey,
        mediaType,
        imdbId,
        season,
        episode,
        source: 'downloading',
        downloadId: row.id,
        downloadStatus: row.status,
        videoPath: row.destination_path,
        videoFilename: path.basename(row.destination_path),
        pathResolved: true,
        existingSubtitles: [],
        stagedSubtitles,
      });
      continue;
    }

    if (!row.destination_path) continue;
    let verifiedPath: string;
    try {
      const verified = resolveSafeMediaPath(row.destination_path, mediaRoots, {
        rejectSymlinkLeaf: true,
      });
      if (!existsSync(verified.resolvedPath)) {
        continue;
      }
      verifiedPath = verified.resolvedPath;
    } catch {
      continue;
    }

    if (onDiskTargetsByPath.has(verifiedPath)) {
      continue;
    }

    const targetKey =
      mediaType === 'series'
        ? `series:${season ?? 0}:${episode ?? 0}:path:${verifiedPath}`
        : `movie:path:${verifiedPath}`;

    const target: SubtitleTargetDTO = {
      targetKey,
      mediaType,
      imdbId,
      season,
      episode,
      source: 'local',
      downloadId: row.id,
      downloadStatus: 'completed',
      videoPath: verifiedPath,
      videoFilename: path.basename(verifiedPath),
      pathResolved: true,
      existingSubtitles: scanExistingSidecarSubtitles(verifiedPath),
      stagedSubtitles,
    };

    onDiskTargetsByPath.set(verifiedPath, target);
    targets.push(target);
  }

  const jellyfinResult = await resolveJellyfinMediaPaths(db, mediaType, imdbId, mediaRoots, {
    fetchFn: jellyfinFetch,
    timeoutMs,
  });

  for (const jfItem of jellyfinResult.items) {
    if (jfItem.pathResolved && jfItem.containerPath) {
      const existing = onDiskTargetsByPath.get(jfItem.containerPath);
      if (existing) {
        existing.source = 'jellyfin';
        if (jfItem.multiEpisodeRange) {
          existing.multiEpisodeRange = jfItem.multiEpisodeRange;
        }
        continue;
      }

      const targetKey =
        mediaType === 'series'
          ? `series:${jfItem.season ?? 0}:${jfItem.episode ?? 0}:path:${jfItem.containerPath}`
          : `movie:path:${jfItem.containerPath}`;

      const target: SubtitleTargetDTO = {
        targetKey,
        mediaType,
        imdbId,
        season: jfItem.season,
        episode: jfItem.episode,
        ...(jfItem.multiEpisodeRange ? { multiEpisodeRange: jfItem.multiEpisodeRange } : {}),
        source: 'jellyfin',
        downloadId: null,
        downloadStatus: null,
        videoPath: jfItem.containerPath,
        videoFilename: path.basename(jfItem.containerPath),
        pathResolved: true,
        existingSubtitles: scanExistingSidecarSubtitles(jfItem.containerPath),
        stagedSubtitles: [],
      };

      onDiskTargetsByPath.set(jfItem.containerPath, target);
      targets.push(target);
    } else {
      const targetKey =
        mediaType === 'series'
          ? `series:${jfItem.season ?? 0}:${jfItem.episode ?? 0}:jf:${jfItem.jellyfinItemId}`
          : `movie:jf:${jfItem.jellyfinItemId}`;

      targets.push({
        targetKey,
        mediaType,
        imdbId,
        season: jfItem.season,
        episode: jfItem.episode,
        ...(jfItem.multiEpisodeRange ? { multiEpisodeRange: jfItem.multiEpisodeRange } : {}),
        source: 'jellyfin',
        downloadId: null,
        downloadStatus: null,
        videoPath: null,
        videoFilename: path.basename(jfItem.jellyfinPath),
        pathResolved: false,
        pathResolutionReason: jfItem.reason ?? 'UNMAPPED_JELLYFIN_PATH',
        existingSubtitles: [],
        stagedSubtitles: [],
      });
    }
  }

  targets.sort((a, b) => {
    if (mediaType === 'series') {
      const seasonDiff = (a.season ?? 0) - (b.season ?? 0);
      if (seasonDiff !== 0) return seasonDiff;
      const epDiff = (a.episode ?? 0) - (b.episode ?? 0);
      if (epDiff !== 0) return epDiff;
    }
    const sourceOrder = { downloading: 0, jellyfin: 1, local: 2 } as const;
    if (sourceOrder[a.source] !== sourceOrder[b.source]) {
      return sourceOrder[a.source] - sourceOrder[b.source];
    }
    return a.targetKey.localeCompare(b.targetKey);
  });

  return {
    mediaType,
    imdbId,
    hasConfiguredProvider: Boolean(rawSettings.opensubtitlesApiKey),
    preferredLanguages: rawSettings.subtitlePreferredLanguages,
    targets,
    ...(jellyfinResult.warning ? { jellyfinWarning: jellyfinResult.warning } : {}),
  };
}
