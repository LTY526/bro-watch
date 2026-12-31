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
import { SESSION_COOKIE_NAME } from '../src/auth';
import { loadConfig } from '../src/config';
import type { DownloadRow, TitleDownloadPreferenceRow } from '../src/db';
import { createAppRuntime, type AppRuntime } from '../src/index';
import type {
  AddDownloadTaskInput,
  DownloaderAdapter,
  DownloadTaskStatus,
} from '../src/services/aria2';
import {
  buildDestinationPath,
  buildUncategorizedDestinationPath,
} from '../src/services/filesystem';
import { validateStagedRawFile } from '../src/services/media-validator';

const runtimes: AppRuntime[] = [];

function makeMkvBuffer(size = 4096): Buffer {
  const buf = Buffer.alloc(size, 0x00);
  buf[0] = 0x1a;
  buf[1] = 0x45;
  buf[2] = 0xdf;
  buf[3] = 0xa3;
  return buf;
}

class ControlledFakeAdapter implements DownloaderAdapter {
  public addUriCalls: AddDownloadTaskInput[] = [];
  public statuses = new Map<string, DownloadTaskStatus | null>();
  private gidCounter = 0;

  async addUri(input: AddDownloadTaskInput): Promise<string> {
    this.addUriCalls.push(input);
    const gid = `gid-${++this.gidCounter}`;
    this.statuses.set(gid, {
      gid,
      status: 'active',
      totalLength: 4096,
      completedLength: 512,
      downloadSpeed: 200,
      files: [],
    });
    return gid;
  }

  async tellStatus(gid: string): Promise<DownloadTaskStatus | null> {
    return this.statuses.get(gid) ?? null;
  }

  async pause(gid: string): Promise<void> {
    const existing = this.statuses.get(gid);
    if (existing) existing.status = 'paused';
  }

  async unpause(gid: string): Promise<void> {
    const existing = this.statuses.get(gid);
    if (existing) existing.status = 'active';
  }

  async forceRemove(gid: string): Promise<void> {
    this.statuses.delete(gid);
  }

  async ping(): Promise<{ ok: boolean; version?: string }> {
    return { ok: true, version: '1.37.0' };
  }

  async changeGlobalOption(): Promise<void> {}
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

describe('T01: Filesystem, Raw Validation, Lazy OpenList Dispatch, Batch Isolation, Provenance Retry & Startup Recovery', () => {
  let tempRoot: string;
  let mediaRoot: string;

  beforeEach(() => {
    tempRoot = realpathSync(mkdtempSync(path.join(tmpdir(), 'bro-watch-extful-')));
    mediaRoot = path.join(tempRoot, 'media');
    mkdirSync(mediaRoot, { recursive: true });
  });

  afterEach(() => {
    while (runtimes.length > 0) {
      runtimes.pop()?.close();
    }
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test('V01 & V10: explicit extension overrides .x264 dot tokens, buildUncategorizedDestinationPath honors smartNaming & preserves extensionless names, and preview-path supports fileRole', async () => {
    // V01: explicit extension wins over non-media dot token ".x264"
    const builtVideo = buildDestinationPath({
      baseDir: mediaRoot,
      mediaRoots: [mediaRoot],
      mediaType: 'series',
      title: 'Test Show',
      year: '2025',
      season: 1,
      episode: 1,
      originalFilename: 'Test.Show.S01E01.x264',
      extension: '.mp4',
      useJellyfinNaming: true,
    });
    expect(builtVideo.filename).toBe('Test Show - S01E01.mp4');

    // Without explicit extension, non-media dot token ".x264" is NOT used as video container ext
    const builtFallback = buildDestinationPath({
      baseDir: mediaRoot,
      mediaRoots: [mediaRoot],
      mediaType: 'series',
      title: 'Test Show',
      year: '2025',
      season: 1,
      episode: 1,
      originalFilename: 'Test.Show.S01E01.x264',
      extension: null,
      useJellyfinNaming: true,
    });
    expect(builtFallback.filename).toBe('Test Show - S01E01.mkv');

    // V10: Existing non-year show folder with smartNaming -> uncategorized file goes into existing showDir
    const existingShowDir = path.join(mediaRoot, 'My JDrama');
    const season1Dir = path.join(existingShowDir, 'Season 01');
    mkdirSync(season1Dir, { recursive: true });
    writeFileSync(path.join(season1Dir, 'My JDrama - S01E01.mkv'), makeMkvBuffer(1024));

    const builtUncatFromSeason = buildUncategorizedDestinationPath({
      baseDir: season1Dir,
      mediaRoots: [mediaRoot],
      mediaType: 'series',
      title: 'My JDrama',
      year: '2025',
      originalFilename: 'LICENSE',
      useJellyfinNaming: true,
      smartNaming: true,
    });
    expect(builtUncatFromSeason.directoryPath).toBe(existingShowDir);
    expect(builtUncatFromSeason.filename).toBe('LICENSE');

    // Preview route honors fileRole: 'uncategorized'
    const runtime = createAppRuntime({
      config: loadConfig({
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
        MEDIA_ROOTS: mediaRoot,
        CONFIG_DIR: path.join(tempRoot, 'config'),
      }),
      dbPath: ':memory:',
      downloaderAdapter: new ControlledFakeAdapter(),
    });
    runtimes.push(runtime);
    const adminCookie = await loginAs(runtime.app, 'admin', 'AdminPassword123!');

    const previewRes = await runtime.app.request('/api/files/preview-path', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        baseDir: season1Dir,
        mediaType: 'series',
        title: 'My JDrama',
        year: '2025',
        originalFilename: 'README',
        useJellyfinNaming: true,
        smartNaming: true,
        fileRole: 'uncategorized',
      }),
    });
    expect(previewRes.status).toBe(200);
    const previewBody = (await previewRes.json()) as { directoryPath: string; filename: string };
    expect(previewBody.directoryPath).toBe(existingShowDir);
    expect(previewBody.filename).toBe('README');
  });

  test('V05: validateStagedRawFile accepts any non-empty raw file, rejects unsafe staging, and works across all 4 DownloadManager validation call sites', async () => {
    const rawStage = path.join(tempRoot, 'raw-stage');
    mkdirSync(rawStage, { recursive: true });
    writeFileSync(path.join(rawStage, 'README'), 'Extensionless notes', 'utf8');
    const okRes = validateStagedRawFile(rawStage);
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.detectedFormat).toBe('raw');
    }

    // Rejects 0-byte, .aria2, and symlinks
    writeFileSync(path.join(rawStage, 'README'), '', 'utf8');
    expect(validateStagedRawFile(rawStage).ok).toBe(false);

    writeFileSync(path.join(rawStage, 'README'), 'hello', 'utf8');
    writeFileSync(path.join(rawStage, 'README.aria2'), 'ctrl', 'utf8');
    expect(validateStagedRawFile(rawStage).ok).toBe(false);
    rmSync(path.join(rawStage, 'README.aria2'));

    const externalTarget = path.join(tempRoot, 'outside.txt');
    writeFileSync(externalTarget, 'outside', 'utf8');
    symlinkSync(externalTarget, path.join(rawStage, 'link.txt'));
    expect(validateStagedRawFile(rawStage).ok).toBe(false);
    rmSync(path.join(rawStage, 'link.txt'));

    // Exercise all 4 DownloadManager validation call sites on uncategorized .txt files:
    // (1) finalizeDownload, (2) pollOnce lost-GID, (3) reconcileOnStartup validating/moving, (4) reconcileOnStartup lost-GID
    const adapter = new ControlledFakeAdapter();
    const runtime = createAppRuntime({
      config: loadConfig({
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
        MEDIA_ROOTS: mediaRoot,
        CONFIG_DIR: path.join(tempRoot, 'config'),
      }),
      dbPath: ':memory:',
      downloaderAdapter: adapter,
    });
    runtimes.push(runtime);
    const { downloadManager, db } = runtime;

    // 1. finalizeDownload via complete
    const dl1 = await downloadManager.enqueueDownload({
      mediaType: 'movie',
      imdbId: 'tt1111111',
      title: 'Raw Test',
      year: '2025',
      fileRole: 'uncategorized',
      sourceProvider: 'direct_url',
      sourceUrl: 'https://cdn.example.com/notes1.txt',
      destinationBaseDir: mediaRoot,
      originalFilename: 'notes1.txt',
      useJellyfinNaming: true,
    });
    writeFileSync(path.join(dl1.stagingDir, 'notes1.txt'), 'plain text content 1', 'utf8');
    adapter.statuses.get(dl1.aria2Gid!)!.status = 'complete';
    await downloadManager.pollOnce();
    expect(downloadManager.getDownload(dl1.id)?.status).toBe('completed');
    expect(readFileSync(dl1.destinationPath, 'utf8')).toBe('plain text content 1');

    // 2. pollOnce lost-GID recovery
    const dl2 = await downloadManager.enqueueDownload({
      mediaType: 'movie',
      imdbId: 'tt1111111',
      title: 'Raw Test',
      year: '2025',
      fileRole: 'uncategorized',
      sourceProvider: 'direct_url',
      sourceUrl: 'https://cdn.example.com/notes2.nfo',
      destinationBaseDir: mediaRoot,
      originalFilename: 'notes2.nfo',
      useJellyfinNaming: true,
    });
    writeFileSync(
      path.join(dl2.stagingDir, 'notes2.nfo'),
      '<movie><title>Raw</title></movie>',
      'utf8',
    );
    adapter.statuses.delete(dl2.aria2Gid!);
    await downloadManager.pollOnce();
    expect(downloadManager.getDownload(dl2.id)?.status).toBe('completed');
    expect(existsSync(dl2.destinationPath)).toBe(true);

    // 3. reconcileOnStartup while in 'validating' state
    const dl3 = await downloadManager.enqueueDownload({
      mediaType: 'movie',
      imdbId: 'tt1111111',
      title: 'Raw Test',
      year: '2025',
      fileRole: 'uncategorized',
      sourceProvider: 'direct_url',
      sourceUrl: 'https://cdn.example.com/LICENSE',
      destinationBaseDir: mediaRoot,
      originalFilename: 'LICENSE',
      useJellyfinNaming: true,
    });
    writeFileSync(path.join(dl3.stagingDir, 'LICENSE'), 'MIT License', 'utf8');
    db.query("UPDATE downloads SET status = 'validating' WHERE id = ?").run(dl3.id);

    // 4. reconcileOnStartup lost-GID recovery while 'downloading'
    const dl4 = await downloadManager.enqueueDownload({
      mediaType: 'movie',
      imdbId: 'tt1111111',
      title: 'Raw Test',
      year: '2025',
      fileRole: 'uncategorized',
      sourceProvider: 'direct_url',
      sourceUrl: 'https://cdn.example.com/archive.zip',
      destinationBaseDir: mediaRoot,
      originalFilename: 'archive.zip',
      useJellyfinNaming: true,
    });
    writeFileSync(path.join(dl4.stagingDir, 'archive.zip'), Buffer.from('PK\x03\x04dummyzip'));
    adapter.statuses.delete(dl4.aria2Gid!);

    const reconcile = await downloadManager.reconcileOnStartup();
    expect(reconcile.completed).toBe(2);
    expect(reconcile.failed).toBe(0);
    expect(downloadManager.getDownload(dl3.id)?.status).toBe('completed');
    expect(downloadManager.getDownload(dl4.id)?.status).toBe('completed');
  });

  test('V02, V10 & Proof 6: uncategorized downloads store (-1,-1), never hijack series or movie requests on enqueue or retry, and never alter title_download_preferences', async () => {
    const adapter = new ControlledFakeAdapter();
    const runtime = createAppRuntime({
      config: loadConfig({
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
        MEDIA_ROOTS: mediaRoot,
        CONFIG_DIR: path.join(tempRoot, 'config'),
      }),
      dbPath: ':memory:',
      downloaderAdapter: adapter,
    });
    runtimes.push(runtime);
    const { app, db, downloadManager, requestsService } = runtime;
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    // Create a normal user and pending requests for BOTH a series (S01E01) and a movie
    await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'alice', password: 'AlicePassword123!', role: 'user' }),
    });
    const alice = db
      .query<{ id: number; username: string; role: 'user' }, [string]>(
        'SELECT id, username, role FROM users WHERE username = ?',
      )
      .get('alice')!;

    const seriesReq = await requestsService.createRequest(alice, {
      mediaType: 'series',
      imdbId: 'tt2222222',
      title: 'Test JDrama',
      year: '2025',
      episodes: [{ season: 1, episode: 1 }],
    });
    const movieReq = await requestsService.createRequest(alice, {
      mediaType: 'movie',
      imdbId: 'tt3333333',
      title: 'Test Movie',
      year: '2025',
    });

    // Save an existing title preference for tt2222222
    const preferredDir = path.join(mediaRoot, 'preferred-tv');
    mkdirSync(preferredDir, { recursive: true });
    const altDir = path.join(mediaRoot, 'alt-extras');
    mkdirSync(altDir, { recursive: true });

    const videoDl = await downloadManager.enqueueDownload({
      mediaType: 'series',
      imdbId: 'tt2222222',
      title: 'Test JDrama',
      year: '2025',
      season: 1,
      episode: 2,
      sourceUrl: 'https://cdn.example.com/ep2.mkv',
      destinationBaseDir: preferredDir,
      useJellyfinNaming: true,
    });
    expect(videoDl.fileRole).toBe('video');

    // Enqueue uncategorized series bonus file -> must NOT hijack S01E01 request OR overwrite title_download_preferences
    const uncatSeries = await downloadManager.enqueueDownload({
      mediaType: 'series',
      imdbId: 'tt2222222',
      title: 'Test JDrama',
      year: '2025',
      season: null,
      episode: null,
      fileRole: 'uncategorized',
      sourceProvider: 'direct_url',
      sourceUrl: 'https://cdn.example.com/NCOP_Bonus.txt',
      destinationBaseDir: altDir,
      originalFilename: 'NCOP_Bonus.txt',
      useJellyfinNaming: false,
      createdBy: 1,
    });
    expect(uncatSeries.seasonKey).toBe(-1);
    expect(uncatSeries.episodeKey).toBe(-1);
    expect(uncatSeries.requestId).toBeNull();
    expect(uncatSeries.requestItemId).toBeNull();
    expect(uncatSeries.fileRole).toBe('uncategorized');
    expect(requestsService.getRequest(alice, seriesReq.body.request!.id).status).toBe('pending');

    const prefAfter = db
      .query<TitleDownloadPreferenceRow, [string]>(
        "SELECT * FROM title_download_preferences WHERE media_type = 'series' AND imdb_id = ?",
      )
      .get('tt2222222');
    expect(prefAfter?.destination_base_dir).toBe(preferredDir);

    // Enqueue and fail an uncategorized movie file, then retry it -> must NOT hijack pending movie request (V02)
    const uncatMovie = await downloadManager.enqueueDownload({
      mediaType: 'movie',
      imdbId: 'tt3333333',
      title: 'Test Movie',
      year: '2025',
      fileRole: 'uncategorized',
      sourceProvider: 'direct_url',
      sourceUrl: 'https://cdn.example.com/booklet.pdf',
      destinationBaseDir: altDir,
      originalFilename: 'booklet.pdf',
      createdBy: 1,
    });
    expect(uncatMovie.requestId).toBeNull();
    adapter.statuses.get(uncatMovie.aria2Gid!)!.status = 'error';
    adapter.statuses.get(uncatMovie.aria2Gid!)!.errorMessage = 'HTTP 403';
    await downloadManager.pollOnce();
    expect(downloadManager.getDownload(uncatMovie.id)?.status).toBe('failed');

    const retriedMovie = await downloadManager.retryDownload(uncatMovie.id, {
      url: 'https://cdn.example.com/booklet-v2.pdf',
    });
    expect(retriedMovie.requestId).toBeNull();
    expect(retriedMovie.requestItemId).toBeNull();
    expect(retriedMovie.fileRole).toBe('uncategorized');
    expect(requestsService.getRequest(alice, movieReq.body.request!.id).status).toBe('pending');

    // Cancelling an uncategorized download must NOT revert/delete title_download_preferences
    await downloadManager.cancelDownload(uncatSeries.id);
    expect(
      downloadManager.getLastDestinationForTitle('series', 'tt2222222')?.destinationBaseDir,
    ).toBe(preferredDir);
    expect(downloadManager.getLastDestinationForTitle('movie', 'tt3333333')).toBeNull();
  });

  test('D09, V03, V06, V07, V08 & Proof 3-5: lazy OpenList dispatch, batch error isolation, skipRedirectResolve across 429, provenance-preserving lazy retry, direct_url 400 FRESH_URL_REQUIRED, and startup recovery for queued & paused OpenList rows', async () => {
    const adapter = new ControlledFakeAdapter();
    const openlistGetCalls: string[] = [];
    let aiostreamsCalled = false;

    const mockOpenlistFetch: typeof fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input);
      if (url.endsWith('/api/fs/get')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { path: string };
        openlistGetCalls.push(body.path);
        if (body.path.includes('fail-item')) {
          return new Response(JSON.stringify({ code: 404, message: 'object not found' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            code: 200,
            message: 'success',
            data: {
              name: path.posix.basename(body.path),
              size: 4096,
              is_dir: false,
              sign: `sign-for-${openlistGetCalls.length}`,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const mockMainFetch: typeof fetch = (async (input: RequestInfo | URL) => {
      if (String(input).includes('aiostreams.test')) {
        aiostreamsCalled = true;
        return new Response(JSON.stringify({ streams: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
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
      downloaderAdapter: adapter,
      openlistFetch: mockOpenlistFetch,
      fetchFn: mockMainFetch,
      minMediaBytes: 1024,
    });
    runtimes.push(runtime);
    const { app, db, downloadManager } = runtime;
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    // Verify GET /api/info remains apiVersion: 1
    const infoRes = await app.request('/api/info');
    expect(infoRes.status).toBe(200);
    expect(((await infoRes.json()) as { apiVersion: number }).apiVersion).toBe(1);

    // Configure OpenList + AIOStreams + maxConcurrentDownloads = 1
    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        aiostreamsManifestUrl: 'https://aiostreams.test/secret/manifest.json',
        openlistEnabled: true,
        openlistUrl: 'http://openlist.local:5244',
        openlistToken: 'ol-secret-token',
        maxConcurrentDownloads: 1,
      }),
    });

    // V03 + D09: Batch with 3 OpenList items where item 1 fails resolution, item 2 dispatches immediately, item 3 waits lazily!
    const batchRes = await app.request('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        items: [
          {
            mediaType: 'series',
            imdbId: 'tt4444444',
            title: 'Lazy Show',
            year: '2025',
            season: 1,
            episode: 1,
            sourceRef: { kind: 'openlist', path: '/quark/Lazy/fail-item.mkv' },
            destinationBaseDir: mediaRoot,
          },
          {
            mediaType: 'series',
            imdbId: 'tt4444444',
            title: 'Lazy Show',
            year: '2025',
            season: 1,
            episode: 2,
            sourceRef: { kind: 'openlist', path: '/quark/Lazy/EP02.mkv' },
            destinationBaseDir: mediaRoot,
          },
          {
            mediaType: 'series',
            imdbId: 'tt4444444',
            title: 'Lazy Show',
            year: '2025',
            season: 1,
            episode: 3,
            sourceRef: { kind: 'openlist', path: '/quark/Lazy/EP03.mkv' },
            destinationBaseDir: mediaRoot,
          },
        ],
      }),
    });
    expect(batchRes.status).toBe(201);
    const batchBody = (await batchRes.json()) as {
      downloads: Array<{
        id: number;
        status: string;
        aria2Gid: string | null;
        sourceProvider: string;
        fileRole: string;
        sourceUrlRedacted: string | null;
      }>;
    };

    const [d1, d2, d3] = batchBody.downloads;
    expect(d1?.status).toBe('failed');
    expect(d1?.sourceProvider).toBe('openlist');
    expect(d1?.sourceUrlRedacted).toBe('openlist:/quark/Lazy/fail-item.mkv');

    expect(d2?.status).toBe('downloading');
    expect(d2?.aria2Gid).not.toBeNull();
    expect(d2?.sourceUrlRedacted).toBe('openlist:/quark/Lazy/EP02.mkv');

    // Item 3 must NOT have resolved OpenList yet while item 2 occupies the single concurrency slot!
    expect(d3?.status).toBe('queued');
    expect(d3?.aria2Gid).toBeNull();
    expect(openlistGetCalls).toEqual(['/quark/Lazy/fail-item.mkv', '/quark/Lazy/EP02.mkv']);

    // V07: Retrying failed item 1 while concurrency slot is full MUST NOT call OpenList /api/fs/get upfront
    // and MUST preserve `openlist:<path>` in source_url_redacted!
    const callsBeforeRetry = openlistGetCalls.length;
    const retryOpenListRes = await app.request(`/api/downloads/${d1!.id}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ sourceFingerprint: { customNote: 'caller-note' } }),
    });
    expect(retryOpenListRes.status).toBe(200);
    expect(openlistGetCalls.length).toBe(callsBeforeRetry);
    const retriedD1 = downloadManager.getDownload(d1!.id)!;
    expect(retriedD1.status).toBe('queued');
    expect(retriedD1.aria2Gid).toBeNull();
    expect(retriedD1.sourceUrlRedacted).toBe('openlist:/quark/Lazy/fail-item.mkv');
    // V06: Provenance keys preserved even when caller supplied custom sourceFingerprint
    expect(retriedD1.sourceProvider).toBe('openlist');
    expect(retriedD1.sourceFingerprint?.openlistPath).toBe('/quark/Lazy/fail-item.mkv');
    expect(retriedD1.sourceFingerprint?.customNote).toBe('caller-note');

    // V08: Simulate server restart with durable queued AND paused pre-dispatch OpenList rows (aria2_gid IS NULL)
    await downloadManager.pauseDownload(d3!.id);
    expect(downloadManager.getDownload(d3!.id)?.status).toBe('paused');

    // Complete item 2 so a slot is free, then run reconcileOnStartup
    const d2Row = db
      .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
      .get(d2!.id)!;
    writeFileSync(path.join(d2Row.staging_dir, 'ep2.mkv'), makeMkvBuffer(4096));
    adapter.statuses.get(d2!.aria2Gid!)!.status = 'complete';
    await downloadManager.pollOnce();
    expect(downloadManager.getDownload(d2!.id)?.status).toBe('completed');

    // Pause d1 as well? No, create a fresh queued OpenList row and verify reconcileOnStartup recovers BOTH queued & paused!
    const durableQueued = downloadManager.createDownloadRecordInTx({
      mediaType: 'series',
      imdbId: 'tt4444444',
      title: 'Lazy Show',
      year: '2025',
      season: 1,
      episode: 4,
      sourceRef: { kind: 'openlist', path: '/quark/Lazy/EP04.mkv' },
      destinationBaseDir: mediaRoot,
    });
    // Force d1 to failed so only durableQueued (queued) and d3 (paused) are active without GID
    db.query("UPDATE downloads SET status = 'failed' WHERE id = ?").run(d1!.id);

    const reconcile = await downloadManager.reconcileOnStartup();
    expect(reconcile.failed).toBe(0);
    expect(reconcile.active).toBe(2);
    // durableQueued drained during syncEngineSettings() and got a GID!
    expect(downloadManager.getDownload(durableQueued.download.id)?.aria2Gid).not.toBeNull();
    expect(openlistGetCalls).toContain('/quark/Lazy/EP04.mkv');
    // d3 remained paused during startup, and resumeDownload() succeeds without 409 NO_ACTIVE_GID!
    expect(downloadManager.getDownload(d3!.id)?.status).toBe('paused');
    const resumedD3 = await downloadManager.resumeDownload(d3!.id);
    expect(resumedD3.status).toBe('queued');

    // Proof 4 & R08: Direct URL empty-body retry returns 400 FRESH_URL_REQUIRED without calling AIOStreams
    const directRes = await app.request('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt0133093',
        title: 'The Matrix',
        year: '1999',
        sourceProvider: 'direct_url',
        sourceUrl: 'https://direct.example.com/matrix.mp4',
        sourceHeaders: { Cookie: 'sid=direct-cookie' },
        destinationBaseDir: mediaRoot,
        originalFilename: 'matrix.mp4',
      }),
    });
    expect(directRes.status).toBe(201);
    const directDl = (
      (await directRes.json()) as { download: { id: number; sourceProvider: string } }
    ).download;
    expect(directDl.sourceProvider).toBe('direct_url');

    // Force direct download to failed
    db.query("UPDATE downloads SET status = 'failed', aria2_gid = NULL WHERE id = ?").run(
      directDl.id,
    );

    const emptyRetryRes = await app.request(`/api/downloads/${directDl.id}/retry`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    expect(emptyRetryRes.status).toBe(400);
    expect(((await emptyRetryRes.json()) as { code: string }).code).toBe('FRESH_URL_REQUIRED');
    expect(aiostreamsCalled).toBe(false);

    // Retrying direct_url with replacement URL succeeds and preserves sourceProvider: 'direct_url'
    const freshRetryRes = await app.request(`/api/downloads/${directDl.id}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        url: 'https://direct.example.com/matrix-fresh.mp4',
        headers: { Cookie: 'sid=fresh-cookie' },
        sourceFingerprint: null,
      }),
    });
    expect(freshRetryRes.status).toBe(200);
    const freshDl = (
      (await freshRetryRes.json()) as {
        download: { sourceProvider: string; sourceFingerprint: Record<string, unknown> | null };
      }
    ).download;
    expect(freshDl.sourceProvider).toBe('direct_url');
    expect(freshDl.sourceFingerprint?.provider).toBe('direct_url');
    expect(freshDl.sourceFingerprint?.skipRedirectResolve).toBe(true);
  });

  test('D11 & V06: skipRedirectResolve bypasses resolveDownloadUrl initially and across HTTP 429 retries, preserving Cookie headers and OpenList sourceRef', async () => {
    let redirectProbeCalls = 0;
    let openlistResolveCount = 0;
    let nowMs = 1_000_000;

    const adapter = new ControlledFakeAdapter();
    const { DownloadManager, DownloadSourceResolverRegistry } = await import(
      '../src/services/downloader'
    );
    const { DomainEventBus } = await import('../src/events/bus');
    const { openDatabase } = await import('../src/db');

    const db = openDatabase(':memory:');
    const config = loadConfig({
      MEDIA_ROOTS: mediaRoot,
      CONFIG_DIR: path.join(tempRoot, 'config'),
    });
    const registry = new DownloadSourceResolverRegistry();
    registry.register({
      provider: 'openlist',
      resolveRef: async (ref) => {
        openlistResolveCount += 1;
        return {
          url: `http://openlist.local:5244/p${ref.path}?sign=token-${openlistResolveCount}`,
          headers: { Cookie: 'sid=keep-me' },
        };
      },
    });

    const manager = new DownloadManager({
      db,
      config,
      adapter,
      eventBus: new DomainEventBus(),
      sourceResolverRegistry: registry,
      resolveRedirects: true,
      redirectFetchFn: (async () => {
        redirectProbeCalls += 1;
        return new Response(null, { status: 206 });
      }) as unknown as typeof fetch,
      hostDispatchIntervalMs: 0,
      rateLimitBaseBackoffMs: 50,
      now: () => nowMs,
    });

    const dl = await manager.enqueueDownload({
      mediaType: 'movie',
      imdbId: 'tt8888888',
      title: 'Rate Limited OpenList',
      year: '2025',
      sourceRef: { kind: 'openlist', path: '/quark/movie.mkv' },
      destinationBaseDir: mediaRoot,
    });

    expect(openlistResolveCount).toBe(1);
    expect(redirectProbeCalls).toBe(0);
    expect(adapter.addUriCalls[0]?.headers?.Cookie).toBe('sid=keep-me');
    expect(adapter.addUriCalls[0]?.url).toContain('sign=token-1');

    // Simulate HTTP 429 error from aria2
    adapter.statuses.get(dl.aria2Gid!)!.status = 'error';
    adapter.statuses.get(dl.aria2Gid!)!.errorCode = '22';
    adapter.statuses.get(dl.aria2Gid!)!.errorMessage = 'HTTP 429 Too Many Requests';

    await manager.pollOnce();
    expect(manager.getDownload(dl.id)?.status).toBe('queued');
    expect(manager.getDownload(dl.id)?.aria2Gid).toBeNull();

    // Advance clock past backoff and drain -> resolves a FRESH OpenList URL (token-2) and still skips redirect probe!
    nowMs += 500;
    await manager.drainPendingDispatches();
    expect(openlistResolveCount).toBe(2);
    expect(redirectProbeCalls).toBe(0);
    expect(adapter.addUriCalls[1]?.url).toContain('sign=token-2');
    expect(adapter.addUriCalls[1]?.headers?.Cookie).toBe('sid=keep-me');

    db.close();
  });

  test('V11: POST /api/requests/:id/fulfill accepts stream.sourceRef without url, externalSubtitles on dispositionSchema, and rejects fileRole on streamInputSchema', async () => {
    const adapter = new ControlledFakeAdapter();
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
              sign: 'req-sign-1',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('ep1.chs.ass')) {
        return new Response('[Script Info]\nTitle: Fulfill Sub\n', { status: 200 });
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
      downloaderAdapter: adapter,
      openlistFetch: mockFetch,
      externalSubtitleFetch: mockFetch,
    });
    runtimes.push(runtime);
    const { app, db, requestsService } = runtime;
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        openlistEnabled: true,
        openlistUrl: 'http://openlist.local:5244',
        openlistToken: 'ol-token',
      }),
    });

    await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'bob', password: 'BobPassword123!', role: 'user' }),
    });
    const bob = db
      .query<{ id: number; username: string; role: 'user' }, [string]>(
        'SELECT id, username, role FROM users WHERE username = ?',
      )
      .get('bob')!;

    const created = await requestsService.createRequest(bob, {
      mediaType: 'series',
      imdbId: 'tt9191919',
      title: 'Fulfill OpenList Show',
      year: '2025',
      episodes: [{ season: 1, episode: 1 }],
    });
    const reqId = created.body.request!.id;
    const itemId = created.body.request!.items[0]!.id;

    // Reject fileRole on streamInputSchema (strict)
    const badStreamRes = await app.request(`/api/requests/${reqId}/fulfill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        dispositions: [
          {
            requestItemId: itemId,
            action: 'download',
            stream: {
              sourceRef: { kind: 'openlist', path: '/quark/ep1.mkv' },
              fileRole: 'uncategorized',
            },
            destination: { dir: mediaRoot },
          },
        ],
      }),
    });
    expect(badStreamRes.status).toBe(400);

    // Valid fulfill with stream.sourceRef (no url) + disposition.externalSubtitles
    const fulfillRes = await app.request(`/api/requests/${reqId}/fulfill`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'Idempotency-Key': 'openlist-fulfill-key-1',
      },
      body: JSON.stringify({
        dispositions: [
          {
            requestItemId: itemId,
            action: 'download',
            stream: {
              sourceRef: { kind: 'openlist', path: '/quark/ep1.mkv' },
              originalFilename: 'ep1.mkv',
            },
            destination: { dir: mediaRoot, useJellyfinNaming: true },
            externalSubtitles: [
              {
                language: 'zh-cn',
                sourceRef: { kind: 'openlist', path: '/quark/ep1.chs.ass' },
              },
            ],
          },
        ],
      }),
    });
    expect(fulfillRes.status).toBe(200);
    const fulfillBody = (await fulfillRes.json()) as {
      queuedDownloads: Array<{ id: number; sourceProvider: string; sourceUrlRedacted: string }>;
      subtitleWarnings?: unknown[];
    };
    expect(fulfillBody.queuedDownloads).toHaveLength(1);
    expect(fulfillBody.queuedDownloads[0]?.sourceProvider).toBe('openlist');
    expect(fulfillBody.queuedDownloads[0]?.sourceUrlRedacted).toBe('openlist:/quark/ep1.mkv');
    expect(fulfillBody.subtitleWarnings).toBeUndefined();

    // Idempotent replay with identical payload returns cached 200 without duplicating downloads
    const replayRes = await app.request(`/api/requests/${reqId}/fulfill`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'Idempotency-Key': 'openlist-fulfill-key-1',
      },
      body: JSON.stringify({
        dispositions: [
          {
            requestItemId: itemId,
            action: 'download',
            stream: {
              sourceRef: { kind: 'openlist', path: '/quark/ep1.mkv' },
              originalFilename: 'ep1.mkv',
            },
            destination: { dir: mediaRoot, useJellyfinNaming: true },
            externalSubtitles: [
              {
                language: 'zh-cn',
                sourceRef: { kind: 'openlist', path: '/quark/ep1.chs.ass' },
              },
            ],
          },
        ],
      }),
    });
    expect(replayRes.status).toBe(200);
    const totalDownloads = db
      .query<{ count: number }, []>('SELECT COUNT(*) AS count FROM downloads')
      .get();
    expect(totalDownloads?.count).toBe(1);
  });

  test('cancel-during-OpenList-resolution race never flips cancelled download to failed when late resolution rejects', async () => {
    let releaseResolve!: () => void;
    let rejectResolve!: (err: Error) => void;
    const resolveEntered = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });
    const pendingResolution = new Promise<Response>((_, reject) => {
      rejectResolve = reject;
    });

    const mockOpenlistFetch: typeof fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/api/fs/get')) {
        releaseResolve();
        return pendingResolution;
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
      downloaderAdapter: new ControlledFakeAdapter(),
      openlistFetch: mockOpenlistFetch,
    });
    runtimes.push(runtime);
    const { app, db, downloadManager } = runtime;
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        openlistEnabled: true,
        openlistUrl: 'http://openlist.local:5244',
        openlistToken: 'ol-token',
      }),
    });

    const enqueuePromise = downloadManager.enqueueDownload({
      mediaType: 'movie',
      imdbId: 'tt9292929',
      title: 'Race Cancel Test',
      year: '2025',
      sourceRef: { kind: 'openlist', path: '/quark/Race/movie.mkv' },
      destinationBaseDir: mediaRoot,
      createdBy: 1,
    });

    await resolveEntered;
    const dlRow = db
      .query<DownloadRow, []>('SELECT * FROM downloads ORDER BY id DESC LIMIT 1')
      .get()!;
    expect(dlRow.status).toBe('queued');

    // Cancel while OpenList /api/fs/get is still in flight
    const cancelled = await downloadManager.cancelDownload(dlRow.id);
    expect(cancelled.status).toBe('cancelled');

    // Now reject the in-flight OpenList resolution
    rejectResolve(new Error('upstream exploded'));
    const enqueueOutcome = await enqueuePromise;
    expect(enqueueOutcome.status).toBe('cancelled');
    expect(enqueueOutcome.errorMessage).toBeNull();

    const finalRow = downloadManager.getDownload(dlRow.id)!;
    expect(finalRow.status).toBe('cancelled');
    expect(finalRow.errorMessage).toBeNull();

    const linkedItem = db
      .query<{ status: string }, [number]>('SELECT status FROM request_items WHERE id = ?')
      .get(dlRow.request_item_id!);
    expect(linkedItem?.status).toBe('cancelled');
  });
});
