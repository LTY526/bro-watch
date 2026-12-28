import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SESSION_COOKIE_NAME } from '../src/auth';
import { loadConfig } from '../src/config';
import type { DownloadSubtitleRow, EventJobRow } from '../src/db';
import { createAppRuntime, type AppRuntime } from '../src/index';
import type { DownloaderAdapter } from '../src/services/aria2';
import { deriveExternalSubtitleProviderFileId } from '../src/services/subtitles/external';
import { finalizeStagedSubtitles } from '../src/services/subtitles/staging';
import { getSubtitleTargets } from '../src/services/subtitles/targets';

const runtimes: AppRuntime[] = [];

function makeMkvBuffer(size = 4096): Buffer {
  const buf = Buffer.alloc(size, 0x00);
  buf[0] = 0x1a;
  buf[1] = 0x45;
  buf[2] = 0xdf;
  buf[3] = 0xa3;
  return buf;
}

function makeFakeAdapter(): DownloaderAdapter {
  let counter = 0;
  return {
    addUri: async () => `gid-${++counter}`,
    tellStatus: async (gid) => ({
      gid,
      status: 'active',
      totalLength: 4096,
      completedLength: 512,
      downloadSpeed: 100,
      files: [],
    }),
    pause: async () => {},
    unpause: async () => {},
    forceRemove: async () => {},
    ping: async () => ({ ok: true, version: '1.37.0' }),
    changeGlobalOption: async () => {},
  };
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

describe('T01: Paired & Standalone External Subtitles and Uncategorized Target Exclusion (R10, V02, V04, V11)', () => {
  let tempRoot: string;
  let mediaRoot: string;

  beforeEach(() => {
    tempRoot = realpathSync(mkdtempSync(path.join(tmpdir(), 'bro-watch-extsub-')));
    mediaRoot = path.join(tempRoot, 'media');
    mkdirSync(mediaRoot, { recursive: true });
  });

  afterEach(() => {
    while (runtimes.length > 0) {
      runtimes.pop()?.close();
    }
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test('paired CJK subtitles stage with SHA-256 providerFileId without overwriting each other (V04) and finalize cleanly', async () => {
    const mockFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/fs/get')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { path: string };
        return new Response(
          JSON.stringify({
            code: 200,
            message: 'success',
            data: {
              name: path.posix.basename(body.path),
              size: 4096,
              is_dir: false,
              sign: 'test-sign-123',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes(encodeURIComponent('第01集.简体.ass'))) {
        return new Response('[Script Info]\nTitle: Simplified CJK\n', { status: 200 });
      }
      if (url.includes(encodeURIComponent('第01集.繁体.ass'))) {
        return new Response('[Script Info]\nTitle: Traditional CJK\n', { status: 200 });
      }
      if (url.includes('html-error.srt')) {
        return new Response('<!DOCTYPE html><html><body>502 Bad Gateway</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const runtime = createAppRuntime({
      config: loadConfig({
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
        MEDIA_ROOTS: mediaRoot,
        CONFIG_DIR: path.join(tempRoot, 'config'),
      }),
      dbPath: ':memory:',
      downloaderAdapter: makeFakeAdapter(),
      openlistFetch: mockFetch,
      externalSubtitleFetch: mockFetch,
      minMediaBytes: 1024,
    });
    runtimes.push(runtime);
    const { app, db } = runtime;
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        openlistEnabled: true,
        openlistUrl: 'http://openlist.local:5244',
        openlistToken: 'ol-token-123',
      }),
    });

    const id1 = deriveExternalSubtitleProviderFileId({
      sourceRef: { kind: 'openlist', path: '/quark/日剧/第01集.简体.ass' },
      language: 'zh-cn',
      extension: '.ass',
    });
    const id2 = deriveExternalSubtitleProviderFileId({
      sourceRef: { kind: 'openlist', path: '/quark/日剧/第01集.繁体.ass' },
      language: 'zh-tw',
      extension: '.ass',
    });
    expect(id1).toMatch(/^[a-f0-9]{64}$/);
    expect(id2).toMatch(/^[a-f0-9]{64}$/);
    expect(id1).not.toBe(id2);

    const enqueueRes = await app.request('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'series',
        imdbId: 'tt5551111',
        title: 'Tokyo Story',
        year: '2025',
        season: 1,
        episode: 1,
        sourceRef: { kind: 'openlist', path: '/quark/日剧/第01集.mkv' },
        destinationBaseDir: mediaRoot,
        useJellyfinNaming: true,
        externalSubtitles: [
          {
            language: 'zh-cn',
            sourceRef: { kind: 'openlist', path: '/quark/日剧/第01集.简体.ass' },
          },
          {
            language: 'zh-tw',
            sourceRef: { kind: 'openlist', path: '/quark/日剧/第01集.繁体.ass' },
          },
          {
            language: 'en',
            sourceUrl: 'https://cdn.example.com/html-error.srt?sign=secret-sub-sign',
          },
        ],
      }),
    });
    expect(enqueueRes.status).toBe(201);
    const enqueueBody = (await enqueueRes.json()) as {
      download: { id: number; destinationPath: string };
      subtitleWarnings?: Array<{ code: string; providerFileId: string; message: string }>;
    };

    // Failed HTML subtitle produces non-fatal warning with hashed providerFileId and no URL leak
    expect(enqueueBody.subtitleWarnings?.length).toBe(1);
    expect(enqueueBody.subtitleWarnings?.[0]?.code).toBe('HTML_ERROR_PAGE');
    expect(enqueueBody.subtitleWarnings?.[0]?.providerFileId).toMatch(/^[a-f0-9]{64}$/);
    expect(enqueueBody.subtitleWarnings?.[0]?.message).not.toContain('secret-sub-sign');

    // Both CJK subtitles are staged distinctly in SQLite and on disk
    const stagedRows = db
      .query<DownloadSubtitleRow, [number]>(
        'SELECT * FROM download_subtitles WHERE download_id = ? ORDER BY id ASC',
      )
      .all(enqueueBody.download.id);
    expect(stagedRows).toHaveLength(2);
    expect(stagedRows[0]!.staged_path).not.toBe(stagedRows[1]!.staged_path);
    expect(existsSync(stagedRows[0]!.staged_path)).toBe(true);
    expect(existsSync(stagedRows[1]!.staged_path)).toBe(true);
    expect(stagedRows[0]!.provider_file_id).toBe(id1);
    expect(stagedRows[1]!.provider_file_id).toBe(id2);

    // Finalize next to the video and verify both sidecars exist with distinct contents
    mkdirSync(path.dirname(enqueueBody.download.destinationPath), { recursive: true });
    writeFileSync(enqueueBody.download.destinationPath, makeMkvBuffer(4096));

    const finalized = finalizeStagedSubtitles(
      db,
      [mediaRoot],
      enqueueBody.download.id,
      enqueueBody.download.destinationPath,
      { destinationRoot: mediaRoot },
    );
    expect(finalized.movedCount).toBe(2);
    expect(finalized.failedCount).toBe(0);

    const chsPath = enqueueBody.download.destinationPath.replace(/\.mkv$/, '.zh-cn.ass');
    const chtPath = enqueueBody.download.destinationPath.replace(/\.mkv$/, '.zh-tw.ass');
    expect(readFileSync(chsPath, 'utf8')).toContain('Simplified CJK');
    expect(readFileSync(chtPath, 'utf8')).toContain('Traditional CJK');
  });

  test('standalone POST /api/external/subtitles installs next to existing video or computed episode dir with Jellyfin refresh (R10, D15)', async () => {
    const mockFetch: typeof fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('ep1.chs.ass')) {
        return new Response('[Script Info]\nTitle: Ep1 Sub\n', { status: 200 });
      }
      if (url.includes('ep2.zh-tw.srt')) {
        return new Response('1\n00:00:01,000 --> 00:00:02,000\nEp2 Sub\n', { status: 200 });
      }
      return new Response('<html>404</html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }) as typeof fetch;

    const runtime = createAppRuntime({
      config: loadConfig({
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
        MEDIA_ROOTS: mediaRoot,
        CONFIG_DIR: path.join(tempRoot, 'config'),
      }),
      dbPath: ':memory:',
      downloaderAdapter: makeFakeAdapter(),
      externalSubtitleFetch: mockFetch,
    });
    runtimes.push(runtime);
    const { app, db } = runtime;
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        jellyfinEnabled: true,
        jellyfinUrl: 'http://jellyfin.local:8096',
        jellyfinApiKey: 'jf-key-123',
      }),
    });

    // Place an existing video with custom release stem for S01E01
    const seasonDir = path.join(mediaRoot, 'My Show (2025)', 'Season 01');
    mkdirSync(seasonDir, { recursive: true });
    const existingVideo = path.join(seasonDir, 'My.Show.S01E01.1080p.WEB-DL.mkv');
    writeFileSync(existingVideo, makeMkvBuffer(2048));

    const res = await app.request('/api/external/subtitles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'series',
        imdbId: 'tt6662222',
        title: 'My Show',
        year: '2025',
        destinationBaseDir: mediaRoot,
        useJellyfinNaming: true,
        items: [
          {
            season: 1,
            episode: 1,
            language: 'zh-cn',
            sourceUrl: 'https://cdn.example.com/ep1.chs.ass',
          },
          {
            season: 1,
            episode: 2,
            language: 'zh-tw',
            sourceUrl: 'https://cdn.example.com/ep2.zh-tw.srt',
          },
          {
            season: 1,
            episode: 3,
            language: 'en',
            sourceUrl: 'https://cdn.example.com/bad-ep3.srt',
          },
        ],
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      results: Array<{
        status: string;
        episode: number | null;
        matchedExistingVideo?: boolean;
        finalPath?: string;
        code?: string;
      }>;
      warnings: Array<{ code: string }>;
    };

    expect(body.results[0]).toMatchObject({
      status: 'saved',
      episode: 1,
      matchedExistingVideo: true,
      finalPath: path.join(seasonDir, 'My.Show.S01E01.1080p.WEB-DL.zh-cn.ass'),
    });
    expect(readFileSync(body.results[0]!.finalPath!, 'utf8')).toContain('Ep1 Sub');

    // Ep 2 has no video on disk yet -> writes using computed Jellyfin stem
    expect(body.results[1]).toMatchObject({
      status: 'saved',
      episode: 2,
      matchedExistingVideo: false,
      finalPath: path.join(seasonDir, 'My Show - S01E02.zh-tw.srt'),
    });
    expect(readFileSync(body.results[1]!.finalPath!, 'utf8')).toContain('Ep2 Sub');

    // Ep 3 HTML error isolated
    expect(body.results[2]?.status).toBe('failed');
    expect(body.results[2]?.code).toBe('HTML_ERROR_PAGE');
    expect(body.warnings).toHaveLength(1);

    // Debounced Jellyfin refresh job enqueued
    const jobs = db
      .query<EventJobRow, []>("SELECT * FROM event_jobs WHERE event_type = 'jellyfin.refresh'")
      .all();
    expect(jobs.length).toBeGreaterThanOrEqual(1);
  });

  test('getSubtitleTargets excludes fileRole: uncategorized rows (V02) and rejects externalSubtitles on uncategorized downloads & non-download fulfill dispositions (V11)', async () => {
    const runtime = createAppRuntime({
      config: loadConfig({
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
        MEDIA_ROOTS: mediaRoot,
        CONFIG_DIR: path.join(tempRoot, 'config'),
      }),
      dbPath: ':memory:',
      downloaderAdapter: makeFakeAdapter(),
    });
    runtimes.push(runtime);
    const { app, db } = runtime;
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    // Reject externalSubtitles on uncategorized download
    const badUncatRes = await app.request('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt7773333',
        title: 'Extras Test',
        fileRole: 'uncategorized',
        sourceUrl: 'https://cdn.example.com/README.txt',
        destinationBaseDir: mediaRoot,
        externalSubtitles: [
          { language: 'en', sourceUrl: 'https://cdn.example.com/sub.srt' },
        ],
      }),
    });
    expect(badUncatRes.status).toBe(400);

    // Create a completed uncategorized file and a completed video file for the same movie
    const videoFile = path.join(mediaRoot, 'Extras Test (2025)', 'Extras Test (2025).mkv');
    const readmeFile = path.join(mediaRoot, 'Extras Test (2025)', 'README.txt');
    mkdirSync(path.dirname(videoFile), { recursive: true });
    writeFileSync(videoFile, makeMkvBuffer(2048));
    writeFileSync(readmeFile, 'Hello extras', 'utf8');

    const now = Date.now();
    db.query(
      `INSERT INTO downloads (
        media_type, imdb_id, title, season_key, episode_key, status,
        source_fingerprint_json, destination_root, destination_path, staging_dir,
        collision_policy, jellyfin_naming, created_at, updated_at
      ) VALUES
        ('movie', 'tt7773333', 'Extras Test', -1, -1, 'completed', '{"provider":"direct_url","fileRole":"video"}', ?, ?, ?, 'error', 1, ?, ?),
        ('movie', 'tt7773333', 'Extras Test', -1, -1, 'completed', '{"provider":"direct_url","fileRole":"uncategorized","validationMode":"raw"}', ?, ?, ?, 'error', 1, ?, ?),
        ('movie', 'tt7773333', 'Extras Test', -1, -1, 'downloading', '{"provider":"direct_url","fileRole":"uncategorized","validationMode":"raw"}', ?, ?, ?, 'error', 1, ?, ?)`,
    ).run(
      mediaRoot,
      videoFile,
      path.join(mediaRoot, '.incomplete', '1'),
      now,
      now,
      mediaRoot,
      readmeFile,
      path.join(mediaRoot, '.incomplete', '2'),
      now,
      now,
      mediaRoot,
      path.join(mediaRoot, 'Extras Test (2025)', 'OST.zip'),
      path.join(mediaRoot, '.incomplete', '3'),
      now,
      now,
    );

    const targetsRes = await getSubtitleTargets({
      db,
      mediaRoots: [mediaRoot],
      mediaType: 'movie',
      imdbId: 'tt7773333',
    });
    expect(targetsRes.targets).toHaveLength(1);
    expect(targetsRes.targets[0]?.videoPath).toBe(videoFile);
  });

  test('enforces fetch timeout across stalled response bodies and strips auth headers on cross-origin redirects', async () => {
    const { installStandaloneExternalSubtitles } = await import(
      '../src/services/subtitles/external'
    );
    const runtime = createAppRuntime({
      config: loadConfig({
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
        MEDIA_ROOTS: mediaRoot,
        CONFIG_DIR: path.join(tempRoot, 'config'),
      }),
      dbPath: ':memory:',
      downloaderAdapter: makeFakeAdapter(),
    });
    runtimes.push(runtime);

    let abortFired = false;
    let bodyCancelled = false;
    let redirectedHeaders: Record<string, string> = {};

    const stalledFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('stalled.srt')) {
        init?.signal?.addEventListener('abort', () => {
          abortFired = true;
        });
        const stalledStream = new ReadableStream({
          start() {
            // Never enqueue or close
          },
          cancel() {
            bodyCancelled = true;
          },
        });
        return new Response(stalledStream, { status: 200 });
      }
      if (url.startsWith('https://origin-a.example/sub.srt')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://cdn-b.example/sub.srt' },
        });
      }
      if (url.startsWith('https://cdn-b.example/sub.srt')) {
        redirectedHeaders = Object.fromEntries(new Headers(init?.headers).entries());
        return new Response('1\n00:00:01,000 --> 00:00:02,000\nRedirected\n', { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const outcome = await installStandaloneExternalSubtitles(
      {
        mediaType: 'movie',
        imdbId: 'tt8884444',
        title: 'Timeout Test',
        year: '2025',
        destinationBaseDir: mediaRoot,
        useJellyfinNaming: true,
        items: [
          {
            language: 'en',
            sourceUrl: 'https://slow.example/stalled.srt',
          },
          {
            language: 'zh-cn',
            sourceUrl: 'https://origin-a.example/sub.srt',
            sourceHeaders: { Cookie: 'sid=secret', 'User-Agent': 'SubUA' },
          },
        ],
      },
      {
        db: runtime.db,
        config: runtime.config,
        fetchFn: stalledFetch,
        timeoutMs: 80,
      },
    );

    expect(abortFired).toBe(true);
    expect(bodyCancelled).toBe(true);
    expect(outcome.results[0]).toMatchObject({
      status: 'failed',
      code: 'SUBTITLE_FETCH_TIMEOUT',
    });
    expect(outcome.results[1]).toMatchObject({
      status: 'saved',
      language: 'zh-cn',
    });
    expect(redirectedHeaders.cookie).toBeUndefined();
    expect(redirectedHeaders['user-agent']).toBe('SubUA');
  });
});
