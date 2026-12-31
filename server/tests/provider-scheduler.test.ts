import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SESSION_COOKIE_NAME } from '../src/auth';
import { loadConfig } from '../src/config';
import type { DownloadRow } from '../src/db';
import { createAppRuntime, type AppRuntime } from '../src/index';
import {
  Aria2Adapter,
  type AddDownloadTaskInput,
  type DownloadTaskOptionUpdate,
  type DownloadTaskStatus,
  type DownloaderAdapter,
  type GlobalDownloaderOptions,
} from '../src/services/aria2';

const runtimes: AppRuntime[] = [];

function makeMkvBuffer(size = 4096): Buffer {
  const buf = Buffer.alloc(size, 0x00);
  buf[0] = 0x1a;
  buf[1] = 0x45;
  buf[2] = 0xdf;
  buf[3] = 0xa3;
  return buf;
}

class TrackingAdapter implements DownloaderAdapter {
  public addUriCalls: Array<{ gid: string; input: AddDownloadTaskInput }> = [];
  public globalOptionsHistory: GlobalDownloaderOptions[] = [];
  public taskOptionsHistory: Array<{ gid: string; options: DownloadTaskOptionUpdate }> = [];
  public pausedGids: string[] = [];
  public unpausedGids: string[] = [];
  public removedGids: string[] = [];
  public statuses = new Map<string, DownloadTaskStatus>();
  private gidCounter = 0;

  async addUri(input: AddDownloadTaskInput): Promise<string> {
    const gid = `gid-${++this.gidCounter}`;
    this.addUriCalls.push({ gid, input });
    this.statuses.set(gid, {
      gid,
      status: 'active',
      totalLength: 4096,
      completedLength: 512,
      downloadSpeed: 1000,
      files: [],
    });
    return gid;
  }

  async tellStatus(gid: string): Promise<DownloadTaskStatus | null> {
    return this.statuses.get(gid) ?? null;
  }

  async pause(gid: string): Promise<void> {
    this.pausedGids.push(gid);
    const s = this.statuses.get(gid);
    if (s) s.status = 'paused';
  }

  async unpause(gid: string): Promise<void> {
    this.unpausedGids.push(gid);
    const s = this.statuses.get(gid);
    if (s) s.status = 'active';
  }

  async forceRemove(gid: string): Promise<void> {
    this.removedGids.push(gid);
    this.statuses.delete(gid);
  }

  async ping(): Promise<{ ok: boolean; version?: string }> {
    return { ok: true, version: '1.37.0' };
  }

  async changeGlobalOption(options: GlobalDownloaderOptions): Promise<void> {
    this.globalOptionsHistory.push(options);
  }

  async changeOption(gid: string, options: DownloadTaskOptionUpdate): Promise<void> {
    this.taskOptionsHistory.push({ gid, options });
  }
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

describe('T01: Per-Provider Concurrency Scheduler, Speed Rebalancing, V05 Disabled Drain, and ?sourceProvider= Filter', () => {
  let tempRoot: string;
  let mediaRoot: string;

  beforeEach(() => {
    tempRoot = realpathSync(mkdtempSync(path.join(tmpdir(), 'bro-watch-sched-')));
    mediaRoot = path.join(tempRoot, 'media');
    mkdirSync(mediaRoot, { recursive: true });
  });

  afterEach(() => {
    while (runtimes.length > 0) {
      runtimes.pop()?.close();
    }
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test('GET /api/downloads?sourceProvider= filters legacy NULL-fingerprint and new rows with exact pagination (R05, R06)', async () => {
    const adapter = new TrackingAdapter();
    const runtime = createAppRuntime({
      config: loadConfig({
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
        MEDIA_ROOTS: mediaRoot,
      }),
      dbPath: ':memory:',
      downloaderAdapter: adapter,
    });
    runtimes.push(runtime);
    const { app, db } = runtime;
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    const now = Date.now();
    // Insert legacy pre-v0.4.0 row with NULL fingerprint (defaults to 'aiostreams')
    db.query(
      `INSERT INTO downloads (
        media_type, imdb_id, title, season_key, episode_key, status,
        source_fingerprint_json, source_provider, destination_root, destination_path,
        staging_dir, collision_policy, jellyfin_naming, created_at, updated_at
      ) VALUES
        ('movie', 'tt0000001', 'Legacy AIO Movie', -1, -1, 'completed', NULL, 'aiostreams', ?, ?, ?, 'error', 1, ?, ?),
        ('movie', 'tt0000002', 'New AIO Movie', -1, -1, 'completed', '{"provider":"aiostreams"}', 'aiostreams', ?, ?, ?, 'error', 1, ?, ?),
        ('movie', 'tt0000003', 'OpenList Movie', -1, -1, 'completed', '{"provider":"openlist"}', 'openlist', ?, ?, ?, 'error', 1, ?, ?),
        ('movie', 'tt0000004', 'Direct URL Movie', -1, -1, 'failed', '{"provider":"direct_url"}', 'direct_url', ?, ?, ?, 'error', 1, ?, ?)`,
    ).run(
      mediaRoot,
      path.join(mediaRoot, 'a.mkv'),
      path.join(mediaRoot, '.incomplete/1'),
      now - 4000,
      now - 4000,
      mediaRoot,
      path.join(mediaRoot, 'b.mkv'),
      path.join(mediaRoot, '.incomplete/2'),
      now - 3000,
      now - 3000,
      mediaRoot,
      path.join(mediaRoot, 'c.mkv'),
      path.join(mediaRoot, '.incomplete/3'),
      now - 2000,
      now - 2000,
      mediaRoot,
      path.join(mediaRoot, 'd.mkv'),
      path.join(mediaRoot, '.incomplete/4'),
      now - 1000,
      now - 1000,
    );

    // Filter aiostreams with pagination pageSize=1 -> total 2 (both legacy NULL and new!)
    const aioPage1 = await app.request(
      '/api/downloads?sourceProvider=aiostreams&page=1&pageSize=1',
      {
        headers: { Cookie: adminCookie },
      },
    );
    expect(aioPage1.status).toBe(200);
    const aioBody1 = (await aioPage1.json()) as {
      downloads: Array<{ title: string; sourceProvider: string }>;
      pagination: { page: number; pageSize: number; total: number; totalPages: number };
    };
    expect(aioBody1.pagination).toEqual({ page: 1, pageSize: 1, total: 2, totalPages: 2 });
    expect(aioBody1.downloads[0]).toMatchObject({
      title: 'New AIO Movie',
      sourceProvider: 'aiostreams',
    });

    const aioPage2 = await app.request(
      '/api/downloads?sourceProvider=aiostreams&page=2&pageSize=1',
      {
        headers: { Cookie: adminCookie },
      },
    );
    const aioBody2 = (await aioPage2.json()) as {
      downloads: Array<{ title: string; sourceProvider: string }>;
      pagination: { page: number; pageSize: number; total: number; totalPages: number };
    };
    expect(aioBody2.downloads[0]).toMatchObject({
      title: 'Legacy AIO Movie',
      sourceProvider: 'aiostreams',
    });
    expect(aioBody2.pagination).toEqual({ page: 2, pageSize: 1, total: 2, totalPages: 2 });

    // Comma-separated sourceProvider + status filter
    const comboRes = await app.request(
      '/api/downloads?sourceProvider=openlist,direct_url&status=completed,failed',
      { headers: { Cookie: adminCookie } },
    );
    expect(comboRes.status).toBe(200);
    const comboBody = (await comboRes.json()) as {
      downloads: Array<{ title: string; sourceProvider: string }>;
      pagination: { total: number };
    };
    expect(comboBody.pagination.total).toBe(2);
    expect(comboBody.downloads.map((d) => d.sourceProvider)).toEqual(['direct_url', 'openlist']);

    // Invalid sourceProvider token -> 400
    expect(
      (
        await app.request('/api/downloads?sourceProvider=../bad', {
          headers: { Cookie: adminCookie },
        })
      ).status,
    ).toBe(400);
  });

  test('fair non-starving concurrency, resumeDownload queueing, pollOnce/reconcileOnStartup preserving queued, and pause-only trimming (R08, V01, D09)', async () => {
    const openlistFetch: typeof fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { path: string };
      return new Response(
        JSON.stringify({
          code: 200,
          message: 'success',
          data: {
            name: path.posix.basename(body.path),
            size: 4096,
            is_dir: false,
            sign: 'ol-sign',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const adapter = new TrackingAdapter();
    const runtime = createAppRuntime({
      config: loadConfig({
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
        MEDIA_ROOTS: mediaRoot,
      }),
      dbPath: ':memory:',
      downloaderAdapter: adapter,
      openlistFetch,
      minMediaBytes: 512,
    });
    runtimes.push(runtime);
    const { app, db, downloadManager } = runtime;
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    // Global max=3, openlist max=1, aiostreams max=2
    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        maxConcurrentDownloads: 3,
        openlistEnabled: true,
        openlistUrl: 'http://openlist.local:5244',
      }),
    });
    await app.request('/api/providers/openlist', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ downloadLimits: { maxConcurrentDownloads: 1 } }),
    });
    await app.request('/api/providers/aiostreams', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ downloadLimits: { maxConcurrentDownloads: 2 } }),
    });

    // Enqueue 3 OpenList items first, then 2 AIOStreams items
    const ol1 = await downloadManager.enqueueDownload({
      mediaType: 'series',
      imdbId: 'tt1111111',
      title: 'OL Show',
      season: 1,
      episode: 1,
      sourceRef: { kind: 'openlist', path: '/quark/ep1.mkv' },
      destinationBaseDir: mediaRoot,
    });
    const ol2 = await downloadManager.enqueueDownload({
      mediaType: 'series',
      imdbId: 'tt1111111',
      title: 'OL Show',
      season: 1,
      episode: 2,
      sourceRef: { kind: 'openlist', path: '/quark/ep2.mkv' },
      destinationBaseDir: mediaRoot,
    });
    const ol3 = await downloadManager.enqueueDownload({
      mediaType: 'series',
      imdbId: 'tt1111111',
      title: 'OL Show',
      season: 1,
      episode: 3,
      sourceRef: { kind: 'openlist', path: '/quark/ep3.mkv' },
      destinationBaseDir: mediaRoot,
    });
    const aio1 = await downloadManager.enqueueDownload({
      mediaType: 'movie',
      imdbId: 'tt2222221',
      title: 'AIO Movie 1',
      sourceProvider: 'aiostreams',
      sourceUrl: 'https://cdn.example/aio1.mkv',
      destinationBaseDir: mediaRoot,
    });
    const aio2 = await downloadManager.enqueueDownload({
      mediaType: 'movie',
      imdbId: 'tt2222222',
      title: 'AIO Movie 2',
      sourceProvider: 'aiostreams',
      sourceUrl: 'https://cdn.example/aio2.mkv',
      destinationBaseDir: mediaRoot,
    });

    // OpenList capped at 1, but AIOStreams is NOT starved behind queued ol2 & ol3!
    expect(ol1.status).toBe('downloading');
    expect(ol1.aria2Gid).not.toBeNull();
    expect(ol2.status).toBe('queued');
    expect(ol2.aria2Gid).toBeNull();
    expect(ol3.status).toBe('queued');
    expect(ol3.aria2Gid).toBeNull();
    expect(aio1.status).toBe('downloading');
    expect(aio1.aria2Gid).not.toBeNull();
    expect(aio2.status).toBe('downloading');
    expect(aio2.aria2Gid).not.toBeNull();

    // Queue a 3rd AIOStreams item (blocked by both global cap 3 and aiostreams cap 2)
    const aio3 = await downloadManager.enqueueDownload({
      mediaType: 'movie',
      imdbId: 'tt2222223',
      title: 'AIO Movie 3',
      sourceProvider: 'aiostreams',
      sourceUrl: 'https://cdn.example/aio3.mkv',
      destinationBaseDir: mediaRoot,
    });
    expect(aio3.status).toBe('queued');
    expect(aio3.aria2Gid).toBeNull();

    // Pause aio1 -> frees a slot -> drainPendingDispatches() immediately dispatches aio3 (V03)!
    await downloadManager.pauseDownload(aio1.id);
    expect(downloadManager.getDownload(aio1.id)?.status).toBe('paused');
    expect(downloadManager.getDownload(aio3.id)?.status).toBe('downloading');
    expect(downloadManager.getDownload(aio3.id)?.aria2Gid).not.toBeNull();

    // Proof 3 / D09: Resume aio1 while aiostreams is at cap 2 (aio2 + aio3 active)
    // MUST NOT unpause aio1 in aria2; must mark DB 'queued' while keeping GID paused!
    adapter.unpausedGids.length = 0;
    const resumedAio1 = await downloadManager.resumeDownload(aio1.id);
    expect(resumedAio1.status).toBe('queued');
    expect(resumedAio1.aria2Gid).toBe(aio1.aria2Gid);
    expect(adapter.unpausedGids).toEqual([]);
    expect(adapter.statuses.get(aio1.aria2Gid!)?.status).toBe('paused');

    // V01: pollOnce() MUST preserve DB 'queued' on held paused GID (never revert to 'paused'!)
    await downloadManager.pollOnce();
    expect(downloadManager.getDownload(aio1.id)?.status).toBe('queued');

    // V01: reconcileOnStartup() MUST preserve DB 'queued' on held paused GID AND enforce concurrency!
    await downloadManager.reconcileOnStartup();
    expect(downloadManager.getDownload(aio1.id)?.status).toBe('queued');
    expect(adapter.statuses.get(aio1.aria2Gid!)?.status).toBe('paused');

    // V01: Shrink aiostreams cap from 2 -> 1 via PUT /api/providers/aiostreams (pause-only trimming!)
    adapter.pausedGids.length = 0;
    adapter.unpausedGids.length = 0;
    const shrinkRes = await app.request('/api/providers/aiostreams', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ downloadLimits: { maxConcurrentDownloads: 1 } }),
    });
    expect(shrinkRes.status).toBe(200);
    // aio3 (newer than aio2) was paused ONLY (never unpaused!) and transitioned to 'queued'
    expect(adapter.pausedGids).toEqual([downloadManager.getDownload(aio3.id)!.aria2Gid!]);
    expect(adapter.unpausedGids).toEqual([]);
    expect(downloadManager.getDownload(aio2.id)?.status).toBe('downloading');
    expect(downloadManager.getDownload(aio3.id)?.status).toBe('queued');

    // Clear ol2 & ol3 so pendingDispatch is empty, then complete aio2 ->
    // V01: drainPendingDispatches() MUST wake held paused GID aio1 even when pendingDispatch.size === 0!
    await downloadManager.cancelDownload(ol2.id);
    await downloadManager.cancelDownload(ol3.id);
    const aio2Row = db
      .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
      .get(aio2.id)!;
    mkdirSync(aio2Row.staging_dir, { recursive: true });
    writeFileSync(
      path.join(aio2Row.staging_dir, path.basename(aio2Row.destination_path)),
      makeMkvBuffer(2048),
    );
    adapter.statuses.get(aio2.aria2Gid!)!.status = 'complete';

    await downloadManager.pollOnce();
    expect(downloadManager.getDownload(aio2.id)?.status).toBe('completed');
    expect(downloadManager.getDownload(aio1.id)?.status).toBe('downloading');
    expect(adapter.unpausedGids).toContain(aio1.aria2Gid!);
  });

  test('V05: already-queued OpenList downloads finish via allowWhenDisabled: true after OpenList is toggled off', async () => {
    const resolvedPaths: string[] = [];
    const openlistFetch: typeof fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { path: string };
      resolvedPaths.push(body.path);
      return new Response(
        JSON.stringify({
          code: 200,
          message: 'success',
          data: {
            name: path.posix.basename(body.path),
            size: 4096,
            is_dir: false,
            sign: 'ol-sign',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const adapter = new TrackingAdapter();
    const runtime = createAppRuntime({
      config: loadConfig({
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
        MEDIA_ROOTS: mediaRoot,
      }),
      dbPath: ':memory:',
      downloaderAdapter: adapter,
      openlistFetch,
      minMediaBytes: 512,
    });
    runtimes.push(runtime);
    const { app, db, downloadManager } = runtime;
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    await app.request('/api/providers/openlist', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        enabled: true,
        config: { url: 'http://openlist.local:5244' },
        downloadLimits: { maxConcurrentDownloads: 1 },
      }),
    });

    const ol1 = await downloadManager.enqueueDownload({
      mediaType: 'series',
      imdbId: 'tt3333333',
      title: 'Drain Show',
      season: 1,
      episode: 1,
      sourceRef: { kind: 'openlist', path: '/quark/d1.mkv' },
      destinationBaseDir: mediaRoot,
    });
    const ol2 = await downloadManager.enqueueDownload({
      mediaType: 'series',
      imdbId: 'tt3333333',
      title: 'Drain Show',
      season: 1,
      episode: 2,
      sourceRef: { kind: 'openlist', path: '/quark/d2.mkv' },
      destinationBaseDir: mediaRoot,
    });
    expect(ol1.status).toBe('downloading');
    expect(ol2.status).toBe('queued');
    expect(resolvedPaths).toEqual(['/quark/d1.mkv']);

    // Disable OpenList while ol2 is still queued
    await app.request('/api/providers/openlist', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ enabled: false }),
    });

    // New enqueue fails with 400 PROVIDER_DISABLED
    const blockedRes = await app.request('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'series',
        imdbId: 'tt3333333',
        title: 'Drain Show',
        season: 1,
        episode: 3,
        sourceRef: { kind: 'openlist', path: '/quark/d3.mkv' },
        destinationBaseDir: mediaRoot,
      }),
    });
    expect(blockedRes.status).toBe(400);
    expect(((await blockedRes.json()) as { code: string }).code).toBe('PROVIDER_DISABLED');

    // Completing ol1 drains already-queued ol2 cleanly via allowWhenDisabled: true!
    const ol1Row = db
      .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
      .get(ol1.id)!;
    mkdirSync(ol1Row.staging_dir, { recursive: true });
    writeFileSync(
      path.join(ol1Row.staging_dir, path.basename(ol1Row.destination_path)),
      makeMkvBuffer(2048),
    );
    adapter.statuses.get(ol1.aria2Gid!)!.status = 'complete';

    await downloadManager.pollOnce();
    expect(downloadManager.getDownload(ol1.id)?.status).toBe('completed');
    expect(downloadManager.getDownload(ol2.id)?.status).toBe('downloading');
    expect(resolvedPaths).toEqual(['/quark/d1.mkv', '/quark/d2.mkv']);
  });

  test('dynamic per-provider aggregate speed budgeting (20M + 20M vs 50M and vs 30M), explicit 0 override in Aria2Adapter.addUri, and per-provider split (R09, D04, D10, V03)', async () => {
    const openlistFetch: typeof fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { path: string };
      return new Response(
        JSON.stringify({
          code: 200,
          message: 'success',
          data: { name: path.posix.basename(body.path), size: 4096, is_dir: false, sign: 's' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const adapter = new TrackingAdapter();
    const runtime = createAppRuntime({
      config: loadConfig({
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
        MEDIA_ROOTS: mediaRoot,
      }),
      dbPath: ':memory:',
      downloaderAdapter: adapter,
      openlistFetch,
    });
    runtimes.push(runtime);
    const { app, downloadManager } = runtime;
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    // Global 50M total, 0 per-file, 4 concurrent, split 16
    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        maxConcurrentDownloads: 4,
        downloadSpeedLimit: '50M',
        downloadPerFileSpeedLimit: '0',
        downloadSplit: 16,
      }),
    });

    // Provider A (aiostreams): 20M total; Provider B (openlist): 20M total, split 4
    await app.request('/api/providers/aiostreams', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ downloadLimits: { maxSpeedLimit: '20M' } }),
    });
    await app.request('/api/providers/openlist', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        enabled: true,
        config: { url: 'http://openlist.local:5244' },
        downloadLimits: { maxSpeedLimit: '20M', split: 4 },
      }),
    });

    // 1st aiostreams task -> gets full 20M share
    const a1 = await downloadManager.enqueueDownload({
      mediaType: 'movie',
      imdbId: 'tt5000001',
      title: 'A1',
      sourceProvider: 'aiostreams',
      sourceUrl: 'https://cdn.example/a1.mkv',
      destinationBaseDir: mediaRoot,
    });
    expect(adapter.addUriCalls[0]!.input.maxDownloadLimit).toBe('20M');
    expect(adapter.addUriCalls[0]!.input.split).toBe(16);

    // 2nd aiostreams task -> gets 10M share AND rebalances a1 live to 10M (total A <= 20M)
    adapter.taskOptionsHistory.length = 0;
    const a2 = await downloadManager.enqueueDownload({
      mediaType: 'movie',
      imdbId: 'tt5000002',
      title: 'A2',
      sourceProvider: 'aiostreams',
      sourceUrl: 'https://cdn.example/a2.mkv',
      destinationBaseDir: mediaRoot,
    });
    expect(adapter.addUriCalls[1]!.input.maxDownloadLimit).toBe('10M');
    expect(adapter.taskOptionsHistory).toEqual([
      { gid: a1.aria2Gid!, options: { maxDownloadLimit: '10M' } },
      { gid: a2.aria2Gid!, options: { maxDownloadLimit: '10M' } },
    ]);

    // 1st openlist task -> gets 20M share and split 4 (combined A+B <= 40M under global 50M!)
    const b1 = await downloadManager.enqueueDownload({
      mediaType: 'movie',
      imdbId: 'tt5000003',
      title: 'B1',
      sourceRef: { kind: 'openlist', path: '/quark/b1.mkv' },
      splitOverride: 8, // min(providerSplit=4, splitOverride=8) = 4
      destinationBaseDir: mediaRoot,
    });
    expect(adapter.addUriCalls[2]!.input.maxDownloadLimit).toBe('20M');
    expect(adapter.addUriCalls[2]!.input.split).toBe(4);

    // V03: Pause a2 -> a1 immediately rebalances back up to 20M!
    adapter.taskOptionsHistory.length = 0;
    await downloadManager.pauseDownload(a2.id);
    expect(adapter.taskOptionsHistory).toEqual([
      { gid: a1.aria2Gid!, options: { maxDownloadLimit: '20M' } },
    ]);

    // Resume a2 -> both rebalance back to 10M!
    adapter.taskOptionsHistory.length = 0;
    await downloadManager.resumeDownload(a2.id);
    expect(adapter.taskOptionsHistory).toEqual([
      { gid: a1.aria2Gid!, options: { maxDownloadLimit: '10M' } },
      { gid: a2.aria2Gid!, options: { maxDownloadLimit: '10M' } },
    ]);

    // Cancel a2 -> a1 rebalances back up to 20M!
    adapter.taskOptionsHistory.length = 0;
    await downloadManager.cancelDownload(a2.id);
    expect(adapter.taskOptionsHistory).toEqual([
      { gid: a1.aria2Gid!, options: { maxDownloadLimit: '20M' } },
    ]);

    // Now lower global total speed limit to 30M -> aria2 global max-overall-download-limit = 30M
    // while A stays capped at 20M and B stays capped at 20M (combined <= 30M)
    adapter.globalOptionsHistory.length = 0;
    adapter.taskOptionsHistory.length = 0;
    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ downloadSpeedLimit: '30M' }),
    });
    expect(adapter.globalOptionsHistory).toEqual([
      { maxConcurrentDownloads: 4, maxOverallDownloadLimit: '30M', maxDownloadLimit: '0' },
    ]);
    expect(adapter.taskOptionsHistory).toContainEqual({
      gid: a1.aria2Gid!,
      options: { maxDownloadLimit: '20M' },
    });
    expect(adapter.taskOptionsHistory).toContainEqual({
      gid: b1.aria2Gid!,
      options: { maxDownloadLimit: '20M' },
    });

    // V03: Global per-file = 5M, direct_url explicitly overrides perFileSpeedLimit = '0' (unlimited)
    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ downloadPerFileSpeedLimit: '5M' }),
    });
    await app.request('/api/providers/direct_url', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ downloadLimits: { perFileSpeedLimit: '0' } }),
    });
    const d1 = await downloadManager.enqueueDownload({
      mediaType: 'movie',
      imdbId: 'tt5000004',
      title: 'Direct Unlimited',
      sourceProvider: 'direct_url',
      sourceUrl: 'https://cdn.example/d1.mkv',
      destinationBaseDir: mediaRoot,
    });
    expect(d1.status).toBe('downloading');
    expect(adapter.addUriCalls[3]!.input.maxDownloadLimit).toBe('0');

    // Verify real Aria2Adapter.addUri() sends 'max-download-limit': '0' explicitly in JSON-RPC payload (V03)
    let capturedRpcBody: { params?: unknown[] } | null = null;
    const rpcFetch: typeof fetch = (async (_url, init) => {
      capturedRpcBody = JSON.parse(String(init?.body ?? '{}')) as { params?: unknown[] };
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: '1', result: 'real-gid-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const realAdapter = new Aria2Adapter({
      rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
      fetchFn: rpcFetch,
    });
    await realAdapter.addUri({
      url: 'https://cdn.example/unlimited.mkv',
      dir: mediaRoot,
      maxDownloadLimit: '0',
    });
    const rpcOptions = capturedRpcBody!.params![1] as Record<string, unknown>;
    expect(rpcOptions['max-download-limit']).toBe('0');
  });

  test('concurrent same-provider enqueueDownload calls converge to exact aggregate speed share and recover on partial failure (R09 race fix)', async () => {
    let failSecond = false;
    let callIndex = 0;

    class DelayedTrackingAdapter extends TrackingAdapter {
      public effectiveLimitByGid = new Map<string, string | undefined>();

      override async addUri(input: AddDownloadTaskInput): Promise<string> {
        const myIndex = ++callIndex;
        await new Promise((resolve) => setTimeout(resolve, 25));
        if (failSecond && myIndex === 2) {
          throw new Error('simulated transient addUri failure');
        }
        const gid = await super.addUri(input);
        this.effectiveLimitByGid.set(gid, input.maxDownloadLimit);
        return gid;
      }

      override async changeOption(gid: string, options: DownloadTaskOptionUpdate): Promise<void> {
        await super.changeOption(gid, options);
        if (options.maxDownloadLimit !== undefined) {
          this.effectiveLimitByGid.set(gid, options.maxDownloadLimit);
        }
      }
    }

    const adapter = new DelayedTrackingAdapter();
    const runtime = createAppRuntime({
      config: loadConfig({
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
        MEDIA_ROOTS: mediaRoot,
      }),
      dbPath: ':memory:',
      downloaderAdapter: adapter,
    });
    runtimes.push(runtime);
    const { app, downloadManager } = runtime;
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        maxConcurrentDownloads: 4,
        downloadSpeedLimit: '50M',
        downloadPerFileSpeedLimit: '0',
      }),
    });
    await app.request('/api/providers/aiostreams', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ downloadLimits: { maxSpeedLimit: '20M' } }),
    });

    // 1. Concurrent starts both succeed -> final effective cap on BOTH must be '10M' (20M / 2)
    const [c1, c2] = await Promise.all([
      downloadManager.enqueueDownload({
        mediaType: 'movie',
        imdbId: 'tt6000001',
        title: 'Concurrent 1',
        sourceProvider: 'aiostreams',
        sourceUrl: 'https://cdn.example/c1.mkv',
        destinationBaseDir: mediaRoot,
      }),
      downloadManager.enqueueDownload({
        mediaType: 'movie',
        imdbId: 'tt6000002',
        title: 'Concurrent 2',
        sourceProvider: 'aiostreams',
        sourceUrl: 'https://cdn.example/c2.mkv',
        destinationBaseDir: mediaRoot,
      }),
    ]);

    expect(c1.status).toBe('downloading');
    expect(c2.status).toBe('downloading');
    expect(adapter.effectiveLimitByGid.get(c1.aria2Gid!)).toBe('10M');
    expect(adapter.effectiveLimitByGid.get(c2.aria2Gid!)).toBe('10M');

    // Clean up c1 & c2 before testing concurrent start where 2nd fails
    await downloadManager.cancelDownload(c1.id);
    await downloadManager.cancelDownload(c2.id);

    // 2. Concurrent starts where 2nd fails during addUri -> survivor recovers full '20M' cap
    callIndex = 0;
    failSecond = true;
    const [res1, res2] = await Promise.allSettled([
      downloadManager.enqueueDownload({
        mediaType: 'movie',
        imdbId: 'tt6000003',
        title: 'Survivor 1',
        sourceProvider: 'aiostreams',
        sourceUrl: 'https://cdn.example/s1.mkv',
        destinationBaseDir: mediaRoot,
      }),
      downloadManager.enqueueDownload({
        mediaType: 'movie',
        imdbId: 'tt6000004',
        title: 'Fail 2',
        sourceProvider: 'aiostreams',
        sourceUrl: 'https://cdn.example/s2.mkv',
        destinationBaseDir: mediaRoot,
      }),
    ]);

    expect(res1.status).toBe('fulfilled');
    expect(res2.status).toBe('rejected');
    if (res1.status === 'fulfilled') {
      expect(adapter.effectiveLimitByGid.get(res1.value.aria2Gid!)).toBe('20M');
    }
  });

  test('serialized rebalanceProviderSpeedLimits prevents slow in-flight syncEngineSettings RPC from overwriting newer share (R09 Round 2 race fix)', async () => {
    let releaseDelayedChangeOption!: () => void;
    let delayedChangeOptionEntered!: () => void;
    const delayedEnteredPromise = new Promise<void>((resolve) => {
      delayedChangeOptionEntered = resolve;
    });
    const delayGate = new Promise<void>((resolve) => {
      releaseDelayedChangeOption = resolve;
    });
    let delayNextChangeOption = false;

    class ReorderTestAdapter extends TrackingAdapter {
      public effectiveLimitByGid = new Map<string, string | undefined>();

      override async addUri(input: AddDownloadTaskInput): Promise<string> {
        const gid = await super.addUri(input);
        this.effectiveLimitByGid.set(gid, input.maxDownloadLimit);
        return gid;
      }

      override async changeOption(gid: string, options: DownloadTaskOptionUpdate): Promise<void> {
        if (delayNextChangeOption) {
          delayNextChangeOption = false;
          delayedChangeOptionEntered();
          await delayGate;
        }
        await super.changeOption(gid, options);
        if (options.maxDownloadLimit !== undefined) {
          this.effectiveLimitByGid.set(gid, options.maxDownloadLimit);
        }
      }
    }

    const adapter = new ReorderTestAdapter();
    const runtime = createAppRuntime({
      config: loadConfig({
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
        MEDIA_ROOTS: mediaRoot,
      }),
      dbPath: ':memory:',
      downloaderAdapter: adapter,
    });
    runtimes.push(runtime);
    const { app, downloadManager } = runtime;
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        maxConcurrentDownloads: 4,
        downloadSpeedLimit: '50M',
        downloadPerFileSpeedLimit: '0',
      }),
    });
    await app.request('/api/providers/aiostreams', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ downloadLimits: { maxSpeedLimit: '20M' } }),
    });

    // 1. Start Task A alone -> gets 20M
    const a = await downloadManager.enqueueDownload({
      mediaType: 'movie',
      imdbId: 'tt7000001',
      title: 'Overlap A',
      sourceProvider: 'aiostreams',
      sourceUrl: 'https://cdn.example/overlap-a.mkv',
      destinationBaseDir: mediaRoot,
    });
    expect(adapter.effectiveLimitByGid.get(a.aria2Gid!)).toBe('20M');

    // 2. Start syncEngineSettings() with its changeOption(A, '20M') stalled mid-flight
    delayNextChangeOption = true;
    const syncPromise = downloadManager.syncEngineSettings();
    await delayedEnteredPromise;

    // 3. Enqueue Task B while syncEngineSettings's stale 20M changeOption is in-flight
    const enqueueBPromise = downloadManager.enqueueDownload({
      mediaType: 'movie',
      imdbId: 'tt7000002',
      title: 'Overlap B',
      sourceProvider: 'aiostreams',
      sourceUrl: 'https://cdn.example/overlap-b.mkv',
      destinationBaseDir: mediaRoot,
    });

    // Allow B's addUri & DB commit to complete and queue its rebalance behind syncEngineSettings
    await new Promise((resolve) => setTimeout(resolve, 20));

    // 4. Release the delayed stale 20M RPC and wait for both operations to settle
    releaseDelayedChangeOption();
    const [, b] = await Promise.all([syncPromise, enqueueBPromise]);

    // Serialized rebalance guarantees final limits converge to 10M each (20M total <= 20M cap)
    expect(adapter.effectiveLimitByGid.get(a.aria2Gid!)).toBe('10M');
    expect(adapter.effectiveLimitByGid.get(b.aria2Gid!)).toBe('10M');
  });

  test('pollOnce does not emit download.progress for scheduler-held queued GIDs and concurrency shrink emits download.queued', async () => {
    const adapter = new TrackingAdapter();
    const runtime = createAppRuntime({
      config: loadConfig({
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
        MEDIA_ROOTS: mediaRoot,
      }),
      dbPath: ':memory:',
      downloaderAdapter: adapter,
      minMediaBytes: 512,
    });
    runtimes.push(runtime);
    const { app, db, downloadManager, eventBus } = runtime;
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ maxConcurrentDownloads: 2 }),
    });

    const adminRow = db
      .query<{ id: number }, []>("SELECT id FROM users WHERE role = 'admin' LIMIT 1")
      .get()!;

    const d1 = await downloadManager.enqueueDownload({
      mediaType: 'movie',
      imdbId: 'tt8100001',
      title: 'Queued SSE A',
      sourceProvider: 'aiostreams',
      sourceUrl: 'https://cdn.example/q-a.mkv',
      destinationBaseDir: mediaRoot,
      createdBy: adminRow.id,
    });
    const d2 = await downloadManager.enqueueDownload({
      mediaType: 'movie',
      imdbId: 'tt8100002',
      title: 'Queued SSE B',
      sourceProvider: 'aiostreams',
      sourceUrl: 'https://cdn.example/q-b.mkv',
      destinationBaseDir: mediaRoot,
      createdBy: adminRow.id,
    });

    // Run pollOnce so linked direct request items advance to 'downloading'
    await downloadManager.pollOnce();
    const d2ItemBefore = db
      .query<{ status: string }, [number]>('SELECT status FROM request_items WHERE download_id = ?')
      .get(d2.id);
    expect(d2ItemBefore?.status).toBe('downloading');

    const progressIds: number[] = [];
    const queuedIds: number[] = [];
    eventBus.on('download.progress', (p) => {
      progressIds.push(p.downloadId);
    });
    eventBus.on('download.queued', (p) => {
      queuedIds.push(p.downloadId);
    });

    // Shrink global concurrency from 2 -> 1 -> d2 is paused-and-queued and emits download.queued
    const shrinkRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ maxConcurrentDownloads: 1 }),
    });
    expect(shrinkRes.status).toBe(200);
    expect(downloadManager.getDownload(d2.id)?.status).toBe('queued');
    expect(queuedIds).toContain(d2.id);

    // Linked request item for d2 is reverted to 'queued'
    const d2Item = db
      .query<{ status: string }, [number]>('SELECT status FROM request_items WHERE download_id = ?')
      .get(d2.id);
    expect(d2Item?.status).toBe('queued');

    // Wait past sseThrottleMs (1000ms) so active downloads emit progress,
    // and verify queued d2 NEVER emits download.progress (which would flip clients to Downloading)
    await new Promise((resolve) => setTimeout(resolve, 1050));
    progressIds.length = 0;
    await downloadManager.pollOnce();
    expect(progressIds).toContain(d1.id);
    expect(progressIds).not.toContain(d2.id);
    expect(downloadManager.getDownload(d2.id)?.status).toBe('queued');

    // Blocker #4: completing d1 drains scheduler-held queued GID d2 -> immediately flips linked
    // request_items back to 'downloading' and emits download.progress + request.updated
    const requestUpdatedIds: number[] = [];
    eventBus.on('request.updated', (p) => {
      requestUpdatedIds.push(p.requestId);
    });
    progressIds.length = 0;
    const d1Row = db
      .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
      .get(d1.id)!;
    mkdirSync(d1Row.staging_dir, { recursive: true });
    writeFileSync(
      path.join(d1Row.staging_dir, path.basename(d1Row.destination_path)),
      makeMkvBuffer(2048),
    );
    adapter.statuses.get(d1.aria2Gid!)!.status = 'complete';

    await downloadManager.pollOnce();
    expect(downloadManager.getDownload(d1.id)?.status).toBe('completed');
    expect(downloadManager.getDownload(d2.id)?.status).toBe('downloading');
    expect(progressIds).toContain(d2.id);
    const d2ItemAfterDrain = db
      .query<{ status: string; request_id: number }, [number]>(
        'SELECT status, request_id FROM request_items WHERE download_id = ?',
      )
      .get(d2.id);
    expect(d2ItemAfterDrain?.status).toBe('downloading');
    expect(requestUpdatedIds).toContain(d2ItemAfterDrain!.request_id);

    // Blocker #2 & #3: raise cap to 2 so d3 dispatches alongside d2, then test HTTP 429 requeue AND reconcileOnStartup
    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ maxConcurrentDownloads: 2 }),
    });
    const d3 = await downloadManager.enqueueDownload({
      mediaType: 'movie',
      imdbId: 'tt8100003',
      title: 'Rate Limit Requeue',
      sourceProvider: 'aiostreams',
      sourceUrl: 'https://cdn.example/q-c.mkv',
      destinationBaseDir: mediaRoot,
      createdBy: adminRow.id,
    });
    const d3AfterCap = downloadManager.getDownload(d3.id)!;
    expect(d3AfterCap.status).toBe('downloading');
    await downloadManager.pollOnce();
    const d3ItemBefore429 = db
      .query<{ status: string; request_id: number }, [number]>(
        'SELECT status, request_id FROM request_items WHERE download_id = ?',
      )
      .get(d3.id);
    expect(d3ItemBefore429?.status).toBe('downloading');

    // Blocker #3: with maxConcurrentDownloads=1 and d3 active, reconcileOnStartup sees d2 as 'waiting' ->
    // d2 stays 'queued' and its linked request_item is reverted from 'downloading' to 'queued'
    db.query("UPDATE settings SET value_json = '1' WHERE key = 'maxConcurrentDownloads'").run();
    adapter.statuses.get(d2.aria2Gid!)!.status = 'waiting';
    await downloadManager.reconcileOnStartup();
    expect(downloadManager.getDownload(d2.id)?.status).toBe('queued');
    const d2ItemAfterReconcile = db
      .query<{ status: string }, [number]>('SELECT status FROM request_items WHERE download_id = ?')
      .get(d2.id);
    expect(d2ItemAfterReconcile?.status).toBe('queued');

    // Blocker #2: HTTP 429 requeue in pollOnce reverts linked request_items to 'queued' and emits download.queued + request.updated
    queuedIds.length = 0;
    requestUpdatedIds.length = 0;
    adapter.statuses.set(d3AfterCap.aria2Gid!, {
      gid: d3AfterCap.aria2Gid!,
      status: 'error',
      totalLength: 0,
      completedLength: 0,
      downloadSpeed: 0,
      errorCode: '22',
      errorMessage: 'The response status is not successful. status=429',
      files: [],
    });
    await downloadManager.pollOnce();
    expect(downloadManager.getDownload(d3.id)?.status).toBe('queued');
    expect(queuedIds).toContain(d3.id);
    const d3ItemAfter429 = db
      .query<{ status: string }, [number]>('SELECT status FROM request_items WHERE download_id = ?')
      .get(d3.id);
    expect(d3ItemAfter429?.status).toBe('queued');
    expect(requestUpdatedIds).toContain(d3ItemBefore429!.request_id);
  });
});
