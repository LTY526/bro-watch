import type { Database } from 'bun:sqlite';
import crypto from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type { DownloadSubtitleRow } from '../../db';
import { getKnownSecrets } from '../../routes/settings';
import { sanitizeErrorMessage } from '../../security/redact';
import {
  FilesystemError,
  INCOMPLETE_DIR_NAME,
  getCanonicalMediaRoots,
  resolveSafeMediaPath,
  type MoveFsOps,
  type ResolvedMediaPath,
} from '../filesystem';
import {
  buildSubtitleFilename,
  extractVideoStem,
  normalizeSubtitleExtension,
  normalizeSubtitleLanguage,
} from './naming';
import { SubtitleError } from './provider';

export const MAX_SUBTITLE_COLLISION_COUNTER = 9999;

export interface WrittenSubtitleFile {
  finalPath: string;
  filename: string;
  mountRoot: string;
}

export interface WriteSubtitleNextToVideoOptions {
  videoPath: string;
  bytes: Buffer;
  language: string;
  extension: string;
  mediaRoots: readonly string[];
  fsOps?: MoveFsOps;
}

export interface MoveStagedSubtitleOptions {
  stagedPath: string;
  finalVideoPath: string;
  language: string;
  extension: string;
  mediaRoots: readonly string[];
  fsOps?: MoveFsOps;
}

export interface FinalizeStagedSubtitlesResult {
  movedCount: number;
  failedCount: number;
  movedPaths: string[];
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

function verifyDestinationDirectory(
  videoPath: string,
  mediaRoots: readonly string[],
): { realDestDir: string; videoStem: string; mountRoot: string; resolvedVideoPath: string } {
  let verifiedVideo: ResolvedMediaPath;
  try {
    verifiedVideo = resolveSafeMediaPath(videoPath, mediaRoots, { rejectSymlinkLeaf: true });
  } catch (err) {
    if (err instanceof FilesystemError) {
      throw new SubtitleError(err.code, err.message, err.statusCode);
    }
    throw err;
  }

  const videoStat = safeLstat(verifiedVideo.resolvedPath);
  if (!videoStat || !videoStat.isFile() || videoStat.isSymbolicLink()) {
    throw new SubtitleError('VIDEO_FILE_NOT_FOUND', 'Target video file does not exist', 404);
  }

  const destDir = path.dirname(verifiedVideo.resolvedPath);
  const realDestDir = realpathSync(destDir);
  const canonicalRoots = getCanonicalMediaRoots(mediaRoots);
  if (
    !canonicalRoots.some((root) => isWithinRoot(realDestDir, root)) ||
    !isWithinRoot(realDestDir, verifiedVideo.mountRoot)
  ) {
    throw new SubtitleError(
      'SYMLINK_ESCAPE',
      'Destination directory resolved outside configured media roots',
      403,
    );
  }

  return {
    realDestDir,
    videoStem: extractVideoStem(verifiedVideo.resolvedPath),
    mountRoot: verifiedVideo.mountRoot,
    resolvedVideoPath: verifiedVideo.resolvedPath,
  };
}

export function getSubtitleStagingDir(mountRoot: string, downloadId: number | string): string {
  const safeId = String(downloadId).replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeId) {
    throw new SubtitleError('INVALID_DOWNLOAD_ID', 'Invalid download ID for subtitle staging', 400);
  }
  return path.join(mountRoot, INCOMPLETE_DIR_NAME, 'subtitles', safeId);
}

export function writeSubtitleToStagingSync(options: {
  mountRoot: string;
  downloadId: number;
  provider: string;
  providerFileId: string;
  language: string;
  extension: string;
  bytes: Buffer;
  mediaRoots: readonly string[];
}): string {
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

  const stagingDir = getSubtitleStagingDir(options.mountRoot, options.downloadId);
  let verifiedDir: ResolvedMediaPath;
  try {
    verifiedDir = resolveSafeMediaPath(stagingDir, options.mediaRoots, {
      allowIncomplete: true,
      rejectSymlinkLeaf: true,
    });
  } catch (err) {
    if (err instanceof FilesystemError) {
      throw new SubtitleError(err.code, err.message, err.statusCode);
    }
    throw err;
  }

  mkdirSync(verifiedDir.resolvedPath, { recursive: true });

  const safeProvider = options.provider.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'sub';
  const safeFileId =
    options.providerFileId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) ||
    crypto.randomBytes(6).toString('hex');
  const stagedFilename = `${safeProvider}-${safeFileId}.${normalizedLang}${normalizedExt}`;
  const candidatePath = path.join(verifiedDir.resolvedPath, stagedFilename);

  let verifiedFile: ResolvedMediaPath;
  try {
    verifiedFile = resolveSafeMediaPath(candidatePath, options.mediaRoots, {
      allowIncomplete: true,
      rejectSymlinkLeaf: true,
    });
  } catch (err) {
    if (err instanceof FilesystemError) {
      throw new SubtitleError(err.code, err.message, err.statusCode);
    }
    throw err;
  }

  const tmpPath = path.join(
    verifiedDir.resolvedPath,
    `.bro-watch-tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`,
  );
  let tmpCreated = false;
  try {
    writeFileSync(tmpPath, options.bytes, { flag: 'wx' });
    tmpCreated = true;
    renameSync(tmpPath, verifiedFile.resolvedPath);
    tmpCreated = false;
    return verifiedFile.resolvedPath;
  } finally {
    if (tmpCreated) {
      try {
        unlinkSync(tmpPath);
      } catch {}
    }
  }
}

export function writeSubtitleNextToVideoSync(
  options: WriteSubtitleNextToVideoOptions,
): WrittenSubtitleFile {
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

  const ops = {
    linkSync: options.fsOps?.linkSync ?? linkSync,
    renameSync: options.fsOps?.renameSync ?? renameSync,
    unlinkSync: options.fsOps?.unlinkSync ?? unlinkSync,
  };

  const { realDestDir, videoStem, mountRoot } = verifyDestinationDirectory(
    options.videoPath,
    options.mediaRoots,
  );

  const tmpName = `.bro-watch-tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(realDestDir, tmpName);
  let tmpCreated = false;

  try {
    writeFileSync(tmpPath, options.bytes, { flag: 'wx' });
    tmpCreated = true;

    for (let attempt = 1; attempt <= MAX_SUBTITLE_COLLISION_COUNTER; attempt++) {
      const counter = attempt === 1 ? undefined : attempt;
      const filename = buildSubtitleFilename(videoStem, normalizedLang, normalizedExt, counter);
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
          mountRoot,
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
            mountRoot,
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
      } catch {}
    }
  }
}

export function moveStagedSubtitleNextToVideoSync(
  options: MoveStagedSubtitleOptions,
): WrittenSubtitleFile {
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

  let verifiedStaged: ResolvedMediaPath;
  try {
    verifiedStaged = resolveSafeMediaPath(options.stagedPath, options.mediaRoots, {
      allowIncomplete: true,
      rejectSymlinkLeaf: true,
    });
  } catch (err) {
    if (err instanceof FilesystemError) {
      throw new SubtitleError(err.code, err.message, err.statusCode);
    }
    throw err;
  }

  const srcStat = safeLstat(verifiedStaged.resolvedPath);
  if (!srcStat || !srcStat.isFile() || srcStat.isSymbolicLink()) {
    throw new SubtitleError(
      'STAGED_SUBTITLE_MISSING',
      'Staged subtitle file is missing or invalid',
      404,
    );
  }

  const ops = {
    linkSync: options.fsOps?.linkSync ?? linkSync,
    renameSync: options.fsOps?.renameSync ?? renameSync,
    copyFileSync: options.fsOps?.copyFileSync ?? copyFileSync,
    unlinkSync: options.fsOps?.unlinkSync ?? unlinkSync,
  };

  const { realDestDir, videoStem, mountRoot } = verifyDestinationDirectory(
    options.finalVideoPath,
    options.mediaRoots,
  );

  const moveViaTempCopy = (candidatePath: string): void => {
    const tmpPath = path.join(
      realDestDir,
      `.bro-watch-tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`,
    );
    let tmpCreated = false;
    try {
      ops.copyFileSync(verifiedStaged.resolvedPath, tmpPath);
      tmpCreated = true;
      try {
        ops.linkSync(tmpPath, candidatePath);
        ops.unlinkSync(tmpPath);
        tmpCreated = false;
      } catch (linkErr) {
        const code = getErrCode(linkErr);
        if (code === 'EEXIST') {
          throw linkErr;
        }
        if (safeLstat(candidatePath)) {
          throw Object.assign(new Error('Destination exists'), { code: 'EEXIST' });
        }
        ops.renameSync(tmpPath, candidatePath);
        tmpCreated = false;
      }
      ops.unlinkSync(verifiedStaged.resolvedPath);
    } finally {
      if (tmpCreated) {
        try {
          ops.unlinkSync(tmpPath);
        } catch {
          // Best-effort temp cleanup
        }
      }
    }
  };

  for (let attempt = 1; attempt <= MAX_SUBTITLE_COLLISION_COUNTER; attempt++) {
    const counter = attempt === 1 ? undefined : attempt;
    const filename = buildSubtitleFilename(videoStem, normalizedLang, normalizedExt, counter);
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
      ops.linkSync(verifiedStaged.resolvedPath, candidatePath);
      ops.unlinkSync(verifiedStaged.resolvedPath);
      return {
        finalPath: candidatePath,
        filename,
        mountRoot,
      };
    } catch (err) {
      const code = getErrCode(err);
      if (code === 'EEXIST') {
        continue;
      }
      if (code === 'EXDEV') {
        try {
          moveViaTempCopy(candidatePath);
          return {
            finalPath: candidatePath,
            filename,
            mountRoot,
          };
        } catch (copyErr) {
          if (getErrCode(copyErr) === 'EEXIST') {
            continue;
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
        if (safeLstat(candidatePath)) {
          continue;
        }
        ops.renameSync(verifiedStaged.resolvedPath, candidatePath);
        return {
          finalPath: candidatePath,
          filename,
          mountRoot,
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
}

export function cleanupStagedSubtitles(
  mediaRoots: readonly string[],
  downloadId: number,
  destinationRoot: string,
): void {
  if (!destinationRoot) return;
  try {
    const stagingDir = getSubtitleStagingDir(destinationRoot, downloadId);
    const verified = resolveSafeMediaPath(stagingDir, mediaRoots, {
      allowIncomplete: true,
      rejectSymlinkLeaf: true,
    });
    if (existsSync(verified.resolvedPath)) {
      rmSync(verified.resolvedPath, { recursive: true, force: true });
    }
  } catch {}
}

export function finalizeStagedSubtitles(
  db: Database,
  mediaRoots: readonly string[],
  downloadId: number,
  finalVideoPath: string,
  options?: {
    destinationRoot?: string;
    fsOps?: MoveFsOps;
    now?: () => number;
  },
): FinalizeStagedSubtitlesResult {
  const nowFn = options?.now ?? (() => Date.now());
  let movedCount = 0;
  let failedCount = 0;
  const movedPaths: string[] = [];
  const secrets = getKnownSecrets(db);

  try {
    const rows = db
      .query<DownloadSubtitleRow, [number]>(
        "SELECT * FROM download_subtitles WHERE download_id = ? AND status = 'staged' ORDER BY id ASC",
      )
      .all(downloadId);

    for (const sub of rows) {
      const ts = nowFn();
      try {
        const moved = moveStagedSubtitleNextToVideoSync({
          stagedPath: sub.staged_path,
          finalVideoPath,
          language: sub.language,
          extension: sub.extension,
          mediaRoots,
          fsOps: options?.fsOps,
        });

        db.query(
          `UPDATE download_subtitles
           SET status = 'moved', final_path = ?, error_message = NULL, updated_at = ?
           WHERE id = ?`,
        ).run(moved.finalPath, ts, sub.id);

        movedCount += 1;
        movedPaths.push(moved.finalPath);
      } catch (err) {
        const safeErr = sanitizeErrorMessage(err, secrets) || 'Failed to move staged subtitle';
        db.query(
          `UPDATE download_subtitles
           SET status = 'failed', error_message = ?, updated_at = ?
           WHERE id = ?`,
        ).run(safeErr, ts, sub.id);
        failedCount += 1;
      }
    }

    let mountRoot = options?.destinationRoot ?? '';
    if (!mountRoot) {
      try {
        mountRoot = resolveSafeMediaPath(finalVideoPath, mediaRoots, {
          rejectSymlinkLeaf: true,
        }).mountRoot;
      } catch {
        mountRoot = '';
      }
    }
    if (mountRoot) {
      cleanupStagedSubtitles(mediaRoots, downloadId, mountRoot);
    }
  } catch (err) {
    const safeErr = sanitizeErrorMessage(err, secrets) || 'Unexpected subtitle finalization error';
    console.error(`[subtitles] Finalization error for download ${downloadId}: ${safeErr}`);
  }

  return { movedCount, failedCount, movedPaths };
}
