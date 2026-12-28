import { closeSync, existsSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import path from 'node:path';

export const DEFAULT_MIN_MEDIA_BYTES = 1024 * 1024; // 1 MiB
export const DEFAULT_MIN_EXPECTED_RATIO = 0.1;

export const ALLOWED_MEDIA_EXTENSIONS: ReadonlySet<string> = new Set([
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
]);

export type MediaValidationFailureCode =
  | 'STAGING_DIR_MISSING'
  | 'INCOMPLETE_ARIA2_CONTROL_FILE'
  | 'SYMLINK_IN_STAGING'
  | 'NO_STAGED_FILE'
  | 'DISALLOWED_EXTENSION'
  | 'HTML_ERROR_PAGE'
  | 'XML_ERROR_PAYLOAD'
  | 'JSON_ERROR_PAYLOAD'
  | 'TEXT_ERROR_PAYLOAD'
  | 'INVALID_MEDIA_SIGNATURE'
  | 'FILE_TOO_SMALL'
  | 'TRUNCATED_MEDIA';

export interface MediaValidationOptions {
  minSizeBytes?: number;
  expectedBytes?: number | null;
  minExpectedRatio?: number;
  allowedExtensions?: ReadonlySet<string>;
}

export type MediaValidationResult =
  | {
      ok: true;
      filePath: string;
      sizeBytes: number;
      detectedFormat: string;
    }
  | {
      ok: false;
      code: MediaValidationFailureCode;
      reason: string;
    };

function readHeaderBytes(filePath: string, maxBytes = 512): Buffer {
  const fd = openSync(filePath, 'r');
  try {
    const buffer = Buffer.alloc(maxBytes);
    const bytesRead = readSync(fd, buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    closeSync(fd);
  }
}

function stripBomAndLeadingWhitespace(buf: Buffer): Buffer {
  let offset = 0;
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    offset = 3;
  }
  while (
    offset < buf.length &&
    (buf[offset] === 0x20 ||
      buf[offset] === 0x09 ||
      buf[offset] === 0x0a ||
      buf[offset] === 0x0d)
  ) {
    offset += 1;
  }
  return buf.subarray(offset);
}

function isLikelyPrintableText(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 256);
  if (sampleLen === 0) return false;
  let printableCount = 0;
  for (let i = 0; i < sampleLen; i++) {
    const b = buf[i]!;
    if (b === 0x00) return false; // NUL byte strongly indicates binary
    if (b === 0x09 || b === 0x0a || b === 0x0d || (b >= 0x20 && b <= 0x7e)) {
      printableCount += 1;
    } else if (b >= 0x80) {
      // Allow UTF-8 multibyte text bytes when mixed with mostly ASCII
      printableCount += 0.5;
    } else {
      return false;
    }
  }
  return printableCount / sampleLen >= 0.9;
}

function detectTextErrorPayload(
  header: Buffer,
): { code: MediaValidationFailureCode; reason: string } | null {
  const trimmed = stripBomAndLeadingWhitespace(header);
  if (trimmed.length === 0) {
    return null;
  }

  const headLower = trimmed.subarray(0, 64).toString('utf8').toLowerCase();

  if (
    headLower.startsWith('<!doctype') ||
    headLower.startsWith('<html') ||
    headLower.startsWith('<head') ||
    headLower.startsWith('<body') ||
    headLower.startsWith('<title') ||
    headLower.startsWith('<script') ||
    headLower.startsWith('<!--')
  ) {
    return {
      code: 'HTML_ERROR_PAGE',
      reason: 'Downloaded file is an HTML error page instead of valid media',
    };
  }

  if (headLower.startsWith('<?xml') || headLower.startsWith('<error')) {
    return {
      code: 'XML_ERROR_PAYLOAD',
      reason: 'Downloaded file is an XML payload instead of valid media',
    };
  }

  if (
    (trimmed[0] === 0x7b /* { */ || trimmed[0] === 0x5b /* [ */) &&
    isLikelyPrintableText(trimmed)
  ) {
    return {
      code: 'JSON_ERROR_PAYLOAD',
      reason: 'Downloaded file is a JSON payload instead of valid media',
    };
  }

  if (isLikelyPrintableText(trimmed)) {
    return {
      code: 'TEXT_ERROR_PAYLOAD',
      reason: 'Downloaded file appears to be plain text instead of binary media',
    };
  }

  return null;
}

function verifyContainerMagic(ext: string, header: Buffer): string | null {
  if (header.length < 4) {
    return null;
  }

  switch (ext) {
    case '.mkv':
    case '.webm': {
      // EBML header: 1A 45 DF A3
      if (
        header[0] === 0x1a &&
        header[1] === 0x45 &&
        header[2] === 0xdf &&
        header[3] === 0xa3
      ) {
        return ext === '.webm' ? 'webm' : 'matroska';
      }
      return null;
    }

    case '.mp4':
    case '.m4v':
    case '.mov': {
      if (header.length >= 8) {
        const boxType = header.subarray(4, 8).toString('ascii');
        if (boxType === 'ftyp') {
          return ext === '.mov' ? 'quicktime' : 'mp4';
        }
        if (
          ext === '.mov' &&
          (boxType === 'moov' || boxType === 'mdat' || boxType === 'wide' || boxType === 'free')
        ) {
          return 'quicktime';
        }
      }
      return null;
    }

    case '.avi': {
      if (
        header.length >= 12 &&
        header.subarray(0, 4).toString('ascii') === 'RIFF' &&
        header.subarray(8, 12).toString('ascii') === 'AVI '
      ) {
        return 'avi';
      }
      return null;
    }

    case '.ts': {
      if (header[0] === 0x47 && (header.length < 189 || header[188] === 0x47)) {
        return 'mpegts';
      }
      return null;
    }

    case '.m2ts': {
      if (
        header.length >= 5 &&
        header[4] === 0x47 &&
        (header.length < 197 || header[196] === 0x47)
      ) {
        return 'm2ts';
      }
      return null;
    }

    case '.mpg':
    case '.mpeg': {
      if (header[0] === 0x00 && header[1] === 0x00 && header[2] === 0x01) {
        return 'mpeg';
      }
      return null;
    }

    default:
      return null;
  }
}

interface CollectedStagedFile {
  filePath: string;
  sizeBytes: number;
}

function collectStagedEntries(
  dir: string,
  depth = 0,
): { files: CollectedStagedFile[]; hasAria2: boolean; hasSymlink: boolean } {
  const files: CollectedStagedFile[] = [];
  let hasAria2 = false;
  let hasSymlink = false;

  if (depth > 4) {
    return { files, hasAria2, hasSymlink };
  }

  const entries = readdirSync(dir);
  for (const name of entries) {
    const fullPath = path.join(dir, name);
    const ls = lstatSync(fullPath);

    if (ls.isSymbolicLink()) {
      hasSymlink = true;
      continue;
    }

    if (name.toLowerCase().endsWith('.aria2')) {
      hasAria2 = true;
      continue;
    }

    if (ls.isDirectory()) {
      const sub = collectStagedEntries(fullPath, depth + 1);
      files.push(...sub.files);
      hasAria2 = hasAria2 || sub.hasAria2;
      hasSymlink = hasSymlink || sub.hasSymlink;
    } else if (ls.isFile()) {
      files.push({ filePath: fullPath, sizeBytes: ls.size });
    }
  }

  return { files, hasAria2, hasSymlink };
}

export function validateStagedMedia(
  stagingDir: string,
  options: MediaValidationOptions = {},
): MediaValidationResult {
  const minSizeBytes = options.minSizeBytes ?? DEFAULT_MIN_MEDIA_BYTES;
  const minExpectedRatio = options.minExpectedRatio ?? DEFAULT_MIN_EXPECTED_RATIO;
  const allowedExtensions = options.allowedExtensions ?? ALLOWED_MEDIA_EXTENSIONS;

  if (!existsSync(stagingDir)) {
    return {
      ok: false,
      code: 'STAGING_DIR_MISSING',
      reason: 'Staging directory does not exist',
    };
  }

  const dirStat = lstatSync(stagingDir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    return {
      ok: false,
      code: 'STAGING_DIR_MISSING',
      reason: 'Staging path is not a valid directory',
    };
  }

  const scanned = collectStagedEntries(stagingDir);
  if (scanned.hasSymlink) {
    return {
      ok: false,
      code: 'SYMLINK_IN_STAGING',
      reason: 'Staging directory contains a symbolic link',
    };
  }

  if (scanned.hasAria2) {
    return {
      ok: false,
      code: 'INCOMPLETE_ARIA2_CONTROL_FILE',
      reason: 'Staging directory still contains an active .aria2 control file',
    };
  }

  if (scanned.files.length === 0) {
    return {
      ok: false,
      code: 'NO_STAGED_FILE',
      reason: 'No completed file found in staging directory',
    };
  }

  // Pick the largest regular file in staging
  scanned.files.sort((a, b) => b.sizeBytes - a.sizeBytes);
  const candidate = scanned.files[0]!;
  const ext = path.extname(candidate.filePath).toLowerCase();

  if (!allowedExtensions.has(ext)) {
    return {
      ok: false,
      code: 'DISALLOWED_EXTENSION',
      reason: `File extension "${ext || '(none)'}" is not an allowed media container`,
    };
  }

  // Inspect header magic bytes before size check so error pages report a clear diagnosis
  const header = readHeaderBytes(candidate.filePath, 512);
  const textError = detectTextErrorPayload(header);
  if (textError) {
    return {
      ok: false,
      code: textError.code,
      reason: textError.reason,
    };
  }

  const detectedFormat = verifyContainerMagic(ext, header);
  if (!detectedFormat) {
    return {
      ok: false,
      code: 'INVALID_MEDIA_SIGNATURE',
      reason: `File header does not match expected media container signature for "${ext}"`,
    };
  }

  if (candidate.sizeBytes < minSizeBytes) {
    return {
      ok: false,
      code: 'FILE_TOO_SMALL',
      reason: `Downloaded file size (${candidate.sizeBytes} bytes) is below minimum threshold (${minSizeBytes} bytes)`,
    };
  }

  if (
    options.expectedBytes !== null &&
    options.expectedBytes !== undefined &&
    options.expectedBytes > 0
  ) {
    const ratio = candidate.sizeBytes / options.expectedBytes;
    if (ratio < minExpectedRatio) {
      return {
        ok: false,
        code: 'TRUNCATED_MEDIA',
        reason: `Downloaded file (${candidate.sizeBytes} bytes) is truncated compared to expected size (${options.expectedBytes} bytes)`,
      };
    }
  }

  return {
    ok: true,
    filePath: candidate.filePath,
    sizeBytes: candidate.sizeBytes,
    detectedFormat,
  };
}

/**
 * Validates staged raw/uncategorized files (`D14`): enforces staging directory safety,
 * absence of symlinks and `.aria2` control files, and non-empty file size without
 * restricting extensions or container magic bytes.
 */
export function validateStagedRawFile(stagingDir: string): MediaValidationResult {
  if (!existsSync(stagingDir)) {
    return {
      ok: false,
      code: 'STAGING_DIR_MISSING',
      reason: 'Staging directory does not exist',
    };
  }

  const dirStat = lstatSync(stagingDir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    return {
      ok: false,
      code: 'STAGING_DIR_MISSING',
      reason: 'Staging path is not a valid directory',
    };
  }

  const scanned = collectStagedEntries(stagingDir);
  if (scanned.hasSymlink) {
    return {
      ok: false,
      code: 'SYMLINK_IN_STAGING',
      reason: 'Staging directory contains a symbolic link',
    };
  }

  if (scanned.hasAria2) {
    return {
      ok: false,
      code: 'INCOMPLETE_ARIA2_CONTROL_FILE',
      reason: 'Staging directory still contains an active .aria2 control file',
    };
  }

  if (scanned.files.length === 0) {
    return {
      ok: false,
      code: 'NO_STAGED_FILE',
      reason: 'No completed file found in staging directory',
    };
  }

  scanned.files.sort((a, b) => b.sizeBytes - a.sizeBytes);
  const candidate = scanned.files[0]!;

  if (candidate.sizeBytes <= 0) {
    return {
      ok: false,
      code: 'FILE_TOO_SMALL',
      reason: 'Downloaded file is empty (0 bytes)',
    };
  }

  return {
    ok: true,
    filePath: candidate.filePath,
    sizeBytes: candidate.sizeBytes,
    detectedFormat: 'raw',
  };
}

export const validateCompletedMedia = validateStagedMedia;
