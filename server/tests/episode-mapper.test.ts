import { afterEach, describe, expect, test } from 'bun:test';
import { SESSION_COOKIE_NAME } from '../src/auth';
import { loadConfig } from '../src/config';
import { createAppRuntime, type AppRuntime } from '../src/index';
import {
  inferSubtitleLanguage,
  parseEpisodeFromFilename,
} from '../src/services/episode-mapper';

const runtimes: AppRuntime[] = [];

function makeRuntime(jellyfinFetch?: typeof fetch): AppRuntime {
  const runtime = createAppRuntime({
    config: loadConfig({
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'AdminPassword123!',
    }),
    dbPath: ':memory:',
    jellyfinFetch,
  });
  runtimes.push(runtime);
  return runtime;
}

async function loginAs(
  app: AppRuntime['app'],
  username: string,
  password: string,
): Promise<string> {
  const res = await app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  expect(res.status).toBe(200);
  const setCookie = res.headers.get('set-cookie') ?? '';
  const match = setCookie.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`));
  return `${SESSION_COOKIE_NAME}=${match![1]}`;
}

afterEach(() => {
  while (runtimes.length > 0) {
    runtimes.pop()?.close();
  }
});

describe('T01: Canonical Episode Mapper (R04, V02, V12, V13)', () => {
  test('parses Western, CJK, anime, and specials accurately including V12 regression fixtures', () => {
    // Western Tier 1
    expect(parseEpisodeFromFilename('Show.Name.S02E09.1080p.WEB-DL.mkv')).toMatchObject({
      season: 2,
      episode: 9,
      tier: 1,
    });
    expect(parseEpisodeFromFilename('Show.1x05.720p.mp4')).toMatchObject({
      season: 1,
      episode: 5,
      tier: 1,
    });

    // CJK Tier 1 & Tier 2
    expect(parseEpisodeFromFilename('[字幕组] 日剧 第2季 第03话 1080p.mp4')).toMatchObject({
      season: 2,
      episode: 3,
      tier: 1,
    });
    expect(parseEpisodeFromFilename('[SubGroup][Show] 第01集 1920x1080.mp4')).toMatchObject({
      season: null,
      episode: 1,
      tier: 2,
      isEpisodeOnly: true,
    });
    expect(parseEpisodeFromFilename('Show 第12話.mkv')).toMatchObject({
      season: null,
      episode: 12,
      tier: 2,
    });

    // V12 regression #1: 1920x1080 must NOT be parsed as S20E1080
    expect(parseEpisodeFromFilename('Show.1920x1080.E03.mp4')).toMatchObject({
      season: null,
      episode: 3,
      tier: 2,
    });
    expect(parseEpisodeFromFilename('Movie.3840x2160.1280x720.EP07.mkv')).toMatchObject({
      season: null,
      episode: 7,
      tier: 2,
    });

    // V12 regression #2: title word "Special" must NOT beat explicit E02
    expect(parseEpisodeFromFilename('Special.Ops.Lioness.E02.mkv')).toMatchObject({
      season: null,
      episode: 2,
      tier: 2,
    });

    // Specials Tier 3
    expect(parseEpisodeFromFilename('Anime.SP02.1080p.mkv')).toMatchObject({
      season: 0,
      episode: 2,
      tier: 3,
    });
    expect(parseEpisodeFromFilename('Anime.OVA.mkv')).toMatchObject({
      season: 0,
      episode: 1,
      tier: 3,
    });
    expect(parseEpisodeFromFilename('Drama.Special.03.mp4')).toMatchObject({
      season: 0,
      episode: 3,
      tier: 3,
    });

    // V12 regression #3: [2025][Show][01] skips year 2025 and extracts 01;
    // unpadded bit-depth bracket tags [8] and [10] are skipped even when sole candidate
    expect(parseEpisodeFromFilename('[2025][Show][01].mkv')).toMatchObject({
      season: null,
      episode: 1,
      tier: 4,
    });
    expect(parseEpisodeFromFilename('[Show][1080][264][04].mkv')).toMatchObject({
      season: null,
      episode: 4,
      tier: 4,
    });
    expect(parseEpisodeFromFilename('[SubGroup][Anime][08][1080p][10bit].mkv')).toMatchObject({
      season: null,
      episode: 8,
      tier: 4,
    });
    expect(parseEpisodeFromFilename('[SubGroup][Anime][10][01].mkv')).toMatchObject({
      season: null,
      episode: 1,
      tier: 4,
    });
    expect(parseEpisodeFromFilename('[Group] Show [8].mkv')).toBeNull();
    expect(parseEpisodeFromFilename('[Group] Show [10].mkv')).toBeNull();
    expect(parseEpisodeFromFilename('[Group] Show [10][1080p].mkv')).toBeNull();
    expect(parseEpisodeFromFilename('[SubGroup] Anime - 06v2 [1080p].mkv')).toMatchObject({
      season: null,
      episode: 6,
      tier: 4,
    });
    expect(parseEpisodeFromFilename('08.mp4')).toMatchObject({
      season: null,
      episode: 8,
      tier: 4,
    });
    expect(parseEpisodeFromFilename('01.chs.ass', { isSubtitle: true })).toMatchObject({
      season: null,
      episode: 1,
      tier: 4,
    });
  });

  test('infers subtitle languages with CJK and standard hints', () => {
    expect(inferSubtitleLanguage('Show.EP01.chs.ass')).toBe('zh-cn');
    expect(inferSubtitleLanguage('Show.EP01.简体.srt')).toBe('zh-cn');
    expect(inferSubtitleLanguage('Show.EP01.zh-tw.ass')).toBe('zh-tw');
    expect(inferSubtitleLanguage('Show.EP01.繁體.srt')).toBe('zh-tw');
    expect(inferSubtitleLanguage('Show.EP01.双语.ass')).toBe('zh');
    expect(inferSubtitleLanguage('Show.EP01.jpn.srt')).toBe('ja');
    expect(inferSubtitleLanguage('Show.EP01.eng.vtt')).toBe('en');
    expect(inferSubtitleLanguage('Show.EP01.srt', ['zh-cn', 'en'])).toBe('zh-cn');
  });

  test('POST /api/external/map-episodes queries JellyfinAvailabilityCache (V13), applies episodeOffset, keeps subtitles active on inLibrary episodes, and ignores uncategorized DB rows (V02)', async () => {
    let jellyfinCalls = 0;
    const mockJellyfinFetch: typeof fetch = (async (input: RequestInfo | URL) => {
      jellyfinCalls += 1;
      const url = String(input);
      if (url.includes('IncludeItemTypes=Movie,Series')) {
        return new Response(
          JSON.stringify({
            TotalRecordCount: 1,
            Items: [
              {
                Id: 'series-1',
                Type: 'Series',
                ProviderIds: { Imdb: 'tt1234567' },
                Tags: [],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('IncludeItemTypes=Episode')) {
        return new Response(
          JSON.stringify({
            TotalRecordCount: 1,
            Items: [
              {
                Id: 'ep-1',
                Type: 'Episode',
                ParentIndexNumber: 2,
                IndexNumber: 1,
                Tags: [],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    const { app, db } = makeRuntime(mockJellyfinFetch);
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    // Enable Jellyfin settings so server-side availability lookup runs
    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        jellyfinEnabled: true,
        jellyfinUrl: 'http://jellyfin.local:8096',
        jellyfinApiKey: 'jf-api-key-test',
      }),
    });

    // Seed downloads: one completed video for S02E02 and one uncategorized row for the same show (V02)
    const now = Date.now();
    db.query(
      `INSERT INTO downloads (
        media_type, imdb_id, title, season_key, episode_key, status,
        source_fingerprint_json, destination_root, destination_path, staging_dir,
        collision_policy, jellyfin_naming, created_at, updated_at
      ) VALUES
        ('series', 'tt1234567', 'Test Anime', 2, 2, 'completed', '{"provider":"openlist","fileRole":"video"}', '/tmp', '/tmp/ep2.mkv', '/tmp/.incomplete/1', 'error', 1, ?, ?),
        ('series', 'tt1234567', 'Test Anime', -1, -1, 'completed', '{"provider":"openlist","fileRole":"uncategorized","validationMode":"raw"}', '/tmp', '/tmp/README.txt', '/tmp/.incomplete/2', 'error', 1, ?, ?)`,
    ).run(now, now, now, now);

    const mapRes = await app.request('/api/external/map-episodes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'series',
        imdbId: 'tt1234567',
        seasonHint: 2,
        episodeOffset: 24,
        files: [
          { id: 'f1', filename: '[Sub][Show][25][1080p].mp4', sizeBytes: 1_000_000_000 },
          { id: 'f2', filename: '[Sub][Show][25].chs.ass', sizeBytes: 80_000 },
          { id: 'f3', filename: '[Sub][Show][26][1080p].mp4', sizeBytes: 1_000_000_000 },
          { id: 'f4', filename: '[Sub][Show][27][1080p].mp4', sizeBytes: 1_000_000_000 },
          { id: 'f5', filename: 'README.txt', sizeBytes: 128 },
        ],
        targetEpisodes: [
          { season: 2, episode: 1, requestItemId: 101 },
          { season: 2, episode: 2, requestItemId: 102 },
          { season: 2, episode: 3, requestItemId: 103 },
        ],
      }),
    });
    expect(mapRes.status).toBe(200);
    expect(jellyfinCalls).toBeGreaterThanOrEqual(2);

    const body = (await mapRes.json()) as {
      items: Array<{
        id: string;
        role: string;
        season: number | null;
        episode: number | null;
        rawParsedEpisode: number | null;
        subtitleLanguage: string | null;
        requestItemId: number | null;
        inLibrary: boolean;
        alreadyDownloaded: boolean;
        skipReason: string | null;
        action: string;
      }>;
    };

    const byId = new Map(body.items.map((item) => [item.id, item]));

    // f1: S02E01 (25 - 24 = 1), in Jellyfin library -> video skipped
    expect(byId.get('f1')).toMatchObject({
      role: 'video',
      season: 2,
      episode: 1,
      rawParsedEpisode: 25,
      requestItemId: 101,
      inLibrary: true,
      alreadyDownloaded: false,
      skipReason: 'in_library',
      action: 'remove',
    });

    // f2: S02E01 subtitle on inLibrary episode -> stays enabled (`action: 'download'`) per D15
    expect(byId.get('f2')).toMatchObject({
      role: 'subtitle',
      season: 2,
      episode: 1,
      subtitleLanguage: 'zh-cn',
      inLibrary: true,
      skipReason: null,
      action: 'download',
    });

    // f3: S02E02 (26 - 24 = 2), completed video in DB -> already_downloaded
    expect(byId.get('f3')).toMatchObject({
      role: 'video',
      season: 2,
      episode: 2,
      alreadyDownloaded: true,
      skipReason: 'already_downloaded',
      action: 'remove',
    });

    // f4: S02E03 (27 - 24 = 3), not in library, not downloaded -> download
    expect(byId.get('f4')).toMatchObject({
      role: 'video',
      season: 2,
      episode: 3,
      requestItemId: 103,
      inLibrary: false,
      alreadyDownloaded: false,
      skipReason: null,
      action: 'download',
    });

    // f5: README.txt -> uncategorized default remove
    expect(byId.get('f5')).toMatchObject({
      role: 'uncategorized',
      skipReason: 'uncategorized',
      action: 'remove',
    });

    // Movie duplicate check ignores uncategorized movie download (V02)
    db.query(
      `INSERT INTO downloads (
        media_type, imdb_id, title, season_key, episode_key, status,
        source_fingerprint_json, destination_root, destination_path, staging_dir,
        collision_policy, jellyfin_naming, created_at, updated_at
      ) VALUES (
        'movie', 'tt9999999', 'Bonus Movie', -1, -1, 'completed',
        '{"provider":"openlist","fileRole":"uncategorized","validationMode":"raw"}',
        '/tmp', '/tmp/Poster.jpg', '/tmp/.incomplete/3', 'error', 1, ?, ?
      )`,
    ).run(now, now);

    const movieRes = await app.request('/api/external/map-episodes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt9999999',
        files: [{ id: 'm1', filename: 'Bonus.Movie.2025.mkv', sizeBytes: 4_000_000_000 }],
      }),
    });
    expect(movieRes.status).toBe(200);
    const movieBody = (await movieRes.json()) as {
      items: Array<{ alreadyDownloaded: boolean; action: string; skipReason: string | null }>;
    };
    expect(movieBody.items[0]).toMatchObject({
      alreadyDownloaded: false,
      skipReason: null,
      action: 'download',
    });
  });
});
