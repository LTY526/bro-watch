import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config';
import { createAppRuntime, type AppRuntime } from '../src/index';
import { SESSION_COOKIE_NAME } from '../src/auth';
import {
  FilesystemError,
  browseMediaDir,
  buildDestinationPath,
  checkDestinationCollision,
  createMediaDir,
  getStagingDir,
  moveStagedFileSafely,
  resolveSafeMediaPath,
  sanitizeFilename,
} from '../src/services/filesystem';

function extractCookie(res: Response): string {
  const header = res.headers.get('set-cookie') ?? '';
  const match = header.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`));
  if (!match?.[1]) {
    throw new Error('Missing session cookie');
  }
  return `${SESSION_COOKIE_NAME}=${match[1]}`;
}

async function setupAdminAndUser(app: AppRuntime['app']): Promise<{
  adminCookie: string;
  userCookie: string;
}> {
  const setupRes = await app.request('/api/auth/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'AdminPassword123!' }),
  });
  expect(setupRes.status).toBe(201);
  const adminCookie = extractCookie(setupRes);

  const createUserRes = await app.request('/api/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({
      username: 'member',
      password: 'MemberPassword123!',
      role: 'user',
    }),
  });
  expect(createUserRes.status).toBe(201);

  const loginRes = await app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'member', password: 'MemberPassword123!' }),
  });
  expect(loginRes.status).toBe(200);
  const userCookie = extractCookie(loginRes);

  return { adminCookie, userCookie };
}

describe('Confined Multi-Mount Filesystem & Deterministic Sanitizer', () => {
  let tempRoot: string;
  let moviesRoot: string;
  let tvRoot: string;
  let outsideDir: string;
  const runtimes: AppRuntime[] = [];

  beforeEach(() => {
    tempRoot = realpathSync(mkdtempSync(path.join(tmpdir(), 'bro-watch-fs-')));
    moviesRoot = path.join(tempRoot, 'movies');
    tvRoot = path.join(tempRoot, 'tv');
    outsideDir = path.join(tempRoot, 'outside');
    mkdirSync(moviesRoot, { recursive: true });
    mkdirSync(tvRoot, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(path.join(moviesRoot, '.incomplete', '99'), { recursive: true });
    writeFileSync(path.join(outsideDir, 'secret.txt'), 'OUTSIDE_SECRET', 'utf8');
  });

  afterEach(() => {
    while (runtimes.length > 0) {
      runtimes.pop()?.close();
    }
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test('supports multiple independent media mount roots and picks the most specific root', () => {
    const nestedRoot = path.join(tempRoot, 'media');
    const nestedMovies = path.join(nestedRoot, 'movies');
    mkdirSync(nestedMovies, { recursive: true });

    const res1 = resolveSafeMediaPath(path.join(moviesRoot, 'SciFi'), [moviesRoot, tvRoot]);
    expect(res1.mountRoot).toBe(moviesRoot);

    const res2 = resolveSafeMediaPath(path.join(tvRoot, 'Drama'), [moviesRoot, tvRoot]);
    expect(res2.mountRoot).toBe(tvRoot);

    const nestedRes = resolveSafeMediaPath(path.join(nestedMovies, 'Action'), [
      nestedRoot,
      nestedMovies,
    ]);
    expect(nestedRes.mountRoot).toBe(nestedMovies);
    expect(getStagingDir(nestedRes.mountRoot, 42)).toBe(
      path.join(nestedMovies, '.incomplete', '42'),
    );
  });

  test('rejects path traversal, symlink escape, dangling symlinks, and .incomplete access', () => {
    const roots = [moviesRoot, tvRoot];

    // Traversal
    expect(() => resolveSafeMediaPath(path.join(moviesRoot, '..', 'outside'), roots)).toThrow(
      FilesystemError,
    );
    expect(() => resolveSafeMediaPath(`${moviesRoot}/../outside/secret.txt`, roots)).toThrow(
      FilesystemError,
    );

    // Outside path
    expect(() => resolveSafeMediaPath(outsideDir, roots)).toThrow(FilesystemError);

    // Symlink escaping root
    const escapeLink = path.join(moviesRoot, 'escape-dir');
    symlinkSync(outsideDir, escapeLink);
    expect(() => resolveSafeMediaPath(escapeLink, roots)).toThrow(FilesystemError);
    expect(() => resolveSafeMediaPath(path.join(escapeLink, 'secret.txt'), roots)).toThrow(
      FilesystemError,
    );

    // Dangling symlink pointing outside
    const danglingLink = path.join(moviesRoot, 'dangling.mkv');
    symlinkSync(path.join(outsideDir, 'nonexistent.mkv'), danglingLink);
    expect(() => resolveSafeMediaPath(danglingLink, roots, { rejectSymlinkLeaf: true })).toThrow(
      FilesystemError,
    );

    // .incomplete access forbidden everywhere
    expect(() => resolveSafeMediaPath(path.join(moviesRoot, '.incomplete'), roots)).toThrow(
      FilesystemError,
    );
    expect(() =>
      resolveSafeMediaPath(path.join(moviesRoot, '.incomplete', '99', 'part.mkv'), roots),
    ).toThrow(FilesystemError);

    // Symlink pointing to .incomplete is also forbidden
    const incompleteLink = path.join(moviesRoot, 'sneaky');
    symlinkSync(path.join(moviesRoot, '.incomplete'), incompleteLink);
    expect(() => resolveSafeMediaPath(incompleteLink, roots)).toThrow(FilesystemError);

    // Browse hides .incomplete and escaping symlinks
    mkdirSync(path.join(moviesRoot, 'Action'), { recursive: true });
    const listing = browseMediaDir(moviesRoot, roots);
    expect(listing.directories.map((d) => d.name)).toEqual(['Action']);
  });

  test('detects symlink swap between preview and final move', () => {
    const roots = [moviesRoot];
    const stagingDir = getStagingDir(moviesRoot, 7);
    mkdirSync(stagingDir, { recursive: true });
    const stagedFile = path.join(stagingDir, 'video.mkv');
    writeFileSync(stagedFile, 'payload', 'utf8');

    const built = buildDestinationPath({
      baseDir: moviesRoot,
      mediaRoots: roots,
      mediaType: 'movie',
      title: 'Inception',
      year: '2010',
      originalFilename: 'inception.mkv',
      useJellyfinNaming: true,
    });

    // Attacker swaps the destination folder with a symlink pointing outside after preview!
    symlinkSync(outsideDir, built.directoryPath);

    expect(() =>
      moveStagedFileSafely({
        sourcePath: stagedFile,
        destinationPath: built.fullPath,
        mediaRoots: roots,
        collisionPolicy: 'error',
      }),
    ).toThrow(FilesystemError);
    expect(existsSync(path.join(outsideDir, built.filename))).toBe(false);
  });

  test('sanitizes filenames deterministically across SMB chars, reserved names, NFC, and 255-byte UTF-8', () => {
    // SMB-illegal chars and trailing dots/spaces
    expect(sanitizeFilename('dir/sub\\Bad:Name*With?"<>|Chars... .mkv')).toBe(
      'Bad Name With Chars.mkv',
    );

    // Windows reserved names
    expect(sanitizeFilename('CON.mkv')).toBe('_CON.mkv');
    expect(sanitizeFilename('nul.mp4')).toBe('_nul.mp4');
    expect(sanitizeFilename('COM1.avi')).toBe('_COM1.avi');
    expect(sanitizeFilename('LPT9')).toBe('_LPT9');

    // Unicode NFD -> NFC normalization
    const nfd = 'Cafe\u0301.mkv';
    const sanitizedNfc = sanitizeFilename(nfd);
    expect(sanitizedNfc).toBe('Caf\u00e9.mkv');
    expect(sanitizedNfc).toBe(sanitizedNfc.normalize('NFC'));

    // 255-byte UTF-8 clamping with multi-byte emoji/CJK characters preserving extension
    const longCjk = `${'映画'.repeat(100)}.mkv`;
    const clamped = sanitizeFilename(longCjk);
    expect(clamped.endsWith('.mkv')).toBe(true);
    expect(Buffer.byteLength(clamped, 'utf8')).toBeLessThanOrEqual(255);
    // Ensure valid UTF-8 (no broken surrogate/replacement char)
    expect(Buffer.from(clamped, 'utf8').toString('utf8')).toBe(clamped);
  });

  test('buildDestinationPath handles Jellyfin movie, missing year, series, Season 00, and raw naming', () => {
    const roots = [moviesRoot, tvRoot];

    const movieWithYear = buildDestinationPath({
      baseDir: moviesRoot,
      mediaRoots: roots,
      mediaType: 'movie',
      title: 'Spider-Man: Into the Spider-Verse',
      year: '2018',
      originalFilename: 'spider.2160p.mkv',
      useJellyfinNaming: true,
    });
    expect(movieWithYear.fullPath).toBe(
      path.join(
        moviesRoot,
        'Spider-Man Into the Spider-Verse (2018)',
        'Spider-Man Into the Spider-Verse (2018).mkv',
      ),
    );

    const movieNoYear = buildDestinationPath({
      baseDir: moviesRoot,
      mediaRoots: roots,
      mediaType: 'movie',
      title: 'Untitled Indie',
      year: '',
      originalFilename: 'indie.mp4',
      useJellyfinNaming: true,
    });
    expect(movieNoYear.fullPath).toBe(
      path.join(moviesRoot, 'Untitled Indie', 'Untitled Indie.mp4'),
    );
    expect(movieNoYear.fullPath).not.toContain('()');

    const seriesEpisode = buildDestinationPath({
      baseDir: tvRoot,
      mediaRoots: roots,
      mediaType: 'series',
      title: 'The Expanse',
      year: '2015',
      season: 3,
      episode: 7,
      originalFilename: 'expanse.s03e07.mkv',
      useJellyfinNaming: true,
    });
    expect(seriesEpisode.fullPath).toBe(
      path.join(tvRoot, 'The Expanse (2015)', 'Season 03', 'The Expanse - S03E07.mkv'),
    );

    const specials = buildDestinationPath({
      baseDir: tvRoot,
      mediaRoots: roots,
      mediaType: 'series',
      title: 'Doctor Who',
      year: '2005',
      season: 0,
      episode: 2,
      originalFilename: 'special.mkv',
      useJellyfinNaming: true,
    });
    expect(specials.fullPath).toBe(
      path.join(tvRoot, 'Doctor Who (2005)', 'Season 00', 'Doctor Who - S00E02.mkv'),
    );

    const rawNaming = buildDestinationPath({
      baseDir: moviesRoot,
      mediaRoots: roots,
      mediaType: 'movie',
      title: 'Ignored Title',
      year: '2020',
      originalFilename: 'Release.Name.1080p.mkv',
      useJellyfinNaming: false,
    });
    expect(rawNaming.fullPath).toBe(path.join(moviesRoot, 'Release.Name.1080p.mkv'));
  });

  test('enforces no-clobber default (409), suffix, overwrite, and EXDEV copy+rename+unlink fallback', () => {
    const roots = [moviesRoot];
    const targetDir = path.join(moviesRoot, 'Dune (2021)');
    mkdirSync(targetDir, { recursive: true });
    const targetFile = path.join(targetDir, 'Dune (2021).mkv');
    writeFileSync(targetFile, 'EXISTING_DATA', 'utf8');

    // Default error policy -> 409 DESTINATION_EXISTS
    let thrown: unknown;
    try {
      checkDestinationCollision(targetFile, 'error');
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(FilesystemError);
    expect((thrown as FilesystemError).statusCode).toBe(409);
    expect((thrown as FilesystemError).code).toBe('DESTINATION_EXISTS');

    // Suffix policy -> (1), then (2)
    const suffixed1 = checkDestinationCollision(targetFile, 'suffix');
    expect(suffixed1.targetPath).toBe(path.join(targetDir, 'Dune (2021) (1).mkv'));
    writeFileSync(suffixed1.targetPath, 'S1', 'utf8');
    const suffixed2 = checkDestinationCollision(targetFile, 'suffix');
    expect(suffixed2.targetPath).toBe(path.join(targetDir, 'Dune (2021) (2).mkv'));

    // Forced EXDEV fallback during moveStagedFileSafely
    const stagingDir = getStagingDir(moviesRoot, 101);
    mkdirSync(stagingDir, { recursive: true });
    const stagedSource = path.join(stagingDir, 'new.mkv');
    writeFileSync(stagedSource, 'NEW_EXDEV_CONTENT', 'utf8');

    const exdevErr = Object.assign(new Error('EXDEV: cross-device link not permitted'), {
      code: 'EXDEV',
    });

    const movedSuffix = moveStagedFileSafely({
      sourcePath: stagedSource,
      destinationPath: targetFile,
      mediaRoots: roots,
      collisionPolicy: 'suffix',
      fsOps: {
        linkSync: () => {
          throw exdevErr;
        },
        renameSync: (from, to) => {
          if (from === stagedSource) {
            throw exdevErr;
          }
          // Same-dir rename of temp file succeeds
          const data = readFileSync(from);
          writeFileSync(to, data);
          rmSync(from);
        },
      },
    });

    expect(movedSuffix.usedExdevFallback).toBe(true);
    expect(movedSuffix.finalPath).toBe(path.join(targetDir, 'Dune (2021) (2).mkv'));
    expect(readFileSync(movedSuffix.finalPath, 'utf8')).toBe('NEW_EXDEV_CONTENT');
    expect(existsSync(stagedSource)).toBe(false);
    // Original file untouched
    expect(readFileSync(targetFile, 'utf8')).toBe('EXISTING_DATA');

    // Explicit overwrite policy
    const stagedOverwrite = path.join(stagingDir, 'overwrite.mkv');
    writeFileSync(stagedOverwrite, 'OVERWRITTEN_CONTENT', 'utf8');
    const movedOverwrite = moveStagedFileSafely({
      sourcePath: stagedOverwrite,
      destinationPath: targetFile,
      mediaRoots: roots,
      collisionPolicy: 'overwrite',
    });
    expect(movedOverwrite.finalPath).toBe(targetFile);
    expect(readFileSync(targetFile, 'utf8')).toBe('OVERWRITTEN_CONTENT');
  });

  test('/api/files/* enforces admin RBAC (401/403) and exposes roots, browse, mkdir, preview-path', async () => {
    const runtime = createAppRuntime({
      config: loadConfig({
        MEDIA_ROOTS: `${moviesRoot},${tvRoot}`,
      }),
      dbPath: ':memory:',
    });
    runtimes.push(runtime);
    const { app } = runtime;
    const { adminCookie, userCookie } = await setupAdminAndUser(app);

    // Unauthenticated -> 401
    expect((await app.request('/api/files/roots')).status).toBe(401);

    // Normal user -> 403 on all /api/files/* endpoints
    expect(
      (await app.request('/api/files/roots', { headers: { Cookie: userCookie } })).status,
    ).toBe(403);
    expect(
      (
        await app.request(`/api/files/browse?path=${encodeURIComponent(moviesRoot)}`, {
          headers: { Cookie: userCookie },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request('/api/files/mkdir', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: userCookie },
          body: JSON.stringify({ parentPath: moviesRoot, name: 'TestDir' }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request('/api/files/preview-path', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: userCookie },
          body: JSON.stringify({
            baseDir: moviesRoot,
            mediaType: 'movie',
            title: 'Test',
            useJellyfinNaming: true,
          }),
        })
      ).status,
    ).toBe(403);

    // Admin GET /api/files/roots
    const rootsRes = await app.request('/api/files/roots', {
      headers: { Cookie: adminCookie },
    });
    expect(rootsRes.status).toBe(200);
    const rootsBody = (await rootsRes.json()) as {
      roots: Array<{ path: string; exists: boolean }>;
    };
    expect(rootsBody.roots.map((r) => r.path)).toEqual([moviesRoot, tvRoot]);

    // Admin POST /api/files/mkdir
    const mkdirRes = await app.request('/api/files/mkdir', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ parentPath: moviesRoot, name: 'SciFi' }),
    });
    expect(mkdirRes.status).toBe(201);
    expect(existsSync(path.join(moviesRoot, 'SciFi'))).toBe(true);

    // Admin mkdir rejects .incomplete and traversal
    const badMkdir = await app.request('/api/files/mkdir', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ parentPath: moviesRoot, name: '.incomplete' }),
    });
    expect([400, 403]).toContain(badMkdir.status);

    // Admin browse rejects traversal & .incomplete
    const badBrowse1 = await app.request(
      `/api/files/browse?path=${encodeURIComponent(`${moviesRoot}/../outside`)}`,
      { headers: { Cookie: adminCookie } },
    );
    expect([400, 403]).toContain(badBrowse1.status);

    const badBrowse2 = await app.request(
      `/api/files/browse?path=${encodeURIComponent(path.join(moviesRoot, '.incomplete'))}`,
      { headers: { Cookie: adminCookie } },
    );
    expect([400, 403]).toContain(badBrowse2.status);

    // Admin browse valid dir
    const browseRes = await app.request(
      `/api/files/browse?path=${encodeURIComponent(moviesRoot)}`,
      { headers: { Cookie: adminCookie } },
    );
    expect(browseRes.status).toBe(200);
    const browseBody = (await browseRes.json()) as {
      directories: Array<{ name: string }>;
    };
    expect(browseBody.directories.map((d) => d.name)).toEqual(['SciFi']);

    // Admin preview-path matches buildDestinationPath identically
    const previewRes = await app.request('/api/files/preview-path', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        baseDir: tvRoot,
        mediaType: 'series',
        title: 'Andor',
        year: '2022',
        season: 1,
        episode: 6,
        originalFilename: 'andor.s01e06.mkv',
        useJellyfinNaming: true,
      }),
    });
    expect(previewRes.status).toBe(200);
    const previewBody = (await previewRes.json()) as { fullPath: string; exists: boolean };
    expect(previewBody.fullPath).toBe(
      path.join(tvRoot, 'Andor (2022)', 'Season 01', 'Andor - S01E06.mkv'),
    );
    expect(previewBody.exists).toBe(false);

    // Direct helper createMediaDir rejects escaping name
    expect(() => createMediaDir(moviesRoot, '../escape', [moviesRoot])).toThrow(FilesystemError);
  });

  test('falls back to renameSync when hard links are unsupported (FUSE/rclone ENOSYS and EOPNOTSUPP)', () => {
    const roots = [tvRoot];
    const stagingDir = getStagingDir(tvRoot, 202);
    mkdirSync(stagingDir, { recursive: true });

    for (const [idx, errCode] of (['ENOSYS', 'EOPNOTSUPP'] as const).entries()) {
      const stagedSource = path.join(stagingDir, `episode-${idx}.mkv`);
      writeFileSync(stagedSource, `FUSE_DATA_${errCode}`, 'utf8');
      const destPath = path.join(tvRoot, 'FUSE Show (2025)', 'Season 01', `Episode ${idx + 1}.mkv`);

      const moved = moveStagedFileSafely({
        sourcePath: stagedSource,
        destinationPath: destPath,
        mediaRoots: roots,
        collisionPolicy: 'error',
        fsOps: {
          linkSync: () => {
            throw Object.assign(new Error(`${errCode}: hard links unsupported`), { code: errCode });
          },
        },
      });

      expect(moved.usedExdevFallback).toBe(false);
      expect(moved.finalPath).toBe(destPath);
      expect(readFileSync(destPath, 'utf8')).toBe(`FUSE_DATA_${errCode}`);
      expect(existsSync(stagedSource)).toBe(false);
    }
  });
});
