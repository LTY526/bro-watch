import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAppRuntime, type AppRuntime } from '../src/index';
import { loadConfig } from '../src/config';
import { openDatabase, type DownloadRow } from '../src/db';
import { DomainEventBus } from '../src/events/bus';
import {
  Aria2Adapter,
  type AddDownloadTaskInput,
  type DownloaderAdapter,
  type DownloadTaskStatus,
} from '../src/services/aria2';
import { DownloadManager } from '../src/services/downloader';
import {
  classifyAria2TransientError,
  isAria2ExpiredLinkError,
  isAria2ResumeMismatchError,
} from '../src/services/url-resolver';

function makeMkvBuffer(sizeBytes: number): Buffer {
  const buf = Buffer.alloc(sizeBytes, 0x2a);
  // EBML/Matroska magic header
  buf[0] = 0x1a;
  buf[1] = 0x45;
  buf[2] = 0xdf;
  buf[3] = 0xa3;
  return buf;
}

class RecordingAdapter implements DownloaderAdapter {
  public readonly addUriCalls: AddDownloadTaskInput[] = [];
  public readonly statuses = new Map<string, DownloadTaskStatus>();
  public readonly removedGids: string[] = [];
  private gidSeq = 0;

  async addUri(input: AddDownloadTaskInput): Promise<string> {
    this.addUriCalls.push({ ...input });
    const gid = `res-gid-${++this.gidSeq}`;
    this.statuses.set(gid, {
      gid,
      status: 'active',
      totalLength: 0,
      completedLength: 0,
      downloadSpeed: 0,
      files: [],
    });
    return gid;
  }

  async tellStatus(gid: string): Promise<DownloadTaskStatus | null> {
    const st = this.statuses.get(gid);
    return st ? { ...st, files: [...st.files] } : null;
  }

  async pause(gid: string): Promise<void> {
    const st = this.statuses.get(gid);
    if (st) st.status = 'paused';
  }

  async unpause(gid: string): Promise<void> {
    const st = this.statuses.get(gid);
    if (st) st.status = 'active';
  }

  async forceRemove(gid: string): Promise<void> {
    this.removedGids.push(gid);
    this.statuses.delete(gid);
  }

  async ping(): Promise<{ ok: boolean; version?: string; detail?: string }> {
    return { ok: true, version: 'mock' };
  }

  async changeGlobalOption(): Promise<void> {}
  async changeOption(): Promise<void> {}
}

describe('Issues #77 & #78: Safe .aria2 Resume and Transient HTTP 5xx / Got EOF Auto-Retry', () => {
  let rootDir: string;
  let mediaRoot: string;
  const runtimes: AppRuntime[] = [];

  beforeEach(() => {
    rootDir = mkdtempSync(path.join(tmpdir(), 'bro-watch-resiliency-'));
    mediaRoot = path.join(rootDir, 'media');
    mkdirSync(mediaRoot, { recursive: true });
  });

  afterEach(() => {
    while (runtimes.length > 0) {
      const rt = runtimes.pop()!;
      rt.close();
    }
    rmSync(rootDir, { recursive: true, force: true });
  });

  test('classifyAria2TransientError and isAria2ResumeMismatchError classify errors accurately', () => {
    // Transient rate limit
    expect(
      classifyAria2TransientError({
        errorCode: '22',
        errorMessage: 'The response status is not successful. status=429',
      }),
    ).toBe('rate_limit');

    // Transient HTTP 5xx and mid-stream EOF / network drops (#78)
    for (const sample of [
      { errorCode: '22', errorMessage: 'The response status is not successful. status=500' },
      { errorCode: '22', errorMessage: 'The response status is not successful. status=502' },
      { errorCode: '22', errorMessage: 'The response status is not successful. status=503' },
      { errorCode: '22', errorMessage: 'The response status is not successful. status=504' },
      { errorCode: '1', errorMessage: 'Got EOF from the server.' },
      { errorCode: '1', errorMessage: 'Failed to receive data, cause: Connection reset by peer' },
      { errorCode: '1', errorMessage: 'Failed to establish connection, cause: Connection refused' },
      { errorCode: '19', errorMessage: 'Name resolution failed.' },
      { errorCode: '2', errorMessage: 'Timeout.' },
      { errorCode: '6', errorMessage: 'Network problem has occurred.' },
      { errorCode: '1', errorMessage: 'No URI available.' },
      { errorCode: '1', errorMessage: 'Download aborted.' },
    ]) {
      expect(classifyAria2TransientError(sample)).toBe('transient_upstream');
    }

    // Permanent errors MUST NOT be classified as transient
    for (const permanent of [
      { errorCode: '3', errorMessage: 'Resource not found' },
      { errorCode: '8', errorMessage: 'No URI available.' },
      { errorCode: '8', errorMessage: 'Invalid range header.' },
      { errorCode: '22', errorMessage: 'The response status is not successful. status=404' },
      { errorCode: '22', errorMessage: 'The response status is not successful. status=403' },
      { errorCode: '24', errorMessage: 'HTTP authorization failed.' },
      { errorCode: '9', errorMessage: 'Not enough disk space available.' },
      { errorCode: '16', errorMessage: 'Could not create new file or truncate existing file.' },
    ]) {
      expect(classifyAria2TransientError(permanent)).toBeNull();
    }

    // Expired/rejected signed link detection (for auto_resolve_ref providers like OpenList)
    expect(
      isAria2ExpiredLinkError({ errorCode: '24', errorMessage: 'HTTP authorization failed.' }),
    ).toBe(true);
    expect(
      isAria2ExpiredLinkError({
        errorCode: '22',
        errorMessage: 'The response status is not successful. status=403',
      }),
    ).toBe(true);
    expect(
      isAria2ExpiredLinkError({
        errorCode: '22',
        errorMessage: 'The response status is not successful. status=401',
      }),
    ).toBe(true);
    expect(
      isAria2ExpiredLinkError({
        errorCode: '22',
        errorMessage: 'The response status is not successful. status=404',
      }),
    ).toBe(false);

    // Resume mismatch detection (#77 + hotfix: generic code=1 "Download aborted." MUST NOT wipe .aria2)
    expect(isAria2ResumeMismatchError({ errorCode: '1', errorMessage: 'Download aborted.' })).toBe(
      false,
    );
    expect(
      isAria2ResumeMismatchError({
        errorCode: '8',
        errorMessage: 'Invalid range header. Request: 100-200/500, Response: 0-499/500',
      }),
    ).toBe(true);
    expect(isAria2ResumeMismatchError({ errorCode: '8', errorMessage: 'No URI available.' })).toBe(
      true,
    );
    expect(
      isAria2ResumeMismatchError({
        errorCode: '22',
        errorMessage: 'The response status is not successful. status=416',
      }),
    ).toBe(true);
    expect(
      isAria2ResumeMismatchError({ errorCode: '13', errorMessage: 'File already existed.' }),
    ).toBe(true);
    expect(
      isAria2ResumeMismatchError({ errorCode: '25', errorMessage: 'Invalid control file' }),
    ).toBe(true);
    expect(
      isAria2ResumeMismatchError({ errorCode: '1', errorMessage: 'Got EOF from the server.' }),
    ).toBe(false);
  });

  test('#78 + #77: OpenList Got EOF at 89% preserves .aria2 staging, keeps split on non-429 drops, re-resolves fresh URL, and resumes with continue=true', async () => {
    let resolveCount = 0;
    const openlistFetch: typeof fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      resolveCount += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as { path: string };
      return new Response(
        JSON.stringify({
          code: 200,
          message: 'success',
          data: {
            name: path.posix.basename(body.path),
            size: 4096,
            is_dir: false,
            sign: `fresh-sign-${resolveCount}`,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    let clock = 1_700_000_000_000;
    const adapter = new RecordingAdapter();
    const db = openDatabase(':memory:');
    try {
      const config = loadConfig({
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
        MEDIA_ROOTS: mediaRoot,
      });
      const runtime = createAppRuntime({
        config,
        dbPath: ':memory:',
        downloaderAdapter: adapter,
        openlistFetch,
        minMediaBytes: 512,
      });
      runtimes.push(runtime);

      // Use a custom DownloadManager with controllable clock + fast backoff to test exact timing
      const eventBus = new DomainEventBus();
      const manager = new DownloadManager({
        db: runtime.db,
        config,
        adapter,
        eventBus,
        providerRegistry: runtime.providerRegistry,
        minMediaBytes: 512,
        resolveRedirects: false,
        maxRateLimitRetries: 3,
        rateLimitBaseBackoffMs: 1_000,
        rateLimitMaxBackoffMs: 10_000,
        now: () => clock,
      });

      // Enable OpenList provider
      const nowMs = clock;
      const upsertSetting = (key: string, val: unknown) => {
        runtime.db
          .query(
            'INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at',
          )
          .run(key, JSON.stringify(val), nowMs);
      };
      upsertSetting('openlistEnabled', true);
      upsertSetting('openlistUrl', 'http://openlist.local:5244');
      upsertSetting('downloadSplit', 16);

      const dl = await manager.enqueueDownload({
        mediaType: 'series',
        imdbId: 'tt9100001',
        title: 'Iroha Show',
        season: 1,
        episode: 5,
        expectedBytes: 4096,
        sourceRef: { kind: 'openlist', path: '/baidu/ep05.mkv' },
        destinationBaseDir: mediaRoot,
      });

      expect(dl.status).toBe('downloading');
      expect(adapter.addUriCalls).toHaveLength(1);
      expect(adapter.addUriCalls[0]!.split).toBe(16);
      expect(adapter.addUriCalls[0]!.continue).toBeUndefined();
      expect(adapter.addUriCalls[0]!.url).toContain('fresh-sign-1');

      // Simulate 89% partial file + .aria2 control file on disk, then Got EOF from the server.
      const row1 = runtime.db
        .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
        .get(dl.id)!;
      const stagedFile = path.join(row1.staging_dir, path.basename(row1.destination_path));
      const stagedControl = `${stagedFile}.aria2`;
      mkdirSync(row1.staging_dir, { recursive: true });
      writeFileSync(stagedFile, makeMkvBuffer(3640));
      writeFileSync(stagedControl, Buffer.from([0x00, 0x01, 0x02, 0x03]));

      adapter.statuses.set(row1.aria2_gid!, {
        gid: row1.aria2_gid!,
        status: 'error',
        totalLength: 4096,
        completedLength: 3640,
        downloadSpeed: 0,
        errorCode: '1',
        errorMessage: 'Got EOF from the server.',
        files: [],
      });

      await manager.pollOnce();

      // Must be re-queued (NOT failed!), preserving staging files + 3640 downloaded bytes
      const afterEof = manager.getDownload(dl.id)!;
      expect(afterEof.status).toBe('queued');
      expect(afterEof.downloadedBytes).toBe(3640);
      expect(existsSync(stagedFile)).toBe(true);
      expect(existsSync(stagedControl)).toBe(true);
      expect(adapter.addUriCalls).toHaveLength(1); // still in backoff

      // Advance past backoff (1s) and poll -> re-resolves fresh OpenList link, keeps split=16 (non-429), continue: true!
      clock += 2_000;
      await manager.pollOnce();

      expect(adapter.addUriCalls).toHaveLength(2);
      expect(adapter.addUriCalls[1]!.split).toBe(16);
      expect(adapter.addUriCalls[1]!.continue).toBe(true);
      expect(adapter.addUriCalls[1]!.url).toContain('fresh-sign-2');
      expect(manager.getDownload(dl.id)?.status).toBe('downloading');

      // Simulate HTTP 500 on second attempt -> preserves split=16 and .aria2!
      const row2 = runtime.db
        .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
        .get(dl.id)!;
      adapter.statuses.set(row2.aria2_gid!, {
        gid: row2.aria2_gid!,
        status: 'error',
        totalLength: 4096,
        completedLength: 3640,
        downloadSpeed: 0,
        errorCode: '22',
        errorMessage: 'The response status is not successful. status=500',
        files: [],
      });
      await manager.pollOnce();
      expect(manager.getDownload(dl.id)?.status).toBe('queued');
      expect(existsSync(stagedControl)).toBe(true);

      clock += 3_000;
      await manager.pollOnce();
      expect(adapter.addUriCalls).toHaveLength(3);
      expect(adapter.addUriCalls[2]!.split).toBe(16);
      expect(adapter.addUriCalls[2]!.continue).toBe(true);
      expect(adapter.addUriCalls[2]!.url).toContain('fresh-sign-3');

      // Now finish cleanly!
      rmSync(stagedControl, { force: true });
      writeFileSync(stagedFile, makeMkvBuffer(4096));
      const row3 = runtime.db
        .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
        .get(dl.id)!;
      adapter.statuses.set(row3.aria2_gid!, {
        gid: row3.aria2_gid!,
        status: 'complete',
        totalLength: 4096,
        completedLength: 4096,
        downloadSpeed: 0,
        files: [],
      });
      await manager.pollOnce();
      expect(manager.getDownload(dl.id)?.status).toBe('completed');
      expect(existsSync(row3.destination_path)).toBe(true);
      expect(existsSync(row3.staging_dir)).toBe(false);
    } finally {
      db.close();
    }
  });

  test('#77: manual retry resumes preserved .aria2, falls back cleanly on mismatch, and deleteHistory/cancel/retention wipe staging', async () => {
    let clock = 1_700_000_000_000;
    const adapter = new RecordingAdapter();
    const db = openDatabase(':memory:');
    try {
      const config = loadConfig({
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
        MEDIA_ROOTS: mediaRoot,
      });
      const eventBus = new DomainEventBus();
      const manager = new DownloadManager({
        db,
        config,
        adapter,
        eventBus,
        minMediaBytes: 512,
        resolveRedirects: false,
        maxRateLimitRetries: 0, // disable auto-retry so permanent failure happens immediately
        failedStagingRetentionMs: 60_000,
        maxRetainedFailedStagingDirs: 1,
        now: () => clock,
      });

      const dl = await manager.enqueueDownload({
        mediaType: 'movie',
        imdbId: 'tt9200001',
        title: 'Direct Resume Film',
        expectedBytes: 4096,
        sourceProvider: 'direct_url',
        sourceUrl: 'https://cdn.example.com/film-v1.mkv',
        destinationBaseDir: mediaRoot,
      });

      const row1 = db
        .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
        .get(dl.id)!;
      const stagedFile = path.join(row1.staging_dir, path.basename(row1.destination_path));
      const stagedControl = `${stagedFile}.aria2`;
      mkdirSync(row1.staging_dir, { recursive: true });
      writeFileSync(stagedFile, makeMkvBuffer(3000));
      writeFileSync(stagedControl, Buffer.from([1, 2, 3, 4]));

      // Permanent 403 error -> fails immediately, BUT preserves partial .aria2 staging & 3000 bytes!
      adapter.statuses.set(row1.aria2_gid!, {
        gid: row1.aria2_gid!,
        status: 'error',
        totalLength: 4096,
        completedLength: 3000,
        downloadSpeed: 0,
        errorCode: '24',
        errorMessage: 'The response status is not successful. status=403',
        files: [],
      });
      await manager.pollOnce();

      const failed = manager.getDownload(dl.id)!;
      expect(failed.status).toBe('failed');
      expect(failed.downloadedBytes).toBe(3000);
      expect(existsSync(stagedFile)).toBe(true);
      expect(existsSync(stagedControl)).toBe(true);

      // Manual retry with explicit replacement URL WITHOUT resumePartial wipes staging cleanly (never mixes bytes across arbitrary URLs!)
      const cleanRetried = await manager.retryDownload(dl.id, {
        url: 'https://cdn.example.com/different-file.mkv',
      });
      expect(cleanRetried.status).toBe('downloading');
      expect(cleanRetried.downloadedBytes).toBe(0);
      expect(adapter.addUriCalls).toHaveLength(2);
      expect(adapter.addUriCalls[1]!.continue).toBeUndefined();

      // Re-create partial .aria2 and fail again to verify opt-in resumePartial + mismatch fallback
      const rowBeforeOptIn = db
        .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
        .get(dl.id)!;
      mkdirSync(rowBeforeOptIn.staging_dir, { recursive: true });
      writeFileSync(stagedFile, makeMkvBuffer(3000));
      writeFileSync(stagedControl, Buffer.from([1, 2, 3, 4]));
      adapter.statuses.set(rowBeforeOptIn.aria2_gid!, {
        gid: rowBeforeOptIn.aria2_gid!,
        status: 'error',
        totalLength: 4096,
        completedLength: 3000,
        downloadSpeed: 0,
        errorCode: '24',
        errorMessage: 'The response status is not successful. status=403',
        files: [],
      });
      await manager.pollOnce();
      expect(manager.getDownload(dl.id)?.status).toBe('failed');
      expect(existsSync(stagedControl)).toBe(true);

      // Explicit opt-in resumePartial: true preserves staging and passes continue: true
      const retried = await manager.retryDownload(dl.id, {
        url: 'https://cdn.example.com/film-v1-refreshed.mkv',
        resumePartial: true,
      });
      expect(retried.status).toBe('downloading');
      expect(retried.downloadedBytes).toBe(3000);
      expect(adapter.addUriCalls).toHaveLength(3);
      expect(adapter.addUriCalls[2]!.continue).toBe(true);

      // Simulate aria2 control-file mismatch ("Invalid control file", code 25) ->
      // one-shot fallback wipes staging, resets downloaded_bytes to 0, and re-dispatches with continue: undefined/false!
      const row2 = db
        .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
        .get(dl.id)!;
      adapter.statuses.set(row2.aria2_gid!, {
        gid: row2.aria2_gid!,
        status: 'error',
        totalLength: 4096,
        completedLength: 3000,
        downloadSpeed: 0,
        errorCode: '25',
        errorMessage: 'Invalid control file',
        files: [],
      });
      await manager.pollOnce();

      // Fallback dispatched immediately in drainPendingDispatches at end of pollOnce
      expect(adapter.addUriCalls).toHaveLength(4);
      expect(adapter.addUriCalls[3]!.continue).toBeUndefined();
      expect(manager.getDownload(dl.id)?.status).toBe('downloading');
      expect(manager.getDownload(dl.id)?.downloadedBytes).toBe(0);

      // Fail again with partial staging, then verify deleteDownloadHistory wipes staging!
      const row3 = db
        .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
        .get(dl.id)!;
      mkdirSync(row3.staging_dir, { recursive: true });
      writeFileSync(stagedFile, makeMkvBuffer(2048));
      writeFileSync(stagedControl, Buffer.from([9, 8, 7]));
      adapter.statuses.set(row3.aria2_gid!, {
        gid: row3.aria2_gid!,
        status: 'error',
        totalLength: 4096,
        completedLength: 2048,
        downloadSpeed: 0,
        errorCode: '3',
        errorMessage: 'Resource not found',
        files: [],
      });
      await manager.pollOnce();
      expect(manager.getDownload(dl.id)?.status).toBe('failed');
      expect(existsSync(row3.staging_dir)).toBe(true);

      expect(manager.deleteDownloadHistory(dl.id)).toBe(true);
      expect(existsSync(row3.staging_dir)).toBe(false);

      // Verify retention cap (maxRetainedFailedStagingDirs = 1) prunes older failed staging dirs
      const dlA = await manager.enqueueDownload({
        mediaType: 'movie',
        imdbId: 'tt9200002',
        title: 'Failed A',
        expectedBytes: 4096,
        sourceProvider: 'direct_url',
        sourceUrl: 'https://cdn.example.com/a.mkv',
        destinationBaseDir: mediaRoot,
      });
      const rowA = db
        .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
        .get(dlA.id)!;
      mkdirSync(rowA.staging_dir, { recursive: true });
      writeFileSync(
        path.join(rowA.staging_dir, path.basename(rowA.destination_path)),
        makeMkvBuffer(1024),
      );
      writeFileSync(
        `${path.join(rowA.staging_dir, path.basename(rowA.destination_path))}.aria2`,
        Buffer.from([1]),
      );
      adapter.statuses.set(rowA.aria2_gid!, {
        gid: rowA.aria2_gid!,
        status: 'error',
        totalLength: 4096,
        completedLength: 1024,
        downloadSpeed: 0,
        errorCode: '3',
        errorMessage: 'Resource not found',
        files: [],
      });
      await manager.pollOnce();
      expect(existsSync(rowA.staging_dir)).toBe(true);

      clock += 1_000;
      const dlB = await manager.enqueueDownload({
        mediaType: 'movie',
        imdbId: 'tt9200003',
        title: 'Failed B',
        expectedBytes: 4096,
        sourceProvider: 'direct_url',
        sourceUrl: 'https://cdn.example.com/b.mkv',
        destinationBaseDir: mediaRoot,
      });
      const rowB = db
        .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
        .get(dlB.id)!;
      mkdirSync(rowB.staging_dir, { recursive: true });
      writeFileSync(
        path.join(rowB.staging_dir, path.basename(rowB.destination_path)),
        makeMkvBuffer(1024),
      );
      writeFileSync(
        `${path.join(rowB.staging_dir, path.basename(rowB.destination_path))}.aria2`,
        Buffer.from([1]),
      );
      adapter.statuses.set(rowB.aria2_gid!, {
        gid: rowB.aria2_gid!,
        status: 'error',
        totalLength: 4096,
        completedLength: 1024,
        downloadSpeed: 0,
        errorCode: '3',
        errorMessage: 'Resource not found',
        files: [],
      });
      await manager.pollOnce();

      // dlB (newer) is retained, dlA (older, beyond maxRetainedFailedStagingDirs=1) is pruned!
      expect(existsSync(rowB.staging_dir)).toBe(true);
      expect(existsSync(rowA.staging_dir)).toBe(false);
    } finally {
      db.close();
    }
  });

  test('#77: OpenList manual retry resumes same cloud path when size matches, and wipes staging when remote size changed', async () => {
    let remoteSize = 4096;
    const openlistFetch: typeof fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { path: string };
      return new Response(
        JSON.stringify({
          code: 200,
          message: 'success',
          data: {
            name: path.posix.basename(body.path),
            size: remoteSize,
            is_dir: false,
            sign: `sign-${remoteSize}`,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const adapter = new RecordingAdapter();
    const config = loadConfig({
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'AdminPassword123!',
      MEDIA_ROOTS: mediaRoot,
    });
    const runtime = createAppRuntime({
      config,
      dbPath: ':memory:',
      downloaderAdapter: adapter,
      openlistFetch,
      minMediaBytes: 512,
    });
    runtimes.push(runtime);

    const nowMs = Date.now();
    for (const [k, v] of [
      ['openlistEnabled', true],
      ['openlistUrl', 'http://openlist.local:5244'],
    ] as const) {
      runtime.db
        .query(
          'INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at',
        )
        .run(k, JSON.stringify(v), nowMs);
    }

    const dl = await runtime.downloadManager.enqueueDownload({
      mediaType: 'series',
      imdbId: 'tt9250001',
      title: 'OpenList Size Guard',
      season: 1,
      episode: 1,
      expectedBytes: 4096,
      sourceRef: { kind: 'openlist', path: '/baidu/ep01.mkv' },
      destinationBaseDir: mediaRoot,
    });

    const row1 = runtime.db
      .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
      .get(dl.id)!;
    const stagedFile = path.join(row1.staging_dir, path.basename(row1.destination_path));
    const stagedControl = `${stagedFile}.aria2`;
    mkdirSync(row1.staging_dir, { recursive: true });
    writeFileSync(stagedFile, makeMkvBuffer(3200));
    writeFileSync(stagedControl, Buffer.from([1, 2, 3]));

    // Fail permanently (404) so partial staging is preserved for manual retry
    adapter.statuses.set(row1.aria2_gid!, {
      gid: row1.aria2_gid!,
      status: 'error',
      totalLength: 4096,
      completedLength: 3200,
      downloadSpeed: 0,
      errorCode: '3',
      errorMessage: 'The response status is not successful. status=404',
      files: [],
    });
    await runtime.downloadManager.pollOnce();
    expect(runtime.downloadManager.getDownload(dl.id)?.status).toBe('failed');
    expect(existsSync(stagedControl)).toBe(true);

    // Manual retry with unchanged remote size (4096) -> resumes with continue: true!
    await runtime.downloadManager.retryDownload(dl.id);
    expect(adapter.addUriCalls).toHaveLength(2);
    expect(adapter.addUriCalls[1]!.continue).toBe(true);
    expect(runtime.downloadManager.getDownload(dl.id)?.downloadedBytes).toBe(3200);

    // Fail again permanently with partial staging, then remote cloud file changes size (4096 -> 8192)!
    const row2 = runtime.db
      .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
      .get(dl.id)!;
    adapter.statuses.set(row2.aria2_gid!, {
      gid: row2.aria2_gid!,
      status: 'error',
      totalLength: 4096,
      completedLength: 3200,
      downloadSpeed: 0,
      errorCode: '3',
      errorMessage: 'The response status is not successful. status=404',
      files: [],
    });
    await runtime.downloadManager.pollOnce();

    remoteSize = 8192;
    await runtime.downloadManager.retryDownload(dl.id);
    // Dispatch-time expectedBytes mismatch wipes staging and starts cleanly at 0% (continue: undefined)!
    expect(adapter.addUriCalls).toHaveLength(3);
    expect(adapter.addUriCalls[2]!.continue).toBeUndefined();
    expect(runtime.downloadManager.getDownload(dl.id)?.downloadedBytes).toBe(0);
    expect(runtime.downloadManager.getDownload(dl.id)?.expectedBytes).toBe(8192);

    // Fail again permanently with partial staging, then OpenList omits/returns size=0 (unverifiable size) -> fails closed!
    const row3 = runtime.db
      .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
      .get(dl.id)!;
    mkdirSync(row3.staging_dir, { recursive: true });
    writeFileSync(stagedFile, makeMkvBuffer(4096));
    writeFileSync(stagedControl, Buffer.from([4, 5, 6]));
    adapter.statuses.set(row3.aria2_gid!, {
      gid: row3.aria2_gid!,
      status: 'error',
      totalLength: 8192,
      completedLength: 4096,
      downloadSpeed: 0,
      errorCode: '3',
      errorMessage: 'The response status is not successful. status=404',
      files: [],
    });
    await runtime.downloadManager.pollOnce();
    expect(existsSync(stagedControl)).toBe(true);

    remoteSize = 0;
    await runtime.downloadManager.retryDownload(dl.id);
    expect(adapter.addUriCalls).toHaveLength(4);
    expect(adapter.addUriCalls[3]!.continue).toBeUndefined();
    expect(runtime.downloadManager.getDownload(dl.id)?.downloadedBytes).toBe(0);
  });

  test('live aria2c smoke test (#77 + #78): mid-stream EOF auto-retries with Range resume and produces byte-identical MKV', async () => {
    const which = Bun.spawnSync(['which', 'aria2c']);
    if (which.exitCode !== 0) {
      return;
    }

    const fullPayload = makeMkvBuffer(2 * 1024 * 1024);
    for (let i = 16; i < fullPayload.length; i++) {
      fullPayload[i] = i % 251;
    }

    let attemptNum = 0;
    const seenRanges: string[] = [];
    const tcp = net.createServer((socket) => {
      socket.on('error', () => {});
      let reqBuf = '';
      socket.on('data', (chunk) => {
        reqBuf += chunk.toString('latin1');
        if (!reqBuf.includes('\r\n\r\n')) return;
        attemptNum += 1;
        const rangeMatch = /^range:\s*(.+)$/im.exec(reqBuf);
        const range = rangeMatch ? rangeMatch[1]!.trim() : null;
        if (range) seenRanges.push(range);

        // Request 1 serves first 1 MB then drops socket (mid-stream EOF);
        // Request 2 (aria2's internal retry) returns HTTP 500 so aria2 exits GID 1 with 1 MB in .aria2
        // and DownloadManager exercises outer auto-retry + Range resume on GID 2.
        if (attemptNum === 1) {
          socket.write(
            `HTTP/1.1 200 OK\r\nContent-Length: ${fullPayload.length}\r\nAccept-Ranges: bytes\r\nConnection: close\r\n\r\n`,
          );
          socket.write(fullPayload.subarray(0, 1024 * 1024), () => {
            setTimeout(() => socket.destroy(), 80);
          });
          return;
        }
        if (attemptNum === 2) {
          socket.end(
            'HTTP/1.1 500 Internal Server Error\r\nContent-Length: 5\r\nConnection: close\r\n\r\nError',
          );
          return;
        }

        if (range) {
          const m = /bytes=(\d+)-(\d*)/.exec(range);
          if (m) {
            const start = Number(m[1]);
            const end = m[2] ? Number(m[2]) : fullPayload.length - 1;
            const slice = fullPayload.subarray(start, end + 1);
            socket.write(
              `HTTP/1.1 206 Partial Content\r\nContent-Range: bytes ${start}-${end}/${fullPayload.length}\r\nContent-Length: ${slice.length}\r\nAccept-Ranges: bytes\r\nConnection: close\r\n\r\n`,
            );
            socket.end(slice);
            return;
          }
        }

        socket.write(
          `HTTP/1.1 200 OK\r\nContent-Length: ${fullPayload.length}\r\nAccept-Ranges: bytes\r\nConnection: close\r\n\r\n`,
        );
        socket.end(fullPayload);
      });
    });

    await new Promise<void>((resolve) => tcp.listen(0, '127.0.0.1', resolve));
    const httpPort = (tcp.address() as net.AddressInfo).port;
    const rpcPort = await new Promise<number>((resolve, reject) => {
      const probe = net.createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const p = (probe.address() as net.AddressInfo).port;
        probe.close(() => resolve(p));
      });
    });
    const secret = 'resiliency-smoke-secret';

    const ariaProc = Bun.spawn(
      [
        'aria2c',
        '--enable-rpc=true',
        '--rpc-listen-all=false',
        `--rpc-listen-port=${rpcPort}`,
        `--rpc-secret=${secret}`,
        '--file-allocation=none',
        '--retry-wait=0',
        '--console-log-level=warn',
        '--summary-interval=0',
      ],
      { stdout: 'ignore', stderr: 'ignore' },
    );

    const db = openDatabase(':memory:');
    try {
      const adapter = new Aria2Adapter({
        rpcUrl: `http://127.0.0.1:${rpcPort}/jsonrpc`,
        rpcSecret: secret,
      });

      // Wait for aria2 RPC
      let ready = false;
      for (let i = 0; i < 40; i++) {
        const ping = await adapter.ping();
        if (ping.ok) {
          ready = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(ready).toBe(true);

      const config = loadConfig({
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
        MEDIA_ROOTS: mediaRoot,
      });
      const eventBus = new DomainEventBus();
      const manager = new DownloadManager({
        db,
        config,
        adapter,
        eventBus,
        minMediaBytes: 512,
        resolveRedirects: false,
        maxRateLimitRetries: 3,
        rateLimitBaseBackoffMs: 100,
        rateLimitMaxBackoffMs: 500,
      });

      const dl = await manager.enqueueDownload({
        mediaType: 'movie',
        imdbId: 'tt9300001',
        title: 'Live Resume Smoke',
        expectedBytes: fullPayload.length,
        sourceProvider: 'direct_url',
        sourceUrl: `http://127.0.0.1:${httpPort}/live-resume.mkv`,
        destinationBaseDir: mediaRoot,
        splitOverride: 1,
      });

      // Poll until completed (attempt 1 hits EOF after 1MB -> auto-retries with Range resume -> completes!)
      let finalStatus = dl.status;
      for (let i = 0; i < 80; i++) {
        await manager.pollOnce();
        finalStatus = manager.getDownload(dl.id)!.status;
        if (finalStatus === 'completed' || finalStatus === 'failed') break;
        await new Promise((r) => setTimeout(r, 150));
      }

      const finalDl = manager.getDownload(dl.id)!;
      expect(finalDl.status).toBe('completed');
      expect(seenRanges.some((r) => r.startsWith('bytes=1048576-'))).toBe(true);
      const written = readFileSync(finalDl.destinationPath);
      expect(written.equals(fullPayload)).toBe(true);
      expect(existsSync(finalDl.stagingDir)).toBe(false);
    } finally {
      db.close();
      ariaProc.kill();
      tcp.close();
    }
  }, 30_000);

  test('hotfix: OpenList preserves split on EOF/500, resets retry budget on progress, auto-refreshes 403, and keeps .aria2 on generic code=1 abort', async () => {
    let resolveCount = 0;
    const openlistFetch: typeof fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      resolveCount += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as { path: string };
      return new Response(
        JSON.stringify({
          code: 200,
          message: 'success',
          data: {
            name: path.posix.basename(body.path),
            size: 8192,
            is_dir: false,
            sign: `sign-v${resolveCount}`,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    let clock = 1_700_000_000_000;
    const adapter = new RecordingAdapter();
    const config = loadConfig({
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'AdminPassword123!',
      MEDIA_ROOTS: mediaRoot,
    });
    const runtime = createAppRuntime({
      config,
      dbPath: ':memory:',
      downloaderAdapter: adapter,
      openlistFetch,
      minMediaBytes: 512,
    });
    runtimes.push(runtime);

    const manager = new DownloadManager({
      db: runtime.db,
      config,
      adapter,
      eventBus: new DomainEventBus(),
      providerRegistry: runtime.providerRegistry,
      minMediaBytes: 512,
      resolveRedirects: false,
      maxRateLimitRetries: 2,
      rateLimitBaseBackoffMs: 1_000,
      rateLimitMaxBackoffMs: 10_000,
      now: () => clock,
    });

    for (const [k, v] of [
      ['openlistEnabled', true],
      ['openlistUrl', 'http://openlist.local:5244'],
      ['downloadSplit', 4],
    ] as const) {
      runtime.db
        .query(
          'INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at',
        )
        .run(k, JSON.stringify(v), clock);
    }

    const dl = await manager.enqueueDownload({
      mediaType: 'series',
      imdbId: 'tt9400001',
      title: 'Baidu Resiliency',
      season: 1,
      episode: 1,
      expectedBytes: 8192,
      sourceRef: { kind: 'openlist', path: '/baidu/ep01.mkv' },
      destinationBaseDir: mediaRoot,
    });

    const getRow = () =>
      runtime.db.query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?').get(dl.id)!;
    const stagedFile = path.join(getRow().staging_dir, path.basename(getRow().destination_path));
    const stagedControl = `${stagedFile}.aria2`;
    mkdirSync(getRow().staging_dir, { recursive: true });
    writeFileSync(stagedFile, makeMkvBuffer(2048));
    writeFileSync(stagedControl, Buffer.from([1, 2, 3, 4]));

    // Drop 1: Got EOF at 2048 bytes -> keeps split=4 and resets consecutive budget on progress
    adapter.statuses.set(getRow().aria2_gid!, {
      gid: getRow().aria2_gid!,
      status: 'error',
      totalLength: 8192,
      completedLength: 2048,
      downloadSpeed: 0,
      errorCode: '1',
      errorMessage: 'Got EOF from the server.',
      files: [],
    });
    await manager.pollOnce();
    clock += 2_000;
    await manager.pollOnce();
    expect(adapter.addUriCalls).toHaveLength(2);
    expect(adapter.addUriCalls[1]!.split).toBe(4);
    expect(adapter.addUriCalls[1]!.continue).toBe(true);

    // Drop 2: HTTP 500 at 4096 bytes -> keeps split=4 and resets consecutive budget again
    adapter.statuses.set(getRow().aria2_gid!, {
      gid: getRow().aria2_gid!,
      status: 'error',
      totalLength: 8192,
      completedLength: 4096,
      downloadSpeed: 0,
      errorCode: '22',
      errorMessage: 'The response status is not successful. status=500',
      files: [],
    });
    await manager.pollOnce();
    clock += 2_000;
    await manager.pollOnce();
    expect(adapter.addUriCalls).toHaveLength(3);
    expect(adapter.addUriCalls[2]!.split).toBe(4);
    expect(adapter.addUriCalls[2]!.continue).toBe(true);

    // Drop 3 (exceeds maxRateLimitRetries=2 total, but made progress!):
    // Expired OpenList/Baidu link (HTTP 403) -> auto-refreshes sourceRef, keeps split=4, preserves .aria2!
    adapter.statuses.set(getRow().aria2_gid!, {
      gid: getRow().aria2_gid!,
      status: 'error',
      totalLength: 8192,
      completedLength: 6144,
      downloadSpeed: 0,
      errorCode: '22',
      errorMessage: 'The response status is not successful. status=403',
      files: [],
    });
    await manager.pollOnce();
    expect(manager.getDownload(dl.id)?.status).toBe('queued');
    expect(existsSync(stagedControl)).toBe(true);
    clock += 2_000;
    await manager.pollOnce();
    expect(adapter.addUriCalls).toHaveLength(4);
    expect(adapter.addUriCalls[3]!.split).toBe(4);
    expect(adapter.addUriCalls[3]!.continue).toBe(true);
    expect(adapter.addUriCalls[3]!.url).toContain('sign-v4');

    // Drop 4: Generic code=1 "Download aborted." while resuming MUST NOT wipe .aria2 staging!
    adapter.statuses.set(getRow().aria2_gid!, {
      gid: getRow().aria2_gid!,
      status: 'error',
      totalLength: 8192,
      completedLength: 7000,
      downloadSpeed: 0,
      errorCode: '1',
      errorMessage: 'Download aborted.',
      files: [],
    });
    await manager.pollOnce();
    expect(existsSync(stagedControl)).toBe(true);
    expect(manager.getDownload(dl.id)?.status).toBe('queued');
    expect(manager.getDownload(dl.id)?.downloadedBytes).toBe(7000);
    clock += 2_000;
    await manager.pollOnce();
    expect(adapter.addUriCalls).toHaveLength(5);
    expect(adapter.addUriCalls[4]!.continue).toBe(true);
    expect(adapter.addUriCalls[4]!.split).toBe(4);

    // Drop 5: HTTP 429 STILL halves split (4 -> 2)
    adapter.statuses.set(getRow().aria2_gid!, {
      gid: getRow().aria2_gid!,
      status: 'error',
      totalLength: 8192,
      completedLength: 7500,
      downloadSpeed: 0,
      errorCode: '22',
      errorMessage: 'The response status is not successful. status=429',
      files: [],
    });
    await manager.pollOnce();
    clock += 2_000;
    await manager.pollOnce();
    expect(adapter.addUriCalls).toHaveLength(6);
    expect(adapter.addUriCalls[5]!.split).toBe(2);
    expect(adapter.addUriCalls[5]!.continue).toBe(true);
  });

  test('hotfix: connect-phase poll keeps resumed progress, avoids sparse-file inflation, cleans dead GID on final fail, and handles code=8 cleanly', async () => {
    const clock = 1_700_000_000_000;
    const adapter = new RecordingAdapter();
    const db = openDatabase(':memory:');
    try {
      const config = loadConfig({
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
        MEDIA_ROOTS: mediaRoot,
      });
      const manager = new DownloadManager({
        db,
        config,
        adapter,
        eventBus: new DomainEventBus(),
        minMediaBytes: 512,
        resolveRedirects: false,
        maxRateLimitRetries: 1,
        rateLimitBaseBackoffMs: 1_000,
        rateLimitMaxBackoffMs: 5_000,
        now: () => clock,
      });

      const dl = await manager.enqueueDownload({
        mediaType: 'movie',
        imdbId: 'tt9400002',
        title: 'Sparse Progress Check',
        expectedBytes: 10_000,
        sourceProvider: 'direct_url',
        sourceUrl: 'https://cdn.example.com/movie.mkv',
        destinationBaseDir: mediaRoot,
      });

      const row1 = db
        .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
        .get(dl.id)!;
      const stagedFile = path.join(row1.staging_dir, path.basename(row1.destination_path));
      const stagedControl = `${stagedFile}.aria2`;
      mkdirSync(row1.staging_dir, { recursive: true });
      // Sparse file on disk has offset size 9000 even though only 2500 bytes were completed!
      writeFileSync(stagedFile, makeMkvBuffer(9_000));
      writeFileSync(stagedControl, Buffer.from([1, 2, 3, 4]));

      // Permanent 403 fails immediately: must store 2500 (not sparse 9000!) and forceRemove dead GID
      adapter.statuses.set(row1.aria2_gid!, {
        gid: row1.aria2_gid!,
        status: 'error',
        totalLength: 10_000,
        completedLength: 2_500,
        downloadSpeed: 0,
        errorCode: '24',
        errorMessage: 'The response status is not successful. status=403',
        files: [],
      });
      await manager.pollOnce();

      const failed = manager.getDownload(dl.id)!;
      expect(failed.status).toBe('failed');
      expect(failed.downloadedBytes).toBe(2_500);
      expect(adapter.removedGids).toContain(row1.aria2_gid!);

      // Retry with resumePartial=true: during connect phase aria2 reports completedLength=0
      const retried = await manager.retryDownload(dl.id, {
        url: 'https://cdn.example.com/movie-refreshed.mkv',
        resumePartial: true,
      });
      expect(retried.downloadedBytes).toBe(2_500);

      const row2 = db
        .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
        .get(dl.id)!;
      adapter.statuses.set(row2.aria2_gid!, {
        gid: row2.aria2_gid!,
        status: 'active',
        totalLength: 0,
        completedLength: 0,
        downloadSpeed: 0,
        files: [],
      });
      await manager.pollOnce();
      // Must NOT overwrite 2500 -> 0 while aria2 is still connecting!
      expect(manager.getDownload(dl.id)?.downloadedBytes).toBe(2_500);

      // Now simulate errorCode=8 (server ignored Range / resume not supported) -> one-shot clean restart, NOT transient retry loop
      adapter.statuses.set(row2.aria2_gid!, {
        gid: row2.aria2_gid!,
        status: 'error',
        totalLength: 10_000,
        completedLength: 2_500,
        downloadSpeed: 0,
        errorCode: '8',
        errorMessage: 'No URI available.',
        files: [],
      });
      await manager.pollOnce();
      expect(adapter.addUriCalls).toHaveLength(3);
      expect(adapter.addUriCalls[2]!.continue).toBeUndefined();
      expect(manager.getDownload(dl.id)?.downloadedBytes).toBe(0);
    } finally {
      db.close();
    }
  });

  test('hotfix: POST /api/downloads/:id/retry accepts additive resumePartial=true for direct_url refresh', async () => {
    const adapter = new RecordingAdapter();
    const config = loadConfig({
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'AdminPassword123!',
      MEDIA_ROOTS: mediaRoot,
    });
    const runtime = createAppRuntime({
      config,
      dbPath: ':memory:',
      downloaderAdapter: adapter,
      minMediaBytes: 512,
    });
    runtimes.push(runtime);

    // Log in as admin to obtain session cookie
    const loginRes = await runtime.app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'AdminPassword123!' }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;

    const dl = await runtime.downloadManager.enqueueDownload({
      mediaType: 'movie',
      imdbId: 'tt9400003',
      title: 'Direct Refresh API',
      expectedBytes: 4096,
      sourceProvider: 'direct_url',
      sourceUrl: 'https://cdn.example.com/old-token.mkv',
      destinationBaseDir: mediaRoot,
    });
    const row1 = runtime.db
      .query<DownloadRow, [number]>('SELECT * FROM downloads WHERE id = ?')
      .get(dl.id)!;
    const stagedFile = path.join(row1.staging_dir, path.basename(row1.destination_path));
    mkdirSync(row1.staging_dir, { recursive: true });
    writeFileSync(stagedFile, makeMkvBuffer(2048));
    writeFileSync(`${stagedFile}.aria2`, Buffer.from([1, 2, 3]));
    adapter.statuses.set(row1.aria2_gid!, {
      gid: row1.aria2_gid!,
      status: 'error',
      totalLength: 4096,
      completedLength: 2048,
      downloadSpeed: 0,
      errorCode: '24',
      errorMessage: 'The response status is not successful. status=403',
      files: [],
    });
    await runtime.downloadManager.pollOnce();
    expect(runtime.downloadManager.getDownload(dl.id)?.status).toBe('failed');

    const retryRes = await runtime.app.request(`/api/downloads/${dl.id}/retry`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
      },
      body: JSON.stringify({
        url: 'https://cdn.example.com/new-token.mkv',
        resumePartial: true,
      }),
    });
    expect(retryRes.status).toBe(200);
    expect(adapter.addUriCalls).toHaveLength(2);
    expect(adapter.addUriCalls[1]!.continue).toBe(true);
    expect(runtime.downloadManager.getDownload(dl.id)?.downloadedBytes).toBe(2048);
  });
});
