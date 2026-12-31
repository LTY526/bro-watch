import { afterEach, describe, expect, test } from 'bun:test';
import { SESSION_COOKIE_NAME } from '../src/auth';
import { loadConfig } from '../src/config';
import { createAppRuntime, type AppRuntime } from '../src/index';
import { getRawSettings } from '../src/routes/settings';
import type { FetchLike } from '../src/services/cinemeta';
import {
  AioStreamsService,
  fetchParsedStreams,
  matchSourceForRetry,
  normalizeManifestUrl,
  parseStreamMetadata,
  sanitizeProxyHeaders,
  type BatchMatchEpisodeResult,
  type ParsedStreamDTO,
  type SourceFingerprint,
} from '../src/services/aiostreams';

const runtimes: AppRuntime[] = [];

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...(headers ?? {}),
    },
  });
}

function makeRuntime(options?: {
  fetchFn?: FetchLike;
  aiostreamsService?: AioStreamsService;
}): AppRuntime {
  const runtime = createAppRuntime({
    config: loadConfig({
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'AdminPassword123!',
    }),
    dbPath: ':memory:',
    fetchFn: options?.fetchFn,
    aiostreamsService: options?.aiostreamsService,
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

describe('AIOStreams Manifest Normalization & Header Sanitization', () => {
  test('normalizes /manifest.json and base URLs while preserving path prefixes and query auth tokens', () => {
    const withManifest = normalizeManifestUrl(
      'https://addon.example.com/stremio/v2/secret-path-token/manifest.json?token=super_secret_q&mode=fast',
    );
    expect(withManifest.hostHint).toBe('addon.example.com');
    expect(withManifest.manifestUrl).toBe(
      'https://addon.example.com/stremio/v2/secret-path-token/manifest.json?token=super_secret_q&mode=fast',
    );
    expect(withManifest.buildStreamUrl('movie', 'tt1375666')).toBe(
      'https://addon.example.com/stremio/v2/secret-path-token/stream/movie/tt1375666.json?token=super_secret_q&mode=fast',
    );
    expect(withManifest.buildStreamUrl('series', 'tt0944947:1:2')).toBe(
      'https://addon.example.com/stremio/v2/secret-path-token/stream/series/tt0944947:1:2.json?token=super_secret_q&mode=fast',
    );

    // Base URL without /manifest.json (with trailing slash)
    const baseOnly = normalizeManifestUrl('http://127.0.0.1:3000/custom/prefix/?api_key=abc123');
    expect(baseOnly.hostHint).toBe('127.0.0.1:3000');
    expect(baseOnly.manifestUrl).toBe(
      'http://127.0.0.1:3000/custom/prefix/manifest.json?api_key=abc123',
    );
    expect(baseOnly.buildStreamUrl('movie', 'tt0133093')).toBe(
      'http://127.0.0.1:3000/custom/prefix/stream/movie/tt0133093.json?api_key=abc123',
    );

    // Rejects non-http(s) protocols and invalid URLs
    expect(() => normalizeManifestUrl('ftp://addon.example.com/manifest.json')).toThrow();
    expect(() => normalizeManifestUrl('file:///etc/passwd')).toThrow();
    expect(() => normalizeManifestUrl('javascript:alert(1)')).toThrow();
    expect(() => normalizeManifestUrl('not-a-url')).toThrow();
  });

  test('sanitizes proxyHeaders by rejecting CRLF, control characters, and hop-by-hop headers', () => {
    const result = sanitizeProxyHeaders({
      'User-Agent': 'BroWatch/1.0',
      Referer: 'https://media.example.com/watch',
      'X-Custom-Token': 'safe-value-123',
      Host: 'evil.example.com',
      Connection: 'keep-alive',
      'Keep-Alive': 'timeout=5',
      'Content-Length': '9999',
      'Transfer-Encoding': 'chunked',
      'Proxy-Authorization': 'Basic abc',
      Upgrade: 'h2c',
      'X-Injected-CRLF': 'ok\r\nX-Evil: injected',
      'X-Control-Char': 'bad\u0000value',
      'Bad Header Name': 'value',
    });

    expect(result.headers).toEqual({
      'User-Agent': 'BroWatch/1.0',
      Referer: 'https://media.example.com/watch',
      'X-Custom-Token': 'safe-value-123',
    });
    expect(result.rejectedHeaders).toContain('Host');
    expect(result.rejectedHeaders).toContain('Connection');
    expect(result.rejectedHeaders).toContain('Content-Length');
    expect(result.rejectedHeaders).toContain('Transfer-Encoding');
    expect(result.rejectedHeaders).toContain('X-Injected-CRLF');
    expect(result.rejectedHeaders).toContain('X-Control-Char');
    expect(result.rejectedHeaders).toContain('Bad Header Name');
  });
});

describe('AIOStreams Structured-First Parser', () => {
  test('prefers streamData -> behaviorHints -> text regex fallbacks and classifies cache status', () => {
    // 1. streamData takes precedence over behaviorHints and text
    const fromStreamData = parseStreamMetadata(
      {
        name: 'Slow 720p',
        description: 'Wrong.S01E01.720p.x264-WRONG.mkv\n500 MB',
        url: 'https://cdn.example.com/files/ep1.mkv?sig=abc',
        behaviorHints: {
          filename: 'Hint.S01E01.1080p.x264-HINT.mkv',
          videoSize: 2_000_000_000,
          bingeGroup: 'hint-group',
          proxyHeaders: {
            request: {
              Referer: 'https://cdn.example.com/',
              Host: 'spoofed.example.com',
              'X-Bad': 'val\r\nInjected: 1',
            },
          },
        },
        streamData: {
          type: 'http',
          filename: 'Show.S01E01.2160p.WEB-DL.DDP5.1.Atmos.DV.HDR.H.265-FLUX.mkv',
          size: 8_500_000_000,
          bingeGroup: 'aiostreams-matchingFile-flux',
          service: { name: 'Primary', cached: true },
          parsedFile: {
            resolution: '2160p',
            encode: 'HEVC',
            visualTags: ['DV', 'HDR10+'],
            audioTags: ['Atmos', 'DD+'],
            releaseGroup: 'FLUX',
            season: 1,
            episode: 1,
          },
        },
      },
      0,
    );

    expect(fromStreamData.playable).toBe(true);
    expect(fromStreamData.unsupportedReason).toBeNull();
    expect(fromStreamData.filename).toBe(
      'Show.S01E01.2160p.WEB-DL.DDP5.1.Atmos.DV.HDR.H.265-FLUX.mkv',
    );
    expect(fromStreamData.sizeBytes).toBe(8_500_000_000);
    expect(fromStreamData.resolution).toBe('2160p');
    expect(fromStreamData.codec).toBe('hevc');
    expect(fromStreamData.hdr).toEqual(['DV', 'HDR10+']);
    expect(fromStreamData.audio).toEqual(['Atmos', 'DD+']);
    expect(fromStreamData.releaseGroup).toBe('FLUX');
    expect(fromStreamData.bingeGroup).toBe('aiostreams-matchingFile-flux');
    expect(fromStreamData.cacheStatus).toBe('cached');
    expect(fromStreamData.proxyHeaders).toEqual({ Referer: 'https://cdn.example.com/' });
    expect(fromStreamData.rejectedHeaders).toContain('Host');
    expect(fromStreamData.rejectedHeaders).toContain('X-Bad');
    expect(fromStreamData.sourceFingerprint).toEqual({
      releaseGroup: 'FLUX',
      resolution: '2160p',
      codec: 'hevc',
      hdr: ['DV', 'HDR10+'],
      audio: ['Atmos', 'DD+'],
      sizeBytes: 8_500_000_000,
      bingeGroup: 'aiostreams-matchingFile-flux',
      filename: 'Show.S01E01.2160p.WEB-DL.DDP5.1.Atmos.DV.HDR.H.265-FLUX.mkv',
      cacheStatus: 'cached',
    });

    // 2. behaviorHints fallback when streamData absent
    const fromHints = parseStreamMetadata(
      {
        name: 'Addon ⚡ 1080p',
        description: '⏳ Uncached release',
        url: 'https://cdn.example.com/ep2.mkv',
        behaviorHints: {
          filename: 'Show.S01E02.1080p.BluRay.x264.DTS-HD.MA-NTb.mkv',
          videoSize: 4_200_000_000,
          bingeGroup: 'hints-ntb-1080p',
        },
      },
      1,
    );
    expect(fromHints.playable).toBe(true);
    expect(fromHints.filename).toBe('Show.S01E02.1080p.BluRay.x264.DTS-HD.MA-NTb.mkv');
    expect(fromHints.sizeBytes).toBe(4_200_000_000);
    expect(fromHints.resolution).toBe('1080p');
    expect(fromHints.codec).toBe('avc');
    expect(fromHints.releaseGroup).toBe('NTb');
    expect(fromHints.bingeGroup).toBe('hints-ntb-1080p');
    // Uncached text marker wins over generic lightning if explicit "Uncached" appears
    expect(fromHints.cacheStatus).toBe('uncached');

    // 3. Text/emoji-only fallback
    const fromText = parseStreamMetadata(
      {
        name: '⚡ 4K',
        description: '📄 Movie.2025.2160p.WEB-DL.HDR10.DDP5.1.H265-CMRG.mkv\n💾 14.5 GB',
        url: 'https://cdn.example.com/movie.mkv',
      },
      2,
    );
    expect(fromText.playable).toBe(true);
    expect(fromText.filename).toBe('Movie.2025.2160p.WEB-DL.HDR10.DDP5.1.H265-CMRG.mkv');
    expect(fromText.resolution).toBe('2160p');
    expect(fromText.codec).toBe('hevc');
    expect(fromText.hdr).toContain('HDR10');
    expect(fromText.audio).toContain('DD+');
    expect(fromText.releaseGroup).toBe('CMRG');
    expect(fromText.cacheStatus).toBe('cached');
    expect(fromText.sizeBytes).toBeGreaterThan(14_000_000_000);

    // 4. Unknown cache status when no markers exist
    const unknownCache = parseStreamMetadata(
      {
        name: 'Direct HTTP',
        description: 'Sample.2025.1080p.WEB-DL.mkv',
        url: 'https://cdn.example.com/sample.mkv',
      },
      3,
    );
    expect(unknownCache.cacheStatus).toBe('unknown');

    // 5. Audio channels, languages, and subtitles from structured parsedFile & text/emoji fallbacks
    const richStructured = parseStreamMetadata(
      {
        name: '⚡ 2160p',
        description: 'Movie.2024.2160p.BluRay.TrueHD.7.1.Atmos.Dual.Audio-GRP.mkv',
        url: 'https://cdn.example.com/rich.mkv',
        subtitles: [
          { id: 'en', lang: 'eng', url: 'https://cdn.example.com/en.srt' },
          { id: 'zh', lang: 'chi', url: 'https://cdn.example.com/zh.srt' },
        ],
        streamData: {
          filename: 'Movie.2024.2160p.BluRay.TrueHD.7.1.Atmos.Dual.Audio-GRP.mkv',
          service: { cached: true },
          parsedFile: {
            resolution: '2160p',
            audioTags: ['TrueHD', 'Atmos'],
            audioChannels: ['7.1'],
            languages: ['English', 'Japanese'],
            releaseGroup: 'GRP',
          },
        },
      },
      4,
    );
    expect(richStructured.audio).toEqual(['Atmos', 'TrueHD']);
    expect(richStructured.audioChannels).toEqual(['7.1']);
    expect(richStructured.languages).toEqual(['English', 'Japanese']);
    expect(richStructured.subtitles).toEqual(['English', 'Chinese']);

    // 6. Subtitle line languages do not bleed into audio languages
    const textWithSubLine = parseStreamMetadata(
      {
        name: '⚡ 1080p',
        description:
          'Anime.S01E01.1080p.WEB-DL.DDP5.1.JPN-SUBS.mkv\n🗣️ 🇯🇵 Japanese\n💬 English, Chinese, Spanish',
        url: 'https://cdn.example.com/anime.mkv',
      },
      5,
    );
    expect(textWithSubLine.audioChannels).toEqual(['5.1']);
    expect(textWithSubLine.languages).toEqual(['Japanese']);
    expect(textWithSubLine.subtitles).toEqual(['English', 'Chinese', 'Spanish']);
  });

  test('surfaces unsupported stream types, archives, invalid URLs, and error rows distinctly', () => {
    const infoHashRow = parseStreamMetadata(
      { name: 'InfoHash Entry', infoHash: 'abcdef1234567890' },
      0,
    );
    expect(infoHashRow.playable).toBe(false);
    expect(infoHashRow.unsupportedReason).toBe('infoHash');
    expect(infoHashRow.url).toBeNull();

    const nzbRow = parseStreamMetadata(
      { name: 'Usenet', nzbUrl: 'https://nzb.example.com/item.nzb' },
      1,
    );
    expect(nzbRow.playable).toBe(false);
    expect(nzbRow.unsupportedReason).toBe('nzb');
    expect(nzbRow.url).toBeNull();

    const ytRow = parseStreamMetadata({ name: 'Trailer', ytId: 'dQw4w9WgXcQ' }, 2);
    expect(ytRow.playable).toBe(false);
    expect(ytRow.unsupportedReason).toBe('youtube');
    expect(ytRow.url).toBeNull();

    const externalRow = parseStreamMetadata(
      { name: 'External', externalUrl: 'https://watch.example.com/title' },
      3,
    );
    expect(externalRow.playable).toBe(false);
    expect(externalRow.unsupportedReason).toBe('external');
    expect(externalRow.url).toBeNull();

    const archiveRow = parseStreamMetadata(
      {
        name: 'Archive Pack',
        url: 'https://cdn.example.com/downloads/season1.rar',
        behaviorHints: { filename: 'Season1.Pack.rar' },
      },
      4,
    );
    expect(archiveRow.playable).toBe(false);
    expect(archiveRow.unsupportedReason).toBe('archive');
    expect(archiveRow.url).toBeNull();

    const errorRow = parseStreamMetadata(
      {
        name: '⚠️ Addon Error',
        description: 'Upstream service timed out',
        streamData: { type: 'error', error: { title: 'Timeout', description: 'Timed out' } },
      },
      5,
    );
    expect(errorRow.playable).toBe(false);
    expect(errorRow.unsupportedReason).toBe('error_row');
    expect(errorRow.url).toBeNull();

    const infoOnlyRow = parseStreamMetadata(
      { name: 'ℹ️ Info', description: 'No direct streams matched filter' },
      6,
    );
    expect(infoOnlyRow.playable).toBe(false);
    expect(infoOnlyRow.unsupportedReason).toBe('error_row');

    const badUrlRow = parseStreamMetadata(
      { name: 'Bad URL', url: 'ftp://files.example.com/movie.mkv' },
      7,
    );
    expect(badUrlRow.playable).toBe(false);
    expect(badUrlRow.unsupportedReason).toBe('invalid_url');
    expect(badUrlRow.url).toBeNull();
  });
});

describe('AIOStreams Admin API Routes, Redaction, & RBAC', () => {
  test('enforces 401 unauthenticated and 403 for normal users on all AIOStreams endpoints', async () => {
    const { app } = makeRuntime();
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'viewer', password: 'ViewerPassword123!', role: 'user' }),
    });
    const userCookie = await loginAs(app, 'viewer', 'ViewerPassword123!');

    // Unauthenticated -> 401
    expect((await app.request('/api/settings/test-aiostreams', { method: 'POST' })).status).toBe(
      401,
    );
    expect((await app.request('/api/streams/movie/tt1375666')).status).toBe(401);
    expect((await app.request('/api/streams/batch-match', { method: 'POST' })).status).toBe(401);

    // Normal user -> 403
    expect(
      (
        await app.request('/api/settings/test-aiostreams', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: userCookie },
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(403);
    expect(
      (await app.request('/api/streams/movie/tt1375666', { headers: { Cookie: userCookie } }))
        .status,
    ).toBe(403);
    expect(
      (
        await app.request('/api/streams/batch-match', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: userCookie },
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(403);
  });

  test('test-aiostreams tests unsaved candidate without persisting, falls back to saved URL, and redacts secrets', async () => {
    const candidateSecretUrl =
      'https://candidate.example.com/secret-candidate-seg/manifest.json?token=cand_tok_999';
    const savedSecretUrl =
      'https://saved.example.com/secret-saved-seg/manifest.json?token=saved_tok_888';

    const fetchedUrls: string[] = [];
    const fetchFn = (async (input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      fetchedUrls.push(url);

      if (url.includes('candidate.example.com')) {
        return jsonResponse({
          id: 'org.aiostreams.candidate',
          name: 'Candidate AIOStreams',
          version: '2.5.0',
          resources: [{ name: 'stream', types: ['movie', 'series'] }, 'catalog'],
          types: ['movie', 'series'],
        });
      }
      if (url.includes('nostream.example.com')) {
        return jsonResponse({
          id: 'org.catalog.only',
          name: 'Catalog Only Addon',
          version: '1.0.0',
          resources: ['catalog', 'meta'],
        });
      }
      if (url.includes('fail.example.com')) {
        throw new Error(`ECONNREFUSED connecting to ${url}`);
      }
      if (url.includes('saved.example.com')) {
        return jsonResponse({
          id: 'org.aiostreams.saved',
          name: 'Saved AIOStreams',
          version: '2.6.1',
          resources: ['stream'],
        });
      }
      return jsonResponse({}, 404);
    }) as typeof fetch;

    const { app, db } = makeRuntime({ fetchFn });
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    // 1. Test candidate URL without persisting
    const candRes = await app.request('/api/settings/test-aiostreams', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ manifestUrl: candidateSecretUrl }),
    });
    expect(candRes.status).toBe(200);
    const candText = await candRes.text();
    expect(candText).not.toContain('secret-candidate-seg');
    expect(candText).not.toContain('cand_tok_999');

    const candBody = JSON.parse(candText) as {
      ok: boolean;
      addonName?: string;
      version?: string;
      hostHint: string;
      resources?: string[];
    };
    expect(candBody.ok).toBe(true);
    expect(candBody.addonName).toBe('Candidate AIOStreams');
    expect(candBody.version).toBe('2.5.0');
    expect(candBody.hostHint).toBe('candidate.example.com');
    expect(candBody.resources).toContain('stream');

    // Candidate MUST NOT have been persisted to settings
    expect(getRawSettings(db).aiostreamsManifestUrl).toBeNull();

    // 2. Manifest lacking stream resource -> ok: false
    const noStreamRes = await app.request('/api/settings/test-aiostreams', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ manifestUrl: 'https://nostream.example.com/manifest.json' }),
    });
    expect(noStreamRes.status).toBe(200);
    const noStreamBody = (await noStreamRes.json()) as { ok: boolean; error?: string };
    expect(noStreamBody.ok).toBe(false);
    expect(noStreamBody.error).toContain('stream');

    // 3. Upstream failure redacts candidate secret URL & query token
    const failUrl = 'https://fail.example.com/top-secret-path-1234/manifest.json?token=leak_me_not';
    const failRes = await app.request('/api/settings/test-aiostreams', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ manifestUrl: failUrl }),
    });
    expect(failRes.status).toBe(502);
    const failText = await failRes.text();
    expect(failText).not.toContain('top-secret-path-1234');
    expect(failText).not.toContain('leak_me_not');

    // 4. Save manifest via /api/settings, then test without candidate body
    const saveRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ aiostreamsManifestUrl: savedSecretUrl }),
    });
    expect(saveRes.status).toBe(200);

    const savedTestRes = await app.request('/api/settings/test-aiostreams', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({}),
    });
    expect(savedTestRes.status).toBe(200);
    const savedTestText = await savedTestRes.text();
    expect(savedTestText).not.toContain('secret-saved-seg');
    expect(savedTestText).not.toContain('saved_tok_888');
    const savedTestBody = JSON.parse(savedTestText) as {
      ok: boolean;
      addonName?: string;
      hostHint: string;
    };
    expect(savedTestBody.ok).toBe(true);
    expect(savedTestBody.addonName).toBe('Saved AIOStreams');
    expect(savedTestBody.hostHint).toBe('saved.example.com');
    expect(fetchedUrls).toContain(savedSecretUrl);
  });

  test('GET /api/streams/:type/:id validates params, enforces size cap & redaction, and returns parsed streams', async () => {
    const manifestUrl =
      'https://streams.example.com/secret-cfg-9876/manifest.json?token=tok_xyz789';
    const fetchFn = (async (input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (url.includes('/stream/movie/tt9999000.json')) {
        // Oversized response > maxResponseBytes
        return new Response('x'.repeat(2048), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Content-Length': '2048' },
        });
      }
      if (url.includes('/stream/movie/tt9999500.json')) {
        throw new Error(`Network error fetching ${url}`);
      }
      if (url.includes('/stream/movie/tt1375666.json?token=tok_xyz789')) {
        return jsonResponse({
          streams: [
            {
              name: '⚡ 4K',
              url: 'https://cdn.example.com/inception.mkv',
              streamData: {
                filename: 'Inception.2010.2160p.BluRay.REMUX.HEVC.Atmos-FGT.mkv',
                size: 52_000_000_000,
                service: { cached: true },
                parsedFile: {
                  resolution: '2160p',
                  codec: 'HEVC',
                  audioTags: ['Atmos'],
                  releaseGroup: 'FGT',
                },
              },
            },
            {
              name: 'InfoHash Fallback',
              infoHash: '1234567890abcdef',
            },
          ],
        });
      }
      return jsonResponse({ streams: [] });
    }) as typeof fetch;

    const service = new AioStreamsService({
      fetchFn,
      maxResponseBytes: 1024,
      timeoutMs: 2000,
    });
    const { app } = makeRuntime({ aiostreamsService: service });
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    // Before configuring manifest -> 400
    const unconfigured = await app.request('/api/streams/movie/tt1375666', {
      headers: { Cookie: adminCookie },
    });
    expect(unconfigured.status).toBe(400);

    // Configure manifest
    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ aiostreamsManifestUrl: manifestUrl }),
    });

    // Validation errors
    expect(
      (await app.request('/api/streams/movie/tt1375666:1:1', { headers: { Cookie: adminCookie } }))
        .status,
    ).toBe(400);
    expect(
      (await app.request('/api/streams/series/tt0944947', { headers: { Cookie: adminCookie } }))
        .status,
    ).toBe(400);
    expect(
      (await app.request('/api/streams/anime/tt1375666', { headers: { Cookie: adminCookie } }))
        .status,
    ).toBe(400);

    // Valid fetch
    const okRes = await app.request('/api/streams/movie/tt1375666', {
      headers: { Cookie: adminCookie },
    });
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as { streams: ParsedStreamDTO[] };
    expect(okBody.streams).toHaveLength(2);
    expect(okBody.streams[0]?.playable).toBe(true);
    expect(okBody.streams[0]?.releaseGroup).toBe('FGT');
    expect(okBody.streams[1]?.playable).toBe(false);
    expect(okBody.streams[1]?.unsupportedReason).toBe('infoHash');

    // Oversized response rejected cleanly with 502 and zero secret leak
    const oversized = await app.request('/api/streams/movie/tt9999000', {
      headers: { Cookie: adminCookie },
    });
    expect(oversized.status).toBe(502);
    const oversizedText = await oversized.text();
    expect(oversizedText).not.toContain('secret-cfg-9876');
    expect(oversizedText).not.toContain('tok_xyz789');

    // Upstream network error redacted
    const errRes = await app.request('/api/streams/movie/tt9999500', {
      headers: { Cookie: adminCookie },
    });
    expect(errRes.status).toBe(502);
    const errText = await errRes.text();
    expect(errText).not.toContain('secret-cfg-9876');
    expect(errText).not.toContain('tok_xyz789');
  });
});

describe('Per-Season Corroborated Batch Matcher & Retry Helper', () => {
  const anchorFingerprint: SourceFingerprint = {
    releaseGroup: 'FLUX',
    resolution: '2160p',
    codec: 'hevc',
    hdr: ['DV', 'HDR10'],
    audio: ['Atmos', 'DD+'],
    sizeBytes: 6_200_000_000,
    bingeGroup: 'aio-bg-shared-01',
    filename: 'Show.S01E01.2160p.WEB-DL.DDP5.1.Atmos.DV.HDR.H.265-FLUX.mkv',
    cacheStatus: 'cached',
  };

  test('matches corroborated matchingFile as high, downgrades matchingIndex/firstFile collisions, hard-rejects multi-episode ranges, bounds concurrency to 4, and isolates per-episode errors', async () => {
    const manifestUrl = 'https://batch.example.com/secret-batch-token/manifest.json?key=k999';
    let inFlight = 0;
    let maxInFlight = 0;

    const fetchFn = (async (input: string | URL | Request) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;

      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      // Episode 2: matchingFile true corroborated high match alongside decoy
      if (url.includes('/tt0903747:1:2.json')) {
        return jsonResponse({
          streams: [
            {
              name: 'Decoy 1080p',
              url: 'https://cdn.example.com/s1e2-decoy.mkv',
              streamData: {
                filename: 'Show.S01E02.1080p.WEB-DL.H264-OTHER.mkv',
                size: 1_800_000_000,
                service: { cached: true },
                bingeGroup: 'aio-bg-other',
                parsedFile: {
                  resolution: '1080p',
                  codec: 'AVC',
                  releaseGroup: 'OTHER',
                  season: 1,
                  episode: 2,
                },
              },
            },
            {
              name: 'True Match',
              url: 'https://cdn.example.com/s1e2-flux.mkv',
              streamData: {
                filename: 'Show.S01E02.2160p.WEB-DL.DDP5.1.Atmos.DV.HDR.H.265-FLUX.mkv',
                size: 6_050_000_000,
                service: { cached: true },
                bingeGroup: 'aio-bg-shared-01',
                parsedFile: {
                  resolution: '2160p',
                  codec: 'HEVC',
                  visualTags: ['DV', 'HDR10'],
                  audioTags: ['Atmos', 'DD+'],
                  releaseGroup: 'FLUX',
                  season: 1,
                  episode: 2,
                },
              },
            },
          ],
        });
      }

      // Episode 3: matchingIndex / firstFile FALSE POSITIVE (identical bingeGroup, conflicting releaseGroup & resolution!)
      if (url.includes('/tt0903747:1:3.json')) {
        return jsonResponse({
          streams: [
            {
              name: 'Binge Collision Wrong Release',
              url: 'https://cdn.example.com/s1e3-collision.mkv',
              streamData: {
                filename: 'Show.S01E03.1080p.WEB-DL.H264-YIFY.mkv',
                size: 1_100_000_000,
                service: { cached: true },
                bingeGroup: 'aio-bg-shared-01', // SAME bingeGroup!
                parsedFile: {
                  resolution: '1080p',
                  codec: 'AVC',
                  releaseGroup: 'YIFY',
                  season: 1,
                  episode: 3,
                },
              },
            },
          ],
        });
      }

      // Episode 4: SAME bingeGroup & resolution, but DIFFERENT releaseGroup (must NOT score high!)
      if (url.includes('/tt0903747:1:4.json')) {
        return jsonResponse({
          streams: [
            {
              name: 'Same Res Different Group',
              url: 'https://cdn.example.com/s1e4-ntb.mkv',
              streamData: {
                filename: 'Show.S01E04.2160p.WEB-DL.DDP5.1.Atmos.DV.HDR.H.265-NTb.mkv',
                size: 6_100_000_000,
                service: { cached: true },
                bingeGroup: 'aio-bg-shared-01',
                parsedFile: {
                  resolution: '2160p',
                  codec: 'HEVC',
                  visualTags: ['DV', 'HDR10'],
                  audioTags: ['Atmos', 'DD+'],
                  releaseGroup: 'NTb',
                  season: 1,
                  episode: 4,
                },
              },
            },
          ],
        });
      }

      // Episode 5: Multi-episode pack ranges & wrong season/episode -> HARD REJECTED!
      if (url.includes('/tt0903747:1:5.json')) {
        return jsonResponse({
          streams: [
            {
              name: 'Range Dash Pack',
              url: 'https://cdn.example.com/s1e5-e6.mkv',
              streamData: {
                filename: 'Show.S01E05-E06.2160p.WEB-DL.H.265-FLUX.mkv',
                size: 12_000_000_000,
                service: { cached: true },
                bingeGroup: 'aio-bg-shared-01',
                parsedFile: {
                  resolution: '2160p',
                  codec: 'HEVC',
                  releaseGroup: 'FLUX',
                  season: 1,
                  episodes: [5, 6],
                },
              },
            },
            {
              name: 'Double Episode Concat',
              url: 'https://cdn.example.com/s1e5e6.mkv',
              behaviorHints: {
                filename: 'Show.S01E05E06.2160p.WEB-DL.H.265-FLUX.mkv',
                videoSize: 12_000_000_000,
                bingeGroup: 'aio-bg-shared-01',
              },
            },
            {
              name: 'Wrong Season',
              url: 'https://cdn.example.com/s2e5.mkv',
              behaviorHints: {
                filename: 'Show.S02E05.2160p.WEB-DL.H.265-FLUX.mkv',
                videoSize: 6_000_000_000,
                bingeGroup: 'aio-bg-shared-01',
              },
            },
            {
              name: 'Wrong Episode Same Season',
              url: 'https://cdn.example.com/s1e9.mkv',
              behaviorHints: {
                filename: 'Show.S01E09.2160p.WEB-DL.H.265-FLUX.mkv',
                videoSize: 6_000_000_000,
                bingeGroup: 'aio-bg-shared-01',
              },
            },
          ],
        });
      }

      // Episode 6: Isolated upstream failure (leaks secret URL in error message -> must be redacted)
      if (url.includes('/tt0903747:1:6.json')) {
        throw new Error(`Upstream 500 for ${url}`);
      }

      // Episode 7: bingeGroup 'off' (null) but corroborated release fingerprint -> high
      if (url.includes('/tt0903747:1:7.json')) {
        return jsonResponse({
          streams: [
            {
              name: 'No BingeGroup Corroborated',
              url: 'https://cdn.example.com/s1e7-flux.mkv',
              streamData: {
                filename: 'Show.S01E07.2160p.WEB-DL.DDP5.1.Atmos.DV.HDR.H.265-FLUX.mkv',
                size: 6_300_000_000,
                service: { cached: true },
                parsedFile: {
                  resolution: '2160p',
                  codec: 'HEVC',
                  visualTags: ['DV', 'HDR10'],
                  audioTags: ['Atmos', 'DD+'],
                  releaseGroup: 'FLUX',
                  season: 1,
                  episode: 7,
                },
              },
            },
          ],
        });
      }

      // Episode 8 & 9: extra episodes to test bounded concurrency (8 total targets)
      const epMatch = url.match(/:1:(\d+)\.json/);
      const epNum = Number(epMatch?.[1] ?? 8);
      return jsonResponse({
        streams: [
          {
            name: `Match E${epNum}`,
            url: `https://cdn.example.com/s1e${epNum}-flux.mkv`,
            streamData: {
              filename: `Show.S01E0${epNum}.2160p.WEB-DL.H.265-FLUX.mkv`,
              size: 6_150_000_000,
              service: { cached: true },
              bingeGroup: 'aio-bg-shared-01',
              parsedFile: {
                resolution: '2160p',
                codec: 'HEVC',
                releaseGroup: 'FLUX',
                season: 1,
                episode: epNum,
              },
            },
          },
        ],
      });
    }) as typeof fetch;

    const { app } = makeRuntime({ fetchFn });
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ aiostreamsManifestUrl: manifestUrl }),
    });

    const res = await app.request('/api/streams/batch-match', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        imdbId: 'tt0903747',
        season: 1,
        anchorEpisode: 1,
        anchorFingerprint,
        anchorBingeGroup: 'aio-bg-shared-01',
        targetEpisodes: [2, 3, 4, 5, 6, 7, 8, 9],
        preferCached: true,
      }),
    });

    expect(res.status).toBe(200);
    const rawText = await res.text();
    expect(rawText).not.toContain('secret-batch-token');
    expect(rawText).not.toContain('k999');

    const body = JSON.parse(rawText) as { results: BatchMatchEpisodeResult[] };
    expect(body.results).toHaveLength(8);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(maxInFlight).toBeGreaterThanOrEqual(2);

    const byEp = new Map(body.results.map((r) => [r.episode, r]));

    // Ep 2: corroborated matchingFile -> high
    expect(byEp.get(2)?.confidence).toBe('high');
    expect(byEp.get(2)?.matchedStream?.url).toBe('https://cdn.example.com/s1e2-flux.mkv');
    expect(byEp.get(2)?.alternatives).toHaveLength(1);

    // Ep 3: matchingIndex/firstFile bingeGroup collision (diff releaseGroup + diff resolution) -> NOT high (none)
    expect(byEp.get(3)?.confidence).toBe('none');
    expect(byEp.get(3)?.matchedStream).toBeNull();
    expect(byEp.get(3)?.alternatives).toHaveLength(1);

    // Ep 4: same bingeGroup + resolution, but conflicting releaseGroup -> downgraded (NEVER high)
    expect(byEp.get(4)?.confidence).not.toBe('high');

    // Ep 5: multi-episode ranges and wrong season -> hard rejected
    expect(byEp.get(5)?.confidence).toBe('none');
    expect(byEp.get(5)?.matchedStream).toBeNull();

    // Ep 6: isolated fetch failure with redacted error
    expect(byEp.get(6)?.confidence).toBe('none');
    expect(byEp.get(6)?.matchedStream).toBeNull();
    expect(byEp.get(6)?.error).toBeDefined();
    expect(byEp.get(6)?.error).not.toContain('secret-batch-token');

    // Ep 7: bingeGroup off, strong corroborated fingerprint -> high
    expect(byEp.get(7)?.confidence).toBe('high');
    expect(byEp.get(7)?.matchedStream?.url).toBe('https://cdn.example.com/s1e7-flux.mkv');

    // Ep 8 & 9: succeeded cleanly
    expect(byEp.get(8)?.confidence).toBe('high');
    expect(byEp.get(9)?.confidence).toBe('high');
  });

  test('exports fetchParsedStreams and matchSourceForRetry for fresh URL re-fetch', async () => {
    const manifestUrl = 'https://retry.example.com/addon/manifest.json?token=retry_tok';
    const fetchFn = (async (input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/stream/series/tt0903747:1:2.json')) {
        return jsonResponse({
          streams: [
            {
              name: 'Wrong Episode Range',
              url: 'https://cdn.example.com/range.mkv',
              behaviorHints: { filename: 'Show.S01E02-E03.2160p.WEB-DL.H265-FLUX.mkv' },
            },
            {
              name: 'Fresh Signed URL',
              url: 'https://cdn.example.com/fresh-signed-ep2.mkv?exp=999999',
              streamData: {
                filename: 'Show.S01E02.2160p.WEB-DL.DDP5.1.Atmos.DV.HDR.H.265-FLUX.mkv',
                size: 6_100_000_000,
                service: { cached: true },
                bingeGroup: 'aio-bg-shared-01',
                parsedFile: {
                  resolution: '2160p',
                  codec: 'HEVC',
                  visualTags: ['DV', 'HDR10'],
                  audioTags: ['Atmos', 'DD+'],
                  releaseGroup: 'FLUX',
                  season: 1,
                  episode: 2,
                },
              },
            },
          ],
        });
      }
      return jsonResponse({ streams: [] });
    }) as typeof fetch;

    const parsed = await fetchParsedStreams(manifestUrl, 'series', 'tt0903747:1:2', { fetchFn });
    expect(parsed).toHaveLength(2);

    const retryResult = await matchSourceForRetry({
      manifestUrl,
      type: 'series',
      stremioId: 'tt0903747:1:2',
      fingerprint: anchorFingerprint,
      preferCached: true,
      fetchFn,
    });
    expect(retryResult.confidence).toBe('high');
    expect(retryResult.matchedStream?.url).toBe(
      'https://cdn.example.com/fresh-signed-ep2.mkv?exp=999999',
    );

    // Uncached-only candidate is capped at medium when preferCached is true
    const uncachedFetch: FetchLike = async () =>
      jsonResponse({
        streams: [
          {
            name: 'Uncached Exact Match',
            url: 'https://cdn.example.com/uncached-movie.mkv',
            streamData: {
              filename: 'Movie.2025.2160p.WEB-DL.DDP5.1.Atmos.DV.HDR.H.265-FLUX.mkv',
              size: 6_150_000_000,
              service: { cached: false },
              bingeGroup: 'aio-bg-shared-01',
              parsedFile: {
                resolution: '2160p',
                codec: 'HEVC',
                visualTags: ['DV', 'HDR10'],
                audioTags: ['Atmos', 'DD+'],
                releaseGroup: 'FLUX',
              },
            },
          },
        ],
      });

    const movieRetry = await matchSourceForRetry({
      manifestUrl,
      type: 'movie',
      stremioId: 'tt1375666',
      fingerprint: anchorFingerprint,
      preferCached: true,
      fetchFn: uncachedFetch,
    });
    expect(movieRetry.confidence).toBe('medium');
    expect(movieRetry.matchedStream?.cacheStatus).toBe('uncached');
  });

  test('matchSeasonBatch backs off and retries cleanly when upstream returns HTTP 429', async () => {
    const attemptsByEp = new Map<string, number>();
    const mockFetch = (async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const match = /tt1234567:2:(\d+)\.json/.exec(url);
      const ep = match?.[1] ?? '0';
      const count = (attemptsByEp.get(ep) ?? 0) + 1;
      attemptsByEp.set(ep, count);

      if (ep === '1' && count === 1) {
        return new Response('Too Many Requests', {
          status: 429,
          headers: { 'Retry-After': '0' },
        });
      }

      return new Response(
        JSON.stringify({
          streams: [
            {
              name: '[TB+] Torrentio 1080p',
              title: `Show.S02E0${ep}.1080p.WEB-DL.x265-GROUP.mkv\n💾 1.2 GB`,
              url: `https://torrentio.strem.fun/resolve/torbox/key/hash/ep${ep}.mkv`,
              behaviorHints: {
                filename: `Show.S02E0${ep}.1080p.WEB-DL.x265-GROUP.mkv`,
                videoSize: 1_200_000_000,
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const service = new AioStreamsService({
      fetchFn: mockFetch,
      batchConcurrency: 2,
      maxRateLimitRetries: 2,
      rateLimitBaseBackoffMs: 20,
      rateLimitMaxBackoffMs: 100,
    });

    const results = await service.matchSeasonBatch('https://aiostreams.example/manifest.json', {
      imdbId: 'tt1234567',
      season: 2,
      anchorEpisode: 1,
      targetEpisodes: [1, 2],
      anchorFingerprint: {
        releaseGroup: 'GROUP',
        resolution: '1080p',
        codec: 'HEVC',
        hdr: [],
        audio: [],
        sizeBytes: 1_200_000_000,
        bingeGroup: null,
        filename: 'Show.S02E01.1080p.WEB-DL.x265-GROUP.mkv',
      },
    });

    expect(results).toHaveLength(2);
    expect(results[0]!.matchedStream?.url).toContain('ep1.mkv');
    expect(results[1]!.matchedStream?.url).toContain('ep2.mkv');
    expect(attemptsByEp.get('1')).toBe(2);
  });
});
