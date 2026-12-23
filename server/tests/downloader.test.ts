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
import { openDatabase, type EventJobRow } from '../src/db';
import { DomainEventBus } from '../src/events/bus';
import { createAppRuntime, type AppRuntime } from '../src/index';
import { AioStreamsError, AioStreamsService } from '../src/services/aiostreams';
import {
  Aria2Adapter,
  type AddDownloadTaskInput,
  type DownloadTaskStatus,
  type DownloaderAdapter,
  type GlobalDownloaderOptions,
} from '../src/services/aria2';
import { DownloadManager } from '../src/services/downloader';
import { getStagingDir } from '../src/services/filesystem';

function makeMkvBuffer(size: number): Buffer {
  const buf = Buffer.alloc(size, 0x11);
  buf[0] = 0x1a;
  buf[1] = 0x45;
  buf[2] = 0xdf;
  buf[3] = 0xa3;
  return buf;
}

function extractCookie(res: Response): string {
  const header = res.headers.get('set-cookie') ?? '';
  const match = header.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`));
  if (!match?.[1]) throw new Error('Missing cookie');
  return `${SESSION_COOKIE_NAME}=${match[1]}`;
}

class MockDownloaderAdapter implements DownloaderAdapter {
  public tasks = new Map<string, DownloadTaskStatus>();
  public addedInputs: Array<{ gid: string; input: AddDownloadTaskInput }> = [];
  public removedGids: string[] = [];
  public pausedGids: string[] = [];
  public unpausedGids: string[] = [];
  public healthy = true;
  private nextId = 1;

  async addUri(input: AddDownloadTaskInput): Promise<string> {
    const gid = `gid-${this.nextId++}`;
    this.addedInputs.push({ gid, input });
    this.tasks.set(gid, {
      gid,
      status: 'active',
      totalLength: 4096,
      completedLength: 512,
      downloadSpeed: 1024,
      files: [
        {
          path: path.join(input.dir, input.out ?? 'media.mkv'),
          length: 4096,
          completedLength: 512,
          selected: true,
        },
      ],
    });
    return gid;
  }

  async tellStatus(gid: string): Promise<DownloadTaskStatus | null> {
    return this.tasks.get(gid) ?? null;
  }

  async pause(gid: string): Promise<void> {
    this.pausedGids.push(gid);
    const task = this.tasks.get(gid);
    if (task) task.status = 'paused';
  }

  async unpause(gid: string): Promise<void> {
    this.unpausedGids.push(gid);
    const task = this.tasks.get(gid);
    if (task) task.status = 'active';
  }

  async forceRemove(gid: string): Promise<void> {
    this.removedGids.push(gid);
    this.tasks.delete(gid);
  }

  async ping(): Promise<{ ok: boolean; version?: string; detail?: string }> {
    if (!this.healthy) {
      return { ok: false, detail: 'aria2 RPC unavailable' };
    }
    return { ok: true, version: '1.37.0-mock' };
  }

  async changeGlobalOption(_options: GlobalDownloaderOptions): Promise<void> {
    // no-op
  }
}

describe('DownloadManager, Startup Reconciliation, Routes & Live aria2c Smoke', () => {
  let tempRoot: string;
  let moviesRoot: string;
  let tvRoot: string;
  const runtimes: AppRuntime[] = [];

  beforeEach(() => {
    tempRoot = realpathSync(mkdtempSync(path.join(tmpdir(), 'bro-watch-dl-')));
    moviesRoot = path.join(tempRoot, 'movies');
    tvRoot = path.join(tempRoot, 'tv');
    mkdirSync(moviesRoot, { recursive: true });
    mkdirSync(tvRoot, { recursive: true });
  });

  afterEach(() => {
    while (runtimes.length > 0) {
      runtimes.pop()?.close();
    }
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test('completes valid staged download atomically, enqueues Jellyfin outbox in-tx, and emits download.completed', async () => {
    const db = openDatabase(':memory:');
    try {
      const now = Date.now();
      db.query(
        'INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)',
      ).run('jellyfinEnabled', 'true', now);

      const eventBus = new DomainEventBus();
      const completedEvents: Array<{ downloadId: number; destinationPath?: string }> = [];
      eventBus.on('download.completed', (p) => {
        completedEvents.push(p);
      });

      const adapter = new MockDownloaderAdapter();
      const manager = new DownloadManager({
        db,
        config: loadConfig({ MEDIA_ROOTS: `${moviesRoot},${tvRoot}` }),
        adapter,
        eventBus,
        minMediaBytes: 1024,
      });

      const dl = await manager.enqueueDownload({
        mediaType: 'movie',
        imdbId: 'tt1375666',
        title: 'Inception',
        year: '2010',
        sourceUrl: 'https://cdn.example.invalid/token/secret-token-123/inception.mkv?sig=abc',
        sourceHeaders: { 'User-Agent': 'bro-watch-test' },
        destinationBaseDir: moviesRoot,
        originalFilename: 'inception.mkv',
        useJellyfinNaming: true,
        expectedBytes: 4096,
      });

      expect(dl.status).toBe('queued');
      expect(dl.sourceUrlRedacted).not.toContain('sig=abc');
      expect(dl.stagingDir).toBe(getStagingDir(moviesRoot, dl.id));
      expect(dl.aria2Gid).toBe('gid-1');

      // Write valid MKV into staging and mark aria2 task complete
      mkdirSync(dl.stagingDir, { recursive: true });
      writeFileSync(path.join(dl.stagingDir, 'Inception (2010).mkv'), makeMkvBuffer(4096));
      adapter.tasks.get('gid-1')!.status = 'complete';

      await manager.pollOnce();

      const updated = manager.getDownload(dl.id)!;
      expect(updated.status).toBe('completed');
      expect(existsSync(updated.destinationPath)).toBe(true);
      expect(existsSync(dl.stagingDir)).toBe(false);
      expect(completedEvents.length).toBe(1);
      expect(completedEvents[0]!.downloadId).toBe(dl.id);

      // Outbox job enqueued in same transaction
      const jobs = db
        .query<EventJobRow, []>("SELECT * FROM event_jobs WHERE event_type = 'jellyfin.refresh'")
        .all();
      expect(jobs.length).toBe(1);

      // DELETE on terminal history row NEVER deletes final file in media root!
      expect(manager.deleteDownloadHistory(dl.id)).toBe(true);
      expect(manager.getDownload(dl.id)).toBeNull();
      expect(existsSync(updated.destinationPath)).toBe(true);
    } finally {
      db.close();
    }
  });

  test('rejects HTML error page during pre-move validation, cleans staging, marks failed, and never emits completed', async () => {
    const db = openDatabase(':memory:');
    try {
      const eventBus = new DomainEventBus();
      let completedCount = 0;
      const failedErrors: string[] = [];
      eventBus.on('download.completed', () => {
        completedCount += 1;
      });
      eventBus.on('download.failed', (p) => {
        failedErrors.push(p.error);
      });

      const adapter = new MockDownloaderAdapter();
      const manager = new DownloadManager({
        db,
        config: loadConfig({ MEDIA_ROOTS: moviesRoot }),
        adapter,
        eventBus,
        minMediaBytes: 512,
      });

      const dl = await manager.enqueueDownload({
        mediaType: 'movie',
        imdbId: 'tt0133093',
        title: 'The Matrix',
        year: '1999',
        sourceUrl: 'https://cdn.example.invalid/matrix.mkv',
        destinationBaseDir: moviesRoot,
        originalFilename: 'matrix.mkv',
        useJellyfinNaming: true,
      });

      mkdirSync(dl.stagingDir, { recursive: true });
      writeFileSync(
        path.join(dl.stagingDir, 'The Matrix (1999).mkv'),
        `<!DOCTYPE html><html><body>Placeholder error${' '.repeat(1024)}</body></html>`,
        'utf8',
      );
      adapter.tasks.get(dl.aria2Gid!)!.status = 'complete';

      await manager.pollOnce();

      const after = manager.getDownload(dl.id)!;
      expect(after.status).toBe('failed');
      expect(after.errorMessage).toContain('HTML');
      expect(existsSync(after.destinationPath)).toBe(false);
      expect(existsSync(dl.stagingDir)).toBe(false);
      expect(completedCount).toBe(0);
      expect(failedErrors.length).toBe(1);
    } finally {
      db.close();
    }
  });

  test('DB-authoritative reconcileOnStartup recovers queued, downloading, paused, validating, and moving crash states', async () => {
    const db = openDatabase(':memory:');
    try {
      const adapter = new MockDownloaderAdapter();
      const eventBus = new DomainEventBus();
      const manager = new DownloadManager({
        db,
        config: loadConfig({ MEDIA_ROOTS: moviesRoot }),
        adapter,
        eventBus,
        minMediaBytes: 1024,
      });

      const now = Date.now();
      const insertRow = (
        title: string,
        status: string,
        gid: string | null,
        destName: string,
      ): { id: number; stagingDir: string; destPath: string } => {
        const destPath = path.join(moviesRoot, destName);
        const res = db
          .query(
            `INSERT INTO downloads (
              media_type, imdb_id, title, season_key, episode_key, status, aria2_gid,
              destination_root, destination_path, staging_dir, collision_policy, jellyfin_naming,
              created_at, updated_at
            ) VALUES ('movie', 'tt0000001', ?, -1, -1, ?, ?, ?, ?, ?, 'error', 0, ?, ?)`,
          )
          .run(title, status, gid, moviesRoot, destPath, '', now, now);
        const id = Number(res.lastInsertRowid);
        const stagingDir = getStagingDir(moviesRoot, id);
        db.query('UPDATE downloads SET staging_dir = ? WHERE id = ?').run(stagingDir, id);
        return { id, stagingDir, destPath };
      };

      // 1) moving: final file already moved, staging gone -> recovers to completed
      const rowMovingDone = insertRow('MovedAlready', 'moving', null, 'moved-already.mkv');
      writeFileSync(rowMovingDone.destPath, makeMkvBuffer(2048));

      // 2) validating: valid staged file still in staging -> moves & completes
      const rowValidating = insertRow('ValidStaged', 'validating', null, 'valid-staged.mkv');
      mkdirSync(rowValidating.stagingDir, { recursive: true });
      writeFileSync(path.join(rowValidating.stagingDir, 'valid-staged.mkv'), makeMkvBuffer(2048));

      // 3) downloading: aria2 GID gone after restart, partial staging file with .aria2 -> cleans staging & marks failed
      const rowInterrupted = insertRow('Interrupted', 'downloading', 'stale-gid-1', 'interrupted.mkv');
      mkdirSync(rowInterrupted.stagingDir, { recursive: true });
      writeFileSync(path.join(rowInterrupted.stagingDir, 'interrupted.mkv'), makeMkvBuffer(2048));
      writeFileSync(path.join(rowInterrupted.stagingDir, 'interrupted.mkv.aria2'), 'ctrl');

      // 4) paused: still live in aria2 -> stays paused
      const rowPausedLive = insertRow('PausedLive', 'paused', 'live-paused-gid', 'paused-live.mkv');
      adapter.tasks.set('live-paused-gid', {
        gid: 'live-paused-gid',
        status: 'paused',
        totalLength: 4096,
        completedLength: 1024,
        downloadSpeed: 0,
        files: [],
      });

      // 5) queued without gid (crashed before dispatch) -> marks failed cleanly
      const rowQueuedNoGid = insertRow('QueuedNoGid', 'queued', null, 'queued-no-gid.mkv');

      const summary = await manager.reconcileOnStartup();
      expect(summary.total).toBe(5);
      expect(summary.completed).toBe(2);
      expect(summary.active).toBe(1);
      expect(summary.failed).toBe(2);

      expect(manager.getDownload(rowMovingDone.id)?.status).toBe('completed');
      expect(manager.getDownload(rowValidating.id)?.status).toBe('completed');
      expect(existsSync(rowValidating.destPath)).toBe(true);
      expect(existsSync(rowValidating.stagingDir)).toBe(false);

      expect(manager.getDownload(rowInterrupted.id)?.status).toBe('failed');
      expect(existsSync(rowInterrupted.stagingDir)).toBe(false);

      expect(manager.getDownload(rowPausedLive.id)?.status).toBe('paused');
      expect(manager.getDownload(rowQueuedNoGid.id)?.status).toBe('failed');
    } finally {
      db.close();
    }
  });

  test('cancel stops aria2, deletes staging, reverts linked request_item, and retry fetches fresh URL', async () => {
    const db = openDatabase(':memory:');
    try {
      const now = Date.now();
      db.query(
        'INSERT INTO users (username, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      ).run('user1', 'hash', 'user', now, now);
      db.query(
        `INSERT INTO requests (user_id, media_type, imdb_id, title, status, created_at, updated_at)
         VALUES (1, 'movie', 'tt1111111', 'Arrival', 'downloading', ?, ?)`,
      ).run(now, now);
      db.query(
        `INSERT INTO request_items (request_id, season_key, episode_key, status, created_at, updated_at)
         VALUES (1, -1, -1, 'queued', ?, ?)`,
      ).run(now, now);

      const adapter = new MockDownloaderAdapter();
      const eventBus = new DomainEventBus();
      const cancelledEvents: number[] = [];
      eventBus.on('download.cancelled', (p) => {
        cancelledEvents.push(p.downloadId);
      });

      const manager = new DownloadManager({
        db,
        config: loadConfig({ MEDIA_ROOTS: moviesRoot }),
        adapter,
        eventBus,
        minMediaBytes: 1024,
        resolveFreshStreamUrl: async (dl) => ({
          url: `https://fresh.example.invalid/refetched/${dl.id}.mkv?token=fresh999`,
          headers: { 'X-Fresh': 'yes' },
        }),
      });

      const dl = await manager.enqueueDownload({
        requestId: 1,
        requestItemId: 1,
        mediaType: 'movie',
        imdbId: 'tt1111111',
        title: 'Arrival',
        year: '2016',
        sourceUrl: 'https://old.example.invalid/expired.mkv',
        sourceFingerprint: { releaseGroup: 'NTb', resolution: '1080p' },
        destinationBaseDir: moviesRoot,
        originalFilename: 'arrival.mkv',
        useJellyfinNaming: true,
      });

      mkdirSync(dl.stagingDir, { recursive: true });
      writeFileSync(path.join(dl.stagingDir, 'partial.mkv'), 'partial');

      const cancelled = await manager.cancelDownload(dl.id);
      expect(cancelled.status).toBe('cancelled');
      expect(adapter.removedGids).toContain(dl.aria2Gid!);
      expect(existsSync(dl.stagingDir)).toBe(false);
      expect(cancelledEvents).toEqual([dl.id]);

      // Linked request_item reverted back to pending and parent request to pending
      const itemRow = db
        .query<{ status: string; download_id: number | null }, []>(
          'SELECT status, download_id FROM request_items WHERE id = 1',
        )
        .get();
      expect(itemRow).toEqual({ status: 'pending', download_id: null });
      const reqRow = db
        .query<{ status: string }, []>('SELECT status FROM requests WHERE id = 1')
        .get();
      expect(reqRow?.status).toBe('pending');

      // Retry without explicit URL invokes resolveFreshStreamUrl cleanly
      const retried = await manager.retryDownload(dl.id);
      expect(retried.status).toBe('queued');
      expect(retried.aria2Gid).toBe('gid-2');
      expect(adapter.addedInputs[1]!.input.url).toContain('fresh.example.invalid/refetched/');
      expect(retried.sourceUrlRedacted).not.toContain('fresh999');
    } finally {
      db.close();
    }
  });

  test('/api/downloads enforces RBAC 403, 409 collision, pause/resume/cancel/delete, and /api/ready checks aria2', async () => {
    const adapter = new MockDownloaderAdapter();
    const runtime = createAppRuntime({
      config: loadConfig({
        MEDIA_ROOTS: moviesRoot,
        ARIA2_RPC_URL: 'http://127.0.0.1:6800/jsonrpc',
      }),
      dbPath: ':memory:',
      downloaderAdapter: adapter,
    });
    runtimes.push(runtime);
    const { app } = runtime;

    // Ready returns 200 when aria2 healthy, 503 when unhealthy
    expect((await app.request('/api/ready')).status).toBe(200);
    adapter.healthy = false;
    const degradedRes = await app.request('/api/ready');
    expect(degradedRes.status).toBe(503);
    const degradedBody = (await degradedRes.json()) as {
      ok: boolean;
      checks: { aria2?: { ok: boolean } };
    };
    expect(degradedBody.checks.aria2?.ok).toBe(false);
    adapter.healthy = true;

    // Setup admin + normal user
    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'AdminPassword123!' }),
    });
    const adminCookie = extractCookie(setupRes);
    await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'user', password: 'UserPassword123!', role: 'user' }),
    });
    const userLogin = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'user', password: 'UserPassword123!' }),
    });
    const userCookie = extractCookie(userLogin);

    // Normal user gets 403
    expect(
      (await app.request('/api/downloads', { headers: { Cookie: userCookie } })).status,
    ).toBe(403);

    // Pre-create existing destination file to test 409 collision on POST /api/downloads
    const existingDir = path.join(moviesRoot, 'Blade Runner (1982)');
    mkdirSync(existingDir, { recursive: true });
    writeFileSync(path.join(existingDir, 'Blade Runner (1982).mkv'), 'existing');

    const conflictRes = await app.request('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt0083658',
        title: 'Blade Runner',
        year: '1982',
        sourceUrl: 'https://cdn.example.invalid/br.mkv',
        destinationBaseDir: moviesRoot,
        originalFilename: 'br.mkv',
        useJellyfinNaming: true,
      }),
    });
    expect(conflictRes.status).toBe(409);
    const conflictBody = (await conflictRes.json()) as { code: string };
    expect(conflictBody.code).toBe('DESTINATION_EXISTS');

    // Enqueue with suffix policy succeeds
    const enqueueRes = await app.request('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt0083658',
        title: 'Blade Runner',
        year: '1982',
        sourceUrl: 'https://cdn.example.invalid/br.mkv',
        destinationBaseDir: moviesRoot,
        originalFilename: 'br.mkv',
        useJellyfinNaming: true,
        collisionPolicy: 'suffix',
      }),
    });
    expect(enqueueRes.status).toBe(201);
    const { download } = (await enqueueRes.json()) as { download: { id: number; destinationPath: string } };
    expect(download.destinationPath).toBe(
      path.join(existingDir, 'Blade Runner (1982) (1).mkv'),
    );

    // Pause, resume, reject DELETE while active, then cancel and DELETE terminal row
    expect(
      (
        await app.request(`/api/downloads/${download.id}/pause`, {
          method: 'POST',
          headers: { Cookie: adminCookie },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request(`/api/downloads/${download.id}/resume`, {
          method: 'POST',
          headers: { Cookie: adminCookie },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request(`/api/downloads/${download.id}`, {
          method: 'DELETE',
          headers: { Cookie: adminCookie },
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await app.request(`/api/downloads/${download.id}/cancel`, {
          method: 'POST',
          headers: { Cookie: adminCookie },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request(`/api/downloads/${download.id}`, {
          method: 'DELETE',
          headers: { Cookie: adminCookie },
        })
      ).status,
    ).toBe(200);
  });

  test('live aria2c smoke test: downloads valid MKV atomically and rejects HTML error page', async () => {
    const aria2Bin = Bun.which('aria2c');
    expect(aria2Bin).toBeTruthy();

    const validMkvBytes = makeMkvBuffer(64 * 1024);
    const htmlErrorBytes = Buffer.from(
      `<!DOCTYPE html><html><body><h1>403 Expired Link</h1>${'x'.repeat(8192)}</body></html>`,
      'utf8',
    );

    const httpServer = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/valid.mkv') {
          return new Response(new Uint8Array(validMkvBytes), {
            status: 200,
            headers: { 'Content-Type': 'video/x-matroska' },
          });
        }
        if (url.pathname === '/error.mkv') {
          return new Response(new Uint8Array(htmlErrorBytes), {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          });
        }
        return new Response('Not found', { status: 404 });
      },
    });

    // Pick a free ephemeral port for aria2c RPC
    const portProbe = Bun.serve({ port: 0, fetch: () => new Response('ok') });
    const rpcPort = portProbe.port!;
    portProbe.stop(true);

    const rpcSecret = 'test-aria2-secret-42';
    const aria2Proc = Bun.spawn(
      [
        aria2Bin!,
        '--enable-rpc=true',
        '--rpc-listen-all=false',
        `--rpc-listen-port=${rpcPort}`,
        `--rpc-secret=${rpcSecret}`,
        '--allow-overwrite=true',
        '--auto-file-renaming=false',
        '--file-allocation=none',
        '--quiet=true',
      ],
      { stdout: 'ignore', stderr: 'ignore' },
    );

    const db = openDatabase(':memory:');
    try {
      const adapter = new Aria2Adapter({
        rpcUrl: `http://127.0.0.1:${rpcPort}/jsonrpc`,
        rpcSecret,
      });

      // Wait for aria2c RPC to become ready
      let ready = false;
      for (let i = 0; i < 40; i++) {
        const ping = await adapter.ping();
        if (ping.ok) {
          ready = true;
          break;
        }
        await Bun.sleep(100);
      }
      expect(ready).toBe(true);

      const eventBus = new DomainEventBus();
      const completedIds: number[] = [];
      const failedIds: number[] = [];
      eventBus.on('download.completed', (p) => {
        completedIds.push(p.downloadId);
      });
      eventBus.on('download.failed', (p) => {
        failedIds.push(p.downloadId);
      });

      const manager = new DownloadManager({
        db,
        config: loadConfig({ MEDIA_ROOTS: moviesRoot }),
        adapter,
        eventBus,
        minMediaBytes: 4096,
      });

      const baseUrl = `http://127.0.0.1:${httpServer.port}`;
      const goodDl = await manager.enqueueDownload({
        mediaType: 'movie',
        imdbId: 'tt0068646',
        title: 'Live Valid Movie',
        year: '2024',
        sourceUrl: `${baseUrl}/valid.mkv`,
        destinationBaseDir: moviesRoot,
        originalFilename: 'valid.mkv',
        useJellyfinNaming: true,
        expectedBytes: validMkvBytes.length,
      });

      const badDl = await manager.enqueueDownload({
        mediaType: 'movie',
        imdbId: 'tt0068647',
        title: 'Live Html Error',
        year: '2024',
        sourceUrl: `${baseUrl}/error.mkv`,
        destinationBaseDir: moviesRoot,
        originalFilename: 'error.mkv',
        useJellyfinNaming: true,
      });

      for (let i = 0; i < 60; i++) {
        await manager.pollOnce();
        const g = manager.getDownload(goodDl.id)!;
        const b = manager.getDownload(badDl.id)!;
        if (g.status === 'completed' && b.status === 'failed') {
          break;
        }
        await Bun.sleep(100);
      }

      const finalGood = manager.getDownload(goodDl.id)!;
      const finalBad = manager.getDownload(badDl.id)!;

      expect(finalGood.status).toBe('completed');
      expect(existsSync(finalGood.destinationPath)).toBe(true);
      expect(readFileSync(finalGood.destinationPath).equals(validMkvBytes)).toBe(true);
      expect(existsSync(finalGood.stagingDir)).toBe(false);
      expect(completedIds).toEqual([goodDl.id]);

      expect(finalBad.status).toBe('failed');
      expect(finalBad.errorMessage).toContain('HTML');
      expect(existsSync(finalBad.destinationPath)).toBe(false);
      expect(existsSync(finalBad.stagingDir)).toBe(false);
      expect(failedIds).toEqual([badDl.id]);
    } finally {
      aria2Proc.kill();
      await aria2Proc.exited;
      httpServer.stop(true);
      db.close();
    }
  });

  test('POST /api/downloads/:id/retry maps AioStreamsError from resolveFreshStreamUrl to HTTP 502 (not 500)', async () => {
    const adapter = new MockDownloaderAdapter();
    const failingAioStreams = {
      matchSourceForRetry: async () => {
        throw new AioStreamsError(502, 'UPSTREAM_TIMEOUT', 'Stream addon timed out');
      },
    } as unknown as AioStreamsService;

    const configDir = path.join(tempRoot, 'config');
    mkdirSync(configDir, { recursive: true });

    const config = loadConfig({
      CONFIG_DIR: configDir,
      MEDIA_ROOTS: `${moviesRoot},${tvRoot}`,
      COOKIE_SECURE: 'false',
    });
    const runtime = createAppRuntime({
      config,
      dbPath: path.join(configDir, 'retry-err.db'),
      downloaderAdapter: adapter,
      aiostreamsService: failingAioStreams,
      minMediaBytes: 1024,
    });
    runtimes.push(runtime);

    const { app } = runtime;
    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'password123' }),
    });
    expect(setupRes.status).toBe(201);
    const adminCookie = extractCookie(setupRes);

    // Configure stream addon manifest URL so resolveFreshStreamUrl calls aiostreamsService
    const settingsRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        aiostreamsManifestUrl: 'https://addon.example.invalid/secret-token/manifest.json',
      }),
    });
    expect(settingsRes.status).toBe(200);

    const enqueueRes = await app.request('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt0083658',
        title: 'Blade Runner',
        year: '1982',
        sourceUrl: 'https://cdn.example.invalid/br.mkv',
        destinationBaseDir: moviesRoot,
        originalFilename: 'br.mkv',
        useJellyfinNaming: true,
      }),
    });
    expect(enqueueRes.status).toBe(201);
    const { download } = (await enqueueRes.json()) as { download: { id: number } };

    // Cancel so it can be retried
    const cancelRes = await app.request(`/api/downloads/${download.id}/cancel`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    expect(cancelRes.status).toBe(200);

    // Retry without manual URL invokes resolveFreshStreamUrl -> AioStreamsError(502) -> structured 502 JSON
    const retryRes = await app.request(`/api/downloads/${download.id}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({}),
    });
    expect(retryRes.status).toBe(502);
    const retryBody = (await retryRes.json()) as { code: string; error: string };
    expect(retryBody.code).toBe('UPSTREAM_TIMEOUT');
    expect(retryBody.error).toContain('timed out');
    expect(retryBody.error).not.toContain('secret-token');
  });

  test('T12: GET /api/downloads supports page/pageSize pagination, status filtering, legacy limit/offset, and 400 validation', async () => {
    const adapter = new MockDownloaderAdapter();
    const configDir = path.join(tempRoot, 'config-dl-page');
    mkdirSync(configDir, { recursive: true });

    const runtime = createAppRuntime({
      config: loadConfig({
        CONFIG_DIR: configDir,
        MEDIA_ROOTS: `${moviesRoot},${tvRoot}`,
        COOKIE_SECURE: 'false',
      }),
      dbPath: ':memory:',
      downloaderAdapter: adapter,
      minMediaBytes: 512,
    });
    runtimes.push(runtime);
    const { app, db } = runtime;

    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'password123' }),
    });
    expect(setupRes.status).toBe(201);
    const adminCookie = extractCookie(setupRes);

    type PaginatedDownloadsResponse = {
      downloads: Array<{ id: number; title: string; status: string }>;
      pagination: { page: number; pageSize: number; total: number; totalPages: number };
    };

    // 1) Empty downloads table returns total 0, totalPages 1
    const emptyBody = (await (
      await app.request('/api/downloads?status=completed,failed,cancelled&page=1&pageSize=20', {
        headers: { Cookie: adminCookie },
      })
    ).json()) as PaginatedDownloadsResponse;
    expect(emptyBody.downloads).toEqual([]);
    expect(emptyBody.pagination).toEqual({ page: 1, pageSize: 20, total: 0, totalPages: 1 });

    // Seed 7 downloads: 2 active + 5 terminal history rows
    const rows: Array<{ title: string; status: string; createdAt: number }> = [
      { title: 'History 1 Completed', status: 'completed', createdAt: 2001 },
      { title: 'History 2 Failed', status: 'failed', createdAt: 2002 },
      { title: 'Active 1 Downloading', status: 'downloading', createdAt: 2003 },
      { title: 'History 3 Cancelled', status: 'cancelled', createdAt: 2004 },
      { title: 'History 4 Completed', status: 'completed', createdAt: 2005 },
      { title: 'Active 2 Queued', status: 'queued', createdAt: 2006 },
      { title: 'History 5 Failed', status: 'failed', createdAt: 2007 },
    ];

    for (let idx = 0; idx < rows.length; idx += 1) {
      const row = rows[idx]!;
      db.query(
        `INSERT INTO downloads (
          media_type, imdb_id, title, season_key, episode_key, status,
          destination_root, destination_path, staging_dir, collision_policy, jellyfin_naming,
          downloaded_bytes, total_bytes, speed_bytes, created_at, updated_at
        ) VALUES ('movie', ?, ?, -1, -1, ?, ?, ?, ?, 'error', 1, 0, 1000, 0, ?, ?)`,
      ).run(
        `tt800000${idx}`,
        row.title,
        row.status,
        moviesRoot,
        path.join(moviesRoot, `${row.title}.mkv`),
        path.join(moviesRoot, '.incomplete', String(idx + 1)),
        row.createdAt,
        row.createdAt,
      );
    }

    // 2) Paginated History query (page 1 & page 3)
    const histPage1 = (await (
      await app.request('/api/downloads?status=completed,failed,cancelled&page=1&pageSize=2', {
        headers: { Cookie: adminCookie },
      })
    ).json()) as PaginatedDownloadsResponse;
    expect(histPage1.downloads.map((d) => d.title)).toEqual([
      'History 5 Failed',
      'History 4 Completed',
    ]);
    expect(histPage1.pagination).toEqual({ page: 1, pageSize: 2, total: 5, totalPages: 3 });

    const histPage3 = (await (
      await app.request('/api/downloads?status=completed,failed,cancelled&page=3&pageSize=2', {
        headers: { Cookie: adminCookie },
      })
    ).json()) as PaginatedDownloadsResponse;
    expect(histPage3.downloads.map((d) => d.title)).toEqual(['History 1 Completed']);
    expect(histPage3.pagination).toEqual({ page: 3, pageSize: 2, total: 5, totalPages: 3 });

    // 3) Empty page beyond totalPages
    const histBeyond = (await (
      await app.request('/api/downloads?status=completed,failed,cancelled&page=10&pageSize=2', {
        headers: { Cookie: adminCookie },
      })
    ).json()) as PaginatedDownloadsResponse;
    expect(histBeyond.downloads).toEqual([]);
    expect(histBeyond.pagination).toEqual({ page: 10, pageSize: 2, total: 5, totalPages: 3 });

    // 4) Unpaginated active queue query via legacy limit
    const activeRes = (await (
      await app.request('/api/downloads?status=queued,downloading,paused,validating,moving&limit=500', {
        headers: { Cookie: adminCookie },
      })
    ).json()) as PaginatedDownloadsResponse;
    expect(activeRes.downloads.map((d) => d.title)).toEqual([
      'Active 2 Queued',
      'Active 1 Downloading',
    ]);
    expect(activeRes.pagination).toEqual({ page: 1, pageSize: 500, total: 2, totalPages: 1 });

    // 5) Legacy limit + offset compatibility across all downloads
    const legacyOffset = (await (
      await app.request('/api/downloads?limit=2&offset=2', {
        headers: { Cookie: adminCookie },
      })
    ).json()) as PaginatedDownloadsResponse;
    expect(legacyOffset.downloads.map((d) => d.title)).toEqual([
      'History 4 Completed',
      'History 3 Cancelled',
    ]);
    expect(legacyOffset.pagination).toEqual({ page: 2, pageSize: 2, total: 7, totalPages: 4 });

    // 6) Invalid pagination parameters return 400
    for (const invalidQuery of [
      'page=0',
      'page=-2',
      'page=abc',
      'pageSize=0',
      'pageSize=101',
      'pageSize=NaN',
      'limit=0',
      'limit=501',
      'offset=-1',
      'offset=bad',
    ]) {
      const badRes = await app.request(`/api/downloads?${invalidQuery}`, {
        headers: { Cookie: adminCookie },
      });
      expect(badRes.status).toBe(400);
    }
  });
});
