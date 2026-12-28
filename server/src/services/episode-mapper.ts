import type { Database } from 'bun:sqlite';
import path from 'node:path';
import type { DownloadRow, MediaType } from '../db';
import { getRawSettings } from '../routes/settings';
import { extractDownloadProvenance } from './download-provenance';
import {
  checkJellyfinAvailability,
  type JellyfinAvailabilityCache,
} from './jellyfin';
import { ALLOWED_MEDIA_EXTENSIONS } from './media-validator';
import {
  ALLOWED_SUBTITLE_EXTENSIONS,
  normalizeSubtitleLanguage,
} from './subtitles/naming';

export type EpisodeMapperRole = 'video' | 'subtitle' | 'uncategorized';
export type EpisodeMapperAction = 'download' | 'remove';
export type EpisodeMapperConfidence = 'high' | 'medium' | 'low' | 'none';
export type EpisodeMapperSkipReason = 'in_library' | 'already_downloaded' | 'uncategorized' | null;

export interface MapEpisodesFileInput {
  id: string;
  filename: string;
  sizeBytes?: number | null;
  extension?: string | null;
}

export interface MapEpisodesTargetEpisode {
  season: number;
  episode: number;
  title?: string | null;
  requestItemId?: number | null;
  inLibrary?: boolean;
}

export interface MapEpisodesInput {
  mediaType: MediaType;
  imdbId: string;
  seasonHint?: number | null;
  episodeOffset?: number;
  files: MapEpisodesFileInput[];
  targetEpisodes?: MapEpisodesTargetEpisode[];
}

export interface MappedEpisodeItem {
  id: string;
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

export interface MapEpisodesResult {
  mediaType: MediaType;
  imdbId: string;
  seasonHint: number | null;
  episodeOffset: number;
  items: MappedEpisodeItem[];
}

export interface EpisodeMapperServiceOptions {
  db: Database;
  jellyfinAvailabilityCache?: JellyfinAvailabilityCache;
  jellyfinFetch?: typeof fetch;
}

export interface ParsedEpisodeMatch {
  season: number | null;
  episode: number;
  tier: 1 | 2 | 3 | 4;
  confidence: Exclude<EpisodeMapperConfidence, 'none'>;
  isEpisodeOnly: boolean;
}

const KNOWN_RESOLUTIONS = new Set([480, 576, 720, 1080, 1440, 2160, 4320]);
const KNOWN_CODEC_NUMBERS = new Set([264, 265]);
const KNOWN_BIT_DEPTHS = new Set([8, 10]);

const SUBTITLE_LANGUAGE_TOKEN_MAP: Record<string, string> = {
  chs: 'zh-cn',
  sc: 'zh-cn',
  'zh-cn': 'zh-cn',
  zh_cn: 'zh-cn',
  'zh-hans': 'zh-cn',
  hans: 'zh-cn',
  gb: 'zh-cn',
  简体: 'zh-cn',
  简中: 'zh-cn',
  简体中文: 'zh-cn',
  简日: 'zh-cn',
  简英: 'zh-cn',
  简繁: 'zh-cn',
  cht: 'zh-tw',
  tc: 'zh-tw',
  'zh-tw': 'zh-tw',
  zh_tw: 'zh-tw',
  'zh-hant': 'zh-tw',
  hant: 'zh-tw',
  big5: 'zh-tw',
  繁體: 'zh-tw',
  繁体: 'zh-tw',
  繁中: 'zh-tw',
  繁體中文: 'zh-tw',
  繁体中文: 'zh-tw',
  繁日: 'zh-tw',
  繁英: 'zh-tw',
  zh: 'zh',
  cn: 'zh',
  chi: 'zh',
  zho: 'zh',
  双语: 'zh',
  雙語: 'zh',
  中文: 'zh',
  中字: 'zh',
  中英: 'zh',
  中日: 'zh',
  jp: 'ja',
  jpn: 'ja',
  ja: 'ja',
  jap: 'ja',
  日语: 'ja',
  日語: 'ja',
  日文: 'ja',
  en: 'en',
  eng: 'en',
  english: 'en',
  英文: 'en',
  英语: 'en',
  ko: 'ko',
  kor: 'ko',
  kr: 'ko',
  韩语: 'ko',
  韓語: 'ko',
};

function isIgnoredNumber(n: number): boolean {
  if (n >= 1900 && n <= 2099) return true;
  if (KNOWN_RESOLUTIONS.has(n)) return true;
  if (KNOWN_CODEC_NUMBERS.has(n)) return true;
  return false;
}

function normalizeExtension(rawExt: string | null | undefined, filename: string): string | null {
  if (typeof rawExt === 'string' && rawExt.trim().length > 0) {
    const trimmed = rawExt.trim().toLowerCase();
    const withDot = trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
    if (/^\.[a-z0-9]{1,10}$/.test(withDot)) {
      return withDot;
    }
  }
  const base = path.posix.basename(filename.trim());
  const ext = path.posix.extname(base).toLowerCase();
  if (ext && /^\.[a-z0-9]{1,10}$/.test(ext)) {
    return ext;
  }
  return null;
}

export function classifyFileRole(
  filename: string,
  explicitExtension?: string | null,
): { role: EpisodeMapperRole; extension: string | null } {
  const extension = normalizeExtension(explicitExtension, filename);
  if (extension && ALLOWED_MEDIA_EXTENSIONS.has(extension)) {
    return { role: 'video', extension };
  }
  if (extension && ALLOWED_SUBTITLE_EXTENSIONS.has(extension)) {
    return { role: 'subtitle', extension };
  }
  return { role: 'uncategorized', extension };
}

function stripKnownExtension(filename: string): string {
  const base = path.posix.basename(filename.trim());
  const ext = path.posix.extname(base).toLowerCase();
  if (ext && (ALLOWED_MEDIA_EXTENSIONS.has(ext) || ALLOWED_SUBTITLE_EXTENSIONS.has(ext))) {
    return base.slice(0, -ext.length);
  }
  return base;
}

function stripTrailingSubtitleLanguageToken(stem: string): string {
  const match = stem.match(/^(.+?)[._\-\s]([^._\-\s]+)$/);
  if (!match?.[1] || !match[2]) return stem;
  const tailLower = match[2].toLowerCase();
  if (SUBTITLE_LANGUAGE_TOKEN_MAP[tailLower]) {
    return match[1];
  }
  // Handle compound tags like ".zh-cn" or ".zh-tw"
  const compoundMatch = stem.match(/^(.+?)[._\s]([a-z]{2,3}[-_][a-z0-9]{2,4})$/i);
  if (compoundMatch?.[1] && compoundMatch[2]) {
    const compoundLower = compoundMatch[2].toLowerCase();
    if (SUBTITLE_LANGUAGE_TOKEN_MAP[compoundLower]) {
      return compoundMatch[1];
    }
  }
  return stem;
}

/**
 * Masks resolution pairs like `1920x1080`, `3840x2160`, `1280x720`, `720x480`, `640x480`
 * (any `WxH` where `W >= 320` or `H >= 240`) so `nxn` season/episode matching cannot misparse them (`V12`).
 */
function maskResolutionPairs(text: string): string {
  return text.replace(/(?<!\d)(\d{1,5})\s*[xX×]\s*(\d{1,5})(?!\d)/g, (full, wStr, hStr) => {
    const w = Number.parseInt(wStr, 10);
    const h = Number.parseInt(hStr, 10);
    if (w >= 320 || h >= 240) {
      return ' '.repeat(full.length);
    }
    return full;
  });
}

export function parseEpisodeFromFilename(
  filename: string,
  options?: { isSubtitle?: boolean },
): ParsedEpisodeMatch | null {
  let stem = stripKnownExtension(filename).normalize('NFC').trim();
  if (!stem) return null;

  if (options?.isSubtitle) {
    stem = stripTrailingSubtitleLanguageToken(stem);
  }

  // Tier 1: explicit season + episode
  const sxeMatch = stem.match(/(?:^|[^A-Za-z0-9])S(\d{1,3})[._\-\s]*E(\d{1,4})(?:v\d+)?(?=$|[^0-9])/i);
  if (sxeMatch?.[1] && sxeMatch[2]) {
    return {
      season: Number.parseInt(sxeMatch[1], 10),
      episode: Number.parseInt(sxeMatch[2], 10),
      tier: 1,
      confidence: 'high',
      isEpisodeOnly: false,
    };
  }

  const cjkSeasonEpMatch = stem.match(/第\s*(\d{1,2})\s*季.*?第\s*(\d{1,4})\s*[集话話回]/);
  if (cjkSeasonEpMatch?.[1] && cjkSeasonEpMatch[2]) {
    return {
      season: Number.parseInt(cjkSeasonEpMatch[1], 10),
      episode: Number.parseInt(cjkSeasonEpMatch[2], 10),
      tier: 1,
      confidence: 'high',
      isEpisodeOnly: false,
    };
  }

  const maskedStem = maskResolutionPairs(stem);
  const nxnMatch = maskedStem.match(/(?<!\d)(\d{1,2})[xX](\d{1,4})(?!\d)/);
  if (nxnMatch?.[1] && nxnMatch[2]) {
    return {
      season: Number.parseInt(nxnMatch[1], 10),
      episode: Number.parseInt(nxnMatch[2], 10),
      tier: 1,
      confidence: 'high',
      isEpisodeOnly: false,
    };
  }

  // Tier 2: explicit episode-only markers (prioritized ahead of Tier 3 Specials per V12)
  const cjkEpMatch = stem.match(/第\s*(\d{1,4})\s*[集话話回]/);
  if (cjkEpMatch?.[1]) {
    return {
      season: null,
      episode: Number.parseInt(cjkEpMatch[1], 10),
      tier: 2,
      confidence: 'high',
      isEpisodeOnly: true,
    };
  }

  const epTokenMatch = stem.match(
    /(?:^|[^A-Za-z0-9])(?:EP|E)[._\-\s]*(\d{1,4})(?:v\d+)?(?=$|[^0-9])/i,
  );
  if (epTokenMatch?.[1]) {
    const epNum = Number.parseInt(epTokenMatch[1], 10);
    if (!isIgnoredNumber(epNum)) {
      return {
        season: null,
        episode: epNum,
        tier: 2,
        confidence: 'high',
        isEpisodeOnly: true,
      };
    }
  }

  // Tier 3: Specials (SP / OVA / OAD / Special N)
  const spMatch = stem.match(
    /(?:^|[^A-Za-z0-9])(?:SP|OVA|OAD)[._\-\s]*(\d{1,3})?(?=$|[^A-Za-z0-9])/i,
  );
  if (spMatch) {
    const epNum = spMatch[1] ? Number.parseInt(spMatch[1], 10) : 1;
    return {
      season: 0,
      episode: epNum,
      tier: 3,
      confidence: 'medium',
      isEpisodeOnly: false,
    };
  }

  const specialWordMatch = stem.match(
    /(?:^|[^A-Za-z0-9])Special[._\-\s]+(\d{1,3})(?=$|[^A-Za-z0-9])/i,
  );
  if (specialWordMatch?.[1]) {
    return {
      season: 0,
      episode: Number.parseInt(specialWordMatch[1], 10),
      tier: 3,
      confidence: 'medium',
      isEpisodeOnly: false,
    };
  }

  // Tier 4: Anime brackets and separators (global matchAll skipping years, resolutions, codecs, bit-depths per V12)
  const bracketCandidates: Array<{ num: number; isBitDepthCandidate: boolean }> = [];
  for (const match of stem.matchAll(/\[(\d{1,4})(?:v\d+)?\]/gi)) {
    const rawNum = match[1];
    if (!rawNum) continue;
    const num = Number.parseInt(rawNum, 10);
    if (isIgnoredNumber(num)) continue;
    // Bare `[8]` or `[10]` without leading zero may be a bit-depth tag; deprioritize if another bracket exists
    const isBitDepthCandidate = KNOWN_BIT_DEPTHS.has(num) && !rawNum.startsWith('0');
    bracketCandidates.push({ num, isBitDepthCandidate });
  }
  const preferredBracket = bracketCandidates.find((c) => !c.isBitDepthCandidate);
  if (preferredBracket) {
    return {
      season: null,
      episode: preferredBracket.num,
      tier: 4,
      confidence: 'medium',
      isEpisodeOnly: true,
    };
  }
  if (bracketCandidates.length === 1 && bracketCandidates[0]) {
    return {
      season: null,
      episode: bracketCandidates[0].num,
      tier: 4,
      confidence: 'medium',
      isEpisodeOnly: true,
    };
  }

  const dashCandidates = Array.from(
    stem.matchAll(/ - (\d{1,4})(?:v\d+)?(?=$|[\s\[.(])/gi),
  );
  for (const match of dashCandidates) {
    const rawNum = match[1];
    if (!rawNum) continue;
    const num = Number.parseInt(rawNum, 10);
    if (isIgnoredNumber(num)) continue;
    return {
      season: null,
      episode: num,
      tier: 4,
      confidence: 'medium',
      isEpisodeOnly: true,
    };
  }

  const bareMatch = stem.match(/^(\d{1,4})(?:v\d+)?$/i);
  if (bareMatch?.[1]) {
    const num = Number.parseInt(bareMatch[1], 10);
    if (!isIgnoredNumber(num)) {
      return {
        season: null,
        episode: num,
        tier: 4,
        confidence: 'low',
        isEpisodeOnly: true,
      };
    }
  }

  return null;
}

export function inferSubtitleLanguage(
  filename: string,
  preferredLanguages?: readonly string[],
): string {
  const stem = stripKnownExtension(filename).normalize('NFC').trim();
  const fallback =
    preferredLanguages && preferredLanguages.length > 0 && normalizeSubtitleLanguage(preferredLanguages[0]!)
      ? normalizeSubtitleLanguage(preferredLanguages[0]!)!
      : 'zh';

  if (!stem) return fallback;

  // Split preserving hyphenated tags first (e.g., zh-cn, zh-tw)
  const primaryTokens = stem
    .split(/[._\s\[\]()【】（）]+/)
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length > 0);

  for (let i = primaryTokens.length - 1; i >= 0; i--) {
    const token = primaryTokens[i]!;
    const mapped = SUBTITLE_LANGUAGE_TOKEN_MAP[token];
    if (mapped) return mapped;

    if (token.includes('-')) {
      const subTokens = token.split('-').filter((s) => s.length > 0);
      for (let j = subTokens.length - 1; j >= 0; j--) {
        const subMapped = SUBTITLE_LANGUAGE_TOKEN_MAP[subTokens[j]!];
        if (subMapped) return subMapped;
      }
    }
  }

  // Also scan CJK compound labels embedded in brackets or mixed tokens (e.g., "简日双语")
  if (/简[体中英日繁]/.test(stem)) return 'zh-cn';
  if (/[繁][體体中英日]/.test(stem)) return 'zh-tw';
  if (/双语|雙語|中字|中文/.test(stem)) return 'zh';
  if (/日语|日語|日文/.test(stem)) return 'ja';

  return fallback;
}

function resolveDefaultSeason(
  seasonHint: number | null | undefined,
  targetEpisodes?: readonly MapEpisodesTargetEpisode[],
): number {
  if (typeof seasonHint === 'number' && Number.isInteger(seasonHint) && seasonHint >= 0) {
    return seasonHint;
  }
  if (targetEpisodes && targetEpisodes.length > 0) {
    const distinctSeasons = new Set(targetEpisodes.map((ep) => ep.season));
    if (distinctSeasons.size === 1) {
      return targetEpisodes[0]!.season;
    }
  }
  return 1;
}

export class EpisodeMapperService {
  private readonly db: Database;
  private readonly jellyfinAvailabilityCache?: JellyfinAvailabilityCache;
  private readonly jellyfinFetch?: typeof fetch;

  constructor(options: EpisodeMapperServiceOptions) {
    this.db = options.db;
    this.jellyfinAvailabilityCache = options.jellyfinAvailabilityCache;
    this.jellyfinFetch = options.jellyfinFetch;
  }

  async mapEpisodes(input: MapEpisodesInput): Promise<MapEpisodesResult> {
    const imdbId = input.imdbId.trim().toLowerCase();
    const episodeOffset =
      typeof input.episodeOffset === 'number' && Number.isInteger(input.episodeOffset)
        ? input.episodeOffset
        : 0;
    const rawSettings = getRawSettings(this.db);
    const defaultSeason = resolveDefaultSeason(input.seasonHint, input.targetEpisodes);

    // Server-side Jellyfin availability lookup (`V13`) merged with optional client flags
    const availability = await checkJellyfinAvailability(this.db, imdbId, {
      cache: this.jellyfinAvailabilityCache,
      fetchFn: this.jellyfinFetch,
    });

    const inLibraryEpisodeKeys = new Set<string>(
      availability.episodes.map((ep) => `${ep.season}:${ep.episode}`),
    );
    let movieInLibrary = availability.movieAvailable;

    const targetMap = new Map<string, MapEpisodesTargetEpisode>();
    let movieTargetRequestItemId: number | null = null;

    if (input.targetEpisodes) {
      for (const target of input.targetEpisodes) {
        if (input.mediaType === 'movie') {
          if (target.inLibrary) movieInLibrary = true;
          if (movieTargetRequestItemId === null && target.requestItemId != null) {
            movieTargetRequestItemId = target.requestItemId;
          }
        } else {
          const key = `${target.season}:${target.episode}`;
          targetMap.set(key, target);
          if (target.inLibrary) {
            inLibraryEpisodeKeys.add(key);
          }
        }
      }
    }

    // Video-only DB duplicate checks (`V02`): ignore rows with fileRole === 'uncategorized'
    const downloadRows = this.db
      .query<
        Pick<DownloadRow, 'season_key' | 'episode_key' | 'source_fingerprint_json'>,
        [MediaType, string]
      >(
        `SELECT season_key, episode_key, source_fingerprint_json
         FROM downloads
         WHERE media_type = ?
           AND LOWER(imdb_id) = LOWER(?)
           AND status IN ('queued', 'downloading', 'paused', 'validating', 'moving', 'completed')`,
      )
      .all(input.mediaType, imdbId);

    let movieAlreadyDownloaded = false;
    const downloadedEpisodeKeys = new Set<string>();

    for (const row of downloadRows) {
      const prov = extractDownloadProvenance(row.source_fingerprint_json);
      if (prov.fileRole === 'uncategorized') {
        continue;
      }
      if (input.mediaType === 'movie') {
        movieAlreadyDownloaded = true;
      } else if (row.season_key >= 0 && row.episode_key >= 0) {
        downloadedEpisodeKeys.add(`${row.season_key}:${row.episode_key}`);
      }
    }

    const items: MappedEpisodeItem[] = input.files.map((file) => {
      const { role, extension } = classifyFileRole(file.filename, file.extension);
      const sizeBytes =
        typeof file.sizeBytes === 'number' && Number.isFinite(file.sizeBytes) && file.sizeBytes >= 0
          ? Math.floor(file.sizeBytes)
          : null;

      if (role === 'uncategorized') {
        return {
          id: file.id,
          filename: file.filename,
          sizeBytes,
          extension,
          role,
          season: null,
          episode: null,
          rawParsedEpisode: null,
          subtitleLanguage: null,
          requestItemId: null,
          confidence: 'none',
          inLibrary: false,
          alreadyDownloaded: false,
          skipReason: 'uncategorized',
          action: 'remove',
        };
      }

      const subtitleLanguage =
        role === 'subtitle'
          ? inferSubtitleLanguage(file.filename, rawSettings.subtitlePreferredLanguages)
          : null;

      if (input.mediaType === 'movie') {
        const inLibrary = movieInLibrary;
        const alreadyDownloaded = movieAlreadyDownloaded;
        const skipReason: EpisodeMapperSkipReason =
          role === 'video'
            ? inLibrary
              ? 'in_library'
              : alreadyDownloaded
                ? 'already_downloaded'
                : null
            : null;
        const action: EpisodeMapperAction = skipReason !== null ? 'remove' : 'download';

        return {
          id: file.id,
          filename: file.filename,
          sizeBytes,
          extension,
          role,
          season: null,
          episode: null,
          rawParsedEpisode: null,
          subtitleLanguage,
          requestItemId: movieTargetRequestItemId,
          confidence: 'high',
          inLibrary,
          alreadyDownloaded,
          skipReason,
          action,
        };
      }

      // Series episode parsing
      const parsed = parseEpisodeFromFilename(file.filename, {
        isSubtitle: role === 'subtitle',
      });

      let season: number | null = null;
      let episode: number | null = null;
      let rawParsedEpisode: number | null = null;
      let confidence: EpisodeMapperConfidence = 'none';

      if (parsed) {
        rawParsedEpisode = parsed.episode;
        confidence = parsed.confidence;

        if (parsed.isEpisodeOnly) {
          season = defaultSeason;
          if (episodeOffset !== 0) {
            const adjusted = parsed.episode - episodeOffset;
            episode = adjusted >= 1 ? adjusted : null;
          } else {
            episode = parsed.episode;
          }
        } else {
          season = parsed.season ?? defaultSeason;
          episode = parsed.episode;
        }
      }

      const key = season !== null && episode !== null ? `${season}:${episode}` : null;
      const target = key ? targetMap.get(key) : undefined;
      const inLibrary = key ? inLibraryEpisodeKeys.has(key) : false;
      const alreadyDownloaded = key ? downloadedEpisodeKeys.has(key) : false;

      // Video rows mapped to an already-owned episode default to skip/remove;
      // Subtitle rows stay enabled (`action: 'download'`) for standalone subtitle installs (`D15`).
      const skipReason: EpisodeMapperSkipReason =
        role === 'video'
          ? inLibrary
            ? 'in_library'
            : alreadyDownloaded
              ? 'already_downloaded'
              : null
          : null;
      const action: EpisodeMapperAction = skipReason !== null ? 'remove' : 'download';

      return {
        id: file.id,
        filename: file.filename,
        sizeBytes,
        extension,
        role,
        season,
        episode,
        rawParsedEpisode,
        subtitleLanguage,
        requestItemId: target?.requestItemId ?? null,
        confidence,
        inLibrary,
        alreadyDownloaded,
        skipReason,
        action,
      };
    });

    return {
      mediaType: input.mediaType,
      imdbId,
      seasonHint: input.seasonHint ?? null,
      episodeOffset,
      items,
    };
  }
}
