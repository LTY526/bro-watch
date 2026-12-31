import type { Database } from 'bun:sqlite';
import {
  accessSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  type Dirent,
  type Stats,
} from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import type { AppConfig } from '../config';
import type { CollisionPolicy, MediaType } from '../db';
import { ALLOWED_MEDIA_EXTENSIONS } from './media-validator';
import {
  detectSeriesNamingInDirectory,
  formatDetectedSeriesPath,
  toDetectedNamingSummary,
  type DetectedSeriesNamingSummary,
} from './naming-detector';

export const INCOMPLETE_DIR_NAME = '.incomplete';
export const MAX_COMPONENT_UTF8_BYTES = 255;

export const DENYLISTED_SYSTEM_ROOTS: readonly string[] = [
  '/app',
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/lib',
  '/lib32',
  '/lib64',
  '/libx32',
  '/proc',
  '/root',
  '/run',
  '/sbin',
  '/sys',
  '/tmp',
  '/usr',
  '/var',
] as const;

const WINDOWS_RESERVED_NAME_PATTERN = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const SMB_ILLEGAL_CHARS_PATTERN = /[<>:"/\\|?*]/g;
const CONTROL_CHARS_PATTERN = /[\x00-\x1f\x7f]/g;
const VALID_EXT_PATTERN = /^\.[a-zA-Z0-9]{1,10}$/;
const YEAR_PATTERN = /^\d{4}$/;

export class FilesystemError extends Error {
  public readonly code: string;
  public readonly statusCode: 400 | 403 | 404 | 409;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    statusCode: 400 | 403 | 404 | 409 = 400,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'FilesystemError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export interface ResolvedMediaPath {
  resolvedPath: string;
  mountRoot: string;
  relativePath: string;
}

export interface ResolveSafeMediaPathOptions {
  allowIncomplete?: boolean;
  rejectSymlinkLeaf?: boolean;
}

export interface BuildDestinationPathInput {
  baseDir: string;
  mediaRoots: readonly string[];
  mediaType: MediaType;
  title: string;
  year?: string | number | null;
  season?: number | null;
  episode?: number | null;
  episodeTitle?: string | null;
  originalFilename?: string | null;
  extension?: string | null;
  useJellyfinNaming: boolean;
  smartNaming?: boolean;
}

export interface BuiltDestinationPath {
  mountRoot: string;
  baseDir: string;
  directoryPath: string;
  filename: string;
  fullPath: string;
  relativePath: string;
  detectedNaming?: DetectedSeriesNamingSummary | null;
}

export interface CollisionCheckResult {
  targetPath: string;
  exists: boolean;
  renamed: boolean;
}

export interface MoveFsOps {
  linkSync?: (existingPath: string, newPath: string) => void;
  renameSync?: (oldPath: string, newPath: string) => void;
  copyFileSync?: (src: string, dest: string) => void;
  unlinkSync?: (targetPath: string) => void;
}

export interface MoveStagedFileOptions {
  sourcePath: string;
  destinationPath: string;
  mediaRoots: readonly string[];
  collisionPolicy?: CollisionPolicy;
  fsOps?: MoveFsOps;
}

export interface MoveStagedFileResult {
  finalPath: string;
  mountRoot: string;
  usedExdevFallback: boolean;
}

export interface MediaDirEntry {
  name: string;
  path: string;
  type: 'directory' | 'file';
  sizeBytes?: number;
}

export interface BrowseMediaResult {
  path: string;
  mountRoot: string;
  parentPath: string | null;
  directories: MediaDirEntry[];
  files: MediaDirEntry[];
}

export interface CreatedMediaDirResult {
  path: string;
  mountRoot: string;
  name: string;
}

export interface MediaRootInfo {
  path: string;
  exists: boolean;
  writable: boolean;
}

export interface CanonicalPathResult {
  canonicalPath: string;
  hasDanglingSymlink: boolean;
  symlinkResolvedToRoot: boolean;
}

export interface ValidateLibraryRootOptions {
  containerPath: string;
  config?: Pick<AppConfig, 'configDir' | 'mediaRoots' | 'mediaRootsExplicit'>;
  denylistedSystemRoots?: readonly string[];
}

export interface BrowseFilesystemOptions {
  configDir: string;
  denylistedSystemRoots?: readonly string[];
}

export function isWithinRoot(targetPath: string, rootPath: string): boolean {
  if (rootPath === path.sep) {
    return targetPath.startsWith(path.sep);
  }
  return targetPath === rootPath || targetPath.startsWith(`${rootPath}${path.sep}`);
}

function safeLstat(targetPath: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(targetPath);
  } catch {
    return null;
  }
}

export function canonicalizePathPreservingMissingSuffix(
  rawAbsolutePath: string,
): CanonicalPathResult {
  const normalized = path.resolve(rawAbsolutePath);

  // Check if the leaf itself is a dangling symlink
  const leafLstat = safeLstat(normalized);
  if (leafLstat?.isSymbolicLink()) {
    try {
      const realLeaf = realpathSync(normalized);
      return {
        canonicalPath: realLeaf,
        hasDanglingSymlink: false,
        symlinkResolvedToRoot: realLeaf === path.sep,
      };
    } catch {
      return {
        canonicalPath: normalized,
        hasDanglingSymlink: true,
        symlinkResolvedToRoot: false,
      };
    }
  }

  let current = normalized;
  const missingSegments: string[] = [];

  while (true) {
    const ls = safeLstat(current);
    if (ls) {
      if (ls.isSymbolicLink()) {
        try {
          const realAncestor = realpathSync(current);
          return {
            canonicalPath:
              missingSegments.length > 0
                ? path.join(realAncestor, ...missingSegments.reverse())
                : realAncestor,
            hasDanglingSymlink: false,
            symlinkResolvedToRoot: realAncestor === path.sep,
          };
        } catch {
          return {
            canonicalPath: normalized,
            hasDanglingSymlink: true,
            symlinkResolvedToRoot: false,
          };
        }
      }
      try {
        const realAncestor = realpathSync(current);
        return {
          canonicalPath:
            missingSegments.length > 0
              ? path.join(realAncestor, ...missingSegments.reverse())
              : realAncestor,
          hasDanglingSymlink: false,
          symlinkResolvedToRoot: false,
        };
      } catch {
        return {
          canonicalPath: normalized,
          hasDanglingSymlink: true,
          symlinkResolvedToRoot: false,
        };
      }
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return {
        canonicalPath:
          missingSegments.length > 0 ? path.join(current, ...missingSegments.reverse()) : current,
        hasDanglingSymlink: false,
        symlinkResolvedToRoot: false,
      };
    }
    missingSegments.push(path.basename(current));
    current = parent;
  }
}

function buildNormalizedDenylist(
  configDir?: string,
  denylistedRoots: readonly string[] = DENYLISTED_SYSTEM_ROOTS,
): string[] {
  const blocked = new Set<string>();
  const rawEntries = [
    ...denylistedRoots,
    ...(configDir && configDir.trim().length > 0 ? [configDir] : []),
  ];

  for (const rawEntry of rawEntries) {
    const trimmed = rawEntry.trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    if (resolved !== path.sep) {
      blocked.add(resolved);
    }
    const { canonicalPath } = canonicalizePathPreservingMissingSuffix(resolved);
    if (canonicalPath !== path.sep) {
      blocked.add(canonicalPath);
    }
  }

  return Array.from(blocked);
}

export function isDenylistedSystemPath(
  targetPath: string,
  configDir?: string,
  denylistedRoots: readonly string[] = DENYLISTED_SYSTEM_ROOTS,
): boolean {
  if (typeof targetPath !== 'string' || targetPath.trim().length === 0) {
    return false;
  }
  const normalized = path.resolve(targetPath);
  const { canonicalPath } = canonicalizePathPreservingMissingSuffix(normalized);
  const blockedRoots = buildNormalizedDenylist(configDir, denylistedRoots);

  return blockedRoots.some(
    (blockedRoot) =>
      isWithinRoot(normalized, blockedRoot) || isWithinRoot(canonicalPath, blockedRoot),
  );
}

export function validateLibraryRootPath(options: ValidateLibraryRootOptions): string {
  const { containerPath, config, denylistedSystemRoots } = options;

  if (typeof containerPath !== 'string' || containerPath.trim().length === 0) {
    throw new FilesystemError('INVALID_PATH', 'Library root path must be a non-empty string', 400);
  }
  const trimmed = containerPath.trim();
  if (trimmed.includes('\0') || trimmed.includes('\\')) {
    throw new FilesystemError(
      'INVALID_PATH',
      'Library root path contains forbidden characters',
      400,
    );
  }
  if (!path.isAbsolute(trimmed)) {
    throw new FilesystemError('INVALID_PATH', 'Library root path must be absolute', 400);
  }

  const rawSegments = trimmed.split('/');
  if (rawSegments.some((segment) => segment === '..')) {
    throw new FilesystemError('PATH_TRAVERSAL', 'Path traversal segments are not allowed', 400);
  }
  if (rawSegments.some((segment) => segment.toLowerCase() === INCOMPLETE_DIR_NAME)) {
    throw new FilesystemError(
      'INCOMPLETE_DIR_FORBIDDEN',
      'Library root cannot target the .incomplete staging directory',
      400,
    );
  }

  const normalized = path.resolve(trimmed);
  if (normalized === path.sep) {
    throw new FilesystemError(
      'SYSTEM_PATH_FORBIDDEN',
      'Filesystem root "/" cannot be used as a library root',
      400,
    );
  }

  const { canonicalPath, hasDanglingSymlink, symlinkResolvedToRoot } =
    canonicalizePathPreservingMissingSuffix(normalized);
  if (hasDanglingSymlink) {
    throw new FilesystemError('SYMLINK_ESCAPE', 'Dangling symbolic links are not allowed', 400);
  }
  if (symlinkResolvedToRoot || canonicalPath === path.sep) {
    throw new FilesystemError(
      'SYSTEM_PATH_FORBIDDEN',
      'Library root cannot resolve to filesystem root "/"',
      400,
    );
  }
  if (containsIncompleteSegment(canonicalPath)) {
    throw new FilesystemError(
      'INCOMPLETE_DIR_FORBIDDEN',
      'Library root cannot target the .incomplete staging directory',
      400,
    );
  }

  if (config?.configDir && isDenylistedSystemPath(trimmed, config.configDir, [])) {
    throw new FilesystemError(
      'SYSTEM_PATH_FORBIDDEN',
      'Configuration directory cannot be used as a library root',
      400,
    );
  }

  if (config?.mediaRootsExplicit) {
    const canonicalExplicitRoots = getCanonicalMediaRoots(config.mediaRoots);
    if (!findMostSpecificRoot(canonicalPath, canonicalExplicitRoots)) {
      throw new FilesystemError(
        'PATH_OUTSIDE_MEDIA_ROOTS',
        'Library root path must be inside configured MEDIA_ROOTS',
        400,
      );
    }
  } else {
    const denylist = denylistedSystemRoots ?? DENYLISTED_SYSTEM_ROOTS;
    if (isDenylistedSystemPath(trimmed, config?.configDir, denylist)) {
      throw new FilesystemError(
        'SYSTEM_PATH_FORBIDDEN',
        'System directory cannot be used as a library root',
        400,
      );
    }
  }

  return canonicalPath;
}

function readStoredLibraryRootPaths(db: Database): string[] {
  try {
    const row = db
      .query<{ value_json: string }, []>(
        "SELECT value_json FROM settings WHERE key = 'libraryRoots'",
      )
      .get();
    if (!row) return [];
    const parsed: unknown = JSON.parse(row.value_json);
    if (!Array.isArray(parsed)) return [];
    const paths: string[] = [];
    for (const item of parsed) {
      if (
        item &&
        typeof item === 'object' &&
        'containerPath' in item &&
        typeof (item as { containerPath?: unknown }).containerPath === 'string'
      ) {
        const trimmed = (item as { containerPath: string }).containerPath.trim();
        if (trimmed.length > 0) {
          paths.push(trimmed);
        }
      }
    }
    return paths;
  } catch {
    return [];
  }
}

export function getEffectiveMediaRoots(
  db: Database | undefined,
  config: AppConfig,
  denylistedSystemRoots?: readonly string[],
): string[] {
  if (config.mediaRootsExplicit) {
    return getCanonicalMediaRoots(config.mediaRoots);
  }

  if (db) {
    const storedPaths = readStoredLibraryRootPaths(db);
    if (storedPaths.length > 0) {
      const seen = new Set<string>();
      const validRoots: string[] = [];
      for (const candidate of storedPaths) {
        try {
          const canonical = validateLibraryRootPath({
            containerPath: candidate,
            config,
            denylistedSystemRoots,
          });
          if (!seen.has(canonical)) {
            seen.add(canonical);
            validRoots.push(canonical);
          }
        } catch {
          // Skip invalid or denylisted stored entries
        }
      }
      if (validRoots.length > 0) {
        return validRoots;
      }
    }
  }

  // Fallback to MEDIA_DIR when no Library Roots are configured yet, only if it exists and is writable
  if (config.mediaDir && config.mediaDir.trim().length > 0) {
    try {
      const fallbackCanonical = validateLibraryRootPath({
        containerPath: path.resolve(config.mediaDir),
        config,
        denylistedSystemRoots,
      });
      if (existsSync(fallbackCanonical) && statSync(fallbackCanonical).isDirectory()) {
        accessSync(fallbackCanonical, fsConstants.R_OK | fsConstants.W_OK);
        return [fallbackCanonical];
      }
    } catch {
      // Fallback MEDIA_DIR is absent, unwritable, or denylisted — start with empty roots
    }
  }

  return [];
}

export function getEffectiveMediaRootsWithRowRoot(
  db: Database | undefined,
  config: AppConfig,
  rowDestinationRoot: string | null | undefined,
  denylistedSystemRoots?: readonly string[],
): string[] {
  const baseRoots = getEffectiveMediaRoots(db, config, denylistedSystemRoots);
  if (typeof rowDestinationRoot !== 'string' || rowDestinationRoot.trim().length === 0) {
    return baseRoots;
  }
  try {
    const canonicalRowRoot = validateLibraryRootPath({
      containerPath: rowDestinationRoot,
      config,
      denylistedSystemRoots,
    });
    if (baseRoots.includes(canonicalRowRoot)) {
      return baseRoots;
    }
    return [...baseRoots, canonicalRowRoot];
  } catch {
    return baseRoots;
  }
}

export function getCanonicalMediaRoots(mediaRoots: readonly string[]): string[] {
  const seen = new Set<string>();
  const resolved: string[] = [];

  for (const rawRoot of mediaRoots) {
    const trimmed = rawRoot.trim();
    if (!trimmed) continue;
    const { canonicalPath } = canonicalizePathPreservingMissingSuffix(path.resolve(trimmed));
    if (!seen.has(canonicalPath)) {
      seen.add(canonicalPath);
      resolved.push(canonicalPath);
    }
  }

  return resolved;
}

function findMostSpecificRoot(
  canonicalTarget: string,
  canonicalRoots: readonly string[],
): string | null {
  let matched: string | null = null;
  for (const root of canonicalRoots) {
    if (isWithinRoot(canonicalTarget, root)) {
      if (matched === null || root.length > matched.length) {
        matched = root;
      }
    }
  }
  return matched;
}

function containsIncompleteSegment(relativePath: string): boolean {
  if (!relativePath) return false;
  return relativePath
    .split(/[\\/]+/)
    .some((segment) => segment.toLowerCase() === INCOMPLETE_DIR_NAME);
}

export function resolveSafeMediaPath(
  targetPath: string,
  mediaRoots: readonly string[],
  options: ResolveSafeMediaPathOptions = {},
): ResolvedMediaPath {
  if (typeof targetPath !== 'string' || targetPath.trim().length === 0) {
    throw new FilesystemError('INVALID_PATH', 'Path must be a non-empty string', 400);
  }
  if (targetPath.includes('\0') || targetPath.includes('\\')) {
    throw new FilesystemError('INVALID_PATH', 'Path contains forbidden characters', 400);
  }

  const rawSegments = targetPath.split('/');
  if (rawSegments.some((segment) => segment === '..')) {
    throw new FilesystemError('PATH_TRAVERSAL', 'Path traversal segments are not allowed', 403);
  }

  if (!path.isAbsolute(targetPath)) {
    throw new FilesystemError('INVALID_PATH', 'Media path must be absolute', 400);
  }

  const canonicalRoots = getCanonicalMediaRoots(mediaRoots);
  if (canonicalRoots.length === 0) {
    throw new FilesystemError('NO_MEDIA_ROOTS', 'No media roots are configured', 403);
  }

  // Check raw path for .incomplete before canonicalization as well
  if (
    !options.allowIncomplete &&
    rawSegments.some((segment) => segment.toLowerCase() === INCOMPLETE_DIR_NAME)
  ) {
    throw new FilesystemError(
      'INCOMPLETE_DIR_FORBIDDEN',
      'Access to .incomplete staging directory is forbidden',
      403,
    );
  }

  const normalized = path.resolve(targetPath);

  if (options.rejectSymlinkLeaf) {
    const leafLstat = safeLstat(normalized);
    if (leafLstat?.isSymbolicLink()) {
      throw new FilesystemError(
        'SYMLINK_ESCAPE',
        'Symbolic links are not allowed at destination',
        403,
      );
    }
  }

  const { canonicalPath, hasDanglingSymlink } = canonicalizePathPreservingMissingSuffix(normalized);
  if (hasDanglingSymlink) {
    throw new FilesystemError('SYMLINK_ESCAPE', 'Dangling symbolic links are not allowed', 403);
  }

  if (options.rejectSymlinkLeaf) {
    const canonicalLeafLstat = safeLstat(canonicalPath);
    if (canonicalLeafLstat?.isSymbolicLink()) {
      throw new FilesystemError(
        'SYMLINK_ESCAPE',
        'Symbolic links are not allowed at destination',
        403,
      );
    }
  }

  const mountRoot = findMostSpecificRoot(canonicalPath, canonicalRoots);
  if (!mountRoot) {
    throw new FilesystemError(
      'PATH_OUTSIDE_MEDIA_ROOTS',
      'Path escapes configured media roots',
      403,
    );
  }

  const relativePath = path.relative(mountRoot, canonicalPath);
  if (!options.allowIncomplete && containsIncompleteSegment(relativePath)) {
    throw new FilesystemError(
      'INCOMPLETE_DIR_FORBIDDEN',
      'Access to .incomplete staging directory is forbidden',
      403,
    );
  }

  return {
    resolvedPath: canonicalPath,
    mountRoot,
    relativePath,
  };
}

export function getStagingDir(mountRoot: string, downloadId: number | string): string {
  const safeId = String(downloadId).replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeId) {
    throw new FilesystemError('INVALID_STAGING_ID', 'Invalid download identifier for staging', 400);
  }
  return path.join(mountRoot, INCOMPLETE_DIR_NAME, safeId);
}

function clampUtf8Bytes(input: string, maxBytes: number): string {
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) {
    return input;
  }

  let result = '';
  let usedBytes = 0;
  for (const ch of input) {
    const charBytes = Buffer.byteLength(ch, 'utf8');
    if (usedBytes + charBytes > maxBytes) {
      break;
    }
    result += ch;
    usedBytes += charBytes;
  }
  return result;
}

function guardReservedName(name: string): string {
  if (WINDOWS_RESERVED_NAME_PATTERN.test(name)) {
    return `_${name}`;
  }
  return name;
}

export function sanitizePathSegment(input: string, fallback = 'Untitled'): string {
  let value = (input ?? '').normalize('NFC');
  value = value.replace(CONTROL_CHARS_PATTERN, '');
  value = value.replace(SMB_ILLEGAL_CHARS_PATTERN, ' ');
  value = value.replace(/\s+/g, ' ').trim();
  // Strip leading dots so segments can never become '.', '..', or '.incomplete'
  value = value.replace(/^\.+/, '').trim();
  // Strip trailing dots and spaces (SMB/Windows illegal)
  value = value.replace(/[.\s]+$/, '').trim();

  if (!value || value.toLowerCase() === INCOMPLETE_DIR_NAME) {
    value = fallback;
  }

  value = guardReservedName(value);
  value = clampUtf8Bytes(value, MAX_COMPONENT_UTF8_BYTES);
  value = value.replace(/[.\s]+$/, '').trim();

  if (!value || value === '.' || value === '..') {
    return fallback;
  }
  return guardReservedName(value);
}

function extractSafeExtension(rawName: string | null | undefined): string {
  if (!rawName) return '';
  const base = rawName.split(/[\\/]/).pop() ?? '';
  const trimmed = base.trim().replace(/[.\s]+$/, '');
  const lastDot = trimmed.lastIndexOf('.');
  if (lastDot <= 0) return '';
  const ext = trimmed.slice(lastDot);
  if (!VALID_EXT_PATTERN.test(ext)) return '';
  return ext.toLowerCase();
}

function clampFilenameWithExtension(base: string, ext: string, fallbackBase = 'media'): string {
  const safeExt = VALID_EXT_PATTERN.test(ext) ? ext : '';
  const extBytes = Buffer.byteLength(safeExt, 'utf8');
  const maxBaseBytes = Math.max(1, MAX_COMPONENT_UTF8_BYTES - extBytes);

  let cleanBase = sanitizePathSegment(base, fallbackBase);
  cleanBase = clampUtf8Bytes(cleanBase, maxBaseBytes);
  cleanBase = cleanBase.replace(/[.\s]+$/, '').trim();
  if (!cleanBase) {
    cleanBase = fallbackBase;
  }
  cleanBase = guardReservedName(cleanBase);

  // Re-check after prefixing '_' for reserved names
  if (Buffer.byteLength(cleanBase, 'utf8') > maxBaseBytes) {
    cleanBase =
      clampUtf8Bytes(cleanBase, maxBaseBytes)
        .replace(/[.\s]+$/, '')
        .trim() || fallbackBase;
  }

  return `${cleanBase}${safeExt}`;
}

export function sanitizeFilename(rawFilename: string, fallbackBase = 'media'): string {
  const normalized = (rawFilename ?? '').normalize('NFC');
  // Take basename across both POSIX '/' and Windows '\' separators
  const parts = normalized.split(/[\\/]/);
  let leaf = parts.pop() ?? '';
  while (leaf === '' && parts.length > 0) {
    leaf = parts.pop() ?? '';
  }

  leaf = leaf.replace(CONTROL_CHARS_PATTERN, '').trim();
  // Remove trailing dots/spaces before checking extension
  const trimmedLeaf = leaf.replace(/[.\s]+$/, '');
  const lastDot = trimmedLeaf.lastIndexOf('.');

  let base = trimmedLeaf;
  let ext = '';
  if (lastDot > 0) {
    const candidateExt = trimmedLeaf.slice(lastDot);
    if (VALID_EXT_PATTERN.test(candidateExt)) {
      ext = candidateExt;
      base = trimmedLeaf.slice(0, lastDot);
    }
  }

  return clampFilenameWithExtension(base, ext, fallbackBase);
}

function normalizeYear(year: string | number | null | undefined): string | null {
  if (year === null || year === undefined) return null;
  const text = String(year).trim();
  if (YEAR_PATTERN.test(text)) {
    return text;
  }
  const match = text.match(/\b(\d{4})\b/);
  return match?.[1] ?? null;
}

export function buildDestinationPath(input: BuildDestinationPathInput): BuiltDestinationPath {
  const resolvedBase = resolveSafeMediaPath(input.baseDir, input.mediaRoots);

  const extFromExplicit =
    input.extension && VALID_EXT_PATTERN.test(input.extension.trim())
      ? input.extension.trim().toLowerCase()
      : input.extension && VALID_EXT_PATTERN.test(`.${input.extension.trim()}`)
        ? `.${input.extension.trim().toLowerCase()}`
        : '';
  const rawOriginalExt = extractSafeExtension(input.originalFilename);
  const extFromOriginalMedia =
    rawOriginalExt && ALLOWED_MEDIA_EXTENSIONS.has(rawOriginalExt) ? rawOriginalExt : '';
  const ext = extFromExplicit || extFromOriginalMedia || '.mkv';

  let directoryPath: string;
  let filename: string;
  let detectedNaming: DetectedSeriesNamingSummary | null = null;

  const detected =
    input.mediaType === 'series' && input.smartNaming === true
      ? detectSeriesNamingInDirectory({
          baseDir: resolvedBase.resolvedPath,
          mediaRoots: input.mediaRoots,
          title: input.title,
          year: input.year,
        })
      : null;

  if (detected) {
    const formatted = formatDetectedSeriesPath(detected, {
      season: input.season ?? 1,
      episode: input.episode ?? 1,
      episodeTitle: input.episodeTitle,
      originalFilename: input.originalFilename,
      ext,
      fallbackTitle: sanitizePathSegment(input.title, 'Untitled'),
    });
    directoryPath = formatted.directoryPath;
    filename = formatted.filename;
    detectedNaming = toDetectedNamingSummary(detected);
  } else if (input.useJellyfinNaming) {
    const safeTitle = sanitizePathSegment(input.title, 'Untitled');
    const cleanYear = normalizeYear(input.year);
    const titleFolder = cleanYear
      ? sanitizePathSegment(`${safeTitle} (${cleanYear})`, safeTitle)
      : safeTitle;

    if (input.mediaType === 'series') {
      const seasonNum = Math.max(0, Math.floor(input.season ?? 1));
      const episodeNum = Math.max(0, Math.floor(input.episode ?? 1));
      const seasonStr = String(seasonNum).padStart(2, '0');
      const episodeStr = String(episodeNum).padStart(2, '0');
      const seasonFolder = `Season ${seasonStr}`;

      directoryPath = path.join(resolvedBase.resolvedPath, titleFolder, seasonFolder);
      filename = clampFilenameWithExtension(
        `${safeTitle} - S${seasonStr}E${episodeStr}`,
        ext,
        'Episode',
      );
    } else {
      directoryPath = path.join(resolvedBase.resolvedPath, titleFolder);
      filename = clampFilenameWithExtension(titleFolder, ext, 'Movie');
    }
  } else {
    directoryPath = resolvedBase.resolvedPath;
    const rawName =
      input.originalFilename && input.originalFilename.trim().length > 0
        ? input.originalFilename
        : `${input.title}${ext}`;
    filename = sanitizeFilename(rawName, 'media');
    const sanitizedExt = extractSafeExtension(filename);
    if ((!sanitizedExt || !ALLOWED_MEDIA_EXTENSIONS.has(sanitizedExt)) && ext) {
      filename = clampFilenameWithExtension(filename, ext, 'media');
    }
  }

  const candidateFullPath = path.join(directoryPath, filename);
  const verified = resolveSafeMediaPath(candidateFullPath, input.mediaRoots, {
    rejectSymlinkLeaf: true,
  });

  return {
    mountRoot: verified.mountRoot,
    baseDir: resolvedBase.resolvedPath,
    directoryPath: path.dirname(verified.resolvedPath),
    filename: path.basename(verified.resolvedPath),
    fullPath: verified.resolvedPath,
    relativePath: verified.relativePath,
    ...(detectedNaming ? { detectedNaming } : {}),
  };
}

/**
 * Resolves the destination path for uncategorized/extra raw files (`D14`, `V10`):
 * consults `detectSeriesNamingInDirectory()` when `smartNaming` is enabled for series,
 * places files in the show/movie directory when Jellyfin naming is enabled, and preserves
 * sanitized original filenames (including extensionless names like `README` or `LICENSE`).
 */
export function buildUncategorizedDestinationPath(
  input: BuildDestinationPathInput,
): BuiltDestinationPath {
  const resolvedBase = resolveSafeMediaPath(input.baseDir, input.mediaRoots);

  let directoryPath: string;
  let detectedNaming: DetectedSeriesNamingSummary | null = null;

  const detected =
    input.mediaType === 'series' && input.smartNaming === true
      ? detectSeriesNamingInDirectory({
          baseDir: resolvedBase.resolvedPath,
          mediaRoots: input.mediaRoots,
          title: input.title,
          year: input.year,
        })
      : null;

  if (detected) {
    directoryPath = detected.showDir;
    detectedNaming = toDetectedNamingSummary(detected);
  } else if (input.useJellyfinNaming) {
    const safeTitle = sanitizePathSegment(input.title, 'Untitled');
    const cleanYear = normalizeYear(input.year);
    const titleFolder = cleanYear
      ? sanitizePathSegment(`${safeTitle} (${cleanYear})`, safeTitle)
      : safeTitle;
    directoryPath = path.join(resolvedBase.resolvedPath, titleFolder);
  } else {
    directoryPath = resolvedBase.resolvedPath;
  }

  const rawName =
    input.originalFilename && input.originalFilename.trim().length > 0
      ? input.originalFilename
      : input.title;
  const filename = sanitizeFilename(rawName, 'file');

  const candidateFullPath = path.join(directoryPath, filename);
  const verified = resolveSafeMediaPath(candidateFullPath, input.mediaRoots, {
    rejectSymlinkLeaf: true,
  });

  return {
    mountRoot: verified.mountRoot,
    baseDir: resolvedBase.resolvedPath,
    directoryPath: path.dirname(verified.resolvedPath),
    filename: path.basename(verified.resolvedPath),
    fullPath: verified.resolvedPath,
    relativePath: verified.relativePath,
    ...(detectedNaming ? { detectedNaming } : {}),
  };
}

function buildSuffixedPath(fullPath: string, counter: number): string {
  const dir = path.dirname(fullPath);
  const leaf = path.basename(fullPath);
  const lastDot = leaf.lastIndexOf('.');
  const hasExt = lastDot > 0 && VALID_EXT_PATTERN.test(leaf.slice(lastDot));
  const base = hasExt ? leaf.slice(0, lastDot) : leaf;
  const ext = hasExt ? leaf.slice(lastDot) : '';
  const suffix = ` (${counter})`;
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  const extBytes = Buffer.byteLength(ext, 'utf8');
  const maxBaseBytes = Math.max(1, MAX_COMPONENT_UTF8_BYTES - extBytes - suffixBytes);
  const clampedBase =
    clampUtf8Bytes(base, maxBaseBytes)
      .replace(/[.\s]+$/, '')
      .trim() || 'media';
  return path.join(dir, `${clampedBase}${suffix}${ext}`);
}

export function checkDestinationCollision(
  fullPath: string,
  policy: CollisionPolicy = 'error',
  reservedPaths?: ReadonlySet<string>,
): CollisionCheckResult {
  const isOccupied = (candidate: string): { occupied: boolean; isSymlink: boolean } => {
    const ls = safeLstat(candidate);
    if (ls) {
      return { occupied: true, isSymlink: ls.isSymbolicLink() };
    }
    if (reservedPaths?.has(candidate)) {
      return { occupied: true, isSymlink: false };
    }
    return { occupied: false, isSymlink: false };
  };

  const initial = isOccupied(fullPath);
  if (initial.isSymlink) {
    throw new FilesystemError(
      'SYMLINK_ESCAPE',
      'Destination path is a symbolic link and cannot be used',
      403,
    );
  }

  if (!initial.occupied) {
    return { targetPath: fullPath, exists: false, renamed: false };
  }

  if (policy === 'overwrite') {
    return { targetPath: fullPath, exists: true, renamed: false };
  }

  if (policy === 'error') {
    throw new FilesystemError('DESTINATION_EXISTS', 'Destination file already exists', 409, {
      destinationPath: fullPath,
    });
  }

  for (let i = 1; i <= 9999; i++) {
    const candidate = buildSuffixedPath(fullPath, i);
    const check = isOccupied(candidate);
    if (check.isSymlink) {
      continue;
    }
    if (!check.occupied) {
      return { targetPath: candidate, exists: false, renamed: true };
    }
  }

  throw new FilesystemError(
    'DESTINATION_EXISTS',
    'Could not find an available suffixed destination filename',
    409,
    { destinationPath: fullPath },
  );
}

function getErrCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

export function moveStagedFileSafely(options: MoveStagedFileOptions): MoveStagedFileResult {
  const policy: CollisionPolicy = options.collisionPolicy ?? 'error';
  const ops = {
    linkSync: options.fsOps?.linkSync ?? linkSync,
    renameSync: options.fsOps?.renameSync ?? renameSync,
    copyFileSync: options.fsOps?.copyFileSync ?? copyFileSync,
    unlinkSync: options.fsOps?.unlinkSync ?? unlinkSync,
  };

  // Validate source file exists and is not a symlink
  const srcLstat = safeLstat(options.sourcePath);
  if (!srcLstat || !srcLstat.isFile() || srcLstat.isSymbolicLink()) {
    throw new FilesystemError(
      'INVALID_SOURCE_FILE',
      'Staged source file is missing or invalid',
      400,
    );
  }

  // Re-validate destination confinement right before moving (defeats TOCTOU symlink swap)
  const verifiedDest = resolveSafeMediaPath(options.destinationPath, options.mediaRoots, {
    rejectSymlinkLeaf: true,
  });
  const destDir = path.dirname(verifiedDest.resolvedPath);

  mkdirSync(destDir, { recursive: true });

  // Re-verify created/existing parent directory realpath is STILL confined within mountRoot
  const canonicalRoots = getCanonicalMediaRoots(options.mediaRoots);
  const realDestDir = realpathSync(destDir);
  const confirmedMountRoot = findMostSpecificRoot(realDestDir, canonicalRoots);
  if (
    !confirmedMountRoot ||
    confirmedMountRoot !== verifiedDest.mountRoot ||
    containsIncompleteSegment(path.relative(confirmedMountRoot, realDestDir))
  ) {
    throw new FilesystemError(
      'SYMLINK_ESCAPE',
      'Destination directory resolved outside media root',
      403,
    );
  }

  const baseTargetPath = path.join(realDestDir, path.basename(verifiedDest.resolvedPath));

  const moveViaTempCopy = (targetPath: string): void => {
    const tmpName = `.bro-watch-tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    const tmpPath = path.join(realDestDir, tmpName);
    let tmpCreated = false;
    try {
      ops.copyFileSync(options.sourcePath, tmpPath);
      tmpCreated = true;

      if (policy === 'overwrite') {
        ops.renameSync(tmpPath, targetPath);
        tmpCreated = false;
      } else {
        try {
          ops.linkSync(tmpPath, targetPath);
          ops.unlinkSync(tmpPath);
          tmpCreated = false;
        } catch (linkErr) {
          const code = getErrCode(linkErr);
          if (code === 'EEXIST') {
            throw linkErr;
          }
          // Non-hardlink filesystem fallback (e.g. EXDEV mock or FAT/FUSE)
          if (safeLstat(targetPath)) {
            throw Object.assign(new Error('Destination exists'), { code: 'EEXIST' });
          }
          ops.renameSync(tmpPath, targetPath);
          tmpCreated = false;
        }
      }

      ops.unlinkSync(options.sourcePath);
    } catch (err) {
      if (tmpCreated) {
        try {
          ops.unlinkSync(tmpPath);
        } catch {
          // Best-effort cleanup
        }
      }
      throw err;
    }
  };

  let attempt = 0;
  while (attempt < 20) {
    attempt += 1;
    const collision = checkDestinationCollision(baseTargetPath, policy);
    const targetPath = collision.targetPath;

    if (policy === 'overwrite') {
      try {
        ops.renameSync(options.sourcePath, targetPath);
        return {
          finalPath: targetPath,
          mountRoot: confirmedMountRoot,
          usedExdevFallback: false,
        };
      } catch (err) {
        if (getErrCode(err) === 'EXDEV') {
          moveViaTempCopy(targetPath);
          return {
            finalPath: targetPath,
            mountRoot: confirmedMountRoot,
            usedExdevFallback: true,
          };
        }
        throw err;
      }
    }

    // No-clobber atomic move via hardlink + unlink
    try {
      ops.linkSync(options.sourcePath, targetPath);
      ops.unlinkSync(options.sourcePath);
      return {
        finalPath: targetPath,
        mountRoot: confirmedMountRoot,
        usedExdevFallback: false,
      };
    } catch (err) {
      const code = getErrCode(err);
      if (code === 'EEXIST') {
        if (policy === 'suffix') {
          continue;
        }
        throw new FilesystemError('DESTINATION_EXISTS', 'Destination file already exists', 409, {
          destinationPath: targetPath,
        });
      }
      if (code === 'EXDEV') {
        try {
          moveViaTempCopy(targetPath);
          return {
            finalPath: targetPath,
            mountRoot: confirmedMountRoot,
            usedExdevFallback: true,
          };
        } catch (copyErr) {
          if (getErrCode(copyErr) === 'EEXIST' && policy === 'suffix') {
            continue;
          }
          if (getErrCode(copyErr) === 'EEXIST') {
            throw new FilesystemError(
              'DESTINATION_EXISTS',
              'Destination file already exists',
              409,
              {
                destinationPath: targetPath,
              },
            );
          }
          throw copyErr;
        }
      }
      if (
        code === 'EPERM' ||
        code === 'ENOTSUP' ||
        code === 'EOPNOTSUPP' ||
        code === 'ENOSYS' ||
        code === 'EACCES'
      ) {
        if (safeLstat(targetPath)) {
          if (policy === 'suffix') continue;
          throw new FilesystemError('DESTINATION_EXISTS', 'Destination file already exists', 409, {
            destinationPath: targetPath,
          });
        }
        try {
          ops.renameSync(options.sourcePath, targetPath);
          return {
            finalPath: targetPath,
            mountRoot: confirmedMountRoot,
            usedExdevFallback: false,
          };
        } catch (renameErr) {
          if (getErrCode(renameErr) === 'EXDEV') {
            moveViaTempCopy(targetPath);
            return {
              finalPath: targetPath,
              mountRoot: confirmedMountRoot,
              usedExdevFallback: true,
            };
          }
          throw renameErr;
        }
      }
      throw err;
    }
  }

  throw new FilesystemError(
    'DESTINATION_EXISTS',
    'Destination collision persisted after retry attempts',
    409,
    { destinationPath: baseTargetPath },
  );
}

export function listMediaRoots(mediaRoots: readonly string[]): MediaRootInfo[] {
  const canonicalRoots = getCanonicalMediaRoots(mediaRoots);
  return canonicalRoots.map((rootPath) => {
    const exists = existsSync(rootPath);
    let writable = false;
    if (exists) {
      try {
        accessSync(rootPath, fsConstants.R_OK | fsConstants.W_OK);
        writable = statSync(rootPath).isDirectory();
      } catch {
        writable = false;
      }
    }
    return { path: rootPath, exists, writable };
  });
}

export function browseMediaDir(
  targetPath: string | undefined,
  mediaRoots: readonly string[],
): BrowseMediaResult {
  const canonicalRoots = getCanonicalMediaRoots(mediaRoots);
  if (canonicalRoots.length === 0) {
    throw new FilesystemError('NO_MEDIA_ROOTS', 'No media roots are configured', 403);
  }

  const effectivePath =
    targetPath && targetPath.trim().length > 0 ? targetPath.trim() : canonicalRoots[0]!;
  const resolved = resolveSafeMediaPath(effectivePath, canonicalRoots);

  if (!existsSync(resolved.resolvedPath)) {
    throw new FilesystemError('NOT_FOUND', 'Directory does not exist', 404);
  }
  const st = statSync(resolved.resolvedPath);
  if (!st.isDirectory()) {
    throw new FilesystemError('NOT_A_DIRECTORY', 'Requested path is not a directory', 400);
  }

  const rawEntries = readdirSync(resolved.resolvedPath, { withFileTypes: true });
  const directories: MediaDirEntry[] = [];
  const files: MediaDirEntry[] = [];

  for (const entry of rawEntries) {
    if (
      entry.name.toLowerCase() === INCOMPLETE_DIR_NAME ||
      entry.name.startsWith('.bro-watch-tmp-')
    ) {
      continue;
    }

    const entryPath = path.join(resolved.resolvedPath, entry.name);
    let verifiedEntry: ResolvedMediaPath;
    try {
      verifiedEntry = resolveSafeMediaPath(entryPath, canonicalRoots);
    } catch {
      // Skip symlinks that escape configured roots or point into .incomplete
      continue;
    }

    let targetStat: Stats;
    try {
      targetStat = statSync(verifiedEntry.resolvedPath);
    } catch {
      continue;
    }

    if (targetStat.isDirectory()) {
      directories.push({
        name: entry.name,
        path: verifiedEntry.resolvedPath,
        type: 'directory',
      });
    } else if (targetStat.isFile()) {
      files.push({
        name: entry.name,
        path: verifiedEntry.resolvedPath,
        type: 'file',
        sizeBytes: targetStat.size,
      });
    }
  }

  directories.sort((a, b) => a.name.localeCompare(b.name));
  files.sort((a, b) => a.name.localeCompare(b.name));

  const parentCandidate = path.dirname(resolved.resolvedPath);
  const parentPath =
    resolved.resolvedPath === resolved.mountRoot ||
    !isWithinRoot(parentCandidate, resolved.mountRoot)
      ? null
      : parentCandidate;

  return {
    path: resolved.resolvedPath,
    mountRoot: resolved.mountRoot,
    parentPath,
    directories,
    files,
  };
}

export function browseFilesystemDir(
  targetPath: string | undefined,
  options: BrowseFilesystemOptions,
): BrowseMediaResult {
  const rawPath = targetPath && targetPath.trim().length > 0 ? targetPath.trim() : path.sep;

  if (rawPath.includes('\0') || rawPath.includes('\\')) {
    throw new FilesystemError('INVALID_PATH', 'Path contains forbidden characters', 400);
  }
  const rawSegments = rawPath.split('/');
  if (rawSegments.some((segment) => segment === '..')) {
    throw new FilesystemError('PATH_TRAVERSAL', 'Path traversal segments are not allowed', 403);
  }
  if (!path.isAbsolute(rawPath)) {
    throw new FilesystemError('INVALID_PATH', 'Path must be absolute', 400);
  }
  if (rawSegments.some((segment) => segment.toLowerCase() === INCOMPLETE_DIR_NAME)) {
    throw new FilesystemError(
      'INCOMPLETE_DIR_FORBIDDEN',
      'Access to .incomplete staging directory is forbidden',
      403,
    );
  }

  const denylist = options.denylistedSystemRoots ?? DENYLISTED_SYSTEM_ROOTS;
  const normalized = path.resolve(rawPath);
  const { canonicalPath, hasDanglingSymlink, symlinkResolvedToRoot } =
    canonicalizePathPreservingMissingSuffix(normalized);

  if (hasDanglingSymlink) {
    throw new FilesystemError('SYMLINK_ESCAPE', 'Dangling symbolic links are not allowed', 403);
  }
  if (symlinkResolvedToRoot || (normalized !== path.sep && canonicalPath === path.sep)) {
    throw new FilesystemError(
      'SYSTEM_PATH_FORBIDDEN',
      'Symlinks resolving to filesystem root are forbidden',
      403,
    );
  }
  if (isDenylistedSystemPath(normalized, options.configDir, denylist)) {
    throw new FilesystemError(
      'SYSTEM_PATH_FORBIDDEN',
      'Access to system directory is forbidden',
      403,
    );
  }
  if (containsIncompleteSegment(canonicalPath)) {
    throw new FilesystemError(
      'INCOMPLETE_DIR_FORBIDDEN',
      'Access to .incomplete staging directory is forbidden',
      403,
    );
  }

  if (!existsSync(canonicalPath)) {
    throw new FilesystemError('NOT_FOUND', 'Directory does not exist', 404);
  }

  let dirStat: Stats;
  try {
    dirStat = statSync(canonicalPath);
  } catch {
    throw new FilesystemError('PERMISSION_DENIED', 'Directory is not accessible', 403);
  }
  if (!dirStat.isDirectory()) {
    throw new FilesystemError('NOT_A_DIRECTORY', 'Requested path is not a directory', 400);
  }

  let rawEntries: Dirent[];
  try {
    rawEntries = readdirSync(canonicalPath, { withFileTypes: true });
  } catch {
    throw new FilesystemError('PERMISSION_DENIED', 'Directory is not readable', 403);
  }

  const directories: MediaDirEntry[] = [];
  for (const entry of rawEntries) {
    if (
      entry.name.toLowerCase() === INCOMPLETE_DIR_NAME ||
      entry.name.startsWith('.bro-watch-tmp-')
    ) {
      continue;
    }

    const entryPath = path.join(canonicalPath, entry.name);
    let realEntryPath: string;
    try {
      realEntryPath = realpathSync(entryPath);
    } catch {
      continue;
    }

    if (realEntryPath === path.sep) {
      continue;
    }
    if (
      isDenylistedSystemPath(entryPath, options.configDir, denylist) ||
      isDenylistedSystemPath(realEntryPath, options.configDir, denylist)
    ) {
      continue;
    }
    if (containsIncompleteSegment(realEntryPath)) {
      continue;
    }

    let targetStat: Stats;
    try {
      targetStat = statSync(realEntryPath);
    } catch {
      continue;
    }

    if (targetStat.isDirectory()) {
      directories.push({
        name: entry.name,
        path: realEntryPath,
        type: 'directory',
      });
    }
  }

  directories.sort((a, b) => a.name.localeCompare(b.name));

  let parentPath: string | null = null;
  if (canonicalPath !== path.sep) {
    const parentCandidate = path.dirname(canonicalPath);
    if (
      parentCandidate === path.sep ||
      !isDenylistedSystemPath(parentCandidate, options.configDir, denylist)
    ) {
      parentPath = parentCandidate;
    }
  }

  return {
    path: canonicalPath,
    mountRoot: path.sep,
    parentPath,
    directories,
    files: [],
  };
}

export function createMediaDir(
  parentPath: string,
  name: string,
  mediaRoots: readonly string[],
): CreatedMediaDirResult {
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new FilesystemError('INVALID_DIR_NAME', 'Directory name is required', 400);
  }

  const trimmedName = name.trim();
  if (
    trimmedName.includes('/') ||
    trimmedName.includes('\\') ||
    trimmedName.includes('\0') ||
    trimmedName === '.' ||
    trimmedName === '..'
  ) {
    throw new FilesystemError(
      'INVALID_DIR_NAME',
      'Directory name must not contain path separators or traversal segments',
      400,
    );
  }

  if (trimmedName.toLowerCase() === INCOMPLETE_DIR_NAME) {
    throw new FilesystemError(
      'INCOMPLETE_DIR_FORBIDDEN',
      'Creating .incomplete directory is forbidden',
      403,
    );
  }

  const resolvedParent = resolveSafeMediaPath(parentPath, mediaRoots);
  if (
    !existsSync(resolvedParent.resolvedPath) ||
    !statSync(resolvedParent.resolvedPath).isDirectory()
  ) {
    throw new FilesystemError('NOT_FOUND', 'Parent directory does not exist', 404);
  }

  const safeName = sanitizePathSegment(trimmedName, '');
  if (!safeName || safeName.toLowerCase() === INCOMPLETE_DIR_NAME) {
    throw new FilesystemError('INVALID_DIR_NAME', 'Directory name is invalid', 400);
  }

  const candidatePath = path.join(resolvedParent.resolvedPath, safeName);
  const resolvedTarget = resolveSafeMediaPath(candidatePath, mediaRoots, {
    rejectSymlinkLeaf: true,
  });

  mkdirSync(resolvedTarget.resolvedPath, { recursive: true });

  // Re-verify realpath after creation
  const verifiedAfter = resolveSafeMediaPath(resolvedTarget.resolvedPath, mediaRoots);

  return {
    path: verifiedAfter.resolvedPath,
    mountRoot: verifiedAfter.mountRoot,
    name: path.basename(verifiedAfter.resolvedPath),
  };
}
