import { existsSync, lstatSync, readdirSync, type Dirent, type Stats } from 'node:fs';
import path from 'node:path';
import {
  INCOMPLETE_DIR_NAME,
  resolveSafeMediaPath,
  sanitizeFilename,
  sanitizePathSegment,
} from './filesystem';

const VIDEO_EXTENSIONS = new Set([
  '.mkv',
  '.mp4',
  '.m4v',
  '.avi',
  '.mov',
  '.webm',
  '.ts',
  '.m2ts',
  '.wmv',
  '.flv',
  '.mpg',
  '.mpeg',
]);

const MAX_SUBDIRS_TO_SCAN = 50;
const MAX_FILES_PER_DIR = 200;

const RAW_RELEASE_TOKEN_PATTERN =
  /(?:^|[.\s_\-\[\(])(?:2160p|1080[pi]|720p|576p|480p|4k|uhd|web-?dl|webrip|bluray|blu-?ray|bdrip|brrip|hdtv|remux|x264|x265|h\.?264|h\.?265|hevc|avc|av1|ddp\d|dd\+|eac3|ac3|truehd|atmos|dts-?hd|proper|repack)(?=$|[.\s_\-\]\)])/i;

export type SeasonFolderPattern =
  'season_pad2' | 'season_unpadded' | 's_pad2' | 's_unpadded' | 'flat';

export type EpisodeFilenameStyle = 'sxe_token' | 'x_token' | 'ep_only' | 'raw';

export interface DetectedSeriesNaming {
  showDir: string;
  seasonFolderPattern: SeasonFolderPattern;
  seasonFolderPrefix: string;
  specialsFolderName: string | null;
  episodeStyle: EpisodeFilenameStyle;
  prefix: string;
  seasonPrefix: string;
  episodePrefix: string;
  seasonDigits: number;
  episodeDigits: number;
  includeEpisodeTitle: boolean;
  episodeTitleSeparator: string;
  dotSeparatedTitle: boolean;
  sampleCount: number;
  sampleFilename: string;
  summary: string;
}

export interface DetectedSeriesNamingSummary {
  style: EpisodeFilenameStyle;
  seasonFolderPattern: SeasonFolderPattern;
  showDir: string;
  sampleFilename: string;
  sampleCount: number;
  summary: string;
}

interface ParsedSeasonDir {
  name: string;
  fullPath: string;
  seasonNumber: number;
  pattern: Exclude<SeasonFolderPattern, 'flat'>;
  prefix: string;
  isSpecialsNamed: boolean;
}

interface ParsedEpisodeSample {
  filename: string;
  signature: string;
  episodeStyle: EpisodeFilenameStyle;
  prefix: string;
  seasonPrefix: string;
  episodePrefix: string;
  seasonDigits: number;
  episodeDigits: number;
  includeEpisodeTitle: boolean;
  episodeTitleSeparator: string;
  dotSeparatedTitle: boolean;
}

function normalizeTitleForMatch(raw: string): string {
  return raw
    .normalize('NFC')
    .replace(/\(\s*\d{4}\s*\)\s*$/g, '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function extractYearFromFolderName(name: string): string | null {
  const match = name.match(/\(\s*(\d{4})\s*\)\s*$/);
  return match?.[1] ?? null;
}

function normalizeYearStr(year: string | number | null | undefined): string | null {
  if (year === null || year === undefined) return null;
  const match = String(year).match(/\b(\d{4})\b/);
  return match?.[1] ?? null;
}

export function isSeasonFolderName(name: string): boolean {
  return parseSeasonFolderName(name) !== null;
}

function parseSeasonFolderName(name: string): Omit<ParsedSeasonDir, 'fullPath'> | null {
  const trimmed = name.trim();
  if (/^specials$/i.test(trimmed)) {
    return {
      name,
      seasonNumber: 0,
      pattern: 'season_pad2',
      prefix: 'Season ',
      isSpecialsNamed: true,
    };
  }

  const seasonWord = trimmed.match(/^(season[\s._-]+)(\d{1,3})$/i);
  if (seasonWord?.[1] && seasonWord[2]) {
    const numStr = seasonWord[2];
    const num = Number.parseInt(numStr, 10);
    if (!Number.isInteger(num) || num < 0) return null;
    const isPadded = numStr.length >= 2 && (numStr.startsWith('0') || num >= 10);
    return {
      name,
      seasonNumber: num,
      pattern: numStr.length >= 2 ? 'season_pad2' : isPadded ? 'season_pad2' : 'season_unpadded',
      prefix: seasonWord[1],
      isSpecialsNamed: false,
    };
  }

  const shortS = trimmed.match(/^([Ss])(\d{1,3})$/);
  if (shortS?.[1] && shortS[2]) {
    const numStr = shortS[2];
    const num = Number.parseInt(numStr, 10);
    if (!Number.isInteger(num) || num < 0) return null;
    return {
      name,
      seasonNumber: num,
      pattern: numStr.length >= 2 ? 's_pad2' : 's_unpadded',
      prefix: shortS[1],
      isSpecialsNamed: false,
    };
  }

  return null;
}

function listSafeDirectoryEntries(
  dirPath: string,
  mediaRoots: readonly string[],
): { subdirs: Array<{ name: string; fullPath: string }>; videoFiles: string[] } {
  const subdirs: Array<{ name: string; fullPath: string }> = [];
  const videoFiles: string[] = [];

  if (!existsSync(dirPath)) {
    return { subdirs, videoFiles };
  }

  let entries: Dirent[];
  try {
    entries = readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return { subdirs, videoFiles };
  }

  for (const entry of entries) {
    if (!entry.name || entry.name.startsWith('.')) continue;
    if (entry.name.toLowerCase() === INCOMPLETE_DIR_NAME) continue;

    const candidatePath = path.join(dirPath, entry.name);
    let stat: Stats;
    try {
      stat = lstatSync(candidatePath);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) continue;

    if (stat.isDirectory()) {
      if (subdirs.length >= MAX_SUBDIRS_TO_SCAN) continue;
      try {
        const verified = resolveSafeMediaPath(candidatePath, mediaRoots);
        subdirs.push({ name: entry.name, fullPath: verified.resolvedPath });
      } catch {
        continue;
      }
    } else if (stat.isFile()) {
      if (videoFiles.length >= MAX_FILES_PER_DIR) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (VIDEO_EXTENSIONS.has(ext)) {
        videoFiles.push(entry.name);
      }
    }
  }

  return { subdirs, videoFiles };
}

function parseTailForEpisodeTitle(
  tail: string,
  prefix: string,
): { includeEpisodeTitle: boolean; separator: string; dotSeparated: boolean } {
  const trimmedTail = tail.trim();
  if (!trimmedTail) {
    return { includeEpisodeTitle: false, separator: ' - ', dotSeparated: false };
  }

  // Trailing bracket/paren-only metadata like " [1080p]" is not an episode title
  if (/^[\s._-]*[\[\(][^\]\)]+[\]\)]$/.test(tail)) {
    return { includeEpisodeTitle: false, separator: ' - ', dotSeparated: false };
  }

  const sepMatch = tail.match(/^(\s*-\s*|\s*–\s*|\.|_|\s+)(.+)$/);
  if (!sepMatch?.[1] || !sepMatch[2]) {
    return { includeEpisodeTitle: false, separator: ' - ', dotSeparated: false };
  }

  const sep = sepMatch[1];
  const rest = sepMatch[2].trim();
  if (!rest || RAW_RELEASE_TOKEN_PATTERN.test(rest)) {
    return { includeEpisodeTitle: false, separator: ' - ', dotSeparated: false };
  }

  const dotSeparated = sep === '.' || prefix.endsWith('.');
  return {
    includeEpisodeTitle: true,
    separator: sep,
    dotSeparated,
  };
}

export function classifyEpisodeFilename(
  filename: string,
  options: { insideSeasonFolder: boolean },
): ParsedEpisodeSample | null {
  const ext = path.extname(filename);
  const stem = ext ? filename.slice(0, -ext.length) : filename;
  if (!stem.trim()) return null;

  // 1. Check SxxExx pattern first (e.g. "Show - S02E10", "Show.S02E10.Title", "Show - s02e10")
  const sxeMatch = stem.match(/^(.*?)([Ss])(\d{1,2})([Ee])(\d{1,3})(.*)$/);
  if (sxeMatch) {
    const prefix = sxeMatch[1] ?? '';
    const seasonPrefix = sxeMatch[2]!;
    const seasonNumStr = sxeMatch[3]!;
    const episodePrefix = sxeMatch[4]!;
    const episodeNumStr = sxeMatch[5]!;
    const tail = sxeMatch[6] ?? '';

    if (RAW_RELEASE_TOKEN_PATTERN.test(tail) || RAW_RELEASE_TOKEN_PATTERN.test(prefix)) {
      return {
        filename,
        signature: 'raw',
        episodeStyle: 'raw',
        prefix: '',
        seasonPrefix: 'S',
        episodePrefix: 'E',
        seasonDigits: 2,
        episodeDigits: 2,
        includeEpisodeTitle: false,
        episodeTitleSeparator: ' - ',
        dotSeparatedTitle: false,
      };
    }

    const seasonDigits = seasonNumStr.length >= 2 ? 2 : 1;
    const episodeDigits = Math.max(1, Math.min(3, episodeNumStr.length));
    const titleInfo = parseTailForEpisodeTitle(tail, prefix);

    return {
      filename,
      signature: [
        'sxe',
        prefix,
        seasonPrefix,
        episodePrefix,
        seasonDigits,
        episodeDigits,
        titleInfo.includeEpisodeTitle ? titleInfo.separator : 'no-title',
      ].join('|'),
      episodeStyle: 'sxe_token',
      prefix,
      seasonPrefix,
      episodePrefix,
      seasonDigits,
      episodeDigits,
      includeEpisodeTitle: titleInfo.includeEpisodeTitle,
      episodeTitleSeparator: titleInfo.separator,
      dotSeparatedTitle: titleInfo.dotSeparated,
    };
  }

  // 2. Check SxEE pattern (e.g. "Show - 2x10", "Show - 02x10 - Title")
  const xMatch = stem.match(/^(.*?)(\d{1,2})([xX])(\d{1,3})(.*)$/);
  if (xMatch) {
    const prefix = xMatch[1] ?? '';
    const seasonNumStr = xMatch[2]!;
    const xChar = xMatch[3]!;
    const episodeNumStr = xMatch[4]!;
    const tail = xMatch[5] ?? '';

    if (RAW_RELEASE_TOKEN_PATTERN.test(tail) || RAW_RELEASE_TOKEN_PATTERN.test(prefix)) {
      return {
        filename,
        signature: 'raw',
        episodeStyle: 'raw',
        prefix: '',
        seasonPrefix: '',
        episodePrefix: xChar,
        seasonDigits: 1,
        episodeDigits: 2,
        includeEpisodeTitle: false,
        episodeTitleSeparator: ' - ',
        dotSeparatedTitle: false,
      };
    }

    const seasonDigits = seasonNumStr.length >= 2 ? 2 : 1;
    const episodeDigits = Math.max(1, Math.min(3, episodeNumStr.length));
    const titleInfo = parseTailForEpisodeTitle(tail, prefix);

    return {
      filename,
      signature: [
        'x',
        prefix,
        xChar,
        seasonDigits,
        episodeDigits,
        titleInfo.includeEpisodeTitle ? titleInfo.separator : 'no-title',
      ].join('|'),
      episodeStyle: 'x_token',
      prefix,
      seasonPrefix: '',
      episodePrefix: xChar,
      seasonDigits,
      episodeDigits,
      includeEpisodeTitle: titleInfo.includeEpisodeTitle,
      episodeTitleSeparator: titleInfo.separator,
      dotSeparatedTitle: titleInfo.dotSeparated,
    };
  }

  // 3. Raw release filename even without SxxExx
  if (RAW_RELEASE_TOKEN_PATTERN.test(stem)) {
    return {
      filename,
      signature: 'raw',
      episodeStyle: 'raw',
      prefix: '',
      seasonPrefix: 'S',
      episodePrefix: 'E',
      seasonDigits: 2,
      episodeDigits: 2,
      includeEpisodeTitle: false,
      episodeTitleSeparator: ' - ',
      dotSeparatedTitle: false,
    };
  }

  // 4. Episode-only numbering inside a season folder (e.g. "Episode 01", "Ep 01", "E01", "01 - Title")
  if (options.insideSeasonFolder) {
    const epWordMatch = stem.match(/^(.*?)(Episode[\s._-]*|Ep[\s._-]*|[Ee])(\d{1,3})(.*)$/i);
    if (epWordMatch) {
      const prefix = epWordMatch[1] ?? '';
      const epPrefix = epWordMatch[2]!;
      const epNumStr = epWordMatch[3]!;
      const tail = epWordMatch[4] ?? '';
      const episodeDigits = Math.max(1, Math.min(3, epNumStr.length));
      const titleInfo = parseTailForEpisodeTitle(tail, prefix);

      return {
        filename,
        signature: [
          'ep_only',
          prefix,
          epPrefix,
          episodeDigits,
          titleInfo.includeEpisodeTitle ? titleInfo.separator : 'no-title',
        ].join('|'),
        episodeStyle: 'ep_only',
        prefix,
        seasonPrefix: '',
        episodePrefix: epPrefix,
        seasonDigits: 0,
        episodeDigits,
        includeEpisodeTitle: titleInfo.includeEpisodeTitle,
        episodeTitleSeparator: titleInfo.separator,
        dotSeparatedTitle: titleInfo.dotSeparated,
      };
    }

    const numericMatch = stem.match(/^(\d{2,3})(.*)$/);
    if (numericMatch?.[1]) {
      const epNumStr = numericMatch[1];
      const tail = numericMatch[2] ?? '';
      const episodeDigits = Math.max(2, Math.min(3, epNumStr.length));
      const titleInfo = parseTailForEpisodeTitle(tail, '');

      return {
        filename,
        signature: [
          'ep_only',
          '',
          '',
          episodeDigits,
          titleInfo.includeEpisodeTitle ? titleInfo.separator : 'no-title',
        ].join('|'),
        episodeStyle: 'ep_only',
        prefix: '',
        seasonPrefix: '',
        episodePrefix: '',
        seasonDigits: 0,
        episodeDigits,
        includeEpisodeTitle: titleInfo.includeEpisodeTitle,
        episodeTitleSeparator: titleInfo.separator,
        dotSeparatedTitle: titleInfo.dotSeparated,
      };
    }
  }

  return null;
}

function chooseSeasonFolderConvention(seasonDirs: readonly ParsedSeasonDir[]): {
  pattern: Exclude<SeasonFolderPattern, 'flat'>;
  prefix: string;
  specialsFolderName: string | null;
} {
  let specialsFolderName: string | null = null;
  const nonSpecials: ParsedSeasonDir[] = [];

  for (const dir of seasonDirs) {
    if (dir.isSpecialsNamed) {
      specialsFolderName = dir.name;
    } else {
      nonSpecials.push(dir);
    }
  }

  if (nonSpecials.length === 0) {
    return {
      pattern: 'season_pad2',
      prefix: 'Season ',
      specialsFolderName,
    };
  }

  // Prefer explicit single-digit unpadded detection if any single-digit season dir has 1 digit (e.g. "Season 1", "S2")
  const counts = new Map<string, { count: number; dir: ParsedSeasonDir }>();
  for (const dir of nonSpecials) {
    // A 2-digit number >= 10 like "Season 10" is ambiguous between padded and unpadded, so lower its weight when single-digit dirs exist
    const key = `${dir.pattern}|${dir.prefix}`;
    const existing = counts.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      counts.set(key, { count: 1, dir });
    }
  }

  const hasExplicitUnpadded = nonSpecials.some(
    (d) => (d.pattern === 'season_unpadded' || d.pattern === 's_unpadded') && d.seasonNumber < 10,
  );
  const hasExplicitPadded = nonSpecials.some(
    (d) => (d.pattern === 'season_pad2' || d.pattern === 's_pad2') && d.seasonNumber < 10,
  );

  if (hasExplicitUnpadded && !hasExplicitPadded) {
    const sample = nonSpecials.find(
      (d) => d.pattern === 'season_unpadded' || d.pattern === 's_unpadded',
    )!;
    return {
      pattern: sample.pattern,
      prefix: sample.prefix,
      specialsFolderName,
    };
  }

  let best = nonSpecials[0]!;
  let bestCount = -1;
  for (const entry of counts.values()) {
    if (entry.count > bestCount) {
      bestCount = entry.count;
      best = entry.dir;
    }
  }

  return {
    pattern: best.pattern,
    prefix: best.prefix,
    specialsFolderName,
  };
}

function locateShowDir(options: {
  resolvedBaseDir: string;
  mediaRoots: readonly string[];
  title: string;
  year?: string | number | null;
}): {
  showDir: string;
  seasonDirs: ParsedSeasonDir[];
  directVideos: string[];
} | null {
  const { resolvedBaseDir, mediaRoots, title, year } = options;

  // Case 1: baseDir itself is a season folder (e.g. /media/tv/Show/Season 02)
  const baseFolderName = path.basename(resolvedBaseDir);
  if (parseSeasonFolderName(baseFolderName)) {
    const parentDir = path.dirname(resolvedBaseDir);
    if (parentDir !== resolvedBaseDir) {
      try {
        const verifiedParent = resolveSafeMediaPath(parentDir, mediaRoots);
        const parentListing = listSafeDirectoryEntries(verifiedParent.resolvedPath, mediaRoots);
        const seasonDirs = parentListing.subdirs
          .map((sub) => {
            const parsed = parseSeasonFolderName(sub.name);
            return parsed ? { ...parsed, fullPath: sub.fullPath } : null;
          })
          .filter((item): item is ParsedSeasonDir => item !== null);
        if (seasonDirs.length > 0) {
          return {
            showDir: verifiedParent.resolvedPath,
            seasonDirs,
            directVideos: parentListing.videoFiles,
          };
        }
      } catch {
        // Parent is outside mediaRoots; do not escape root
      }
    }
  }

  // Inspect baseDir directly
  const baseListing = listSafeDirectoryEntries(resolvedBaseDir, mediaRoots);
  const directSeasonDirs = baseListing.subdirs
    .map((sub) => {
      const parsed = parseSeasonFolderName(sub.name);
      return parsed ? { ...parsed, fullPath: sub.fullPath } : null;
    })
    .filter((item): item is ParsedSeasonDir => item !== null);

  // Case 2: baseDir is already the show folder (contains Season XX subdirs or episode video files)
  if (directSeasonDirs.length > 0 || baseListing.videoFiles.length > 0) {
    return {
      showDir: resolvedBaseDir,
      seasonDirs: directSeasonDirs,
      directVideos: baseListing.videoFiles,
    };
  }

  // Case 3: baseDir is a library root containing a matching show subfolder (e.g. "Breaking Bad" or "Breaking Bad (2008)")
  const normalizedTargetTitle = normalizeTitleForMatch(title);
  if (!normalizedTargetTitle) return null;
  const targetYear = normalizeYearStr(year);

  let matchedSubdir: { name: string; fullPath: string; score: number } | null = null;
  for (const sub of baseListing.subdirs) {
    const normalizedSub = normalizeTitleForMatch(sub.name);
    if (!normalizedSub || normalizedSub !== normalizedTargetTitle) continue;
    const subYear = extractYearFromFolderName(sub.name);
    let score = 1;
    if (targetYear && subYear === targetYear) {
      score = 3;
    } else if (!subYear) {
      score = 2;
    } else if (targetYear && subYear && subYear !== targetYear) {
      continue;
    }
    if (!matchedSubdir || score > matchedSubdir.score) {
      matchedSubdir = { ...sub, score };
    }
  }

  if (!matchedSubdir) return null;

  const showListing = listSafeDirectoryEntries(matchedSubdir.fullPath, mediaRoots);
  const showSeasonDirs = showListing.subdirs
    .map((sub) => {
      const parsed = parseSeasonFolderName(sub.name);
      return parsed ? { ...parsed, fullPath: sub.fullPath } : null;
    })
    .filter((item): item is ParsedSeasonDir => item !== null);

  if (showSeasonDirs.length === 0 && showListing.videoFiles.length === 0) {
    return null;
  }

  return {
    showDir: matchedSubdir.fullPath,
    seasonDirs: showSeasonDirs,
    directVideos: showListing.videoFiles,
  };
}

export function detectSeriesNamingInDirectory(options: {
  baseDir: string;
  mediaRoots: readonly string[];
  title: string;
  year?: string | number | null;
}): DetectedSeriesNaming | null {
  let resolvedBaseDir: string;
  try {
    resolvedBaseDir = resolveSafeMediaPath(options.baseDir, options.mediaRoots).resolvedPath;
  } catch {
    return null;
  }

  const located = locateShowDir({
    resolvedBaseDir,
    mediaRoots: options.mediaRoots,
    title: options.title,
    year: options.year,
  });
  if (!located) return null;

  const samples: ParsedEpisodeSample[] = [];
  const hasSeasonDirs = located.seasonDirs.length > 0;

  if (hasSeasonDirs) {
    // Scan season folders highest-season-first so the most recent naming style wins ties
    const sortedSeasons = [...located.seasonDirs].sort((a, b) => b.seasonNumber - a.seasonNumber);
    for (const sDir of sortedSeasons) {
      const listing = listSafeDirectoryEntries(sDir.fullPath, options.mediaRoots);
      for (const file of listing.videoFiles) {
        const parsed = classifyEpisodeFilename(file, { insideSeasonFolder: true });
        if (parsed) samples.push(parsed);
      }
    }
  }

  // Also check video files directly inside showDir
  for (const file of located.directVideos) {
    const parsed = classifyEpisodeFilename(file, { insideSeasonFolder: false });
    if (parsed) samples.push(parsed);
  }

  if (samples.length === 0) {
    return null;
  }

  // Consensus: pick the most common pattern signature
  const grouped = new Map<string, { count: number; first: ParsedEpisodeSample }>();
  for (const sample of samples) {
    const existing = grouped.get(sample.signature);
    if (existing) {
      existing.count += 1;
    } else {
      grouped.set(sample.signature, { count: 1, first: sample });
    }
  }

  let winner = samples[0]!;
  let winnerCount = 0;
  for (const entry of grouped.values()) {
    if (entry.count > winnerCount) {
      winnerCount = entry.count;
      winner = entry.first;
    }
  }

  const seasonConvention = hasSeasonDirs ? chooseSeasonFolderConvention(located.seasonDirs) : null;

  const seasonFolderPattern: SeasonFolderPattern = seasonConvention
    ? seasonConvention.pattern
    : 'flat';
  const seasonFolderPrefix = seasonConvention ? seasonConvention.prefix : '';
  const specialsFolderName = seasonConvention?.specialsFolderName ?? null;

  const folderLabel =
    seasonFolderPattern === 'flat'
      ? path.basename(located.showDir)
      : `${path.basename(located.showDir)}/${seasonFolderPrefix}${
          seasonFolderPattern === 'season_pad2' || seasonFolderPattern === 's_pad2' ? '01' : '1'
        }`;

  const summary =
    winner.episodeStyle === 'raw'
      ? `${folderLabel} · original filenames (${samples.length} existing)`
      : `${folderLabel} · ${winner.filename} (${samples.length} existing)`;

  return {
    showDir: located.showDir,
    seasonFolderPattern,
    seasonFolderPrefix,
    specialsFolderName,
    episodeStyle: winner.episodeStyle,
    prefix: winner.prefix,
    seasonPrefix: winner.seasonPrefix,
    episodePrefix: winner.episodePrefix,
    seasonDigits: winner.seasonDigits,
    episodeDigits: winner.episodeDigits,
    includeEpisodeTitle: winner.includeEpisodeTitle,
    episodeTitleSeparator: winner.episodeTitleSeparator,
    dotSeparatedTitle: winner.dotSeparatedTitle,
    sampleCount: samples.length,
    sampleFilename: winner.filename,
    summary,
  };
}

function formatNumberWithDigits(value: number, minDigits: number): string {
  const safe = Math.max(0, Math.floor(value));
  return minDigits > 1 ? String(safe).padStart(minDigits, '0') : String(safe);
}

function cleanEpisodeTitle(
  rawEpisodeTitle: string | null | undefined,
  episodeNumber: number,
  dotSeparated: boolean,
): string | null {
  if (!rawEpisodeTitle) return null;
  const trimmed = rawEpisodeTitle.trim();
  if (!trimmed) return null;
  // Avoid stamping generic fallback titles like "Episode 1"
  if (new RegExp(`^episode\\s+0*${episodeNumber}$`, 'i').test(trimmed)) {
    return null;
  }
  const safe = sanitizePathSegment(trimmed, '');
  if (!safe) return null;
  return dotSeparated ? safe.replace(/\s+/g, '.') : safe;
}

export function formatDetectedSeriesPath(
  detected: DetectedSeriesNaming,
  options: {
    season: number;
    episode: number;
    episodeTitle?: string | null;
    originalFilename?: string | null;
    ext: string;
    fallbackTitle: string;
  },
): { directoryPath: string; filename: string } {
  const seasonNum = Math.max(0, Math.floor(options.season));
  const episodeNum = Math.max(0, Math.floor(options.episode));

  let directoryPath = detected.showDir;
  if (detected.seasonFolderPattern !== 'flat') {
    let seasonFolder: string;
    if (seasonNum === 0 && detected.specialsFolderName) {
      seasonFolder = detected.specialsFolderName;
    } else if (
      detected.seasonFolderPattern === 'season_pad2' ||
      detected.seasonFolderPattern === 's_pad2'
    ) {
      seasonFolder = `${detected.seasonFolderPrefix}${formatNumberWithDigits(seasonNum, 2)}`;
    } else {
      seasonFolder = `${detected.seasonFolderPrefix}${String(seasonNum)}`;
    }
    directoryPath = path.join(detected.showDir, sanitizePathSegment(seasonFolder, 'Season 01'));
  }

  if (detected.episodeStyle === 'raw') {
    const rawName =
      options.originalFilename && options.originalFilename.trim().length > 0
        ? options.originalFilename
        : `${options.fallbackTitle} - S${formatNumberWithDigits(seasonNum, 2)}E${formatNumberWithDigits(episodeNum, 2)}${options.ext}`;
    let filename = sanitizeFilename(rawName, 'episode');
    if (!path.extname(filename) && options.ext) {
      filename = sanitizeFilename(`${filename}${options.ext}`, 'episode');
    }
    return { directoryPath, filename };
  }

  let code: string;
  if (detected.episodeStyle === 'sxe_token') {
    const sStr = formatNumberWithDigits(seasonNum, detected.seasonDigits);
    const eStr = formatNumberWithDigits(episodeNum, detected.episodeDigits);
    code = `${detected.seasonPrefix}${sStr}${detected.episodePrefix}${eStr}`;
  } else if (detected.episodeStyle === 'x_token') {
    const sStr = formatNumberWithDigits(seasonNum, detected.seasonDigits);
    const eStr = formatNumberWithDigits(episodeNum, detected.episodeDigits);
    code = `${sStr}${detected.episodePrefix}${eStr}`;
  } else {
    const eStr = formatNumberWithDigits(episodeNum, detected.episodeDigits);
    code = `${detected.episodePrefix}${eStr}`;
  }

  let stem = `${detected.prefix}${code}`;
  if (detected.includeEpisodeTitle) {
    const cleanEpTitle = cleanEpisodeTitle(
      options.episodeTitle,
      episodeNum,
      detected.dotSeparatedTitle,
    );
    if (cleanEpTitle) {
      stem = `${stem}${detected.episodeTitleSeparator}${cleanEpTitle}`;
    }
  }

  const filename = sanitizeFilename(`${stem}${options.ext}`, 'Episode');
  return { directoryPath, filename };
}

export function toDetectedNamingSummary(
  detected: DetectedSeriesNaming,
): DetectedSeriesNamingSummary {
  return {
    style: detected.episodeStyle,
    seasonFolderPattern: detected.seasonFolderPattern,
    showDir: detected.showDir,
    sampleFilename: detected.sampleFilename,
    sampleCount: detected.sampleCount,
    summary: detected.summary,
  };
}
