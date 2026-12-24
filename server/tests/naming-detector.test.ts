import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SESSION_COOKIE_NAME } from '../src/auth';
import { loadConfig } from '../src/config';
import { createAppRuntime, type AppRuntime } from '../src/index';
import { buildDestinationPath } from '../src/services/filesystem';
import { detectSeriesNamingInDirectory } from '../src/services/naming-detector';

function extractCookie(res: Response): string {
  const header = res.headers.get('set-cookie') ?? '';
  const match = header.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`));
  if (!match?.[1]) throw new Error('Missing cookie');
  return `${SESSION_COOKIE_NAME}=${match[1]}`;
}

describe('Smart Series Naming Format Detector', () => {
  let tempRoot: string;
  let tvRoot: string;
  const runtimes: AppRuntime[] = [];

  beforeEach(() => {
    tempRoot = realpathSync(mkdtempSync(path.join(tmpdir(), 'bro-watch-naming-')));
    tvRoot = path.join(tempRoot, 'tv');
    mkdirSync(tvRoot, { recursive: true });
  });

  afterEach(() => {
    while (runtimes.length > 0) {
      runtimes.pop()?.close();
    }
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test('detects show folder without year and Season 02 -> Season 03 from root, show dir, or Season 02 dir', () => {
    const showDir = path.join(tvRoot, 'Breaking Bad');
    const season2Dir = path.join(showDir, 'Season 02');
    mkdirSync(season2Dir, { recursive: true });
    writeFileSync(path.join(season2Dir, 'Breaking Bad - S02E09.mkv'), 'v');
    writeFileSync(path.join(season2Dir, 'Breaking Bad - S02E10.mkv'), 'v');
    writeFileSync(path.join(season2Dir, 'Breaking Bad - S02E10.en.srt'), 'sub');

    const expectedPath = path.join(showDir, 'Season 03', 'Breaking Bad - S03E01.mkv');

    for (const chosenBaseDir of [tvRoot, showDir, season2Dir]) {
      const built = buildDestinationPath({
        baseDir: chosenBaseDir,
        mediaRoots: [tvRoot],
        mediaType: 'series',
        title: 'Breaking Bad',
        year: '2008',
        season: 3,
        episode: 1,
        originalFilename: 'Breaking.Bad.S03E01.1080p.WEB-DL-FLUX.mkv',
        useJellyfinNaming: true,
        smartNaming: true,
      });

      expect(built.fullPath).toBe(expectedPath);
      expect(built.detectedNaming?.style).toBe('sxe_token');
      expect(built.detectedNaming?.sampleCount).toBe(2);
    }
  });

  test('matches SxxExx with episode title, dot-separated format, lowercase sxxexx, and SxEE formats', () => {
    // 1) "Show - S02E10 - Title.mkv"
    const withTitleDir = path.join(tvRoot, 'Severance', 'Season 01');
    mkdirSync(withTitleDir, { recursive: true });
    writeFileSync(path.join(withTitleDir, 'Severance - S01E01 - Good News About Hell.mkv'), 'v');
    writeFileSync(path.join(withTitleDir, 'Severance - S01E02 - Half Loop.mkv'), 'v');

    const withTitle = buildDestinationPath({
      baseDir: tvRoot,
      mediaRoots: [tvRoot],
      mediaType: 'series',
      title: 'Severance',
      year: '2022',
      season: 2,
      episode: 1,
      episodeTitle: 'Hello, Ms. Cobel',
      originalFilename: 'sev.s02e01.mkv',
      useJellyfinNaming: true,
      smartNaming: true,
    });
    expect(withTitle.fullPath).toBe(
      path.join(tvRoot, 'Severance', 'Season 02', 'Severance - S02E01 - Hello, Ms. Cobel.mkv'),
    );

    // Generic fallback "Episode 2" is omitted cleanly instead of leaving ugly trailing dash
    const genericTitle = buildDestinationPath({
      baseDir: tvRoot,
      mediaRoots: [tvRoot],
      mediaType: 'series',
      title: 'Severance',
      year: '2022',
      season: 2,
      episode: 2,
      episodeTitle: 'Episode 2',
      originalFilename: 'sev.s02e02.mkv',
      useJellyfinNaming: true,
      smartNaming: true,
    });
    expect(genericTitle.fullPath).toBe(
      path.join(tvRoot, 'Severance', 'Season 02', 'Severance - S02E02.mkv'),
    );

    // 2) Dot-separated "Dark.S01E01.Secrets.mkv" in "S01" folder
    const dotDir = path.join(tvRoot, 'Dark', 'S01');
    mkdirSync(dotDir, { recursive: true });
    writeFileSync(path.join(dotDir, 'Dark.S01E01.Secrets.mkv'), 'v');
    writeFileSync(path.join(dotDir, 'Dark.S01E02.Lies.mkv'), 'v');

    const dotBuilt = buildDestinationPath({
      baseDir: path.join(tvRoot, 'Dark'),
      mediaRoots: [tvRoot],
      mediaType: 'series',
      title: 'Dark',
      season: 2,
      episode: 1,
      episodeTitle: 'Beginnings and Endings',
      originalFilename: 'dark.mkv',
      useJellyfinNaming: true,
      smartNaming: true,
    });
    expect(dotBuilt.fullPath).toBe(
      path.join(tvRoot, 'Dark', 'S02', 'Dark.S02E01.Beginnings.and.Endings.mkv'),
    );

    // 3) "Show - 2x10.mkv" in unpadded "Season 2" folder
    const xDir = path.join(tvRoot, 'Lost', 'Season 2');
    mkdirSync(xDir, { recursive: true });
    writeFileSync(path.join(xDir, 'Lost - 2x10.mp4'), 'v');
    writeFileSync(path.join(xDir, 'Lost - 2x11.mp4'), 'v');

    const xBuilt = buildDestinationPath({
      baseDir: path.join(tvRoot, 'Lost'),
      mediaRoots: [tvRoot],
      mediaType: 'series',
      title: 'Lost',
      season: 3,
      episode: 1,
      originalFilename: 'lost.mp4',
      useJellyfinNaming: true,
      smartNaming: true,
    });
    expect(xBuilt.fullPath).toBe(path.join(tvRoot, 'Lost', 'Season 3', 'Lost - 3x01.mp4'));
  });

  test('detects flat directories, episode-only numbering, Specials folder, and raw scene naming', () => {
    // 1) Flat directory without season folders
    const flatDir = path.join(tvRoot, 'Chernobyl');
    mkdirSync(flatDir, { recursive: true });
    writeFileSync(path.join(flatDir, 'Chernobyl s01e01.mkv'), 'v');
    writeFileSync(path.join(flatDir, 'Chernobyl s01e02.mkv'), 'v');

    const flatBuilt = buildDestinationPath({
      baseDir: flatDir,
      mediaRoots: [tvRoot],
      mediaType: 'series',
      title: 'Chernobyl',
      season: 1,
      episode: 3,
      originalFilename: 'ch.mkv',
      useJellyfinNaming: true,
      smartNaming: true,
    });
    expect(flatBuilt.fullPath).toBe(path.join(flatDir, 'Chernobyl s01e03.mkv'));
    expect(flatBuilt.detectedNaming?.seasonFolderPattern).toBe('flat');

    // 2) Episode-only naming inside season folder + Specials folder for season 0
    const animeShow = path.join(tvRoot, 'Frieren');
    mkdirSync(path.join(animeShow, 'Season 01'), { recursive: true });
    mkdirSync(path.join(animeShow, 'Specials'), { recursive: true });
    writeFileSync(path.join(animeShow, 'Season 01', 'Episode 01.mkv'), 'v');
    writeFileSync(path.join(animeShow, 'Season 01', 'Episode 02.mkv'), 'v');

    const epBuilt = buildDestinationPath({
      baseDir: animeShow,
      mediaRoots: [tvRoot],
      mediaType: 'series',
      title: 'Frieren',
      season: 2,
      episode: 5,
      originalFilename: 'frieren.mkv',
      useJellyfinNaming: true,
      smartNaming: true,
    });
    expect(epBuilt.fullPath).toBe(path.join(animeShow, 'Season 02', 'Episode 05.mkv'));

    const specialBuilt = buildDestinationPath({
      baseDir: animeShow,
      mediaRoots: [tvRoot],
      mediaType: 'series',
      title: 'Frieren',
      season: 0,
      episode: 1,
      originalFilename: 'frieren-sp1.mkv',
      useJellyfinNaming: true,
      smartNaming: true,
    });
    expect(specialBuilt.fullPath).toBe(path.join(animeShow, 'Specials', 'Episode 01.mkv'));

    // 3) Raw scene filenames inside Season 2 -> keeps original filename in Season 3
    const rawShow = path.join(tvRoot, 'Andor', 'Season 2');
    mkdirSync(rawShow, { recursive: true });
    writeFileSync(path.join(rawShow, 'Andor.S02E01.2160p.WEB-DL.DDP5.1.HEVC-FLUX.mkv'), 'v');
    writeFileSync(path.join(rawShow, 'Andor.S02E02.2160p.WEB-DL.DDP5.1.HEVC-FLUX.mkv'), 'v');

    const rawBuilt = buildDestinationPath({
      baseDir: path.join(tvRoot, 'Andor'),
      mediaRoots: [tvRoot],
      mediaType: 'series',
      title: 'Andor',
      season: 3,
      episode: 1,
      originalFilename: 'Andor.S03E01.2160p.WEB-DL.DDP5.1.HEVC-FLUX.mkv',
      useJellyfinNaming: true,
      smartNaming: true,
    });
    expect(rawBuilt.fullPath).toBe(
      path.join(tvRoot, 'Andor', 'Season 3', 'Andor.S03E01.2160p.WEB-DL.DDP5.1.HEVC-FLUX.mkv'),
    );
    expect(rawBuilt.detectedNaming?.style).toBe('raw');
  });

  test('respects consensus voting, ignores symlinks/.incomplete, and never escapes mediaRoots', () => {
    const showDir = path.join(tvRoot, 'Consensus Show', 'Season 01');
    mkdirSync(showDir, { recursive: true });
    writeFileSync(path.join(showDir, 'Consensus Show - S01E01.mkv'), 'v');
    writeFileSync(path.join(showDir, 'Consensus Show - S01E02.mkv'), 'v');
    writeFileSync(path.join(showDir, 'outlier.S01E03.1080p.WEB-DL.mkv'), 'v');

    const outsideFile = path.join(tempRoot, 'outside.mkv');
    writeFileSync(outsideFile, 'v');
    symlinkSync(outsideFile, path.join(showDir, 'Evil.S01E04.mkv'));

    const detected = detectSeriesNamingInDirectory({
      baseDir: path.join(tvRoot, 'Consensus Show'),
      mediaRoots: [tvRoot],
      title: 'Consensus Show',
    });
    expect(detected?.episodeStyle).toBe('sxe_token');
    expect(detected?.prefix).toBe('Consensus Show - ');
    expect(detected?.sampleCount).toBe(3);

    // Media root itself named "Season 02" must NOT climb outside mediaRoots
    const seasonNamedRoot = path.join(tempRoot, 'Season 02');
    mkdirSync(seasonNamedRoot, { recursive: true });
    writeFileSync(path.join(seasonNamedRoot, 'Show - S02E01.mkv'), 'v');
    const confined = buildDestinationPath({
      baseDir: seasonNamedRoot,
      mediaRoots: [seasonNamedRoot],
      mediaType: 'series',
      title: 'Show',
      season: 3,
      episode: 1,
      originalFilename: 'ep.mkv',
      useJellyfinNaming: true,
      smartNaming: true,
    });
    expect(confined.fullPath.startsWith(seasonNamedRoot)).toBe(true);
  });

  test('POST /api/files/preview-path returns detectedNaming when smartNaming is enabled and skips it when disabled', async () => {
    const runtime = createAppRuntime({
      config: loadConfig({
        MEDIA_ROOTS: tvRoot,
        COOKIE_SECURE: 'false',
      }),
      dbPath: ':memory:',
    });
    runtimes.push(runtime);
    const { app } = runtime;

    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'AdminPassword123!' }),
    });
    const adminCookie = extractCookie(setupRes);

    const existingDir = path.join(tvRoot, 'The Bear', 'Season 02');
    mkdirSync(existingDir, { recursive: true });
    writeFileSync(path.join(existingDir, 'The Bear S02E10.mkv'), 'v');

    const smartRes = await app.request('/api/files/preview-path', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        baseDir: tvRoot,
        mediaType: 'series',
        title: 'The Bear',
        year: '2022',
        season: 3,
        episode: 1,
        originalFilename: 'the.bear.s03e01.mkv',
        useJellyfinNaming: true,
        smartNaming: true,
      }),
    });
    expect(smartRes.status).toBe(200);
    const smartBody = (await smartRes.json()) as {
      resolvedPath: string;
      detectedNaming?: { sampleFilename: string; sampleCount: number; style: string };
    };
    expect(smartBody.resolvedPath).toBe(
      path.join(tvRoot, 'The Bear', 'Season 03', 'The Bear S03E01.mkv'),
    );
    expect(smartBody.detectedNaming?.sampleFilename).toBe('The Bear S02E10.mkv');
    expect(smartBody.detectedNaming?.sampleCount).toBe(1);

    // With smartNaming: false -> falls back to standard Jellyfin naming
    const standardRes = await app.request('/api/files/preview-path', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        baseDir: tvRoot,
        mediaType: 'series',
        title: 'The Bear',
        year: '2022',
        season: 3,
        episode: 1,
        originalFilename: 'the.bear.s03e01.mkv',
        useJellyfinNaming: true,
        smartNaming: false,
      }),
    });
    expect(standardRes.status).toBe(200);
    const standardBody = (await standardRes.json()) as {
      resolvedPath: string;
      detectedNaming?: unknown;
    };
    expect(standardBody.resolvedPath).toBe(
      path.join(tvRoot, 'The Bear (2022)', 'Season 03', 'The Bear - S03E01.mkv'),
    );
    expect(standardBody.detectedNaming).toBeUndefined();
  });
});
