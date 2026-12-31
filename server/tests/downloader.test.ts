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
import { openDatabase, type DownloadSubtitleRow, type EventJobRow } from '../src/db';
import { DomainEventBus } from '../src/events/bus';
import { createAppRuntime, type AppRuntime } from '../src/index';
import { AioStreamsError, AioStreamsService } from '../src/services/aiostreams';
import {
  Aria2Adapter,
  normalizeAria2SpeedLimit,
  type AddDownloadTaskInput,
  type DownloadTaskOptionUpdate,
  type DownloadTaskStatus,
  type DownloaderAdapter,
  type GlobalDownloaderOptions,
} from '../src/services/aria2';
import { DownloadManager } from '../src/services/downloader';
import { getStagingDir } from '../src/services/filesystem';
import {
  getSubtitleStagingDir,
  writeSubtitleToStagingSync,
} from '../src/services/subtitles/staging';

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
  public globalOptionsHistory: GlobalDownloaderOptions[] = [];
  public taskOptionsHistory: Array<{ gid: string; options: DownloadTaskOptionUpdate }> = [];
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

  async changeGlobalOption(options: GlobalDownloaderOptions): Promise<void> {
    this.globalOptionsHistory.push(options);
  }

  async changeOption(gid: string, options: DownloadTaskOptionUpdate): Promise<void> {
    this.taskOptionsHistory.push({ gid, options });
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
      db.query('INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)').run(
        'jellyfinEnabled',
        'true',
        now,
      );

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

      expect(dl.status).toBe('downloading');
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
      const rowInterrupted = insertRow(
        'Interrupted',
        'downloading',
        'stale-gid-1',
        'interrupted.mkv',
      );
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
      expect(retried.status).toBe('downloading');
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
    expect((await app.request('/api/downloads', { headers: { Cookie: userCookie } })).status).toBe(
      403,
    );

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
    const { download } = (await enqueueRes.json()) as {
      download: { id: number; destinationPath: string };
    };
    expect(download.destinationPath).toBe(path.join(existingDir, 'Blade Runner (1982) (1).mkv'));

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
      await app.request(
        '/api/downloads?status=queued,downloading,paused,validating,moving&limit=500',
        {
          headers: { Cookie: adminCookie },
        },
      )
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

  test('direct POST /api/downloads auto-links pending/failed requests (including multi-user overlaps) and completes them', async () => {
    const adapter = new MockDownloaderAdapter();
    const runtime = createAppRuntime({
      config: loadConfig({
        MEDIA_ROOTS: `${moviesRoot},${tvRoot}`,
        COOKIE_SECURE: 'false',
      }),
      dbPath: ':memory:',
      downloaderAdapter: adapter,
      minMediaBytes: 512,
    });
    runtimes.push(runtime);
    const { app, downloadManager, eventBus } = runtime;

    const fulfilledEvents: Array<{ requestId: number; itemIds: number[] }> = [];
    const updatedEvents: Array<{ requestId: number; status: string }> = [];
    eventBus.on('request.fulfilled', (p) => {
      fulfilledEvents.push({ requestId: p.requestId, itemIds: p.itemIds });
    });
    eventBus.on('request.updated', (p) => {
      updatedEvents.push({ requestId: p.requestId, status: p.status });
    });

    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'AdminPassword123!' }),
    });
    const adminCookie = extractCookie(setupRes);

    await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'user1', password: 'UserPassword123!', role: 'user' }),
    });
    await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'user2', password: 'UserPassword123!', role: 'user' }),
    });

    const u1Cookie = extractCookie(
      await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'user1', password: 'UserPassword123!' }),
      }),
    );
    const u2Cookie = extractCookie(
      await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'user2', password: 'UserPassword123!' }),
      }),
    );

    // Both user1 and user2 request "About Time"
    const r1 = (
      (await (
        await app.request('/api/requests', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: u1Cookie },
          body: JSON.stringify({
            mediaType: 'movie',
            imdbId: 'tt2194499',
            title: 'About Time',
            year: '2013',
          }),
        })
      ).json()) as { request: { id: number } }
    ).request;

    const r2 = (
      (await (
        await app.request('/api/requests', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: u2Cookie },
          body: JSON.stringify({
            mediaType: 'movie',
            imdbId: 'tt2194499',
            title: 'About Time',
            year: '2013',
          }),
        })
      ).json()) as { request: { id: number } }
    ).request;

    // Admin downloads "About Time" directly from Title page (POST /api/downloads without requestId)
    const dlRes = await app.request('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt2194499',
        title: 'About Time',
        year: '2013',
        sourceUrl: 'https://cdn.example.invalid/about-time.mkv',
        destinationBaseDir: moviesRoot,
        originalFilename: 'about-time.mkv',
        useJellyfinNaming: true,
        expectedBytes: 4096,
      }),
    });
    expect(dlRes.status).toBe(201);
    const { download } = (await dlRes.json()) as {
      download: {
        id: number;
        requestId: number | null;
        requestItemId: number | null;
        aria2Gid: string;
        stagingDir: string;
        destinationPath: string;
      };
    };
    expect(download.requestId).toBe(r1.id);
    expect(download.requestItemId).not.toBeNull();
    expect(fulfilledEvents.map((e) => e.requestId).sort()).toEqual([r1.id, r2.id].sort());

    // Both requests immediately reflect `downloading`
    await downloadManager.pollOnce();
    const r1During = (
      (await (
        await app.request(`/api/requests/${r1.id}`, { headers: { Cookie: u1Cookie } })
      ).json()) as {
        request: { status: string; items: Array<{ status: string }> };
      }
    ).request;
    const r2During = (
      (await (
        await app.request(`/api/requests/${r2.id}`, { headers: { Cookie: u2Cookie } })
      ).json()) as {
        request: { status: string; items: Array<{ status: string }> };
      }
    ).request;
    expect(r1During.status).toBe('downloading');
    expect(r1During.items[0]!.status).toBe('downloading');
    expect(r2During.status).toBe('downloading');
    expect(r2During.items[0]!.status).toBe('downloading');

    // Admin cancelling ONLY user1's request preserves the shared download for user2
    const cancelR1 = await app.request(`/api/requests/${r1.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    expect(cancelR1.status).toBe(200);
    expect(downloadManager.getDownload(download.id)!.status).toBe('downloading');
    expect(downloadManager.getDownload(download.id)!.requestId).toBe(r2.id);

    // Completing the download fulfills user2's request cleanly
    mkdirSync(download.stagingDir, { recursive: true });
    writeFileSync(
      path.join(download.stagingDir, path.basename(download.destinationPath)),
      makeMkvBuffer(4096),
    );
    adapter.tasks.get(download.aria2Gid)!.status = 'complete';
    await downloadManager.pollOnce();

    const r2After = (
      (await (
        await app.request(`/api/requests/${r2.id}`, { headers: { Cookie: u2Cookie } })
      ).json()) as {
        request: { status: string; fulfillmentMode: string | null };
      }
    ).request;
    expect(r2After.status).toBe('available');
    expect(r2After.fulfillmentMode).toBe('download');
    expect(updatedEvents.some((e) => e.requestId === r2.id && e.status === 'available')).toBe(true);
  });

  test('PUT /api/settings immediately syncs download speed & concurrency limits to ongoing downloads', async () => {
    expect(normalizeAria2SpeedLimit('0')).toBe('0');
    expect(normalizeAria2SpeedLimit('10m')).toBe('10M');
    expect(normalizeAria2SpeedLimit('1G')).toBe('1024M');

    const adapter = new MockDownloaderAdapter();
    const runtime = createAppRuntime({
      config: loadConfig({
        MEDIA_ROOTS: `${moviesRoot},${tvRoot}`,
        COOKIE_SECURE: 'false',
      }),
      dbPath: ':memory:',
      downloaderAdapter: adapter,
      minMediaBytes: 512,
    });
    runtimes.push(runtime);
    const { app, downloadManager } = runtime;

    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'AdminPassword123!' }),
    });
    const adminCookie = extractCookie(setupRes);

    // Enqueue 2 active downloads
    const dl1Res = await app.request('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt0001001',
        title: 'First Ongoing',
        year: '2020',
        sourceUrl: 'https://cdn.example.invalid/first.mkv',
        destinationBaseDir: moviesRoot,
        originalFilename: 'first.mkv',
      }),
    });
    const dl2Res = await app.request('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt0001002',
        title: 'Second Ongoing',
        year: '2021',
        sourceUrl: 'https://cdn.example.invalid/second.mkv',
        destinationBaseDir: moviesRoot,
        originalFilename: 'second.mkv',
      }),
    });
    expect(dl1Res.status).toBe(201);
    expect(dl2Res.status).toBe(201);

    // Per-task maxDownloadLimit is NOT baked into addUri so global speed limit governs all tasks
    expect(adapter.addedInputs[0]!.input.maxDownloadLimit).toBeUndefined();
    expect(adapter.addedInputs[1]!.input.maxDownloadLimit).toBeUndefined();

    // Poll so both transition to downloading in DB
    await downloadManager.pollOnce();
    const dl1 = ((await dl1Res.json()) as { download: { id: number; aria2Gid: string } }).download;
    const dl2 = ((await dl2Res.json()) as { download: { id: number; aria2Gid: string } }).download;

    adapter.globalOptionsHistory.length = 0;
    adapter.taskOptionsHistory.length = 0;
    adapter.pausedGids.length = 0;
    adapter.unpausedGids.length = 0;

    // Update total speed limit to 5M, individual per-file limit to 2M, and lower maxConcurrentDownloads to 1 while both are active
    const putRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        downloadSpeedLimit: '5M',
        downloadPerFileSpeedLimit: '2M',
        maxConcurrentDownloads: 1,
      }),
    });
    expect(putRes.status).toBe(200);

    // Global options applied immediately to aria2 (both total and per-file defaults)
    expect(adapter.globalOptionsHistory).toEqual([
      { maxConcurrentDownloads: 1, maxOverallDownloadLimit: '5M', maxDownloadLimit: '2M' },
    ]);
    // Per-task individual speed limit rebalanced live on remaining active GID after trimming excess
    expect(adapter.taskOptionsHistory).toEqual([
      { gid: dl1.aria2Gid, options: { maxDownloadLimit: '2M' } },
    ]);
    // Excess active download (2nd) was paused ONLY (never immediately unpaused; V01/D09) and marked queued
    expect(adapter.pausedGids).toEqual([dl2.aria2Gid]);
    expect(adapter.unpausedGids).toEqual([]);
    expect(downloadManager.getDownload(dl1.id)!.status).toBe('downloading');
    expect(downloadManager.getDownload(dl2.id)!.status).toBe('queued');
  });

  test('GET /api/downloads/last-destination remembers previous save folder per title across episodes and legacy rows', async () => {
    const adapter = new MockDownloaderAdapter();
    const runtime = createAppRuntime({
      config: loadConfig({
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
      body: JSON.stringify({ username: 'admin', password: 'AdminPassword123!' }),
    });
    const adminCookie = extractCookie(setupRes);

    // 1) Before any downloads -> null
    const emptyRes = await app.request(
      '/api/downloads/last-destination?mediaType=series&imdbId=tt0903747',
      { headers: { Cookie: adminCookie } },
    );
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.json()).toEqual({ lastDestination: null });

    // 2) Validation errors return 400
    expect(
      (
        await app.request('/api/downloads/last-destination?mediaType=anime&imdbId=tt0903747', {
          headers: { Cookie: adminCookie },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await app.request('/api/downloads/last-destination?mediaType=series', {
          headers: { Cookie: adminCookie },
        })
      ).status,
    ).toBe(400);

    // 3) Download Ep 1 into a custom nested folder /tv/custom-folder/sub
    const customDir = path.join(tvRoot, 'custom-folder', 'sub');
    mkdirSync(customDir, { recursive: true });
    const ep1Res = await app.request('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'series',
        imdbId: 'tt0903747',
        title: 'Breaking Bad',
        year: '2008',
        season: 1,
        episode: 1,
        sourceUrl: 'https://cdn.example.invalid/bb-s01e01.mkv',
        destinationBaseDir: customDir,
        originalFilename: 'bb-s01e01.mkv',
        useJellyfinNaming: true,
      }),
    });
    expect(ep1Res.status).toBe(201);

    // Querying for Ep 2 immediately remembers customDir + useJellyfinNaming
    const rememberedRes = await app.request(
      '/api/downloads/last-destination?mediaType=series&imdbId=tt0903747',
      { headers: { Cookie: adminCookie } },
    );
    expect(rememberedRes.status).toBe(200);
    const rememberedBody = (await rememberedRes.json()) as {
      lastDestination: {
        destinationBaseDir: string;
        useJellyfinNaming: boolean;
        updatedAt: number;
      } | null;
    };
    expect(rememberedBody.lastDestination?.destinationBaseDir).toBe(customDir);
    expect(rememberedBody.lastDestination?.useJellyfinNaming).toBe(true);

    // 4) Cancelled newer download is ignored so the prior saved folder remains remembered
    const cancelledDir = path.join(tvRoot, 'cancelled-folder');
    mkdirSync(cancelledDir, { recursive: true });
    const ep2Res = await app.request('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'series',
        imdbId: 'tt0903747',
        title: 'Breaking Bad',
        year: '2008',
        season: 1,
        episode: 2,
        sourceUrl: 'https://cdn.example.invalid/bb-s01e02.mkv',
        destinationBaseDir: cancelledDir,
        originalFilename: 'bb-s01e02.mkv',
        useJellyfinNaming: false,
      }),
    });
    const ep2 = ((await ep2Res.json()) as { download: { id: number } }).download;
    await app.request(`/api/downloads/${ep2.id}/cancel`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });

    const afterCancelBody = (await (
      await app.request('/api/downloads/last-destination?mediaType=series&imdbId=tt0903747', {
        headers: { Cookie: adminCookie },
      })
    ).json()) as {
      lastDestination: {
        destinationBaseDir: string;
        useJellyfinNaming: boolean;
        smartNaming: boolean;
      } | null;
    };
    expect(afterCancelBody.lastDestination?.destinationBaseDir).toBe(customDir);
    expect(afterCancelBody.lastDestination?.useJellyfinNaming).toBe(true);

    // 5) Show-level preferences persist in DB even after download history is deleted, and save smartNaming toggle
    const showDir = path.join(tvRoot, 'bb');
    const season1Dir = path.join(showDir, 'Season 01');
    mkdirSync(season1Dir, { recursive: true });
    writeFileSync(path.join(season1Dir, 'bb.S01e01.mkv'), 'v');

    const bbRes = await app.request('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'series',
        imdbId: 'tt0903748',
        title: 'Breaking Bad Alt',
        year: '2008',
        season: 1,
        episode: 2,
        sourceUrl: 'https://cdn.example.invalid/bb-s01e02.mkv',
        destinationBaseDir: season1Dir,
        originalFilename: 'bb-s01e02.mkv',
        useJellyfinNaming: false,
        smartNaming: true,
      }),
    });
    expect(bbRes.status).toBe(201);
    const bbDl = ((await bbRes.json()) as { download: { id: number; destinationPath: string } })
      .download;
    expect(bbDl.destinationPath).toBe(path.join(season1Dir, 'bb.S01e02.mkv'));

    // Mark completed and delete from download history -> show-level preference MUST survive!
    db.query("UPDATE downloads SET status = 'completed' WHERE id = ?").run(bbDl.id);
    const delRes = await app.request(`/api/downloads/${bbDl.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    expect(delRes.status).toBe(200);

    const survivedPref = (await (
      await app.request('/api/downloads/last-destination?mediaType=series&imdbId=tt0903748', {
        headers: { Cookie: adminCookie },
      })
    ).json()) as {
      lastDestination: {
        destinationBaseDir: string;
        useJellyfinNaming: boolean;
        smartNaming: boolean;
      } | null;
    };
    // Climbed from Season 01 to save the show folder ".../bb" and survived history deletion
    expect(survivedPref.lastDestination?.destinationBaseDir).toBe(showDir);
    expect(survivedPref.lastDestination?.useJellyfinNaming).toBe(false);
    expect(survivedPref.lastDestination?.smartNaming).toBe(true);

    // 6) Legacy DB row with destination_base_dir IS NULL derives baseDir cleanly without double-nesting
    const legacyBase = path.join(tvRoot, 'legacy-anime');
    mkdirSync(legacyBase, { recursive: true });
    const now = Date.now();
    db.query(
      `INSERT INTO downloads (
        media_type, imdb_id, title, season_key, episode_key, status,
        destination_root, destination_base_dir, destination_path, staging_dir,
        collision_policy, jellyfin_naming, created_at, updated_at
      ) VALUES ('series', 'tt9998888', 'Legacy Show', 1, 1, 'completed', ?, NULL, ?, ?, 'error', 1, ?, ?)`,
    ).run(
      tvRoot,
      path.join(legacyBase, 'Legacy Show (2023)', 'Season 01', 'Legacy Show - S01E01.mkv'),
      path.join(tvRoot, '.incomplete', '999'),
      now,
      now,
    );

    const legacyBody = (await (
      await app.request('/api/downloads/last-destination?mediaType=series&imdbId=tt9998888', {
        headers: { Cookie: adminCookie },
      })
    ).json()) as {
      lastDestination: { destinationBaseDir: string; useJellyfinNaming: boolean } | null;
    };
    expect(legacyBody.lastDestination?.destinationBaseDir).toBe(legacyBase);
    expect(legacyBody.lastDestination?.useJellyfinNaming).toBe(true);
  });

  test('emits request.resolved from finalizeDownload, completeAlreadyMovedRow, and markDownloadFailed only when settled', async () => {
    const db = openDatabase(':memory:');
    try {
      const eventBus = new DomainEventBus();
      const adapter = new MockDownloaderAdapter();
      const downloadManager = new DownloadManager({
        db,
        config: loadConfig({ MEDIA_ROOTS: `${moviesRoot},${tvRoot}` }),
        adapter,
        eventBus,
        minMediaBytes: 256,
      });

      const now = Date.now();
      const userId = Number(
        db
          .query(
            'INSERT INTO users (username, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
          )
          .run('viewer', 'hash', 'user', now, now).lastInsertRowid,
      );

      const resolved: Array<{ requestId: number; status: string }> = [];
      eventBus.on('request.resolved', (evt) => {
        resolved.push({ requestId: evt.requestId, status: evt.status });
      });

      const reqMovedId = Number(
        db
          .query(
            `INSERT INTO requests (user_id, media_type, imdb_id, title, status, version, created_at, updated_at)
             VALUES (?, 'movie', 'tt1375666', 'Inception', 'downloading', 1, ?, ?)`,
          )
          .run(userId, now, now).lastInsertRowid,
      );
      const itemMovedId = Number(
        db
          .query(
            `INSERT INTO request_items (request_id, season_key, episode_key, status, created_at, updated_at)
             VALUES (?, -1, -1, 'downloading', ?, ?)`,
          )
          .run(reqMovedId, now, now).lastInsertRowid,
      );
      const finalDest = path.join(moviesRoot, 'Inception (2010)', 'Inception (2010).mkv');
      mkdirSync(path.dirname(finalDest), { recursive: true });
      writeFileSync(finalDest, makeMkvBuffer(512));
      const dlMovedId = Number(
        db
          .query(
            `INSERT INTO downloads (
               request_id, request_item_id, media_type, imdb_id, title, season_key, episode_key,
               status, aria2_gid, destination_root, destination_path, staging_dir,
               collision_policy, jellyfin_naming, created_at, updated_at
             ) VALUES (?, ?, 'movie', 'tt1375666', 'Inception', -1, -1, 'moving', NULL, ?, ?, ?, 'error', 1, ?, ?)`,
          )
          .run(
            reqMovedId,
            itemMovedId,
            moviesRoot,
            finalDest,
            path.join(moviesRoot, '.incomplete', 'moved-dl'),
            now,
            now,
          ).lastInsertRowid,
      );
      db.query('UPDATE request_items SET download_id = ? WHERE id = ?').run(dlMovedId, itemMovedId);

      await downloadManager.reconcileOnStartup();
      expect(resolved).toEqual([{ requestId: reqMovedId, status: 'available' }]);

      const reqSeriesId = Number(
        db
          .query(
            `INSERT INTO requests (user_id, media_type, imdb_id, title, status, version, created_at, updated_at)
             VALUES (?, 'series', 'tt11280740', 'Severance', 'pending', 1, ?, ?)`,
          )
          .run(userId, now, now).lastInsertRowid,
      );
      db.query(
        `INSERT INTO request_items (request_id, season_key, episode_key, status, created_at, updated_at)
         VALUES (?, 1, 1, 'pending', ?, ?), (?, 1, 2, 'pending', ?, ?)`,
      ).run(reqSeriesId, now, now, reqSeriesId, now, now);

      const dl1 = await downloadManager.enqueueDownload({
        mediaType: 'series',
        imdbId: 'tt11280740',
        title: 'Severance',
        year: '2022',
        season: 1,
        episode: 1,
        sourceUrl: 'https://cdn.example.invalid/sev-e01.mkv',
        destinationBaseDir: tvRoot,
        originalFilename: 'sev-e01.mkv',
      });
      const dl2 = await downloadManager.enqueueDownload({
        mediaType: 'series',
        imdbId: 'tt11280740',
        title: 'Severance',
        year: '2022',
        season: 1,
        episode: 2,
        sourceUrl: 'https://cdn.example.invalid/sev-e02.mkv',
        destinationBaseDir: tvRoot,
        originalFilename: 'sev-e02.mkv',
      });

      mkdirSync(dl1.stagingDir, { recursive: true });
      writeFileSync(
        path.join(dl1.stagingDir, path.basename(dl1.destinationPath)),
        makeMkvBuffer(512),
      );
      adapter.tasks.get(dl1.aria2Gid!)!.status = 'complete';
      await downloadManager.pollOnce();
      expect(resolved).toHaveLength(1);

      adapter.tasks.get(dl2.aria2Gid!)!.status = 'error';
      adapter.tasks.get(dl2.aria2Gid!)!.errorMessage = 'Network error';
      await downloadManager.pollOnce();
      expect(resolved).toEqual([
        { requestId: reqMovedId, status: 'available' },
        { requestId: reqSeriesId, status: 'partial' },
      ]);
    } finally {
      db.close();
    }
  });

  test('finalizes staged subtitles beside post-collision video stem, recovers in completeAlreadyMovedRow, never fails video on subtitle error, survives retries, and cleans up on cancel/removed/delete', async () => {
    const db = openDatabase(':memory:');
    try {
      const eventBus = new DomainEventBus();
      const adapter = new MockDownloaderAdapter();
      const config = loadConfig({ MEDIA_ROOTS: `${moviesRoot},${tvRoot}` });
      const manager = new DownloadManager({
        db,
        config,
        adapter,
        eventBus,
        minMediaBytes: 256,
      });

      // 1. Pre-create an existing movie so collision_policy='suffix' moves video to "Dune (2021) (1).mkv"
      const movieDir = path.join(moviesRoot, 'Dune (2021)');
      mkdirSync(movieDir, { recursive: true });
      writeFileSync(path.join(movieDir, 'Dune (2021).mkv'), makeMkvBuffer(512));

      const dlSuffix = await manager.enqueueDownload({
        mediaType: 'movie',
        imdbId: 'tt1160419',
        title: 'Dune',
        year: '2021',
        sourceUrl: 'https://cdn.example.invalid/dune.mkv',
        destinationBaseDir: moviesRoot,
        useJellyfinNaming: true,
        collisionPolicy: 'suffix',
      });

      // Stage 2 subtitles: one valid, one whose staged file is missing (error path must NOT fail video!)
      const stagedValid = writeSubtitleToStagingSync({
        mountRoot: dlSuffix.destinationRoot,
        downloadId: dlSuffix.id,
        provider: 'opensubtitles',
        providerFileId: '100',
        language: 'en',
        extension: '.srt',
        bytes: Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nEnglish\n', 'utf8'),
        mediaRoots: config.mediaRoots,
      });
      const now = Date.now();
      db.query(
        `INSERT INTO download_subtitles (
          download_id, provider, provider_file_id, language, extension,
          staged_path, status, created_at, updated_at
        ) VALUES (?, 'opensubtitles', '100', 'en', '.srt', ?, 'staged', ?, ?),
                 (?, 'opensubtitles', '101', 'zh-cn', '.srt', ?, 'staged', ?, ?)`,
      ).run(
        dlSuffix.id,
        stagedValid,
        now,
        now,
        dlSuffix.id,
        path.join(
          getSubtitleStagingDir(dlSuffix.destinationRoot, dlSuffix.id),
          'missing.zh-cn.srt',
        ),
        now,
        now,
      );

      // Complete video download
      mkdirSync(dlSuffix.stagingDir, { recursive: true });
      writeFileSync(
        path.join(dlSuffix.stagingDir, path.basename(dlSuffix.destinationPath)),
        makeMkvBuffer(512),
      );
      adapter.tasks.get(dlSuffix.aria2Gid!)!.status = 'complete';
      await manager.pollOnce();

      const completedDl = manager.getDownload(dlSuffix.id)!;
      expect(completedDl.status).toBe('completed');
      expect(path.basename(completedDl.destinationPath)).toBe('Dune (2021) (1).mkv');

      const expectedSubPath = path.join(movieDir, 'Dune (2021) (1).en.srt');
      expect(existsSync(expectedSubPath)).toBe(true);
      expect(readFileSync(expectedSubPath, 'utf8')).toContain('English');
      expect(existsSync(getSubtitleStagingDir(dlSuffix.destinationRoot, dlSuffix.id))).toBe(false);

      const subRows = db
        .query<DownloadSubtitleRow, [number]>(
          'SELECT * FROM download_subtitles WHERE download_id = ? ORDER BY provider_file_id ASC',
        )
        .all(dlSuffix.id);
      expect(subRows[0]!.status).toBe('moved');
      expect(subRows[0]!.final_path).toBe(expectedSubPath);
      expect(subRows[1]!.status).toBe('failed');
      expect(subRows[1]!.error_message).toBeTruthy();

      // Deleting completed download history MUST NOT touch finalized subtitle on disk
      expect(manager.deleteDownloadHistory(dlSuffix.id)).toBe(true);
      expect(existsSync(expectedSubPath)).toBe(true);

      // 2. Crash recovery: completeAlreadyMovedRow finalizes staged subtitles
      const recoveredDir = path.join(moviesRoot, 'Arrival (2016)');
      mkdirSync(recoveredDir, { recursive: true });
      const recoveredVideo = path.join(recoveredDir, 'Arrival (2016).mkv');
      writeFileSync(recoveredVideo, makeMkvBuffer(512));
      const recoveredDlId = Number(
        db
          .query(
            `INSERT INTO downloads (
              media_type, imdb_id, title, season_key, episode_key, status,
              destination_root, destination_path, staging_dir, collision_policy, jellyfin_naming,
              created_at, updated_at
            ) VALUES ('movie', 'tt2543164', 'Arrival', -1, -1, 'moving', ?, ?, ?, 'error', 1, ?, ?)`,
          )
          .run(
            moviesRoot,
            recoveredVideo,
            path.join(moviesRoot, '.incomplete', 'missing-rec'),
            now,
            now,
          ).lastInsertRowid,
      );
      const recStaged = writeSubtitleToStagingSync({
        mountRoot: moviesRoot,
        downloadId: recoveredDlId,
        provider: 'opensubtitles',
        providerFileId: '200',
        language: 'zh-tw',
        extension: '.ass',
        bytes: Buffer.from('[Script Info]\nTitle: Arrival\n', 'utf8'),
        mediaRoots: config.mediaRoots,
      });
      db.query(
        `INSERT INTO download_subtitles (
          download_id, provider, provider_file_id, language, extension,
          staged_path, status, created_at, updated_at
        ) VALUES (?, 'opensubtitles', '200', 'zh-tw', '.ass', ?, 'staged', ?, ?)`,
      ).run(recoveredDlId, recStaged, now, now);

      await manager.reconcileOnStartup();
      expect(manager.getDownload(recoveredDlId)!.status).toBe('completed');
      expect(existsSync(path.join(recoveredDir, 'Arrival (2016).zh-tw.ass'))).toBe(true);

      // 3. Staged subtitles survive failed download + retryDownload() and finalize on retry completion
      const dlRetry = await manager.enqueueDownload({
        mediaType: 'movie',
        imdbId: 'tt0816692',
        title: 'Interstellar',
        year: '2014',
        sourceUrl: 'https://cdn.example.invalid/interstellar-1.mkv',
        destinationBaseDir: moviesRoot,
        useJellyfinNaming: true,
      });
      const retryStaged = writeSubtitleToStagingSync({
        mountRoot: dlRetry.destinationRoot,
        downloadId: dlRetry.id,
        provider: 'opensubtitles',
        providerFileId: '300',
        language: 'en',
        extension: '.srt',
        bytes: Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nSurvived Retry\n', 'utf8'),
        mediaRoots: config.mediaRoots,
      });
      db.query(
        `INSERT INTO download_subtitles (
          download_id, provider, provider_file_id, language, extension,
          staged_path, status, created_at, updated_at
        ) VALUES (?, 'opensubtitles', '300', 'en', '.srt', ?, 'staged', ?, ?)`,
      ).run(dlRetry.id, retryStaged, now, now);

      adapter.tasks.get(dlRetry.aria2Gid!)!.status = 'error';
      adapter.tasks.get(dlRetry.aria2Gid!)!.errorMessage =
        'The response status is not successful. status=404';
      await manager.pollOnce();
      expect(manager.getDownload(dlRetry.id)!.status).toBe('failed');
      // Staged subtitle MUST still exist after failure!
      expect(existsSync(retryStaged)).toBe(true);

      const retried = await manager.retryDownload(dlRetry.id, {
        url: 'https://cdn.example.invalid/interstellar-2.mkv',
      });
      expect(existsSync(retryStaged)).toBe(true);
      mkdirSync(retried.stagingDir, { recursive: true });
      writeFileSync(
        path.join(retried.stagingDir, path.basename(retried.destinationPath)),
        makeMkvBuffer(512),
      );
      adapter.tasks.get(retried.aria2Gid!)!.status = 'complete';
      await manager.pollOnce();
      expect(
        existsSync(path.join(moviesRoot, 'Interstellar (2014)', 'Interstellar (2014).en.srt')),
      ).toBe(true);

      // 4. cancelDownload cleans staged subtitles
      const dlCancel = await manager.enqueueDownload({
        mediaType: 'movie',
        imdbId: 'tt0133093',
        title: 'The Matrix',
        year: '1999',
        sourceUrl: 'https://cdn.example.invalid/matrix.mkv',
        destinationBaseDir: moviesRoot,
      });
      const cancelStagedDir = getSubtitleStagingDir(dlCancel.destinationRoot, dlCancel.id);
      const cancelStagedPath = writeSubtitleToStagingSync({
        mountRoot: dlCancel.destinationRoot,
        downloadId: dlCancel.id,
        provider: 'opensubtitles',
        providerFileId: '400',
        language: 'en',
        extension: '.srt',
        bytes: Buffer.from('sub', 'utf8'),
        mediaRoots: config.mediaRoots,
      });
      db.query(
        `INSERT INTO download_subtitles (
          download_id, provider, provider_file_id, language, extension,
          staged_path, status, created_at, updated_at
        ) VALUES (?, 'opensubtitles', '400', 'en', '.srt', ?, 'staged', ?, ?)`,
      ).run(dlCancel.id, cancelStagedPath, now, now);
      expect(existsSync(cancelStagedDir)).toBe(true);
      await manager.cancelDownload(dlCancel.id);
      expect(existsSync(cancelStagedDir)).toBe(false);
      expect(
        db
          .query<DownloadSubtitleRow, [number]>(
            'SELECT * FROM download_subtitles WHERE download_id = ?',
          )
          .all(dlCancel.id),
      ).toHaveLength(0);

      // 5. pollOnce() 'removed' branch cleans staged subtitles and staged DB rows
      const dlRemoved = await manager.enqueueDownload({
        mediaType: 'movie',
        imdbId: 'tt0110912',
        title: 'Pulp Fiction',
        year: '1994',
        sourceUrl: 'https://cdn.example.invalid/pulp.mkv',
        destinationBaseDir: moviesRoot,
      });
      const removedStagedDir = getSubtitleStagingDir(dlRemoved.destinationRoot, dlRemoved.id);
      const removedStagedPath = writeSubtitleToStagingSync({
        mountRoot: dlRemoved.destinationRoot,
        downloadId: dlRemoved.id,
        provider: 'opensubtitles',
        providerFileId: '500',
        language: 'en',
        extension: '.srt',
        bytes: Buffer.from('sub', 'utf8'),
        mediaRoots: config.mediaRoots,
      });
      db.query(
        `INSERT INTO download_subtitles (
          download_id, provider, provider_file_id, language, extension,
          staged_path, status, created_at, updated_at
        ) VALUES (?, 'opensubtitles', '500', 'en', '.srt', ?, 'staged', ?, ?)`,
      ).run(dlRemoved.id, removedStagedPath, now, now);
      expect(existsSync(removedStagedDir)).toBe(true);
      adapter.tasks.get(dlRemoved.aria2Gid!)!.status = 'removed';
      await manager.pollOnce();
      expect(existsSync(removedStagedDir)).toBe(false);
      expect(
        db
          .query<DownloadSubtitleRow, [number]>(
            'SELECT * FROM download_subtitles WHERE download_id = ?',
          )
          .all(dlRemoved.id),
      ).toHaveLength(0);

      // 6. deleteDownloadHistory cleans staged subtitles of failed download BEFORE DELETE FROM downloads
      const dlFailedDel = await manager.enqueueDownload({
        mediaType: 'movie',
        imdbId: 'tt0109830',
        title: 'Forrest Gump',
        year: '1994',
        sourceUrl: 'https://cdn.example.invalid/gump.mkv',
        destinationBaseDir: moviesRoot,
      });
      const failedDelStagedDir = getSubtitleStagingDir(dlFailedDel.destinationRoot, dlFailedDel.id);
      writeSubtitleToStagingSync({
        mountRoot: dlFailedDel.destinationRoot,
        downloadId: dlFailedDel.id,
        provider: 'opensubtitles',
        providerFileId: '600',
        language: 'en',
        extension: '.srt',
        bytes: Buffer.from('sub', 'utf8'),
        mediaRoots: config.mediaRoots,
      });
      adapter.tasks.get(dlFailedDel.aria2Gid!)!.status = 'error';
      await manager.pollOnce();
      expect(existsSync(failedDelStagedDir)).toBe(true);
      expect(manager.deleteDownloadHistory(dlFailedDel.id)).toBe(true);
      expect(existsSync(failedDelStagedDir)).toBe(false);
    } finally {
      db.close();
    }
  });

  test('T21: admin direct POST /api/downloads tracks single/batch direct requests, spills duplicates, cancels to cancelled, retries back to queued, scopes auto-link to origin=request, and rolls back on 409', async () => {
    const adapter = new MockDownloaderAdapter();
    const runtime = createAppRuntime({
      config: loadConfig({
        MEDIA_ROOTS: `${moviesRoot},${tvRoot}`,
        COOKIE_SECURE: 'false',
      }),
      dbPath: ':memory:',
      downloaderAdapter: adapter,
      minMediaBytes: 512,
    });
    runtimes.push(runtime);
    const { app, db, eventBus, downloadManager } = runtime;

    const createdEvents: unknown[] = [];
    const resolvedEvents: unknown[] = [];
    const updatedEvents: Array<{ requestId: number; status: string }> = [];
    eventBus.on('request.created', (e) => {
      createdEvents.push(e);
    });
    eventBus.on('request.resolved', (e) => {
      resolvedEvents.push(e);
    });
    eventBus.on('request.updated', (e) => {
      updatedEvents.push({ requestId: e.requestId, status: e.status });
    });

    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'AdminPassword123!' }),
    });
    const adminCookie = extractCookie(setupRes);

    // Keep concurrency high enough for all active mock tasks created throughout this end-to-end test
    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ maxConcurrentDownloads: 12 }),
    });

    await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'alice', password: 'AlicePassword123!', role: 'user' }),
    });
    const aliceCookie = extractCookie(
      await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'alice', password: 'AlicePassword123!' }),
      }),
    );

    // 1) Single direct download with posterUrl creates origin='direct' request in 'downloading'/'queued', 0 credits, no request.created
    const singleRes = await app.request('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt5000001',
        title: 'Direct Movie',
        year: '2024',
        posterUrl: 'https://images.example.com/direct-movie.jpg',
        sourceUrl: 'https://cdn.example.invalid/direct-movie.mkv',
        destinationBaseDir: moviesRoot,
        originalFilename: 'direct-movie.mkv',
        expectedBytes: 1024,
      }),
    });
    expect(singleRes.status).toBe(201);
    const singleBody = (await singleRes.json()) as {
      download: {
        id: number;
        requestId: number | null;
        requestItemId: number | null;
        aria2Gid: string;
        stagingDir: string;
        destinationPath: string;
      };
      request?: {
        id: number;
        origin?: string;
        status: string;
        posterUrl: string | null;
        fulfilledAt?: number | null;
        items: Array<{ id: number; status: string }>;
      };
    };
    expect(singleBody.request).toBeDefined();
    expect(singleBody.request!.origin).toBe('direct');
    expect(singleBody.request!.status).toBe('downloading');
    expect(singleBody.request!.posterUrl).toBe('https://images.example.com/direct-movie.jpg');
    expect(singleBody.request!.fulfilledAt).toBeNull();
    expect(singleBody.request!.items).toHaveLength(1);
    expect(singleBody.request!.items[0]!.status).toBe('queued');
    expect(singleBody.download.requestId).toBe(singleBody.request!.id);
    expect(createdEvents).toHaveLength(0);
    expect(
      db
        .query<{ c: number }, []>(
          "SELECT COUNT(*) AS c FROM credit_ledger WHERE reason = 'request_spend'",
        )
        .get()!.c,
    ).toBe(0);

    // Invisible to normal users
    const aliceList = (await (
      await app.request('/api/requests', { headers: { Cookie: aliceCookie } })
    ).json()) as { requests: Array<{ id: number }> };
    expect(aliceList.requests).toHaveLength(0);
    expect(
      (
        await app.request(`/api/requests/${singleBody.request!.id}`, {
          headers: { Cookie: aliceCookie },
        })
      ).status,
    ).toBe(403);

    // 2) Cancel direct download -> item becomes 'cancelled' (not 'pending'), parent 'cancelled'
    const cancelRes = await app.request(`/api/downloads/${singleBody.download.id}/cancel`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    expect(cancelRes.status).toBe(200);
    const afterCancel = (
      (await (
        await app.request(`/api/requests/${singleBody.request!.id}`, {
          headers: { Cookie: adminCookie },
        })
      ).json()) as { request: { status: string; items: Array<{ status: string }> } }
    ).request;
    expect(afterCancel.status).toBe('cancelled');
    expect(afterCancel.items[0]!.status).toBe('cancelled');

    // Hide cancelled direct request, then retry the cancelled download -> transitions cancelled -> queued, auto-unhides, completes to available (with no request.resolved!)
    expect(
      (
        await app.request(`/api/requests/${singleBody.request!.id}/hide`, {
          method: 'POST',
          headers: { Cookie: adminCookie },
        })
      ).status,
    ).toBe(200);
    const retryRes = await app.request(`/api/downloads/${singleBody.download.id}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ url: 'https://cdn.example.invalid/direct-movie-v2.mkv' }),
    });
    expect(retryRes.status).toBe(200);
    const retriedDl = (
      (await retryRes.json()) as {
        download: { aria2Gid: string; stagingDir: string; destinationPath: string };
      }
    ).download;
    const afterRetry = (
      (await (
        await app.request(`/api/requests/${singleBody.request!.id}`, {
          headers: { Cookie: adminCookie },
        })
      ).json()) as {
        request: { status: string; hidden: boolean; items: Array<{ status: string }> };
      }
    ).request;
    expect(afterRetry.status).toBe('downloading');
    expect(afterRetry.hidden).toBe(false);
    expect(afterRetry.items[0]!.status).toBe('queued');

    mkdirSync(retriedDl.stagingDir, { recursive: true });
    writeFileSync(
      path.join(retriedDl.stagingDir, path.basename(retriedDl.destinationPath)),
      makeMkvBuffer(1024),
    );
    adapter.tasks.get(retriedDl.aria2Gid)!.status = 'complete';
    await downloadManager.pollOnce();
    const afterComplete = (
      (await (
        await app.request(`/api/requests/${singleBody.request!.id}`, {
          headers: { Cookie: adminCookie },
        })
      ).json()) as { request: { status: string; fulfilledAt?: number | null } }
    ).request;
    expect(afterComplete.status).toBe('available');
    expect(typeof afterComplete.fulfilledAt).toBe('number');
    expect(resolvedEvents).toHaveLength(0);

    // 3) Failed direct download is NOT auto-linked by a subsequent direct download (findMatchingActionableRequestItemsInTx scoped to origin='request')
    const failDirectRes = await app.request('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt5000002',
        title: 'Failed Direct',
        year: '2024',
        sourceUrl: 'https://cdn.example.invalid/fail-direct.mkv',
        destinationBaseDir: moviesRoot,
        originalFilename: 'fail-direct.mkv',
      }),
    });
    const failDirectBody = (await failDirectRes.json()) as {
      download: { id: number; aria2Gid: string };
      request: { id: number };
    };
    adapter.tasks.get(failDirectBody.download.aria2Gid)!.status = 'error';
    adapter.tasks.get(failDirectBody.download.aria2Gid)!.errorMessage = 'Broken link';
    await downloadManager.pollOnce();

    const secondDirectRes = await app.request('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt5000002',
        title: 'Failed Direct',
        year: '2024',
        sourceUrl: 'https://cdn.example.invalid/fail-direct-retry-new.mkv',
        destinationBaseDir: moviesRoot,
        originalFilename: 'fail-direct-retry-new.mkv',
      }),
    });
    expect(secondDirectRes.status).toBe(201);
    const secondDirectBody = (await secondDirectRes.json()) as {
      request: { id: number; origin: string };
    };
    expect(secondDirectBody.request.origin).toBe('direct');
    expect(secondDirectBody.request.id).not.toBe(failDirectBody.request.id);

    // 4) 3-episode batch: Ep1 overlaps Alice's user request, Ep2+Ep3 group into ONE direct request
    const aliceSeriesRes = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({
        mediaType: 'series',
        imdbId: 'tt5000010',
        title: 'Batch Show',
        episodes: [{ season: 1, episode: 1 }],
      }),
    });
    const aliceSeriesReq = ((await aliceSeriesRes.json()) as { request: { id: number } }).request;

    const batchRes = await app.request('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        items: [
          {
            mediaType: 'series',
            imdbId: 'tt5000010',
            title: 'Batch Show',
            season: 1,
            episode: 1,
            posterUrl: 'https://images.example.com/batch-show.jpg',
            sourceUrl: 'https://cdn.example.invalid/bs-e01.mkv',
            destinationBaseDir: tvRoot,
            originalFilename: 'bs-e01.mkv',
          },
          {
            mediaType: 'series',
            imdbId: 'tt5000010',
            title: 'Batch Show',
            season: 1,
            episode: 2,
            posterUrl: 'https://images.example.com/batch-show.jpg',
            sourceUrl: 'https://cdn.example.invalid/bs-e02.mkv',
            destinationBaseDir: tvRoot,
            originalFilename: 'bs-e02.mkv',
          },
          {
            mediaType: 'series',
            imdbId: 'tt5000010',
            title: 'Batch Show',
            season: 1,
            episode: 3,
            posterUrl: 'https://images.example.com/batch-show.jpg',
            sourceUrl: 'https://cdn.example.invalid/bs-e03.mkv',
            destinationBaseDir: tvRoot,
            originalFilename: 'bs-e03.mkv',
          },
        ],
      }),
    });
    expect(batchRes.status).toBe(201);
    const batchBody = (await batchRes.json()) as {
      downloads: Array<{ id: number; requestId: number | null }>;
      requests?: Array<{
        id: number;
        origin?: string;
        status: string;
        items: Array<{ season: number; episode: number; status: string }>;
      }>;
    };
    expect(batchBody.downloads).toHaveLength(3);
    expect(batchBody.requests).toHaveLength(2);
    expect(batchBody.downloads[0]!.requestId).toBe(aliceSeriesReq.id);
    expect(batchBody.downloads[1]!.requestId).toBe(batchBody.downloads[2]!.requestId);
    expect(batchBody.downloads[1]!.requestId).not.toBe(aliceSeriesReq.id);
    const directBatchReq = batchBody.requests!.find((r) => r.origin === 'direct')!;
    expect(directBatchReq.status).toBe('downloading');
    expect(directBatchReq.items.map((i) => `${i.season}:${i.episode}`)).toEqual(['1:2', '1:3']);

    // 5) Duplicate (season, episode) batch with collisionPolicy='suffix' spills into separate direct requests without UNIQUE failure
    const dupBatchRes = await app.request('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        items: [
          {
            mediaType: 'series',
            imdbId: 'tt5000020',
            title: 'Dup Ep Show',
            season: 1,
            episode: 1,
            collisionPolicy: 'suffix',
            sourceUrl: 'https://cdn.example.invalid/dup-1080p.mkv',
            destinationBaseDir: tvRoot,
            originalFilename: 'dup-1080p.mkv',
          },
          {
            mediaType: 'series',
            imdbId: 'tt5000020',
            title: 'Dup Ep Show',
            season: 1,
            episode: 1,
            collisionPolicy: 'suffix',
            sourceUrl: 'https://cdn.example.invalid/dup-4k.mkv',
            destinationBaseDir: tvRoot,
            originalFilename: 'dup-4k.mkv',
          },
        ],
      }),
    });
    expect(dupBatchRes.status).toBe(201);
    const dupBatchBody = (await dupBatchRes.json()) as {
      downloads: Array<{ requestId: number | null }>;
      requests?: Array<{ id: number; origin?: string }>;
    };
    expect(dupBatchBody.requests).toHaveLength(2);
    expect(dupBatchBody.downloads[0]!.requestId).not.toBe(dupBatchBody.downloads[1]!.requestId);
    expect(dupBatchBody.requests!.every((r) => r.origin === 'direct')).toBe(true);

    // 6) Mid-batch 409 collision rolls back entire transaction leaving zero orphan direct requests/downloads
    const reqCountBefore409 = db
      .query<{ c: number }, []>('SELECT COUNT(*) AS c FROM requests')
      .get()!.c;
    const dlCountBefore409 = db
      .query<{ c: number }, []>('SELECT COUNT(*) AS c FROM downloads')
      .get()!.c;
    const conflictBatchRes = await app.request('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        items: [
          {
            mediaType: 'series',
            imdbId: 'tt5000030',
            title: 'Rollback Show',
            season: 1,
            episode: 1,
            collisionPolicy: 'error',
            sourceUrl: 'https://cdn.example.invalid/rb-e01.mkv',
            destinationBaseDir: tvRoot,
            originalFilename: 'rb-e01.mkv',
          },
          {
            mediaType: 'series',
            imdbId: 'tt5000030',
            title: 'Rollback Show',
            season: 1,
            episode: 1,
            collisionPolicy: 'error',
            sourceUrl: 'https://cdn.example.invalid/rb-e01-dup.mkv',
            destinationBaseDir: tvRoot,
            originalFilename: 'rb-e01-dup.mkv',
          },
        ],
      }),
    });
    expect(conflictBatchRes.status).toBe(409);
    expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM requests').get()!.c).toBe(
      reqCountBefore409,
    );
    expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM downloads').get()!.c).toBe(
      dlCountBefore409,
    );
    // Invalid posterUrl is rejected with 400
    expect(
      (
        await app.request('/api/downloads', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({
            mediaType: 'movie',
            imdbId: 'tt5000099',
            title: 'Bad Poster',
            posterUrl: 'javascript:alert(1)',
            sourceUrl: 'https://cdn.example.invalid/bad-poster.mkv',
            destinationBaseDir: moviesRoot,
          }),
        })
      ).status,
    ).toBe(400);

    // pollOnce() 'removed' transitions direct download item to 'cancelled' (not 'pending')
    const removedDirectRes = await app.request('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt5000040',
        title: 'Removed Direct',
        year: '2024',
        sourceUrl: 'https://cdn.example.invalid/removed-direct.mkv',
        destinationBaseDir: moviesRoot,
        originalFilename: 'removed-direct.mkv',
      }),
    });
    expect(removedDirectRes.status).toBe(201);
    const removedDirectBody = (await removedDirectRes.json()) as {
      download: { aria2Gid: string };
      request: { id: number };
    };
    adapter.tasks.get(removedDirectBody.download.aria2Gid)!.status = 'removed';
    await downloadManager.pollOnce();
    const afterRemovedDirect = (
      (await (
        await app.request(`/api/requests/${removedDirectBody.request.id}`, {
          headers: { Cookie: adminCookie },
        })
      ).json()) as { request: { status: string; items: Array<{ status: string }> } }
    ).request;
    expect(afterRemovedDirect.status).toBe('cancelled');
    expect(afterRemovedDirect.items[0]!.status).toBe('cancelled');

    expect(updatedEvents.length).toBeGreaterThan(0);
  });

  test('slot-gated dispatch caps active engine tasks to maxConcurrentDownloads and handles pause/resume/cancel of pending queued items', async () => {
    const db = openDatabase(':memory:');
    try {
      const now = Date.now();
      db.query('INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)').run(
        'maxConcurrentDownloads',
        '2',
        now,
      );

      const adapter = new MockDownloaderAdapter();
      const eventBus = new DomainEventBus();
      const manager = new DownloadManager({
        db,
        config: loadConfig({ MEDIA_ROOTS: tvRoot }),
        adapter,
        eventBus,
        minMediaBytes: 512,
      });

      const batch = await manager.enqueueBatch(
        [1, 2, 3, 4, 5].map((ep) => ({
          mediaType: 'series' as const,
          imdbId: 'tt9000001',
          title: 'Slot Gated Show',
          season: 1,
          episode: ep,
          sourceUrl: `https://cdn.example.invalid/ep${ep}.mkv`,
          destinationBaseDir: tvRoot,
          originalFilename: `ep${ep}.mkv`,
          expectedBytes: 2048,
        })),
      );

      // Only first 2 dispatched immediately; episodes 3-5 wait in memory with aria2Gid=null
      expect(adapter.addedInputs).toHaveLength(2);
      expect(batch[0]!.aria2Gid).toBe('gid-1');
      expect(batch[1]!.aria2Gid).toBe('gid-2');
      expect(batch[2]!.aria2Gid).toBeNull();
      expect(batch[3]!.aria2Gid).toBeNull();
      expect(batch[4]!.aria2Gid).toBeNull();

      // Pause ep3 before dispatch and cancel ep5 before dispatch
      const pausedEp3 = await manager.pauseDownload(batch[2]!.id);
      expect(pausedEp3.status).toBe('paused');
      const cancelledEp5 = await manager.cancelDownload(batch[4]!.id);
      expect(cancelledEp5.status).toBe('cancelled');

      // Complete ep1 -> ep4 dispatches immediately (skipping paused ep3 and cancelled ep5)
      mkdirSync(batch[0]!.stagingDir, { recursive: true });
      writeFileSync(
        path.join(batch[0]!.stagingDir, path.basename(batch[0]!.destinationPath)),
        makeMkvBuffer(2048),
      );
      adapter.tasks.get('gid-1')!.status = 'complete';
      await manager.pollOnce();

      expect(manager.getDownload(batch[0]!.id)!.status).toBe('completed');
      expect(adapter.addedInputs).toHaveLength(3);
      expect(manager.getDownload(batch[3]!.id)!.aria2Gid).toBe('gid-3');
      expect(manager.getDownload(batch[2]!.id)!.aria2Gid).toBeNull();

      // Resume paused ep3 -> stays queued while 2 slots are full, then dispatches when concurrency increases to 3
      const resumedEp3 = await manager.resumeDownload(batch[2]!.id);
      expect(resumedEp3.status).toBe('queued');
      expect(resumedEp3.aria2Gid).toBeNull();

      db.query('UPDATE settings SET value_json = ? WHERE key = ?').run(
        '3',
        'maxConcurrentDownloads',
      );
      await manager.syncEngineSettings();

      expect(adapter.addedInputs).toHaveLength(4);
      expect(manager.getDownload(batch[2]!.id)!.aria2Gid).toBe('gid-4');
      // Cancelled ep5 was never sent to aria2
      expect(adapter.addedInputs.some((a) => a.input.url.includes('ep5.mkv'))).toBe(false);
    } finally {
      db.close();
    }
  });

  test('pre-resolves redirects with per-host pacing and automatically backs off + retries HTTP 429 during redirect resolution and inside aria2 with split step-down', async () => {
    const db = openDatabase(':memory:');
    try {
      let currentNow = 1_000_000;
      const adapter = new MockDownloaderAdapter();
      const eventBus = new DomainEventBus();
      const failedEvents: Array<{ downloadId: number; error: string }> = [];
      eventBus.on('download.failed', (evt) => {
        failedEvents.push(evt);
      });

      let resolveCalls = 0;
      let rateLimitEp2Once = true;

      const redirectFetch = (async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        resolveCalls += 1;
        if (url.includes('/resolve/ep2') && rateLimitEp2Once) {
          rateLimitEp2Once = false;
          return new Response('Too Many Requests', {
            status: 429,
            headers: { 'Retry-After': '10' },
          });
        }
        if (url.includes('/resolve/')) {
          const name = path.basename(new URL(url).pathname);
          return new Response(null, {
            status: 302,
            headers: { Location: `https://tb-cdn.example/files/${name}` },
          });
        }
        return new Response(new Uint8Array([0x1a]), { status: 206 });
      }) as unknown as typeof fetch;

      const manager = new DownloadManager({
        db,
        config: loadConfig({ MEDIA_ROOTS: tvRoot }),
        adapter,
        eventBus,
        resolveRedirects: true,
        redirectFetchFn: redirectFetch,
        hostDispatchIntervalMs: 1_500,
        rateLimitBaseBackoffMs: 5_000,
        maxRateLimitRetries: 3,
        minMediaBytes: 512,
        now: () => currentNow,
      });

      // Enqueue 2 episodes on torrentio.strem.fun + 1 on another host
      const batch = await manager.enqueueBatch([
        {
          mediaType: 'series',
          imdbId: 'tt9000002',
          title: 'Rate Limit Show',
          season: 2,
          episode: 1,
          sourceUrl: 'https://torrentio.strem.fun/resolve/ep1.mkv',
          destinationBaseDir: tvRoot,
          originalFilename: 'ep1.mkv',
          expectedBytes: 2048,
        },
        {
          mediaType: 'series',
          imdbId: 'tt9000002',
          title: 'Rate Limit Show',
          season: 2,
          episode: 2,
          sourceUrl: 'https://torrentio.strem.fun/resolve/ep2.mkv',
          destinationBaseDir: tvRoot,
          originalFilename: 'ep2.mkv',
          expectedBytes: 2048,
        },
        {
          mediaType: 'series',
          imdbId: 'tt9000002',
          title: 'Rate Limit Show',
          season: 2,
          episode: 3,
          sourceUrl: 'https://other-host.example/resolve/ep3.mkv',
          destinationBaseDir: tvRoot,
          originalFilename: 'ep3.mkv',
          expectedBytes: 2048,
        },
      ]);

      // Ep1 resolved to CDN & dispatched; Ep2 paced on torrentio.strem.fun; Ep3 dispatched immediately on other-host.example
      expect(adapter.addedInputs).toHaveLength(2);
      expect(adapter.addedInputs[0]!.input.url).toBe('https://tb-cdn.example/files/ep1.mkv');
      expect(adapter.addedInputs[0]!.input.split).toBe(16);
      expect(adapter.addedInputs[1]!.input.url).toBe('https://tb-cdn.example/files/ep3.mkv');
      expect(batch[1]!.aria2Gid).toBeNull();

      // Advance 1.5s -> Ep2 attempts resolve and hits HTTP 429 (Retry-After: 10s) -> stays queued, NOT failed!
      currentNow += 1_500;
      await manager.pollOnce();
      expect(manager.getDownload(batch[1]!.id)!.status).toBe('queued');
      expect(manager.getDownload(batch[1]!.id)!.aria2Gid).toBeNull();
      expect(failedEvents).toHaveLength(0);

      // Advance only 5s (< 10s Retry-After) -> still waiting on cooldown
      const callsBefore = resolveCalls;
      currentNow += 5_000;
      await manager.pollOnce();
      expect(resolveCalls).toBe(callsBefore);

      // Advance past 10s Retry-After -> Ep2 resolves cleanly to CDN & dispatches!
      currentNow += 5_000;
      await manager.pollOnce();
      const ep2Dispatched = manager.getDownload(batch[1]!.id)!;
      expect(ep2Dispatched.aria2Gid).toBe('gid-3');
      expect(adapter.addedInputs[2]!.input.url).toBe('https://tb-cdn.example/files/ep2.mkv');

      // Now simulate aria2 hitting HTTP 429 on Ep1 -> backs off, halves split (16 -> 8), does NOT fail!
      adapter.tasks.get('gid-1')!.status = 'error';
      adapter.tasks.get('gid-1')!.errorCode = '22';
      adapter.tasks.get('gid-1')!.errorMessage =
        'The response status is not successful. status=429';

      await manager.pollOnce();
      expect(manager.getDownload(batch[0]!.id)!.status).toBe('queued');
      expect(manager.getDownload(batch[0]!.id)!.aria2Gid).toBeNull();
      expect(failedEvents).toHaveLength(0);

      // Advance past 5s backoff -> Ep1 re-dispatches with split halved from 16 to 8!
      currentNow += 5_000;
      await manager.pollOnce();
      const ep1Retried = manager.getDownload(batch[0]!.id)!;
      expect(ep1Retried.aria2Gid).toBe('gid-4');
      expect(adapter.addedInputs[3]!.input.split).toBe(8);
      expect(adapter.addedInputs[3]!.input.maxConnectionPerServer).toBe(8);
    } finally {
      db.close();
    }
  });

  test('live aria2c smoke test: pre-resolves 302 redirect so /resolve endpoint is hit exactly once even with split=16', async () => {
    const aria2Bin = Bun.which('aria2c');
    expect(aria2Bin).toBeTruthy();

    // 4 MiB MKV triggers multiple 1 MiB split chunks in aria2c
    const validMkvBytes = makeMkvBuffer(4 * 1024 * 1024);
    let resolveHitCount = 0;
    let cdnHitCount = 0;

    const httpServer = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/resolve/torbox/rezero-s02e25.mkv') {
          resolveHitCount += 1;
          if (resolveHitCount > 1) {
            return new Response('Too Many Requests', { status: 429 });
          }
          return new Response(null, {
            status: 302,
            headers: {
              Location: `${url.origin}/cdn/rezero-s02e25.mkv`,
            },
          });
        }
        if (url.pathname === '/cdn/rezero-s02e25.mkv') {
          cdnHitCount += 1;
          const range = req.headers.get('range');
          if (range) {
            const m = /^bytes=(\d+)-(\d*)$/.exec(range);
            if (m) {
              const start = Number(m[1]);
              const end = m[2] ? Number(m[2]) : validMkvBytes.length - 1;
              return new Response(new Uint8Array(validMkvBytes.subarray(start, end + 1)), {
                status: 206,
                headers: {
                  'Content-Range': `bytes ${start}-${end}/${validMkvBytes.length}`,
                  'Accept-Ranges': 'bytes',
                  'Content-Type': 'video/x-matroska',
                },
              });
            }
          }
          return new Response(new Uint8Array(validMkvBytes), {
            status: 200,
            headers: {
              'Accept-Ranges': 'bytes',
              'Content-Type': 'video/x-matroska',
            },
          });
        }
        return new Response('Not found', { status: 404 });
      },
    });

    const portProbe = Bun.serve({ port: 0, fetch: () => new Response('ok') });
    const rpcPort = portProbe.port!;
    portProbe.stop(true);

    const rpcSecret = 'test-aria2-redirect-secret';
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
        '--min-split-size=1M',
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

      let ready = false;
      for (let i = 0; i < 40; i++) {
        if ((await adapter.ping()).ok) {
          ready = true;
          break;
        }
        await Bun.sleep(100);
      }
      expect(ready).toBe(true);

      const manager = new DownloadManager({
        db,
        config: loadConfig({ MEDIA_ROOTS: tvRoot }),
        adapter,
        eventBus: new DomainEventBus(),
        minMediaBytes: 4096,
      });

      const dl = await manager.enqueueDownload({
        mediaType: 'series',
        imdbId: 'tt5607616',
        title: 'Re:ZERO',
        year: '2016',
        season: 2,
        episode: 25,
        sourceUrl: `http://127.0.0.1:${httpServer.port}/resolve/torbox/rezero-s02e25.mkv`,
        destinationBaseDir: tvRoot,
        originalFilename: 'rezero-s02e25.mkv',
        useJellyfinNaming: true,
        expectedBytes: validMkvBytes.length,
      });

      for (let i = 0; i < 80; i++) {
        await manager.pollOnce();
        const cur = manager.getDownload(dl.id)!;
        if (cur.status === 'completed' || cur.status === 'failed') {
          break;
        }
        await Bun.sleep(100);
      }

      const finalDl = manager.getDownload(dl.id)!;
      expect(finalDl.status).toBe('completed');
      expect(resolveHitCount).toBe(1);
      expect(cdnHitCount).toBeGreaterThanOrEqual(2);
      expect(readFileSync(finalDl.destinationPath).equals(validMkvBytes)).toBe(true);
    } finally {
      aria2Proc.kill();
      await aria2Proc.exited;
      httpServer.stop(true);
      db.close();
    }
  });
});
