import { describe, expect, test } from 'bun:test';
import { openDatabase } from '../src/db';
import { redactSecrets } from '../src/security/redact';
import { OpenSubtitlesProvider } from '../src/services/subtitles/opensubtitles';
import { SubtitleError } from '../src/services/subtitles/provider';
import { rankSubtitleCandidates } from '../src/services/subtitles/ranker';

function seedOpenSubtitlesSettings(
  db: ReturnType<typeof openDatabase>,
  values: Record<string, unknown>,
): void {
  const now = Date.now();
  for (const [key, value] of Object.entries(values)) {
    db.query(
      `INSERT INTO settings (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    ).run(key, JSON.stringify(value), now);
  }
}

describe('OpenSubtitlesProvider & Release-Token Ranker', () => {
  test('redactSecrets redacts Api-Key headers in text and JSON', () => {
    const sampleHeaderValue = ['sample', 'header', 'value'].join('-');
    expect(redactSecrets(`Api-Key: ${sampleHeaderValue}`)).toBe('Api-Key: [REDACTED]');
    expect(redactSecrets(`{"api-key":"${sampleHeaderValue}"}`)).toBe('{"api-key":"[REDACTED]"}');
  });

  test('rankSubtitleCandidates prefers matching release group, source, resolution, and codec', () => {
    const ranked = rankSubtitleCandidates(
      [
        {
          provider: 'opensubtitles',
          providerFileId: '101',
          fileName: 'Dune.2021.720p.HDTV.x264-OTHER.srt',
          release: 'Dune.2021.720p.HDTV.x264-OTHER',
          language: 'en',
          extension: '.srt',
          downloadCount: 5000,
          rating: 9,
          fromTrusted: true,
          hearingImpaired: false,
          foreignPartsOnly: false,
          aiTranslated: false,
          machineTranslated: false,
          fps: 23.976,
          uploader: 'alice',
        },
        {
          provider: 'opensubtitles',
          providerFileId: '102',
          fileName: 'Dune.2021.2160p.WEB-DL.x265-FLUX.srt',
          release: 'Dune.2021.2160p.WEB-DL.x265-FLUX',
          language: 'en',
          extension: '.srt',
          downloadCount: 250,
          rating: 7,
          fromTrusted: false,
          hearingImpaired: false,
          foreignPartsOnly: false,
          aiTranslated: false,
          machineTranslated: false,
          fps: 23.976,
          uploader: 'bob',
        },
      ],
      ['Dune.2021.2160p.WEB-DL.DDP5.1.Atmos.x265-FLUX.mkv', 'WEB-DL'],
    );

    expect(ranked[0]!.providerFileId).toBe('102');
    expect(ranked[0]!.bestMatch).toBe(true);
    expect(ranked[0]!.matchScore).toBeGreaterThan(ranked[1]!.matchScore);
    expect(ranked[1]!.bestMatch).toBe(false);
  });

  test('search uses IMDb params by default, omits query unless provided, supports series and matchImdb=false, and normalizes language codes', async () => {
    const db = openDatabase(':memory:');
    try {
      const mockKey = ['mock', 'os', 'key'].join('-');
      seedOpenSubtitlesSettings(db, {
        opensubtitlesApiKey: mockKey,
      });

      const requestedUrls: string[] = [];
      const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        requestedUrls.push(url);
        const headers = new Headers(init?.headers);
        expect(headers.get('api-key')).toBe(mockKey);
        expect(headers.get('user-agent')).toBe('bro-watch v1.0');

        return new Response(
          JSON.stringify({
            data: [
              {
                attributes: {
                  language: 'zh-CN',
                  release: 'Andor.S01E01.1080p.WEB-DL.x265-NTb',
                  download_count: 1200,
                  ratings: 8.5,
                  from_trusted: true,
                  hearing_impaired: false,
                  foreign_parts_only: false,
                  ai_translated: false,
                  machine_translated: false,
                  fps: 23.976,
                  uploader: { name: 'subber' },
                  files: [{ file_id: 9001, file_name: 'Andor.S01E01.zh-CN.srt' }],
                },
              },
              {
                attributes: {
                  language: 'en',
                  release: 'Andor.S01E01.720p.HDTV-LOL',
                  download_count: 4000,
                  ratings: 9,
                  from_trusted: false,
                  hearing_impaired: true,
                  foreign_parts_only: false,
                  ai_translated: false,
                  machine_translated: false,
                  fps: 23.976,
                  uploader: null,
                  files: [{ file_id: 9002, file_name: 'Andor.S01E01.en.srt' }],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }) as typeof fetch;

      const provider = new OpenSubtitlesProvider({ db, fetchFn: mockFetch });

      // Movie search by IMDb (leading zeros stripped; no query param sent even when videoFilename provided)
      const movieResults = await provider.search({
        mediaType: 'movie',
        imdbId: 'tt0133093',
        languages: ['en', 'zh-cn'],
        videoFilename: 'The.Matrix.1999.1080p.BluRay-SPARKS.mkv',
      });
      expect(movieResults).toHaveLength(2);
      expect(movieResults.some((r) => r.language === 'zh-cn')).toBe(true);
      const movieUrl = new URL(requestedUrls[0]!);
      expect(movieUrl.searchParams.get('imdb_id')).toBe('133093');
      expect(movieUrl.searchParams.get('languages')).toBe('en,zh-cn');
      expect(movieUrl.searchParams.has('query')).toBe(false);

      // Series episode search with parent_imdb_id + season_number + episode_number
      const seriesResults = await provider.search({
        mediaType: 'series',
        imdbId: 'tt9253284',
        season: 1,
        episode: 1,
        languages: ['en', 'zh-cn'],
        videoFilename: 'Andor.S01E01.1080p.WEB-DL.x265-NTb.mkv',
      });
      expect(seriesResults[0]!.providerFileId).toBe('9001');
      expect(seriesResults[0]!.bestMatch).toBe(true);
      const seriesUrl = new URL(requestedUrls[1]!);
      expect(seriesUrl.searchParams.get('parent_imdb_id')).toBe('9253284');
      expect(seriesUrl.searchParams.get('season_number')).toBe('1');
      expect(seriesUrl.searchParams.get('episode_number')).toBe('1');

      // Custom query with matchImdb: false omits IMDb params while preserving series season/episode
      await provider.search({
        mediaType: 'series',
        imdbId: 'tt9253284',
        season: 2,
        episode: 3,
        matchImdb: false,
        query: 'Andor',
        languages: ['en'],
      });
      const textUrl = new URL(requestedUrls[2]!);
      expect(textUrl.searchParams.has('parent_imdb_id')).toBe(false);
      expect(textUrl.searchParams.get('query')).toBe('Andor');
      expect(textUrl.searchParams.get('season_number')).toBe('2');
      expect(textUrl.searchParams.get('episode_number')).toBe('3');
    } finally {
      db.close();
    }
  });

  test('downloadFile caches JWT, refreshes once on 401, does not leak auth to CDN, and reports quota', async () => {
    const db = openDatabase(':memory:');
    try {
      const mockKey = ['mock', 'key', '1'].join('-');
      const mockPass = ['mock', 'pass', '1'].join('-');
      seedOpenSubtitlesSettings(db, {
        opensubtitlesApiKey: mockKey,
        opensubtitlesUsername: 'vipuser',
        opensubtitlesPassword: mockPass,
      });

      let loginCount = 0;
      let downloadEndpointCalls = 0;
      let cdnHeadersSeen: Headers | null = null;

      const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);

        if (url.endsWith('/login')) {
          loginCount += 1;
          return new Response(
            JSON.stringify({
              token: `jwt-token-${loginCount}`,
              base_url: 'vip-api.opensubtitles.com',
              user: { allowed_downloads: 1000, level: 'VIP Member' },
            }),
            { status: 200 },
          );
        }

        if (url === 'https://vip-api.opensubtitles.com/api/v1/download') {
          downloadEndpointCalls += 1;
          // Simulate expired token on the 2nd download call
          if (
            downloadEndpointCalls === 2 &&
            headers.get('authorization') === 'Bearer jwt-token-1'
          ) {
            return new Response('Token expired', { status: 401 });
          }
          return new Response(
            JSON.stringify({
              link: 'https://cdn.opensubtitles.com/files/sub-123.srt',
              file_name: 'Dune.2021.en.srt',
              remaining: 998,
              reset_time_utc: '2026-12-26T00:00:00Z',
            }),
            { status: 200 },
          );
        }

        if (url === 'https://cdn.opensubtitles.com/files/sub-123.srt') {
          cdnHeadersSeen = headers;
          return new Response('1\n00:00:01,000 --> 00:00:02,000\nHello\n', { status: 200 });
        }

        return new Response('Not found', { status: 404 });
      }) as typeof fetch;

      const provider = new OpenSubtitlesProvider({ db, fetchFn: mockFetch });

      const first = await provider.downloadFile('12345');
      expect(loginCount).toBe(1);
      expect(first.extension).toBe('.srt');
      expect(first.bytes.toString('utf8')).toContain('Hello');
      expect(first.quota.remaining).toBe(998);
      expect(first.quota.resetTimeUtc).toBe('2026-12-26T00:00:00Z');
      // CDN fetch must NEVER receive Api-Key or Authorization
      expect(cdnHeadersSeen!.get('api-key')).toBeNull();
      expect(cdnHeadersSeen!.get('authorization')).toBeNull();

      // Second call gets 401 on cached token -> refreshes JWT once and succeeds
      const second = await provider.downloadFile('12346');
      expect(loginCount).toBe(2);
      expect(downloadEndpointCalls).toBe(3);
      expect(second.quota.remaining).toBe(998);
    } finally {
      db.close();
    }
  });

  test('enforces 10 MiB download cap, allowlisted extensions, 429 rate limit, and 406 quota exceeded', async () => {
    const db = openDatabase(':memory:');
    try {
      seedOpenSubtitlesSettings(db, { opensubtitlesApiKey: 'os-key-cap' });

      // 429 on search
      const rateLimitedProvider = new OpenSubtitlesProvider({
        db,
        fetchFn: (async () =>
          new Response('Too many requests', { status: 429 })) as unknown as typeof fetch,
      });
      await expect(
        rateLimitedProvider.search({ mediaType: 'movie', imdbId: 'tt1160419', languages: ['en'] }),
      ).rejects.toMatchObject({ code: 'OPENSUBTITLES_RATE_LIMITED', statusCode: 429 });

      // 406 quota exceeded on download
      const quotaProvider = new OpenSubtitlesProvider({
        db,
        fetchFn: (async () =>
          new Response(
            JSON.stringify({
              remaining: 0,
              reset_time_utc: '2026-12-26T00:00:00Z',
              message: 'Daily limit reached',
            }),
            { status: 406 },
          )) as unknown as typeof fetch,
      });
      await expect(quotaProvider.downloadFile('555')).rejects.toMatchObject({
        code: 'OPENSUBTITLES_QUOTA_EXCEEDED',
        statusCode: 406,
      });

      // Disallowed extension (.exe)
      const badExtProvider = new OpenSubtitlesProvider({
        db,
        fetchFn: (async () =>
          new Response(
            JSON.stringify({
              link: 'https://cdn.opensubtitles.com/files/bad.exe',
              file_name: 'bad.exe',
              remaining: 5,
            }),
            { status: 200 },
          )) as unknown as typeof fetch,
      });
      await expect(badExtProvider.downloadFile('556')).rejects.toMatchObject({
        code: 'DISALLOWED_SUBTITLE_EXTENSION',
        statusCode: 400,
      });

      // Oversized file exceeds cap (tested with 1024-byte custom cap)
      const oversizedProvider = new OpenSubtitlesProvider({
        db,
        maxDownloadBytes: 1024,
        fetchFn: (async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.endsWith('/download')) {
            return new Response(
              JSON.stringify({
                link: 'https://cdn.opensubtitles.com/files/huge.srt',
                file_name: 'huge.srt',
                remaining: 5,
              }),
              { status: 200 },
            );
          }
          return new Response(Buffer.alloc(2048, 0x41), { status: 200 });
        }) as typeof fetch,
      });
      await expect(oversizedProvider.downloadFile('557')).rejects.toBeInstanceOf(SubtitleError);
      await expect(oversizedProvider.downloadFile('557')).rejects.toMatchObject({
        code: 'SUBTITLE_FILE_TOO_LARGE',
        statusCode: 400,
      });
    } finally {
      db.close();
    }
  });
});
