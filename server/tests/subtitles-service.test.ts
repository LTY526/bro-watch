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
import { openDatabase, type EventJobRow } from '../src/db';
import {
  buildSubtitleFilename,
  scanExistingSidecarSubtitles,
} from '../src/services/subtitles/naming';
import type {
  SubtitleCandidateDTO,
  SubtitleDownloadResult,
  SubtitleProvider,
  SubtitleProviderTestResult,
  SubtitleQuotaInfo,
  SubtitleSearchQuery,
} from '../src/services/subtitles/provider';
import { SubtitlesService } from '../src/services/subtitles/service';
import {
  moveStagedSubtitleNextToVideoSync,
  writeSubtitleNextToVideoSync,
  writeSubtitleToStagingSync,
} from '../src/services/subtitles/staging';

function makeCandidate(overrides: Partial<SubtitleCandidateDTO> = {}): SubtitleCandidateDTO {
  return {
    provider: 'opensubtitles',
    providerFileId: '1001',
    fileName: 'Movie.2024.1080p.WEB-DL.en.srt',
    release: 'Movie.2024.1080p.WEB-DL',
    language: 'en',
    extension: '.srt',
    downloadCount: 500,
    rating: 8,
    fromTrusted: true,
    hearingImpaired: false,
    foreignPartsOnly: false,
    aiTranslated: false,
    machineTranslated: false,
    fps: 23.976,
    uploader: 'tester',
    matchScore: 85,
    bestMatch: true,
    ...overrides,
  };
}

class StubSubtitleProvider implements SubtitleProvider {
  public readonly id = 'opensubtitles';
  public searchCalls: SubtitleSearchQuery[] = [];
  public downloadCalls: string[] = [];
  public inFlightSearch = 0;
  public maxInFlightSearch = 0;
  public searchHandler?: (query: SubtitleSearchQuery) => Promise<SubtitleCandidateDTO[]>;
  public downloadHandler?: (fileId: string) => Promise<SubtitleDownloadResult>;
  public lastQuota: SubtitleQuotaInfo = { remaining: 19, resetTimeUtc: '2026-12-26T00:00:00Z' };

  async search(query: SubtitleSearchQuery): Promise<SubtitleCandidateDTO[]> {
    this.searchCalls.push(query);
    this.inFlightSearch += 1;
    this.maxInFlightSearch = Math.max(this.maxInFlightSearch, this.inFlightSearch);
    try {
      if (this.searchHandler) {
        return await this.searchHandler(query);
      }
      return [makeCandidate()];
    } finally {
      this.inFlightSearch -= 1;
    }
  }

  async downloadFile(fileId: string): Promise<SubtitleDownloadResult> {
    this.downloadCalls.push(fileId);
    if (this.downloadHandler) {
      return await this.downloadHandler(fileId);
    }
    return {
      provider: this.id,
      providerFileId: fileId,
      fileName: `sub-${fileId}.srt`,
      extension: '.srt',
      bytes: Buffer.from(`1\n00:00:01,000 --> 00:00:02,000\nSub ${fileId}\n`, 'utf8'),
      quota: this.lastQuota,
    };
  }

  async testConnection(): Promise<SubtitleProviderTestResult> {
    return { ok: true };
  }

  getLastKnownQuota(): SubtitleQuotaInfo {
    return { ...this.lastQuota };
  }
}

describe('SubtitlesService: Naming, Targets, Serialized No-Clobber Writes & Batch Match', () => {
  let tempRoot: string;
  let moviesRoot: string;
  let tvRoot: string;
  let outsideDir: string;

  beforeEach(() => {
    tempRoot = realpathSync(mkdtempSync(path.join(tmpdir(), 'bro-watch-subsvc-')));
    moviesRoot = path.join(tempRoot, 'movies');
    tvRoot = path.join(tempRoot, 'tv');
    outsideDir = path.join(tempRoot, 'outside');
    mkdirSync(moviesRoot, { recursive: true });
    mkdirSync(tvRoot, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test('buildSubtitleFilename enforces strict D02 format, D03 Jellyfin-safe suffixing, UTF-8 byte clamping, and validation', () => {
    expect(buildSubtitleFilename('Dune (2021)', 'EN', '.srt')).toBe('Dune (2021).en.srt');
    expect(buildSubtitleFilename('Dune (2021)', 'zh-CN', 'SRT')).toBe('Dune (2021).zh-cn.srt');
    expect(buildSubtitleFilename('Dune (2021)', 'zh-tw', '.ass', 2)).toBe(
      'Dune (2021).2.zh-tw.ass',
    );
    expect(buildSubtitleFilename('Dune (2021)', 'en', '.vtt', 3)).toBe('Dune (2021).3.en.vtt');

    // Clamp overly long UTF-8 stems cleanly while preserving .2.zh-cn.srt suffix
    const longStem = '电影'.repeat(120);
    const clamped = buildSubtitleFilename(longStem, 'zh-cn', '.srt', 2);
    expect(Buffer.byteLength(clamped, 'utf8')).toBeLessThanOrEqual(255);
    expect(clamped.endsWith('.2.zh-cn.srt')).toBe(true);

    // Reject invalid languages & disallowed extensions
    expect(() => buildSubtitleFilename('Movie', '../en', '.srt')).toThrow();
    expect(() => buildSubtitleFilename('Movie', 'en.forced', '.srt')).toThrow();
    expect(() => buildSubtitleFilename('Movie', 'en', '.mkv')).toThrow();
    expect(() => buildSubtitleFilename('Movie', 'en', '.srt', 1)).toThrow();
  });

  test('scanExistingSidecarSubtitles respects strict dot boundary and parses language tags', () => {
    const dir = path.join(tvRoot, 'Show (2024)', 'Season 01');
    mkdirSync(dir, { recursive: true });
    const ep1 = path.join(dir, 'Show - S01E01.mkv');
    writeFileSync(ep1, 'video');
    writeFileSync(path.join(dir, 'Show - S01E01.en.srt'), 'sub');
    writeFileSync(path.join(dir, 'Show - S01E01.2.zh-cn.ass'), 'sub');
    writeFileSync(path.join(dir, 'Show - S01E01.en.forced.srt'), 'sub');
    // Must NOT match S01E010 (prefix without dot boundary)
    writeFileSync(path.join(dir, 'Show - S01E010.en.srt'), 'sub');
    // Must ignore non-subtitle extensions
    writeFileSync(path.join(dir, 'Show - S01E01.nfo'), 'meta');

    const found = scanExistingSidecarSubtitles(ep1);
    expect(found).toEqual([
      { filename: 'Show - S01E01.2.zh-cn.ass', language: 'zh-cn', extension: '.ass' },
      { filename: 'Show - S01E01.en.forced.srt', language: 'en', extension: '.srt' },
      { filename: 'Show - S01E01.en.srt', language: 'en', extension: '.srt' },
    ]);
  });

  test('saveSubtitleForExistingVideo writes atomically with serialized suffixing, enqueues Jellyfin refresh, and rejects symlinks/traversal', async () => {
    const db = openDatabase(':memory:');
    try {
      const now = Date.now();
      db.query('INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)').run(
        'jellyfinEnabled',
        'true',
        now,
      );

      const movieDir = path.join(moviesRoot, 'Dune (2021)');
      mkdirSync(movieDir, { recursive: true });
      const movieFile = path.join(movieDir, 'Dune (2021).mkv');
      writeFileSync(movieFile, 'video');

      const provider = new StubSubtitleProvider();
      const service = new SubtitlesService({
        db,
        config: loadConfig({ MEDIA_ROOTS: `${moviesRoot},${tvRoot}` }),
        provider,
        jellyfinDebounceMs: 0,
      });

      // Concurrent same-language downloads must never clobber each other
      const [r1, r2, r3] = await Promise.all([
        service.saveSubtitleForExistingVideo({
          videoPath: movieFile,
          providerFileId: '1',
          language: 'EN',
        }),
        service.saveSubtitleForExistingVideo({
          videoPath: movieFile,
          providerFileId: '2',
          language: 'en',
        }),
        service.saveSubtitleForExistingVideo({
          videoPath: movieFile,
          providerFileId: '3',
          language: 'en',
        }),
      ]);

      const filenames = [r1.result.filename, r2.result.filename, r3.result.filename].sort();
      expect(filenames).toEqual([
        'Dune (2021).2.en.srt',
        'Dune (2021).3.en.srt',
        'Dune (2021).en.srt',
      ]);
      expect(readFileSync(r1.result.finalPath!, 'utf8')).toContain('Sub 1');
      expect(readFileSync(r2.result.finalPath!, 'utf8')).toContain('Sub 2');
      expect(readFileSync(r3.result.finalPath!, 'utf8')).toContain('Sub 3');

      // Coalesced Jellyfin refresh job enqueued
      const jobs = db
        .query<EventJobRow, []>("SELECT * FROM event_jobs WHERE event_type = 'jellyfin.refresh'")
        .all();
      expect(jobs.length).toBe(1);

      // Path traversal rejected
      await expect(
        service.saveSubtitleForExistingVideo({
          videoPath: `${moviesRoot}/../outside/evil.mkv`,
          providerFileId: '4',
          language: 'en',
        }),
      ).rejects.toMatchObject({ statusCode: 403 });

      // Symlink video rejected
      const outsideVideo = path.join(outsideDir, 'secret.mkv');
      writeFileSync(outsideVideo, 'secret');
      const symlinkVideo = path.join(movieDir, 'Link.mkv');
      symlinkSync(outsideVideo, symlinkVideo);
      await expect(
        service.saveSubtitleForExistingVideo({
          videoPath: symlinkVideo,
          providerFileId: '5',
          language: 'en',
        }),
      ).rejects.toMatchObject({ code: 'SYMLINK_ESCAPE', statusCode: 403 });

      // Symlink at subtitle target rejected
      const otherVideo = path.join(movieDir, 'Other.mkv');
      writeFileSync(otherVideo, 'video');
      const outsideTarget = path.join(outsideDir, 'clobber.srt');
      writeFileSync(outsideTarget, 'original');
      symlinkSync(outsideTarget, path.join(movieDir, 'Other.en.srt'));
      await expect(
        service.saveSubtitleForExistingVideo({
          videoPath: otherVideo,
          providerFileId: '6',
          language: 'en',
        }),
      ).rejects.toMatchObject({ code: 'SYMLINK_ESCAPE', statusCode: 403 });
      expect(readFileSync(outsideTarget, 'utf8')).toBe('original');
    } finally {
      db.close();
    }
  });

  test('getTargets merges active downloads, existing completed downloads, Jellyfin paths, excludes missing completed files, and degrades when Jellyfin fails', async () => {
    const db = openDatabase(':memory:');
    try {
      const now = Date.now();
      const ep1Dir = path.join(tvRoot, 'Andor (2022)', 'Season 01');
      mkdirSync(ep1Dir, { recursive: true });
      const ep1Path = path.join(ep1Dir, 'Andor - S01E01.mkv');
      const ep2Path = path.join(ep1Dir, 'Andor - S01E02.mkv');
      const ep3Path = path.join(ep1Dir, 'Andor - S01E03.mkv');
      const deletedPath = path.join(ep1Dir, 'Andor - S01E09.mkv');
      writeFileSync(ep1Path, 'video');
      writeFileSync(path.join(ep1Dir, 'Andor - S01E01.en.srt'), 'sub');
      writeFileSync(ep2Path, 'video');

      // Seed Jellyfin + OpenSubtitles settings
      for (const [k, v] of Object.entries({
        opensubtitlesApiKey: 'os-key',
        jellyfinUrl: 'http://jellyfin.local:8096',
        jellyfinApiKey: 'jf-key',
        libraryRoots: [{ id: 'tv', label: 'TV', containerPath: tvRoot, jellyfinPath: '/jf/tv' }],
      })) {
        db.query('INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)').run(
          k,
          JSON.stringify(v),
          now,
        );
      }

      // 1. Completed download on disk (also in Jellyfin -> should deduplicate and upgrade to 'jellyfin')
      db.query(
        `INSERT INTO downloads (
          media_type, imdb_id, title, season_key, episode_key, status,
          destination_root, destination_path, staging_dir, created_at, updated_at
        ) VALUES ('series', 'tt9253284', 'Andor', 1, 1, 'completed', ?, ?, ?, ?, ?)`,
      ).run(tvRoot, ep1Path, path.join(tvRoot, '.incomplete', '1'), now, now);

      // 2. Completed download whose file was deleted on disk -> MUST be excluded!
      db.query(
        `INSERT INTO downloads (
          media_type, imdb_id, title, season_key, episode_key, status,
          destination_root, destination_path, staging_dir, created_at, updated_at
        ) VALUES ('series', 'tt9253284', 'Andor', 1, 9, 'completed', ?, ?, ?, ?, ?)`,
      ).run(tvRoot, deletedPath, path.join(tvRoot, '.incomplete', '2'), now, now);

      // 3. Active download (ep3)
      db.query(
        `INSERT INTO downloads (
          media_type, imdb_id, title, season_key, episode_key, status,
          destination_root, destination_path, staging_dir, created_at, updated_at
        ) VALUES ('series', 'tt9253284', 'Andor', 1, 3, 'downloading', ?, ?, ?, ?, ?)`,
      ).run(tvRoot, ep3Path, path.join(tvRoot, '.incomplete', '3'), now, now);

      const jellyfinFetch = (async (input: RequestInfo | URL) => {
        const parsed = new URL(String(input));
        if (parsed.searchParams.get('ParentId') === 'series-1') {
          return new Response(
            JSON.stringify({
              Items: [
                {
                  Id: 'jf-ep1',
                  Type: 'Episode',
                  ParentIndexNumber: 1,
                  IndexNumber: 1,
                  Path: '/jf/tv/Andor (2022)/Season 01/Andor - S01E01.mkv',
                },
                {
                  Id: 'jf-ep2',
                  Type: 'Episode',
                  ParentIndexNumber: 1,
                  IndexNumber: 2,
                  Path: '/jf/tv/Andor (2022)/Season 01/Andor - S01E02.mkv',
                },
              ],
              TotalRecordCount: 2,
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            Items: [{ Id: 'series-1', Type: 'Series', ProviderIds: { Imdb: 'tt9253284' } }],
            TotalRecordCount: 1,
          }),
          { status: 200 },
        );
      }) as typeof fetch;

      const service = new SubtitlesService({
        db,
        config: loadConfig({ MEDIA_ROOTS: `${moviesRoot},${tvRoot}` }),
        provider: new StubSubtitleProvider(),
        jellyfinFetch,
      });

      const response = await service.getTargets('series', 'tt9253284');
      expect(response.hasConfiguredProvider).toBe(true);
      expect(response.jellyfinWarning).toBeUndefined();
      // Ep1 (deduped to jellyfin), Ep2 (jellyfin), Ep3 (downloading); deleted Ep9 excluded
      expect(response.targets).toHaveLength(3);
      expect(response.targets[0]).toMatchObject({
        season: 1,
        episode: 1,
        source: 'jellyfin',
        videoPath: ep1Path,
        existingSubtitles: [
          { filename: 'Andor - S01E01.en.srt', language: 'en', extension: '.srt' },
        ],
      });
      expect(response.targets[1]).toMatchObject({
        season: 1,
        episode: 2,
        source: 'jellyfin',
        videoPath: ep2Path,
      });
      expect(response.targets[2]).toMatchObject({
        season: 1,
        episode: 3,
        source: 'downloading',
        videoPath: ep3Path,
      });

      // Jellyfin unreachable degrades gracefully to local + downloading rows with warning
      const degradedService = new SubtitlesService({
        db,
        config: loadConfig({ MEDIA_ROOTS: `${moviesRoot},${tvRoot}` }),
        provider: new StubSubtitleProvider(),
        jellyfinFetch: (async () => {
          throw new Error('ECONNREFUSED');
        }) as unknown as typeof fetch,
      });
      const degraded = await degradedService.getTargets('series', 'tt9253284');
      expect(degraded.jellyfinWarning).toContain('ECONNREFUSED');
      expect(degraded.targets).toHaveLength(2);
      expect(degraded.targets.map((t) => t.episode)).toEqual([1, 3]);
      expect(degraded.targets[0]!.source).toBe('local');
    } finally {
      db.close();
    }
  });

  test('batchMatchSubtitles throttles concurrency to <= 2 and returns per-episode matches, alternatives, and quota', async () => {
    const db = openDatabase(':memory:');
    try {
      const provider = new StubSubtitleProvider();
      provider.searchHandler = async (query) => {
        await new Promise((resolve) => setTimeout(resolve, 15));
        if (query.episode === 3) {
          throw new Error('Transient timeout');
        }
        return [
          makeCandidate({
            providerFileId: `ep-${query.episode}-en`,
            language: 'en',
            release: `Show.S01E0${query.episode}.1080p.WEB-DL-FLUX`,
          }),
          makeCandidate({
            providerFileId: `ep-${query.episode}-zh`,
            language: 'zh-cn',
            release: `Show.S01E0${query.episode}.1080p.WEB-DL-FLUX`,
            bestMatch: false,
            matchScore: 80,
          }),
        ];
      };

      const service = new SubtitlesService({
        db,
        config: loadConfig({ MEDIA_ROOTS: `${moviesRoot},${tvRoot}` }),
        provider,
        batchConcurrency: 2,
        batchDelayMs: 0,
      });

      const result = await service.batchMatchSubtitles({
        imdbId: 'tt9253284',
        season: 1,
        languages: ['en', 'zh-cn'],
        releaseHint: '1080p.WEB-DL-FLUX',
        episodes: [
          { episode: 1, videoFilename: 'Show.S01E01.1080p.WEB-DL-FLUX.mkv' },
          { episode: 2, videoFilename: 'Show.S01E02.1080p.WEB-DL-FLUX.mkv' },
          { episode: 3, videoFilename: 'Show.S01E03.1080p.WEB-DL-FLUX.mkv' },
          { episode: 4, videoFilename: 'Show.S01E04.1080p.WEB-DL-FLUX.mkv' },
        ],
      });

      expect(provider.maxInFlightSearch).toBeLessThanOrEqual(2);
      expect(result.totalMatched).toBe(3);
      expect(result.quota.remaining).toBe(19);
      expect(result.results[0]!.matchedSubtitle?.providerFileId).toBe('ep-1-en');
      expect(result.results[0]!.matchedByLanguage['zh-cn']?.providerFileId).toBe('ep-1-zh');
      expect(result.results[2]!.matchedSubtitle).toBeNull();
      expect(result.results[2]!.error).toContain('Transient timeout');
      expect(existsSync(moviesRoot)).toBe(true);

      // Verify downloadSubtitlesBatch reflects updated provider quota after a 406 failure
      const movieFile = path.join(moviesRoot, 'QuotaTest.mkv');
      writeFileSync(movieFile, 'video');
      provider.downloadHandler = async (fileId) => {
        if (fileId === 'q2') {
          provider.lastQuota = { remaining: 0, resetTimeUtc: '2026-12-26T00:00:00Z' };
          throw new Error('Daily quota exceeded');
        }
        provider.lastQuota = { remaining: 1, resetTimeUtc: '2026-12-26T00:00:00Z' };
        return {
          provider: 'opensubtitles',
          providerFileId: fileId,
          fileName: `${fileId}.srt`,
          extension: '.srt',
          bytes: Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nHi\n', 'utf8'),
          quota: { ...provider.lastQuota },
        };
      };
      const batchDl = await service.downloadSubtitlesBatch([
        { providerFileId: 'q1', language: 'en', videoPath: movieFile },
        { providerFileId: 'q2', language: 'zh-cn', videoPath: movieFile },
      ]);
      expect(batchDl.results[0]!.status).toBe('saved');
      expect(batchDl.results[1]!.status).toBe('failed');
      expect(batchDl.quota.remaining).toBe(0);
    } finally {
      db.close();
    }
  });

  test('subtitle write and staged move fall back to rename when FUSE/rclone linkSync throws EOPNOTSUPP', () => {
    const movieDir = path.join(moviesRoot, 'Rclone Movie (2025)');
    mkdirSync(movieDir, { recursive: true });
    const videoPath = path.join(movieDir, 'Rclone Movie (2025).mkv');
    writeFileSync(videoPath, 'video');

    const eopnotsuppLink = () => {
      throw Object.assign(new Error('Operation not supported'), { code: 'EOPNOTSUPP' });
    };

    const written = writeSubtitleNextToVideoSync({
      videoPath,
      language: 'en',
      extension: '.srt',
      bytes: Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nDirect\n', 'utf8'),
      mediaRoots: [moviesRoot, tvRoot],
      fsOps: { linkSync: eopnotsuppLink },
    });
    expect(written.filename).toBe('Rclone Movie (2025).en.srt');
    expect(readFileSync(written.finalPath, 'utf8')).toContain('Direct');

    const stagedPath = writeSubtitleToStagingSync({
      mountRoot: moviesRoot,
      downloadId: 77,
      provider: 'opensubtitles',
      providerFileId: '9001',
      language: 'en',
      extension: '.srt',
      bytes: Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nStaged\n', 'utf8'),
      mediaRoots: [moviesRoot, tvRoot],
    });

    const moved = moveStagedSubtitleNextToVideoSync({
      stagedPath,
      finalVideoPath: videoPath,
      language: 'en',
      extension: '.srt',
      mediaRoots: [moviesRoot, tvRoot],
      fsOps: { linkSync: eopnotsuppLink },
    });
    expect(moved.filename).toBe('Rclone Movie (2025).2.en.srt');
    expect(readFileSync(moved.finalPath, 'utf8')).toContain('Staged');
    expect(existsSync(stagedPath)).toBe(false);
  });
});
