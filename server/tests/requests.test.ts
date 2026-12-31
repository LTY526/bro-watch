import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SESSION_COOKIE_NAME } from '../src/auth';
import { loadConfig } from '../src/config';
import {
  openDatabase,
  type DownloadRow,
  type EventJobRow,
  type IdempotencyKeyRow,
  type RequestRow,
} from '../src/db';
import { createAppRuntime, type AppRuntime } from '../src/index';
import {
  type AddDownloadTaskInput,
  type DownloadTaskStatus,
  type DownloaderAdapter,
  type GlobalDownloaderOptions,
} from '../src/services/aria2';
import { buildDestinationPath } from '../src/services/filesystem';
import {
  recomputeRequestSummary,
  reconcileRequestsOnStartup,
  type RequestDTO,
} from '../src/services/requests';

function makeMkvBuffer(size: number): Buffer {
  const buf = Buffer.alloc(size, 0x22);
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

async function readChunksUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (accumulated: string) => boolean,
  timeoutMs = 2000,
): Promise<{ text: string; done: boolean }> {
  const decoder = new TextDecoder();
  let accumulated = '';
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const remaining = Math.max(10, deadline - Date.now());
    const result = await Promise.race([
      reader.read(),
      new Promise<{ timeout: true }>((resolve) =>
        setTimeout(() => resolve({ timeout: true }), remaining),
      ),
    ]);

    if ('timeout' in result) {
      return { text: accumulated, done: false };
    }
    if (result.done) {
      return { text: accumulated, done: true };
    }
    accumulated += decoder.decode(result.value, { stream: true });
    if (predicate(accumulated)) {
      return { text: accumulated, done: false };
    }
  }
  return { text: accumulated, done: false };
}

class MockDownloaderAdapter implements DownloaderAdapter {
  public tasks = new Map<string, DownloadTaskStatus>();
  public addedInputs: Array<{ gid: string; input: AddDownloadTaskInput }> = [];
  public removedGids: string[] = [];
  public failAddUriOnCall: number | null = null;
  private callCount = 0;
  private nextId = 1;

  async addUri(input: AddDownloadTaskInput): Promise<string> {
    this.callCount += 1;
    if (this.failAddUriOnCall !== null && this.callCount === this.failAddUriOnCall) {
      throw new Error('Upstream engine rejected URI https://cdn.secret.invalid/tok-999/ep.mkv');
    }
    const gid = `gid-${this.nextId++}`;
    this.addedInputs.push({ gid, input });
    this.tasks.set(gid, {
      gid,
      status: 'active',
      totalLength: 4096,
      completedLength: 1024,
      downloadSpeed: 512,
      files: [
        {
          path: path.join(input.dir, input.out ?? 'media.mkv'),
          length: 4096,
          completedLength: 1024,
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
    const task = this.tasks.get(gid);
    if (task) task.status = 'paused';
  }

  async unpause(gid: string): Promise<void> {
    const task = this.tasks.get(gid);
    if (task) task.status = 'active';
  }

  async forceRemove(gid: string): Promise<void> {
    this.removedGids.push(gid);
    this.tasks.delete(gid);
  }

  async ping(): Promise<{ ok: boolean; version?: string; detail?: string }> {
    return { ok: true, version: '1.37.0-mock' };
  }

  async changeGlobalOption(_options: GlobalDownloaderOptions): Promise<void> {
    // no-op
  }
}

describe('T05: Requests Workflow, Atomic Fulfillment & Authoritative Rollups', () => {
  let tempRoot: string;
  let moviesRoot: string;
  let tvRoot: string;
  const runtimes: AppRuntime[] = [];

  beforeEach(() => {
    tempRoot = realpathSync(mkdtempSync(path.join(tmpdir(), 'bro-watch-req-')));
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

  async function setupRuntime(options?: {
    jellyfinFetch?: typeof fetch;
    adapter?: MockDownloaderAdapter;
  }) {
    const adapter = options?.adapter ?? new MockDownloaderAdapter();
    const runtime = createAppRuntime({
      config: loadConfig({ MEDIA_ROOTS: `${moviesRoot},${tvRoot}` }),
      dbPath: ':memory:',
      downloaderAdapter: adapter,
      jellyfinFetch: options?.jellyfinFetch,
      minMediaBytes: 512,
      sseOptions: { heartbeatIntervalMs: 60_000, revalidateIntervalMs: 60_000 },
    });
    runtimes.push(runtime);
    const { app } = runtime;

    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'AdminPassword123!' }),
    });
    const adminCookie = extractCookie(setupRes);

    const createAlice = await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'alice', password: 'AlicePassword123!', role: 'user' }),
    });
    const aliceId = ((await createAlice.json()) as { user: { id: number } }).user.id;

    const createBob = await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'bob', password: 'BobPassword123!', role: 'user' }),
    });
    const bobId = ((await createBob.json()) as { user: { id: number } }).user.id;

    const aliceLogin = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'AlicePassword123!' }),
    });
    const aliceCookie = extractCookie(aliceLogin);

    const bobLogin = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'bob', password: 'BobPassword123!' }),
    });
    const bobCookie = extractCookie(bobLogin);

    return { runtime, adapter, adminCookie, aliceCookie, bobCookie, aliceId, bobId };
  }

  test('gracefully deduplicates user requests and skips Jellyfin library items without double-counting or 409', async () => {
    const mockJellyfin = (async (input: RequestInfo | URL) => {
      const parsed = new URL(String(input));
      if (parsed.pathname === '/Items' && parsed.searchParams.get('ParentId') === 's-1') {
        return new Response(
          JSON.stringify({
            Items: [
              { Id: 'ep-1', Type: 'Episode', ParentIndexNumber: 1, IndexNumber: 1 },
              { Id: 'ep-3', Type: 'Episode', ParentIndexNumber: 1, IndexNumber: 3 },
            ],
            TotalRecordCount: 2,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (parsed.pathname === '/Items') {
        return new Response(
          JSON.stringify({
            Items: [
              {
                Id: 'm-1',
                Type: 'Movie',
                Name: 'The Matrix',
                ProviderIds: { Imdb: 'tt0133093' },
              },
              {
                Id: 's-1',
                Type: 'Series',
                Name: 'Test Drama',
                ProviderIds: { Imdb: 'tt0903747' },
              },
            ],
            TotalRecordCount: 2,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ Items: [], TotalRecordCount: 0 }), { status: 200 });
    }) as typeof fetch;

    const { runtime, adminCookie, aliceCookie } = await setupRuntime({
      jellyfinFetch: mockJellyfin,
    });
    const { app, db } = runtime;

    // Enable Jellyfin settings
    const putSettings = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        jellyfinEnabled: true,
        jellyfinUrl: 'http://jellyfin.local:8096',
        jellyfinApiKey: 'jf-key-secret-123',
        libraryRoots: [
          {
            id: 'movies',
            label: 'Movies',
            containerPath: moviesRoot,
            jellyfinPath: '/data/movies',
          },
          { id: 'tv', label: 'TV', containerPath: tvRoot, jellyfinPath: '/data/tv' },
        ],
      }),
    });
    expect(putSettings.status).toBe(200);

    // 1) Movie already in Jellyfin -> 200 with request: null, NO 409, NO empty row in DB
    const movieRes = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt0133093',
        title: 'The Matrix',
        year: '1999',
      }),
    });
    expect(movieRes.status).toBe(200);
    const movieBody = (await movieRes.json()) as {
      request: RequestDTO | null;
      addedCount: number;
      skippedDuplicateCount: number;
      skippedLibraryCount: number;
      creditSummary: { balance: number; dailyAllowance: number; unlimited: boolean };
    };
    expect(movieBody.request).toBeNull();
    expect(movieBody.addedCount).toBe(0);
    expect(movieBody.skippedDuplicateCount).toBe(0);
    expect(movieBody.skippedLibraryCount).toBe(1);
    expect(movieBody.creditSummary.balance).toBe(5);
    expect(movieBody.creditSummary.dailyAllowance).toBe(5);
    expect(movieBody.creditSummary.unlimited).toBe(false);
    expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM requests').get()!.c).toBe(0);

    // 2) Admin is NEVER restricted from downloading a title already in Jellyfin via /api/downloads
    const adminDlRes = await app.request('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt0133093',
        title: 'The Matrix',
        year: '1999',
        sourceUrl: 'https://cdn.example.invalid/matrix-remux.mkv',
        destinationBaseDir: moviesRoot,
        originalFilename: 'matrix-remux.mkv',
      }),
    });
    expect(adminDlRes.status).toBe(201);

    // 3) Alice first requests S01E02 (pending) and S01E03 (which is also in Jellyfin!)
    //    E03 is in Jellyfin -> skippedLibraryCount=1, E02 is net-new -> addedCount=1
    const firstSeries = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({
        mediaType: 'series',
        imdbId: 'tt0903747',
        title: 'Test Drama',
        year: '2008',
        episodes: [
          { season: 1, episode: 2, title: 'Episode 2' },
          { season: 1, episode: 3, title: 'Episode 3' },
        ],
      }),
    });
    expect(firstSeries.status).toBe(201);
    const firstBody = (await firstSeries.json()) as {
      request: RequestDTO;
      addedCount: number;
      skippedDuplicateCount: number;
      skippedLibraryCount: number;
    };
    expect(firstBody.addedCount).toBe(1);
    expect(firstBody.skippedDuplicateCount).toBe(0);
    expect(firstBody.skippedLibraryCount).toBe(1);
    expect(firstBody.request.items.map((i) => i.episode)).toEqual([2]);

    // 4) Alice now submits E01..E05:
    //    E01 (Jellyfin) -> library
    //    E02 (Alice's active pending request) -> duplicate
    //    E03 (Jellyfin) -> library (NOT double-counted in duplicate)
    //    E04, E05 -> net-new (addedCount=2)
    const secondSeries = await app.request('/api/requests', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: aliceCookie,
        'Idempotency-Key': 'alice-create-s1-batch',
      },
      body: JSON.stringify({
        mediaType: 'series',
        imdbId: 'tt0903747',
        title: 'Test Drama',
        year: '2008',
        episodes: [
          { season: 1, episode: 1 },
          { season: 1, episode: 2 },
          { season: 1, episode: 3 },
          { season: 1, episode: 4, title: 'Episode 4' },
          { season: 1, episode: 5, title: 'Episode 5' },
        ],
      }),
    });
    expect(secondSeries.status).toBe(201);
    const secondBody = (await secondSeries.json()) as {
      request: RequestDTO;
      addedCount: number;
      skippedDuplicateCount: number;
      skippedLibraryCount: number;
    };
    expect(secondBody.addedCount).toBe(2);
    expect(secondBody.skippedDuplicateCount).toBe(1);
    expect(secondBody.skippedLibraryCount).toBe(2);
    expect(secondBody.request.items.map((i) => i.episode)).toEqual([4, 5]);

    // 5) Replaying POST /api/requests with the same Idempotency-Key returns cached 201 without creating another request
    const replay = await app.request('/api/requests', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: aliceCookie,
        'Idempotency-Key': 'alice-create-s1-batch',
      },
      body: JSON.stringify({
        mediaType: 'series',
        imdbId: 'tt0903747',
        title: 'Test Drama',
        year: '2008',
        episodes: [
          { season: 1, episode: 1 },
          { season: 1, episode: 2 },
          { season: 1, episode: 3 },
          { season: 1, episode: 4, title: 'Episode 4' },
          { season: 1, episode: 5, title: 'Episode 5' },
        ],
      }),
    });
    expect(replay.status).toBe(201);
    const replayBody = (await replay.json()) as { request: RequestDTO; addedCount: number };
    expect(replayBody.request.id).toBe(secondBody.request.id);
    expect(replayBody.addedCount).toBe(2);

    // 6) Reusing the same Idempotency-Key with a DIFFERENT payload returns 409
    const conflictKey = await app.request('/api/requests', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: aliceCookie,
        'Idempotency-Key': 'alice-create-s1-batch',
      },
      body: JSON.stringify({
        mediaType: 'series',
        imdbId: 'tt0903747',
        title: 'Different Title',
        episodes: [{ season: 1, episode: 6 }],
      }),
    });
    expect(conflictKey.status).toBe(409);
  });

  test('atomically fulfills E01-E04 Download + E05 Decline in one pass, then reopens E05 and fulfills externally to available (mixed)', async () => {
    const emptyJellyfinFetch = (async () =>
      new Response(JSON.stringify({ Items: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch;

    const { runtime, adapter, adminCookie, aliceCookie } = await setupRuntime({
      jellyfinFetch: emptyJellyfinFetch,
    });
    const { app, db, downloadManager } = runtime;

    // Enable Jellyfin so external fulfillment can enqueue coalesced refresh in-tx
    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        jellyfinEnabled: true,
        jellyfinUrl: 'http://jellyfin.local:8096',
        jellyfinApiKey: 'jf-secret-token',
        libraryRoots: [{ id: 'tv', label: 'TV', containerPath: tvRoot, jellyfinPath: '/mnt/tv' }],
      }),
    });

    const createRes = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({
        mediaType: 'series',
        imdbId: 'tt1475582',
        title: 'Detective Show',
        year: '2010',
        episodes: [1, 2, 3, 4, 5].map((ep) => ({
          season: 1,
          episode: ep,
          title: `Case ${ep}`,
        })),
      }),
    });
    expect(createRes.status).toBe(201);
    const created = ((await createRes.json()) as { request: RequestDTO }).request;
    expect(created.status).toBe('pending');
    expect(created.version).toBe(1);
    expect(created.counts).toEqual({
      total: 5,
      available: 0,
      downloading: 0,
      pending: 5,
      failed: 0,
      declined: 0,
      cancelled: 0,
    });

    const items = created.items;
    expect(items.length).toBe(5);

    // Allow all 4 fulfilled downloads to dispatch concurrently for the 4-item progress rollup check
    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ maxConcurrentDownloads: 4 }),
    });

    // Single atomic pass: E01-E04 Download + E05 Decline
    const fulfillPayload = {
      expectedVersion: 1,
      dispositions: [
        ...items.slice(0, 4).map((item, idx) => ({
          requestItemId: item.id,
          action: 'download' as const,
          stream: {
            url: `https://cdn.example.invalid/token-secret-xyz/show-s01e0${idx + 1}.mkv`,
            sourceName: `Show.S01E0${idx + 1}.1080p.mkv`,
            expectedBytes: 4096,
          },
          destination: {
            dir: tvRoot,
            useJellyfinNaming: true,
            collisionPolicy: 'error' as const,
          },
        })),
        {
          requestItemId: items[4]!.id,
          action: 'decline' as const,
          reason: 'Episode not released yet',
        },
      ],
    };

    const fulfillRes = await app.request(`/api/requests/${created.id}/fulfill`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'Idempotency-Key': 'fulfill-pass-1',
      },
      body: JSON.stringify(fulfillPayload),
    });
    expect(fulfillRes.status).toBe(200);
    const fulfillBody = (await fulfillRes.json()) as {
      request: RequestDTO;
      queuedDownloads: Array<{ id: number; stagingDir: string; aria2Gid: string | null }>;
    };
    expect(fulfillBody.queuedDownloads.length).toBe(4);
    expect(adapter.addedInputs.length).toBe(4);
    expect(fulfillBody.request.status).toBe('downloading');
    expect(fulfillBody.request.version).toBe(2);
    expect(fulfillBody.request.counts).toEqual({
      total: 5,
      available: 0,
      downloading: 4,
      pending: 0,
      failed: 0,
      declined: 1,
      cancelled: 0,
    });
    expect(fulfillBody.request.items[4]!.status).toBe('declined');
    expect(fulfillBody.request.items[4]!.declineReason).toBe('Episode not released yet');

    // Replay same Idempotency-Key -> returns 200 without creating duplicate downloads!
    const replayFulfill = await app.request(`/api/requests/${created.id}/fulfill`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'Idempotency-Key': 'fulfill-pass-1',
      },
      body: JSON.stringify(fulfillPayload),
    });
    expect(replayFulfill.status).toBe(200);
    expect(adapter.addedInputs.length).toBe(4);
    expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM downloads').get()!.c).toBe(4);

    // Reusing same Idempotency-Key with modified payload -> 409
    const badKeyReuse = await app.request(`/api/requests/${created.id}/fulfill`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'Idempotency-Key': 'fulfill-pass-1',
      },
      body: JSON.stringify({
        expectedVersion: 2,
        dispositions: [
          {
            requestItemId: items[4]!.id,
            action: 'external',
            note: 'Changed payload',
          },
        ],
      }),
    });
    expect(badKeyReuse.status).toBe(409);

    // Conflicting transition: cannot decline an actively queued/downloading item -> 409
    const conflictDecline = await app.request(`/api/requests/${created.id}/decline`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        requestItemIds: [items[0]!.id],
        reason: 'Try declining active download',
      }),
    });
    expect(conflictDecline.status).toBe(409);

    // Poll once while active so progress is synced to DB and verify aggregate progress %
    await downloadManager.pollOnce();
    const inProgressRes = await app.request(`/api/requests/${created.id}`, {
      headers: { Cookie: aliceCookie },
    });
    const inProgressReq = ((await inProgressRes.json()) as { request: RequestDTO }).request;
    expect(inProgressReq.status).toBe('downloading');
    expect(inProgressReq.progress).toBe(25); // 4 active items at 1024/4096 = 25%, 1 declined excluded

    // Complete E01-E04 downloads via DownloadManager
    for (const dl of fulfillBody.queuedDownloads) {
      const fullDl = downloadManager.getDownload(dl.id)!;
      mkdirSync(fullDl.stagingDir, { recursive: true });
      writeFileSync(
        path.join(fullDl.stagingDir, path.basename(fullDl.destinationPath)),
        makeMkvBuffer(4096),
      );
      adapter.tasks.get(fullDl.aria2Gid!)!.status = 'complete';
    }
    await downloadManager.pollOnce();

    // Concurrent completion vs. decline: cannot decline already-available E01 -> 409
    const declineCompleted = await app.request(`/api/requests/${created.id}/decline`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        requestItemIds: [items[0]!.id],
        reason: 'Too late, already completed',
      }),
    });
    expect(declineCompleted.status).toBe(409);

    // Parent request rolls up cleanly to `partial` (4 available + 1 declined)
    const afterCompleteRes = await app.request(`/api/requests/${created.id}`, {
      headers: { Cookie: aliceCookie },
    });
    expect(afterCompleteRes.status).toBe(200);
    const afterComplete = ((await afterCompleteRes.json()) as { request: RequestDTO }).request;
    expect(afterComplete.status).toBe('partial');
    expect(afterComplete.fulfillmentMode).toBe('download');
    expect(afterComplete.counts).toEqual({
      total: 5,
      available: 4,
      downloading: 0,
      pending: 0,
      failed: 0,
      declined: 1,
      cancelled: 0,
    });
    for (const completedItem of afterComplete.items.slice(0, 4)) {
      expect(completedItem.status).toBe('available');
      expect(completedItem.resolvedAt).toBeNumber();
    }
    expect(afterComplete.items[4]!.status).toBe('declined');
    expect(afterComplete.items[4]!.resolvedAt).toBeNumber();

    // Clear prior download-triggered Jellyfin jobs so we specifically verify external fulfillment's in-tx job
    db.query('DELETE FROM event_jobs').run();

    // Stale expectedVersion on reopen -> 409 VERSION_CONFLICT
    const staleReopen = await app.request(`/api/requests/${created.id}/reopen`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        expectedVersion: 1,
        requestItemIds: [items[4]!.id],
      }),
    });
    expect(staleReopen.status).toBe(409);
    expect(((await staleReopen.json()) as { code: string }).code).toBe('VERSION_CONFLICT');

    // Reopen E05 -> transitions back to pending and clears decline_reason
    const reopenRes = await app.request(`/api/requests/${created.id}/reopen`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        expectedVersion: afterComplete.version,
        requestItemIds: [items[4]!.id],
      }),
    });
    expect(reopenRes.status).toBe(200);
    const reopened = ((await reopenRes.json()) as { request: RequestDTO }).request;
    expect(reopened.status).toBe('partial');
    expect(reopened.version).toBe(afterComplete.version + 1);
    expect(reopened.items[4]!.status).toBe('pending');
    expect(reopened.items[4]!.declineReason).toBeNull();
    expect(reopened.items[4]!.resolvedAt).toBeNull();

    // Externally fulfill E05 with note + triggerJellyfinRefresh: true -> upgrades cleanly to available (mixed)
    const extRes = await app.request(`/api/requests/${created.id}/fulfill-external`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'Idempotency-Key': 'ext-e05-key',
      },
      body: JSON.stringify({
        expectedVersion: reopened.version,
        requestItemIds: [items[4]!.id],
        note: 'Added from Blu-ray backup',
        triggerJellyfinRefresh: true,
      }),
    });
    expect(extRes.status).toBe(200);
    const extReq = ((await extRes.json()) as { request: RequestDTO }).request;

    // Replay same fulfill-external Idempotency-Key returns 200 idempotently
    const extReplay = await app.request(`/api/requests/${created.id}/fulfill-external`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'Idempotency-Key': 'ext-e05-key',
      },
      body: JSON.stringify({
        expectedVersion: reopened.version,
        requestItemIds: [items[4]!.id],
        note: 'Added from Blu-ray backup',
        triggerJellyfinRefresh: true,
      }),
    });
    expect(extReplay.status).toBe(200);
    expect(extReq.status).toBe('available');
    expect(extReq.fulfillmentMode).toBe('mixed');
    expect(extReq.progress).toBe(100);
    expect(extReq.counts).toEqual({
      total: 5,
      available: 5,
      downloading: 0,
      pending: 0,
      failed: 0,
      declined: 0,
      cancelled: 0,
    });
    expect(extReq.items[4]!.fulfillmentMethod).toBe('external');
    expect(extReq.items[4]!.fulfillmentNote).toBe('Added from Blu-ray backup');
    expect(extReq.items[4]!.resolvedBy).toBeNumber();
    expect(extReq.items[4]!.resolvedAt).toBeNumber();

    // Verify exactly ONE coalesced jellyfin.refresh outbox job was inserted in-tx (not duplicated by listener)
    const jobs = db
      .query<EventJobRow, []>("SELECT * FROM event_jobs WHERE event_type = 'jellyfin.refresh'")
      .all();
    expect(jobs.length).toBe(1);
  });

  test('rolls back ENTIRE atomic fulfill transaction on mid-batch destination collision leaving zero orphan downloads', async () => {
    const { runtime, adapter, adminCookie, aliceCookie } = await setupRuntime();
    const { app, db } = runtime;

    const createRes = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({
        mediaType: 'series',
        imdbId: 'tt2356777',
        title: 'Rollback Show',
        year: '2014',
        episodes: [1, 2, 3].map((ep) => ({ season: 1, episode: ep })),
      }),
    });
    const created = ((await createRes.json()) as { request: RequestDTO }).request;

    // Pre-create a file colliding with Episode 2's destination path
    const collidingDest = buildDestinationPath({
      baseDir: tvRoot,
      mediaRoots: [moviesRoot, tvRoot],
      mediaType: 'series',
      title: 'Rollback Show',
      year: '2014',
      season: 1,
      episode: 2,
      originalFilename: 'ep2.mkv',
      useJellyfinNaming: true,
    });
    mkdirSync(path.dirname(collidingDest.fullPath), { recursive: true });
    writeFileSync(collidingDest.fullPath, makeMkvBuffer(1024));

    const fulfillRes = await app.request(`/api/requests/${created.id}/fulfill`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'Idempotency-Key': 'rollback-collision-key',
      },
      body: JSON.stringify({
        expectedVersion: 1,
        dispositions: [
          {
            requestItemId: created.items[0]!.id,
            action: 'download',
            stream: { url: 'https://cdn.example.invalid/ep1.mkv', originalFilename: 'ep1.mkv' },
            destination: { dir: tvRoot, useJellyfinNaming: true, collisionPolicy: 'error' },
          },
          {
            requestItemId: created.items[1]!.id,
            action: 'download',
            stream: { url: 'https://cdn.example.invalid/ep2.mkv', originalFilename: 'ep2.mkv' },
            destination: { dir: tvRoot, useJellyfinNaming: true, collisionPolicy: 'error' },
          },
          {
            requestItemId: created.items[2]!.id,
            action: 'decline',
            reason: 'Skip ep3',
          },
        ],
      }),
    });
    expect(fulfillRes.status).toBe(409);
    expect(((await fulfillRes.json()) as { code: string }).code).toBe('DESTINATION_EXISTS');

    // Verify ZERO orphan downloads, ZERO aria2 dispatches, ZERO committed idempotency keys, ALL items still pending!
    expect(db.query<DownloadRow, []>('SELECT * FROM downloads').all().length).toBe(0);
    expect(adapter.addedInputs.length).toBe(0);
    expect(db.query<IdempotencyKeyRow, []>('SELECT * FROM idempotency_keys').all().length).toBe(0);

    const checkRes = await app.request(`/api/requests/${created.id}`, {
      headers: { Cookie: adminCookie },
    });
    const checkReq = ((await checkRes.json()) as { request: RequestDTO }).request;
    expect(checkReq.status).toBe('pending');
    expect(checkReq.version).toBe(1);
    expect(checkReq.items.every((i) => i.status === 'pending')).toBe(true);
  });

  test('produces all-failed parent status and repairs drifted parent rows on startup reconcile', async () => {
    const { runtime, adapter, adminCookie, aliceCookie } = await setupRuntime();
    const { app, db, downloadManager } = runtime;

    const createRes = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({
        mediaType: 'series',
        imdbId: 'tt3032476',
        title: 'Failure Test Show',
        year: '2015',
        episodes: [
          { season: 1, episode: 1 },
          { season: 1, episode: 2 },
        ],
      }),
    });
    const created = ((await createRes.json()) as { request: RequestDTO }).request;

    const fulfillRes = await app.request(`/api/requests/${created.id}/fulfill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        expectedVersion: 1,
        dispositions: [
          {
            requestItemId: created.items[0]!.id,
            action: 'download',
            stream: { url: 'https://cdn.example.invalid/bad1.mkv', originalFilename: 'bad1.mkv' },
            destination: { dir: tvRoot, useJellyfinNaming: true },
          },
          {
            requestItemId: created.items[1]!.id,
            action: 'decline',
            reason: 'Unavailable',
          },
        ],
      }),
    });
    expect(fulfillRes.status).toBe(200);
    const { queuedDownloads } = (await fulfillRes.json()) as {
      queuedDownloads: Array<{ id: number }>;
    };

    // Fail the only non-declined download via HTML error payload validation failure
    const dl = downloadManager.getDownload(queuedDownloads[0]!.id)!;
    mkdirSync(dl.stagingDir, { recursive: true });
    writeFileSync(
      path.join(dl.stagingDir, path.basename(dl.destinationPath)),
      `<!DOCTYPE html><html><body>Error${' '.repeat(1024)}</body></html>`,
    );
    adapter.tasks.get(dl.aria2Gid!)!.status = 'complete';
    await downloadManager.pollOnce();

    // Parent must roll up to `failed` (all non-cancelled/non-declined items failed, 0 available/pending/downloading)
    const afterFail = (
      (await (
        await app.request(`/api/requests/${created.id}`, { headers: { Cookie: aliceCookie } })
      ).json()) as {
        request: RequestDTO;
      }
    ).request;
    expect(afterFail.status).toBe('failed');
    expect(afterFail.counts.failed).toBe(1);
    expect(afterFail.counts.declined).toBe(1);

    // Manually corrupt parent row in SQLite to simulate drift
    db.query("UPDATE requests SET status = 'pending', fulfillment_mode = 'mixed' WHERE id = ?").run(
      created.id,
    );

    const repairSummary = reconcileRequestsOnStartup(db);
    expect(repairSummary.repaired).toBe(1);
    expect(repairSummary.repairedIds).toEqual([created.id]);

    const repairedRow = db
      .query<RequestRow, [number]>('SELECT * FROM requests WHERE id = ?')
      .get(created.id)!;
    expect(repairedRow.status).toBe('failed');
    expect(repairedRow.fulfillment_mode).toBeNull();

    // Also verify createAppRuntime runs startup integrity repair automatically on boot
    db.query("UPDATE requests SET status = 'available' WHERE id = ?").run(created.id);
    const rebooted = createAppRuntime({
      db,
      config: loadConfig({ MEDIA_ROOTS: `${moviesRoot},${tvRoot}` }),
    });
    runtimes.push(rebooted);
    const afterBootRow = db
      .query<RequestRow, [number]>('SELECT * FROM requests WHERE id = ?')
      .get(created.id)!;
    expect(afterBootRow.status).toBe('failed');
  });

  test('supports user pending cancel vs admin active cancel preserving finished media files', async () => {
    const { runtime, adapter, adminCookie, aliceCookie, bobCookie } = await setupRuntime();
    const { app, db, downloadManager } = runtime;

    // 1) Alice creates a pending movie request; Bob gets 403 trying to cancel; Alice cancels cleanly
    const movieReq = (
      (await (
        await app.request('/api/requests', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
          body: JSON.stringify({
            mediaType: 'movie',
            imdbId: 'tt0816692',
            title: 'Interstellar',
            year: '2014',
          }),
        })
      ).json()) as { request: RequestDTO }
    ).request;

    const bobCancel = await app.request(`/api/requests/${movieReq.id}`, {
      method: 'DELETE',
      headers: { Cookie: bobCookie },
    });
    expect(bobCancel.status).toBe(403);

    const aliceCancel = await app.request(`/api/requests/${movieReq.id}`, {
      method: 'DELETE',
      headers: { Cookie: aliceCookie },
    });
    expect(aliceCancel.status).toBe(200);
    const cancelledMovie = ((await aliceCancel.json()) as { request: RequestDTO }).request;
    expect(cancelledMovie.status).toBe('cancelled');
    expect(cancelledMovie.items[0]!.status).toBe('cancelled');

    // Cannot fulfill a cancelled request -> 409
    const fulfillCancelled = await app.request(`/api/requests/${movieReq.id}/fulfill-external`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ note: 'Too late' }),
    });
    expect(fulfillCancelled.status).toBe(409);

    // 2) Series request with E01 completed (file in media root), E02 actively downloading, E03 pending
    const seriesReq = (
      (await (
        await app.request('/api/requests', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
          body: JSON.stringify({
            mediaType: 'series',
            imdbId: 'tt0944947',
            title: 'Fantasy Series',
            year: '2011',
            episodes: [1, 2, 3].map((ep) => ({ season: 1, episode: ep })),
          }),
        })
      ).json()) as { request: RequestDTO }
    ).request;

    const fulfillRes = await app.request(`/api/requests/${seriesReq.id}/fulfill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        expectedVersion: 1,
        dispositions: [
          {
            requestItemId: seriesReq.items[0]!.id,
            action: 'download',
            stream: { url: 'https://cdn.example.invalid/f1.mkv', originalFilename: 'f1.mkv' },
            destination: { dir: tvRoot, useJellyfinNaming: true },
          },
          {
            requestItemId: seriesReq.items[1]!.id,
            action: 'download',
            stream: { url: 'https://cdn.example.invalid/f2.mkv', originalFilename: 'f2.mkv' },
            destination: { dir: tvRoot, useJellyfinNaming: true },
          },
          {
            requestItemId: seriesReq.items[2]!.id,
            action: 'pending',
          },
        ],
      }),
    });
    const { queuedDownloads } = (await fulfillRes.json()) as {
      queuedDownloads: Array<{ id: number }>;
    };

    // Complete E01 so a real finished file exists in tvRoot; keep E02 actively downloading
    const dl1 = downloadManager.getDownload(queuedDownloads[0]!.id)!;
    const dl2 = downloadManager.getDownload(queuedDownloads[1]!.id)!;
    mkdirSync(dl1.stagingDir, { recursive: true });
    writeFileSync(
      path.join(dl1.stagingDir, path.basename(dl1.destinationPath)),
      makeMkvBuffer(4096),
    );
    adapter.tasks.get(dl1.aria2Gid!)!.status = 'complete';
    await downloadManager.pollOnce();

    expect(existsSync(dl1.destinationPath)).toBe(true);
    expect(existsSync(dl2.stagingDir)).toBe(true);

    // Normal user CANNOT cancel a downloading request -> 409
    const userCancelActive = await app.request(`/api/requests/${seriesReq.id}`, {
      method: 'DELETE',
      headers: { Cookie: aliceCookie },
    });
    expect(userCancelActive.status).toBe(409);

    // Admin cancels the active request
    const adminCancelActive = await app.request(`/api/requests/${seriesReq.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    expect(adminCancelActive.status).toBe(200);
    const cancelledSeries = ((await adminCancelActive.json()) as { request: RequestDTO }).request;
    expect(cancelledSeries.status).toBe('cancelled');
    expect(cancelledSeries.items[0]!.status).toBe('available');
    expect(cancelledSeries.items[1]!.status).toBe('cancelled');
    expect(cancelledSeries.items[2]!.status).toBe('cancelled');

    // Verify aria2 forceRemove was called for E02, E02 staging cleaned, and E01 finished file PRESERVED!
    expect(adapter.removedGids).toContain(dl2.aria2Gid!);
    expect(existsSync(dl2.stagingDir)).toBe(false);
    expect(existsSync(dl1.destinationPath)).toBe(true);
    expect(downloadManager.getDownload(dl2.id)!.status).toBe('cancelled');

    // Startup reconcile keeps cancelled status intact (does not flip back to available)
    const reconcile = reconcileRequestsOnStartup(db);
    expect(reconcile.repaired).toBe(0);
    expect(
      recomputeRequestSummary(db, seriesReq.id, Date.now(), { onlyIfChanged: true })!.status,
    ).toBe('cancelled');
  });

  test('enforces strict RBAC, cross-user overlap indicators for admins, and zero secret/path leakage in user DTOs & SSE', async () => {
    const { runtime, adminCookie, aliceCookie, bobCookie } = await setupRuntime();
    const { app } = runtime;

    // Alice requests S01E01-E02; Bob requests S01E02-E03
    const aliceReq = (
      (await (
        await app.request('/api/requests', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
          body: JSON.stringify({
            mediaType: 'series',
            imdbId: 'tt11198330',
            title: 'Overlap Drama',
            year: '2022',
            episodes: [
              { season: 1, episode: 1 },
              { season: 1, episode: 2 },
            ],
          }),
        })
      ).json()) as { request: RequestDTO }
    ).request;

    const bobReq = (
      (await (
        await app.request('/api/requests', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: bobCookie },
          body: JSON.stringify({
            mediaType: 'series',
            imdbId: 'tt11198330',
            title: 'Overlap Drama',
            year: '2022',
            episodes: [
              { season: 1, episode: 2 },
              { season: 1, episode: 3 },
            ],
          }),
        })
      ).json()) as { request: RequestDTO }
    ).request;

    // Normal user RBAC checks: cannot read Bob's request or call admin endpoints
    expect(
      (await app.request(`/api/requests/${bobReq.id}`, { headers: { Cookie: aliceCookie } }))
        .status,
    ).toBe(403);
    expect(
      (
        await app.request(`/api/requests/${aliceReq.id}/fulfill`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
          body: JSON.stringify({ dispositions: [] }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request(`/api/requests/${aliceReq.id}/fulfill-external`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request(`/api/requests/${aliceReq.id}/decline`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
          body: JSON.stringify({ reason: 'nope' }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request(`/api/requests/${aliceReq.id}/reopen`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(403);

    // Admin list shows both requests with usernames and cross-user overlap indicators
    const adminListRes = await app.request('/api/requests?status=pending', {
      headers: { Cookie: adminCookie },
    });
    expect(adminListRes.status).toBe(200);
    const adminList = ((await adminListRes.json()) as { requests: RequestDTO[] }).requests;
    expect(adminList.length).toBe(2);
    const adminAlice = adminList.find((r) => r.id === aliceReq.id)!;
    expect(adminAlice.username).toBe('alice');
    expect(adminAlice.hasOverlap).toBe(true);
    expect(adminAlice.overlappingRequests).toEqual([
      {
        requestId: bobReq.id,
        userId: bobReq.userId,
        username: 'bob',
        status: 'pending',
        overlappingItems: [{ season: 1, episode: 2 }],
      },
    ]);

    // Open Alice's SSE stream (/api/requests/events) before admin fulfills Alice's request
    const sseRes = await app.request('/api/requests/events', {
      headers: { Cookie: aliceCookie },
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    await readChunksUntil(reader, (s) => s.includes(': connected\n\n'));

    // Admin fulfills Alice's E01 with a secret stream URL & server path, and declines E02
    const secretToken = 'SUPER-SECRET-STREAM-TOKEN-98765';
    const fulfillRes = await app.request(`/api/requests/${aliceReq.id}/fulfill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        expectedVersion: 1,
        dispositions: [
          {
            requestItemId: aliceReq.items[0]!.id,
            action: 'download',
            stream: {
              url: `https://upstream.example.invalid/${secretToken}/ep1.mkv`,
              headers: { Authorization: `Bearer ${secretToken}` },
              originalFilename: 'ep1.mkv',
            },
            destination: { dir: tvRoot, useJellyfinNaming: true },
          },
          {
            requestItemId: aliceReq.items[1]!.id,
            action: 'decline',
            reason: 'Missing source',
          },
        ],
      }),
    });
    expect(fulfillRes.status).toBe(200);

    // Also decline Bob's request (Alice must NOT receive Bob's SSE event!)
    await app.request(`/api/requests/${bobReq.id}/decline`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ reason: 'Bob-only decline' }),
    });

    // Verify Alice's SSE stream received her sanitized events with ZERO URLs, tokens, paths, or Bob's data
    const sseOut = await readChunksUntil(
      reader,
      (s) => s.includes('event: request.fulfilled') && s.includes('event: request.updated'),
    );
    await reader.cancel();

    expect(sseOut.text).toContain('event: request.fulfilled');
    expect(sseOut.text).toContain('event: request.declined');
    expect(sseOut.text).toContain('event: request.updated');
    expect(sseOut.text).not.toContain(secretToken);
    expect(sseOut.text).not.toContain('upstream.example.invalid');
    expect(sseOut.text).not.toContain(tvRoot);
    expect(sseOut.text).not.toContain('Bob-only decline');

    // Verify Alice's GET /api/requests and GET /api/requests/:id contain ONLY her request and ZERO secrets/paths/downloadIds
    const aliceListRes = await app.request('/api/requests', {
      headers: { Cookie: aliceCookie },
    });
    expect(aliceListRes.status).toBe(200);
    const aliceListText = await aliceListRes.text();
    const aliceList = (JSON.parse(aliceListText) as { requests: RequestDTO[] }).requests;
    expect(aliceList.length).toBe(1);
    expect(aliceList[0]!.id).toBe(aliceReq.id);
    expect(aliceList[0]!.hasOverlap).toBeUndefined();
    expect(aliceList[0]!.overlappingRequests).toBeUndefined();
    expect(aliceList[0]!.items[0]!.downloadId).toBeUndefined();
    expect(aliceListText).not.toContain(secretToken);
    expect(aliceListText).not.toContain('upstream.example.invalid');
    expect(aliceListText).not.toContain(tvRoot);
    expect(aliceListText).not.toContain('.incomplete');
    expect(aliceListText).not.toContain('gid-');
  });

  test('handles post-commit download dispatch failure gracefully by marking item failed and recomputing parent rollup', async () => {
    const adapter = new MockDownloaderAdapter();
    adapter.failAddUriOnCall = 1;

    const { runtime, adminCookie, aliceCookie } = await setupRuntime({ adapter });
    const { app } = runtime;

    const created = (
      (await (
        await app.request('/api/requests', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
          body: JSON.stringify({
            mediaType: 'movie',
            imdbId: 'tt0111161',
            title: 'Dispatch Fail Movie',
            year: '1994',
          }),
        })
      ).json()) as { request: RequestDTO }
    ).request;

    const fulfillRes = await app.request(`/api/requests/${created.id}/fulfill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        expectedVersion: 1,
        dispositions: [
          {
            requestItemId: created.items[0]!.id,
            action: 'download',
            stream: {
              url: 'https://cdn.secret.invalid/tok-999/ep.mkv',
              originalFilename: 'movie.mkv',
            },
            destination: { dir: moviesRoot, useJellyfinNaming: true },
          },
        ],
      }),
    });

    expect(fulfillRes.status).toBe(200);
    const body = (await fulfillRes.json()) as {
      request: RequestDTO;
      queuedDownloads: Array<{ status: string; errorMessage: string | null }>;
    };
    expect(body.request.status).toBe('failed');
    expect(body.request.items[0]!.status).toBe('failed');
    expect(body.queuedDownloads[0]!.status).toBe('failed');
    expect(body.queuedDownloads[0]!.errorMessage).not.toContain('tok-999');
  });

  test('openDatabase + pure rollup priority order handles all 7 statuses cleanly', () => {
    const db = openDatabase(':memory:');
    try {
      const now = Date.now();
      db.query(
        'INSERT INTO users (username, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      ).run('u1', 'hash', 'user', now, now);
      db.query(
        `INSERT INTO requests (user_id, media_type, imdb_id, title, status, created_at, updated_at)
         VALUES (1, 'series', 'tt1000001', 'Priority Test', 'pending', ?, ?)`,
      ).run(now, now);

      const insertItem = (ep: number, status: string, method: string | null = null) => {
        db.query(
          `INSERT INTO request_items (request_id, season_key, episode_key, status, fulfillment_method, created_at, updated_at)
           VALUES (1, 1, ?, ?, ?, ?, ?)`,
        ).run(ep, status, method, now, now);
      };

      // 1) All pending -> pending
      insertItem(1, 'pending');
      insertItem(2, 'pending');
      expect(recomputeRequestSummary(db, 1, now)!.status).toBe('pending');

      // 2) 1 queued + 1 declined -> downloading (downloading takes priority over declined/partial)
      db.query("UPDATE request_items SET status = 'queued' WHERE episode_key = 1").run();
      db.query("UPDATE request_items SET status = 'declined' WHERE episode_key = 2").run();
      expect(recomputeRequestSummary(db, 1, now)!.status).toBe('downloading');

      // 3) 1 available (download) + 1 available (external) -> available + mixed
      db.query(
        "UPDATE request_items SET status = 'available', fulfillment_method = 'download' WHERE episode_key = 1",
      ).run();
      db.query(
        "UPDATE request_items SET status = 'available', fulfillment_method = 'external' WHERE episode_key = 2",
      ).run();
      const mixed = recomputeRequestSummary(db, 1, now)!;
      expect(mixed.status).toBe('available');
      expect(mixed.fulfillmentMode).toBe('mixed');

      // 4) All declined -> declined
      db.query("UPDATE request_items SET status = 'declined', fulfillment_method = NULL").run();
      expect(recomputeRequestSummary(db, 1, now)!.status).toBe('declined');

      // 5) 1 failed + 1 declined -> failed
      db.query("UPDATE request_items SET status = 'failed' WHERE episode_key = 1").run();
      expect(recomputeRequestSummary(db, 1, now)!.status).toBe('failed');

      // 6) 1 available + 1 pending -> partial
      db.query(
        "UPDATE request_items SET status = 'available', fulfillment_method = 'external' WHERE episode_key = 1",
      ).run();
      db.query("UPDATE request_items SET status = 'pending' WHERE episode_key = 2").run();
      const partial = recomputeRequestSummary(db, 1, now)!;
      expect(partial.status).toBe('partial');
      expect(partial.fulfillmentMode).toBe('external');

      // 7) All cancelled -> cancelled
      db.query("UPDATE request_items SET status = 'cancelled', fulfillment_method = NULL").run();
      expect(recomputeRequestSummary(db, 1, now)!.status).toBe('cancelled');
    } finally {
      db.close();
    }
  });

  test('normal users can request titles hidden via excluded Jellyfin libraries or tags (without local availability leak)', async () => {
    const mockJellyfin = (async (input: RequestInfo | URL) => {
      const parsed = new URL(String(input));

      if (parsed.pathname === '/Library/VirtualFolders') {
        return new Response(
          JSON.stringify([
            {
              ItemId: 'lib-movies',
              Name: 'Movies',
              CollectionType: 'movies',
              Locations: ['/movies'],
            },
            {
              ItemId: 'lib-private',
              Name: 'Private',
              CollectionType: 'movies',
              Locations: ['/private'],
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (parsed.pathname === '/Items') {
        const parentId = parsed.searchParams.get('ParentId');

        // lib-movies holds tt7100002 (tagged "Private") and tt7100003 (public)
        if (parentId === 'lib-movies') {
          return new Response(
            JSON.stringify({
              Items: [
                {
                  Id: 'm-tagged',
                  Type: 'Movie',
                  ProviderIds: { Imdb: 'tt7100002' },
                  Tags: ['Private'],
                },
                {
                  Id: 'm-visible',
                  Type: 'Movie',
                  ProviderIds: { Imdb: 'tt7100003' },
                  Tags: ['Public'],
                },
              ],
              TotalRecordCount: 2,
            }),
            { status: 200 },
          );
        }

        // Unscoped /Items returns all libraries including tt7100001 in lib-private
        return new Response(
          JSON.stringify({
            Items: [
              {
                Id: 'm-priv',
                Type: 'Movie',
                ProviderIds: { Imdb: 'tt7100001' },
                Tags: [],
              },
              {
                Id: 'm-tagged',
                Type: 'Movie',
                ProviderIds: { Imdb: 'tt7100002' },
                Tags: ['Private'],
              },
              {
                Id: 'm-visible',
                Type: 'Movie',
                ProviderIds: { Imdb: 'tt7100003' },
                Tags: ['Public'],
              },
            ],
            TotalRecordCount: 3,
          }),
          { status: 200 },
        );
      }

      return new Response(JSON.stringify({ Items: [] }), { status: 200 });
    }) as typeof fetch;

    const { runtime, adminCookie, aliceCookie, bobId } = await setupRuntime({
      jellyfinFetch: mockJellyfin,
    });
    const { app, db } = runtime;

    // Seed a prior completed request by Bob for tt7100001 and tt7100002 to prove local DB does NOT leak hidden items
    const now = Date.now();
    db.query(
      `INSERT INTO requests (user_id, media_type, imdb_id, title, status, created_at, updated_at)
       VALUES (?, 'movie', 'tt7100001', 'Hidden Library Movie', 'available', ?, ?)`,
    ).run(bobId, now, now);
    db.query(
      `INSERT INTO request_items (request_id, season_key, episode_key, status, fulfillment_method, created_at, updated_at)
       VALUES (1, -1, -1, 'available', 'external', ?, ?)`,
    ).run(now, now);

    db.query(
      `INSERT INTO requests (user_id, media_type, imdb_id, title, status, created_at, updated_at)
       VALUES (?, 'movie', 'tt7100002', 'Hidden Tagged Movie', 'available', ?, ?)`,
    ).run(bobId, now, now);
    db.query(
      `INSERT INTO request_items (request_id, season_key, episode_key, status, fulfillment_method, created_at, updated_at)
       VALUES (2, -1, -1, 'available', 'external', ?, ?)`,
    ).run(now, now);

    const putSettings = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        jellyfinEnabled: true,
        jellyfinUrl: 'http://jellyfin.local:8096',
        jellyfinApiKey: 'jf-key-req-filter',
        jellyfinExcludedLibraryIds: ['lib-private'],
        jellyfinExcludedTags: ['private'],
      }),
    });
    expect(putSettings.status).toBe(200);

    // 1) Normal user Alice CAN request movie hidden by excluded library (not skipped as In Jellyfin)
    const libHiddenReq = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt7100001',
        title: 'Hidden Library Movie',
        year: '2023',
      }),
    });
    expect(libHiddenReq.status).toBe(201);
    const libHiddenBody = (await libHiddenReq.json()) as {
      request: RequestDTO | null;
      addedCount: number;
      skippedLibraryCount: number;
      skippedDuplicateCount: number;
    };
    expect(libHiddenBody.request).not.toBeNull();
    expect(libHiddenBody.addedCount).toBe(1);
    expect(libHiddenBody.skippedLibraryCount).toBe(0);

    // 2) Normal user Alice CAN request movie hidden by excluded tag
    const tagHiddenReq = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt7100002',
        title: 'Hidden Tagged Movie',
        year: '2024',
      }),
    });
    expect(tagHiddenReq.status).toBe(201);
    const tagHiddenBody = (await tagHiddenReq.json()) as {
      request: RequestDTO | null;
      addedCount: number;
      skippedLibraryCount: number;
    };
    expect(tagHiddenBody.request).not.toBeNull();
    expect(tagHiddenBody.addedCount).toBe(1);
    expect(tagHiddenBody.skippedLibraryCount).toBe(0);

    // 3) Visible movie in included library without excluded tags is still skipped under skippedLibraryCount
    const visibleReq = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt7100003',
        title: 'Visible Movie',
        year: '2024',
      }),
    });
    expect(visibleReq.status).toBe(200);
    const visibleBody = (await visibleReq.json()) as {
      request: RequestDTO | null;
      addedCount: number;
      skippedDuplicateCount: number;
      skippedLibraryCount: number;
      creditSummary: { balance: number; dailyAllowance: number; unlimited: boolean };
    };
    expect(visibleBody.request).toBeNull();
    expect(visibleBody.addedCount).toBe(0);
    expect(visibleBody.skippedDuplicateCount).toBe(0);
    expect(visibleBody.skippedLibraryCount).toBe(1);
    expect(visibleBody.creditSummary.balance).toBe(3);
    expect(visibleBody.creditSummary.dailyAllowance).toBe(5);
    expect(visibleBody.creditSummary.unlimited).toBe(false);
  });

  test('T12: GET /api/requests supports pagination, global statusCounts, user isolation, legacy limit/offset, and 400 validation', async () => {
    const { runtime, adminCookie, aliceCookie, bobCookie, aliceId, bobId } = await setupRuntime();
    const { app, db } = runtime;

    type PaginatedRequestsResponse = {
      requests: RequestDTO[];
      pagination: { page: number; pageSize: number; total: number; totalPages: number };
      statusCounts: {
        all: number;
        pending: number;
        active: number;
        partialFailed: number;
        completed: number;
        declined: number;
      };
    };

    // 1) Empty DB returns total: 0, totalPages: 1, and zeroed statusCounts
    const emptyRes = await app.request('/api/requests', {
      headers: { Cookie: adminCookie },
    });
    expect(emptyRes.status).toBe(200);
    const emptyBody = (await emptyRes.json()) as PaginatedRequestsResponse;
    expect(emptyBody.requests).toEqual([]);
    expect(emptyBody.pagination).toEqual({ page: 1, pageSize: 20, total: 0, totalPages: 1 });
    expect(emptyBody.statusCounts).toEqual({
      all: 0,
      pending: 0,
      active: 0,
      partialFailed: 0,
      completed: 0,
      declined: 0,
    });

    // Seed 9 requests across Alice (5) and Bob (4) covering every status bucket
    const seedSpecs: Array<{
      userId: number;
      imdbId: string;
      title: string;
      status: RequestRow['status'];
      createdAt: number;
    }> = [
      {
        userId: aliceId,
        imdbId: 'tt9000001',
        title: 'Alice Pending 1',
        status: 'pending',
        createdAt: 1001,
      },
      {
        userId: aliceId,
        imdbId: 'tt9000002',
        title: 'Alice Downloading',
        status: 'downloading',
        createdAt: 1002,
      },
      {
        userId: aliceId,
        imdbId: 'tt9000003',
        title: 'Alice Partial',
        status: 'partial',
        createdAt: 1003,
      },
      {
        userId: aliceId,
        imdbId: 'tt9000004',
        title: 'Alice Available',
        status: 'available',
        createdAt: 1004,
      },
      {
        userId: aliceId,
        imdbId: 'tt9000005',
        title: 'Alice Declined',
        status: 'declined',
        createdAt: 1005,
      },
      {
        userId: bobId,
        imdbId: 'tt9000006',
        title: 'Bob Pending 1',
        status: 'pending',
        createdAt: 1006,
      },
      {
        userId: bobId,
        imdbId: 'tt9000007',
        title: 'Bob Pending 2',
        status: 'pending',
        createdAt: 1007,
      },
      {
        userId: bobId,
        imdbId: 'tt9000008',
        title: 'Bob Failed',
        status: 'failed',
        createdAt: 1008,
      },
      {
        userId: bobId,
        imdbId: 'tt9000009',
        title: 'Bob Cancelled',
        status: 'cancelled',
        createdAt: 1009,
      },
    ];

    for (const spec of seedSpecs) {
      const inserted = db
        .query(
          `INSERT INTO requests (
            user_id, media_type, imdb_id, title, year, poster_url, status, version, created_at, updated_at
          ) VALUES (?, 'movie', ?, ?, '2024', NULL, ?, 1, ?, ?)`,
        )
        .run(spec.userId, spec.imdbId, spec.title, spec.status, spec.createdAt, spec.createdAt);
      const reqId = Number(inserted.lastInsertRowid);
      const itemStatus =
        spec.status === 'partial'
          ? 'failed'
          : spec.status === 'downloading'
            ? 'downloading'
            : spec.status;
      db.query(
        `INSERT INTO request_items (request_id, season_key, episode_key, status, created_at, updated_at)
         VALUES (?, -1, -1, ?, ?, ?)`,
      ).run(reqId, itemStatus, spec.createdAt, spec.createdAt);
    }

    // 2) Admin page 1 & page 2 with pageSize=4
    const adminPage1 = (await (
      await app.request('/api/requests?page=1&pageSize=4', {
        headers: { Cookie: adminCookie },
      })
    ).json()) as PaginatedRequestsResponse;
    expect(adminPage1.requests.map((r) => r.title)).toEqual([
      'Bob Cancelled',
      'Bob Failed',
      'Bob Pending 2',
      'Bob Pending 1',
    ]);
    expect(adminPage1.pagination).toEqual({ page: 1, pageSize: 4, total: 9, totalPages: 3 });
    expect(adminPage1.statusCounts).toEqual({
      all: 9,
      pending: 3,
      active: 1,
      partialFailed: 2,
      completed: 1,
      declined: 2,
    });

    const adminPage3 = (await (
      await app.request('/api/requests?page=3&pageSize=4', {
        headers: { Cookie: adminCookie },
      })
    ).json()) as PaginatedRequestsResponse;
    expect(adminPage3.requests.map((r) => r.title)).toEqual(['Alice Pending 1']);
    expect(adminPage3.pagination).toEqual({ page: 3, pageSize: 4, total: 9, totalPages: 3 });

    // 3) Page beyond totalPages returns empty array alongside accurate total & totalPages
    const beyondRes = (await (
      await app.request('/api/requests?page=99&pageSize=4', {
        headers: { Cookie: adminCookie },
      })
    ).json()) as PaginatedRequestsResponse;
    expect(beyondRes.requests).toEqual([]);
    expect(beyondRes.pagination).toEqual({ page: 99, pageSize: 4, total: 9, totalPages: 3 });
    expect(beyondRes.statusCounts.all).toBe(9);

    // 4) Status filter scopes pagination.total to filter while keeping statusCounts global
    const pendingFiltered = (await (
      await app.request('/api/requests?status=pending&page=1&pageSize=2', {
        headers: { Cookie: adminCookie },
      })
    ).json()) as PaginatedRequestsResponse;
    expect(pendingFiltered.requests.map((r) => r.title)).toEqual([
      'Bob Pending 2',
      'Bob Pending 1',
    ]);
    expect(pendingFiltered.pagination).toEqual({ page: 1, pageSize: 2, total: 3, totalPages: 2 });
    expect(pendingFiltered.statusCounts).toEqual({
      all: 9,
      pending: 3,
      active: 1,
      partialFailed: 2,
      completed: 1,
      declined: 2,
    });

    const partialFailedFiltered = (await (
      await app.request('/api/requests?status=partial,failed&page=1&pageSize=10', {
        headers: { Cookie: adminCookie },
      })
    ).json()) as PaginatedRequestsResponse;
    expect(partialFailedFiltered.requests.map((r) => r.title)).toEqual([
      'Bob Failed',
      'Alice Partial',
    ]);
    expect(partialFailedFiltered.pagination).toEqual({
      page: 1,
      pageSize: 10,
      total: 2,
      totalPages: 1,
    });

    // 5) Strict user isolation on requests, pagination.total, totalPages, and statusCounts
    const alicePage = (await (
      await app.request('/api/requests?page=1&pageSize=2', {
        headers: { Cookie: aliceCookie },
      })
    ).json()) as PaginatedRequestsResponse;
    expect(alicePage.requests.map((r) => r.title)).toEqual(['Alice Declined', 'Alice Available']);
    expect(alicePage.pagination).toEqual({ page: 1, pageSize: 2, total: 5, totalPages: 3 });
    expect(alicePage.statusCounts).toEqual({
      all: 5,
      pending: 1,
      active: 1,
      partialFailed: 1,
      completed: 1,
      declined: 1,
    });

    const bobPage = (await (
      await app.request('/api/requests?status=pending&page=1&pageSize=10', {
        headers: { Cookie: bobCookie },
      })
    ).json()) as PaginatedRequestsResponse;
    expect(bobPage.requests.map((r) => r.title)).toEqual(['Bob Pending 2', 'Bob Pending 1']);
    expect(bobPage.pagination).toEqual({ page: 1, pageSize: 10, total: 2, totalPages: 1 });
    expect(bobPage.statusCounts).toEqual({
      all: 4,
      pending: 2,
      active: 0,
      partialFailed: 1,
      completed: 0,
      declined: 1,
    });

    // 6) Legacy limit + offset compatibility
    const legacyRes = (await (
      await app.request('/api/requests?limit=3&offset=3', {
        headers: { Cookie: adminCookie },
      })
    ).json()) as PaginatedRequestsResponse;
    expect(legacyRes.requests.map((r) => r.title)).toEqual([
      'Bob Pending 1',
      'Alice Declined',
      'Alice Available',
    ]);
    expect(legacyRes.pagination).toEqual({ page: 2, pageSize: 3, total: 9, totalPages: 3 });

    // 7) Validation errors return 400
    for (const invalidQuery of [
      'page=0',
      'page=-1',
      'page=abc',
      'page=1.5',
      'pageSize=0',
      'pageSize=101',
      'pageSize=abc',
      'limit=0',
      'limit=501',
      'offset=-1',
      'offset=xyz',
    ]) {
      const badRes = await app.request(`/api/requests?${invalidQuery}`, {
        headers: { Cookie: adminCookie },
      });
      expect(badRes.status).toBe(400);
    }
  });

  test('validates notifyTargets in-tx and exposes persisted targets on RequestDTO without leaking to other users', async () => {
    const { runtime, adminCookie, aliceCookie, bobCookie } = await setupRuntime();
    const { app } = runtime;

    const enableEmailRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        emailEnabled: true,
        emailFromAddress: 'alerts@example.com',
      }),
    });
    expect(enableEmailRes.status).toBe(200);

    await app.request('/api/me/notification-targets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({ channel: 'email', target: 'alice.alerts@example.com' }),
    });

    const invalidRes = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt1375666',
        title: 'Inception',
        notifyTargets: [{ channel: 'email', target: 'unknown@example.com' }],
      }),
    });
    expect(invalidRes.status).toBe(400);
    expect(((await invalidRes.json()) as { code: string }).code).toBe(
      'INVALID_NOTIFICATION_TARGET',
    );

    const createdRes = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt1375666',
        title: 'Inception',
        notifyTargets: [{ channel: 'email', target: 'ALICE.ALERTS@EXAMPLE.COM' }],
      }),
    });
    expect(createdRes.status).toBe(201);
    const created = ((await createdRes.json()) as { request: RequestDTO }).request;
    expect(created.notifyTargets).toEqual([
      { channel: 'email', target: 'alice.alerts@example.com' },
    ]);

    expect(
      (
        await app.request(`/api/requests/${created.id}`, {
          headers: { Cookie: bobCookie },
        })
      ).status,
    ).toBe(403);

    const adminView = (await (
      await app.request(`/api/requests/${created.id}`, {
        headers: { Cookie: adminCookie },
      })
    ).json()) as { request: RequestDTO };
    expect(adminView.request.notifyTargets).toEqual([
      { channel: 'email', target: 'alice.alerts@example.com' },
    ]);
  });

  test('skips validation and persistence of notifyTargets in POST /api/requests when emailEnabled is false', async () => {
    const { runtime, aliceCookie } = await setupRuntime();
    const { app, db } = runtime;

    await app.request('/api/me/notification-targets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({ channel: 'email', target: 'alice.saved@example.com' }),
    });

    const staleInvalidRes = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt1375666',
        title: 'Inception',
        notifyTargets: [{ channel: 'email', target: 'unsaved.stale@example.com' }],
      }),
    });
    expect(staleInvalidRes.status).toBe(201);
    const req1 = ((await staleInvalidRes.json()) as { request: RequestDTO }).request;
    expect(req1.notifyTargets).toEqual([]);

    const savedTargetRes = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt0816692',
        title: 'Interstellar',
        notifyTargets: [{ channel: 'email', target: 'alice.saved@example.com' }],
      }),
    });
    expect(savedTargetRes.status).toBe(201);
    const req2 = ((await savedTargetRes.json()) as { request: RequestDTO }).request;
    expect(req2.notifyTargets).toEqual([]);

    const persistedRows = db
      .query<{ count: number }, []>('SELECT COUNT(*) AS count FROM request_notification_targets')
      .get();
    expect(persistedRows?.count).toBe(0);
  });

  test('supports per-user request hiding/restoring, D01 eligibility guard, visibility filtering, active statusCounts, and deep-link reads', async () => {
    const { runtime, adminCookie, aliceCookie, bobCookie, aliceId } = await setupRuntime();
    const { app, db, eventBus } = runtime;

    const visibilityEvents: Array<{
      userId: number;
      requestId: number;
      hidden: boolean;
      hiddenCount: number;
    }> = [];
    const unsubVis = eventBus.on('request.visibility_updated', (payload) => {
      visibilityEvents.push(payload);
    });

    try {
      const pendingMovieRes = await app.request('/api/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
        body: JSON.stringify({ mediaType: 'movie', imdbId: 'tt1000001', title: 'Pending Movie' }),
      });
      const pendingMovie = ((await pendingMovieRes.json()) as { request: RequestDTO }).request;

      const hidePending = await app.request(`/api/requests/${pendingMovie.id}/hide`, {
        method: 'POST',
        headers: { Cookie: aliceCookie },
      });
      expect(hidePending.status).toBe(409);
      expect(((await hidePending.json()) as { code: string }).code).toBe('REQUEST_NOT_HIDEABLE');

      const dlMovieRes = await app.request('/api/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
        body: JSON.stringify({ mediaType: 'movie', imdbId: 'tt1000002', title: 'Active Movie' }),
      });
      const dlMovie = ((await dlMovieRes.json()) as { request: RequestDTO }).request;
      const fulfillDl = await app.request(`/api/requests/${dlMovie.id}/fulfill`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          dispositions: [
            {
              requestItemId: dlMovie.items[0]!.id,
              action: 'download',
              stream: {
                url: 'https://cdn.example.invalid/active.mkv',
                originalFilename: 'active.mkv',
              },
              destination: { dir: moviesRoot, useJellyfinNaming: true },
            },
          ],
        }),
      });
      expect(fulfillDl.status).toBe(200);

      expect(
        (
          await app.request(`/api/requests/${dlMovie.id}/hide`, {
            method: 'POST',
            headers: { Cookie: aliceCookie },
          })
        ).status,
      ).toBe(409);

      const partialSeriesRes = await app.request('/api/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
        body: JSON.stringify({
          mediaType: 'series',
          imdbId: 'tt1000003',
          title: 'Partial Show',
          episodes: [
            { season: 1, episode: 1 },
            { season: 1, episode: 2 },
          ],
        }),
      });
      const partialSeries = ((await partialSeriesRes.json()) as { request: RequestDTO }).request;

      const fulfillEp1 = await app.request(`/api/requests/${partialSeries.id}/fulfill`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          dispositions: [{ requestItemId: partialSeries.items[0]!.id, action: 'external' }],
        }),
      });
      expect(fulfillEp1.status).toBe(200);
      const afterEp1 = ((await fulfillEp1.json()) as { request: RequestDTO }).request;
      expect(afterEp1.status).toBe('partial');
      expect(afterEp1.counts.pending).toBe(1);

      expect(
        (
          await app.request(`/api/requests/${partialSeries.id}/hide`, {
            method: 'POST',
            headers: { Cookie: aliceCookie },
          })
        ).status,
      ).toBe(409);

      const declineEp2 = await app.request(`/api/requests/${partialSeries.id}/decline`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          requestItemIds: [partialSeries.items[1]!.id],
          reason: 'Not released',
        }),
      });
      expect(declineEp2.status).toBe(200);
      const partialFinished = ((await declineEp2.json()) as { request: RequestDTO }).request;
      expect(partialFinished.status).toBe('partial');
      expect(partialFinished.counts.pending).toBe(0);
      expect(partialFinished.counts.downloading).toBe(0);

      const availMovieRes = await app.request('/api/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
        body: JSON.stringify({ mediaType: 'movie', imdbId: 'tt1000004', title: 'Done Movie' }),
      });
      const availMovie = ((await availMovieRes.json()) as { request: RequestDTO }).request;
      await app.request(`/api/requests/${availMovie.id}/fulfill-external`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({}),
      });

      expect(
        (
          await app.request(`/api/requests/${availMovie.id}/hide`, {
            method: 'POST',
            headers: { Cookie: bobCookie },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await app.request(`/api/requests/${availMovie.id}/hide`, {
            method: 'DELETE',
            headers: { Cookie: bobCookie },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await app.request('/api/requests/999999/hide', {
            method: 'POST',
            headers: { Cookie: adminCookie },
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await app.request('/api/requests/not-a-number/hide', {
            method: 'POST',
            headers: { Cookie: aliceCookie },
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await app.request('/api/requests?visibility=archived', {
            headers: { Cookie: aliceCookie },
          })
        ).status,
      ).toBe(400);

      const rowBeforeHide = db
        .query<Pick<RequestRow, 'version' | 'updated_at'>, [number]>(
          'SELECT version, updated_at FROM requests WHERE id = ?',
        )
        .get(partialSeries.id)!;

      const hidePartialRes = await app.request(`/api/requests/${partialSeries.id}/hide`, {
        method: 'POST',
        headers: { Cookie: aliceCookie },
      });
      expect(hidePartialRes.status).toBe(200);
      expect(await hidePartialRes.json()).toEqual({
        requestId: partialSeries.id,
        hidden: true,
        hiddenCount: 1,
      });

      const rowAfterHide = db
        .query<Pick<RequestRow, 'version' | 'updated_at'>, [number]>(
          'SELECT version, updated_at FROM requests WHERE id = ?',
        )
        .get(partialSeries.id)!;
      expect(rowAfterHide).toEqual(rowBeforeHide);

      const eventsBeforeDupHide = visibilityEvents.length;
      const hidePartialAgain = await app.request(`/api/requests/${partialSeries.id}/hide`, {
        method: 'POST',
        headers: { Cookie: aliceCookie },
      });
      expect(hidePartialAgain.status).toBe(200);
      expect(await hidePartialAgain.json()).toEqual({
        requestId: partialSeries.id,
        hidden: true,
        hiddenCount: 1,
      });
      expect(visibilityEvents.length).toBe(eventsBeforeDupHide);

      const hideAvailRes = await app.request(`/api/requests/${availMovie.id}/hide`, {
        method: 'POST',
        headers: { Cookie: aliceCookie },
      });
      expect(hideAvailRes.status).toBe(200);
      expect(await hideAvailRes.json()).toEqual({
        requestId: availMovie.id,
        hidden: true,
        hiddenCount: 2,
      });

      const aliceActive = (await (
        await app.request('/api/requests', { headers: { Cookie: aliceCookie } })
      ).json()) as {
        requests: RequestDTO[];
        statusCounts: {
          all: number;
          pending: number;
          active: number;
          partialFailed: number;
          completed: number;
          declined: number;
        };
        hiddenCount: number;
      };
      expect(aliceActive.requests.map((r) => r.id).sort((a, b) => a - b)).toEqual(
        [pendingMovie.id, dlMovie.id].sort((a, b) => a - b),
      );
      expect(aliceActive.requests.every((r) => r.hidden === false)).toBe(true);
      expect(aliceActive.hiddenCount).toBe(2);
      expect(aliceActive.statusCounts).toEqual({
        all: 2,
        pending: 1,
        active: 1,
        partialFailed: 0,
        completed: 0,
        declined: 0,
      });

      const aliceHidden = (await (
        await app.request('/api/requests?visibility=hidden&status=pending', {
          headers: { Cookie: aliceCookie },
        })
      ).json()) as {
        requests: RequestDTO[];
        statusCounts: {
          all: number;
          pending: number;
          active: number;
          partialFailed: number;
          completed: number;
          declined: number;
        };
        hiddenCount: number;
      };
      expect(aliceHidden.requests.map((r) => r.id)).toEqual([availMovie.id, partialSeries.id]);
      expect(aliceHidden.requests.every((r) => r.hidden === true)).toBe(true);
      expect(aliceHidden.hiddenCount).toBe(2);
      expect(aliceHidden.statusCounts).toEqual(aliceActive.statusCounts);

      const adminActive = (await (
        await app.request('/api/requests', { headers: { Cookie: adminCookie } })
      ).json()) as { requests: RequestDTO[]; hiddenCount: number };
      expect(adminActive.requests).toHaveLength(4);
      expect(adminActive.hiddenCount).toBe(0);

      const aliceDeepLink = await app.request(`/api/requests/${availMovie.id}`, {
        headers: { Cookie: aliceCookie },
      });
      expect(aliceDeepLink.status).toBe(200);
      expect(((await aliceDeepLink.json()) as { request: RequestDTO }).request.hidden).toBe(true);

      const adminDeepLink = await app.request(`/api/requests/${availMovie.id}`, {
        headers: { Cookie: adminCookie },
      });
      expect(adminDeepLink.status).toBe(200);
      expect(((await adminDeepLink.json()) as { request: RequestDTO }).request.hidden).toBe(false);

      const adminHideRes = await app.request(`/api/requests/${availMovie.id}/hide`, {
        method: 'POST',
        headers: { Cookie: adminCookie },
      });
      expect(adminHideRes.status).toBe(200);
      expect(await adminHideRes.json()).toEqual({
        requestId: availMovie.id,
        hidden: true,
        hiddenCount: 1,
      });

      const aliceRestoreRes = await app.request(`/api/requests/${availMovie.id}/hide`, {
        method: 'DELETE',
        headers: { Cookie: aliceCookie },
      });
      expect(aliceRestoreRes.status).toBe(200);
      expect(await aliceRestoreRes.json()).toEqual({
        requestId: availMovie.id,
        hidden: false,
        hiddenCount: 1,
      });

      const eventsBeforeDupUnhide = visibilityEvents.length;
      const aliceRestoreAgain = await app.request(`/api/requests/${availMovie.id}/hide`, {
        method: 'DELETE',
        headers: { Cookie: aliceCookie },
      });
      expect(aliceRestoreAgain.status).toBe(200);
      expect(await aliceRestoreAgain.json()).toEqual({
        requestId: availMovie.id,
        hidden: false,
        hiddenCount: 1,
      });
      expect(visibilityEvents.length).toBe(eventsBeforeDupUnhide);

      const adminStillHidden = (await (
        await app.request('/api/requests?visibility=hidden', { headers: { Cookie: adminCookie } })
      ).json()) as { requests: RequestDTO[]; hiddenCount: number };
      expect(adminStillHidden.requests.map((r) => r.id)).toEqual([availMovie.id]);
      expect(adminStillHidden.hiddenCount).toBe(1);

      expect(visibilityEvents.filter((e) => e.userId === aliceId)).toEqual([
        { userId: aliceId, requestId: partialSeries.id, hidden: true, hiddenCount: 1 },
        { userId: aliceId, requestId: availMovie.id, hidden: true, hiddenCount: 2 },
        { userId: aliceId, requestId: availMovie.id, hidden: false, hiddenCount: 1 },
      ]);
    } finally {
      unsubVis();
    }
  });

  test('centralized auto-unhide in recomputeRequestSummary unhides on reopen, retry, overlapping auto-link, fulfill, cancel, and pollOnce removed', async () => {
    const adapter = new MockDownloaderAdapter();
    const { runtime, adminCookie, aliceCookie, bobCookie, aliceId } = await setupRuntime({
      adapter,
    });
    const { app, db, eventBus } = runtime;
    const adminId = db
      .query<{ id: number }, []>("SELECT id FROM users WHERE username = 'admin'")
      .get()!.id;

    const visibilityEvents: Array<{
      userId: number;
      requestId: number;
      hidden: boolean;
      hiddenCount: number;
    }> = [];
    const unsub = eventBus.on('request.visibility_updated', (payload) => {
      visibilityEvents.push(payload);
    });

    try {
      const partialRes = await app.request('/api/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
        body: JSON.stringify({
          mediaType: 'series',
          imdbId: 'tt2000001',
          title: 'Reopen Show',
          episodes: [
            { season: 1, episode: 1 },
            { season: 1, episode: 2 },
          ],
        }),
      });
      const partialReq = ((await partialRes.json()) as { request: RequestDTO }).request;
      await app.request(`/api/requests/${partialReq.id}/fulfill`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          dispositions: [
            { requestItemId: partialReq.items[0]!.id, action: 'external' },
            { requestItemId: partialReq.items[1]!.id, action: 'decline', reason: 'Missing' },
          ],
        }),
      });

      await app.request(`/api/requests/${partialReq.id}/hide`, {
        method: 'POST',
        headers: { Cookie: aliceCookie },
      });
      await app.request(`/api/requests/${partialReq.id}/hide`, {
        method: 'POST',
        headers: { Cookie: adminCookie },
      });
      visibilityEvents.length = 0;

      const reopenRes = await app.request(`/api/requests/${partialReq.id}/reopen`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ requestItemIds: [partialReq.items[1]!.id] }),
      });
      expect(reopenRes.status).toBe(200);
      expect(
        db
          .query<{ count: number }, [number]>(
            'SELECT COUNT(*) AS count FROM user_hidden_requests WHERE request_id = ?',
          )
          .get(partialReq.id)?.count,
      ).toBe(0);
      expect(visibilityEvents).toEqual([
        { userId: adminId, requestId: partialReq.id, hidden: false, hiddenCount: 0 },
        { userId: aliceId, requestId: partialReq.id, hidden: false, hiddenCount: 0 },
      ]);

      db.query(
        'INSERT INTO user_hidden_requests (user_id, request_id, hidden_at) VALUES (?, ?, ?)',
      ).run(aliceId, partialReq.id, Date.now());
      const rollupOnlyIfChanged = recomputeRequestSummary(db, partialReq.id, Date.now(), {
        onlyIfChanged: true,
      })!;
      expect(rollupOnlyIfChanged.unhiddenUserIds).toEqual([aliceId]);

      const failedMovieRes = await app.request('/api/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
        body: JSON.stringify({ mediaType: 'movie', imdbId: 'tt2000002', title: 'Retry Movie' }),
      });
      const failedMovie = ((await failedMovieRes.json()) as { request: RequestDTO }).request;
      const dlStart = await app.request(`/api/requests/${failedMovie.id}/fulfill`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          dispositions: [
            {
              requestItemId: failedMovie.items[0]!.id,
              action: 'download',
              stream: {
                url: 'https://cdn.example.invalid/retry-1.mkv',
                originalFilename: 'retry-1.mkv',
              },
              destination: { dir: moviesRoot, useJellyfinNaming: true },
            },
          ],
        }),
      });
      const failedDownloadId = (
        (await dlStart.json()) as { queuedDownloads: Array<{ id: number }> }
      ).queuedDownloads[0]!.id;
      const firstGid = adapter.addedInputs[adapter.addedInputs.length - 1]!.gid;
      adapter.tasks.get(firstGid)!.status = 'error';
      adapter.tasks.get(firstGid)!.errorMessage =
        'The response status is not successful. status=404';
      await runtime.downloadManager.pollOnce();

      expect(
        (
          await app.request(`/api/requests/${failedMovie.id}/hide`, {
            method: 'POST',
            headers: { Cookie: aliceCookie },
          })
        ).status,
      ).toBe(200);
      visibilityEvents.length = 0;

      const retryRes = await app.request(`/api/downloads/${failedDownloadId}/retry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ url: 'https://cdn.example.invalid/retry-2.mkv' }),
      });
      expect(retryRes.status).toBe(200);
      expect(visibilityEvents).toEqual([
        { userId: aliceId, requestId: failedMovie.id, hidden: false, hiddenCount: 0 },
      ]);

      const overlapRes = await app.request('/api/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
        body: JSON.stringify({ mediaType: 'movie', imdbId: 'tt2000003', title: 'Overlap Movie' }),
      });
      const overlapReq = ((await overlapRes.json()) as { request: RequestDTO }).request;
      const bobOverlapRes = await app.request('/api/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: bobCookie },
        body: JSON.stringify({ mediaType: 'movie', imdbId: 'tt2000003', title: 'Overlap Movie' }),
      });
      const bobOverlapReq = ((await bobOverlapRes.json()) as { request: RequestDTO }).request;

      db.query("UPDATE request_items SET status = 'failed' WHERE request_id = ?").run(
        overlapReq.id,
      );
      recomputeRequestSummary(db, overlapReq.id, Date.now());
      expect(
        (
          await app.request(`/api/requests/${overlapReq.id}/hide`, {
            method: 'POST',
            headers: { Cookie: aliceCookie },
          })
        ).status,
      ).toBe(200);
      visibilityEvents.length = 0;

      const bobFulfill = await app.request(`/api/requests/${bobOverlapReq.id}/fulfill`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          dispositions: [
            {
              requestItemId: bobOverlapReq.items[0]!.id,
              action: 'download',
              stream: {
                url: 'https://cdn.example.invalid/overlap.mkv',
                originalFilename: 'overlap.mkv',
              },
              destination: { dir: moviesRoot, useJellyfinNaming: true },
            },
          ],
        }),
      });
      expect(bobFulfill.status).toBe(200);
      expect(visibilityEvents).toEqual([
        { userId: aliceId, requestId: overlapReq.id, hidden: false, hiddenCount: 0 },
      ]);

      const declinedMovieRes = await app.request('/api/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
        body: JSON.stringify({ mediaType: 'movie', imdbId: 'tt2000004', title: 'Pending Flip' }),
      });
      const declinedMovie = ((await declinedMovieRes.json()) as { request: RequestDTO }).request;
      await app.request(`/api/requests/${declinedMovie.id}/decline`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ reason: 'Later' }),
      });
      await app.request(`/api/requests/${declinedMovie.id}/hide`, {
        method: 'POST',
        headers: { Cookie: aliceCookie },
      });
      visibilityEvents.length = 0;

      const flipPending = await app.request(`/api/requests/${declinedMovie.id}/fulfill`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          dispositions: [{ requestItemId: declinedMovie.items[0]!.id, action: 'pending' }],
        }),
      });
      expect(flipPending.status).toBe(200);
      expect(visibilityEvents).toEqual([
        { userId: aliceId, requestId: declinedMovie.id, hidden: false, hiddenCount: 0 },
      ]);

      const activeDlId = db
        .query<Pick<DownloadRow, 'id'>, [number]>(
          'SELECT id FROM downloads WHERE request_id = ? ORDER BY id DESC LIMIT 1',
        )
        .get(bobOverlapReq.id)!.id;
      db.query(
        'INSERT INTO user_hidden_requests (user_id, request_id, hidden_at) VALUES (?, ?, ?)',
      ).run(aliceId, overlapReq.id, Date.now());
      visibilityEvents.length = 0;

      await runtime.downloadManager.cancelDownload(activeDlId);
      expect(visibilityEvents).toEqual([
        { userId: aliceId, requestId: overlapReq.id, hidden: false, hiddenCount: 0 },
      ]);

      const retryGid = db
        .query<{ aria2_gid: string }, [number]>('SELECT aria2_gid FROM downloads WHERE id = ?')
        .get(failedDownloadId)!.aria2_gid;
      db.query(
        'INSERT INTO user_hidden_requests (user_id, request_id, hidden_at) VALUES (?, ?, ?)',
      ).run(aliceId, failedMovie.id, Date.now());
      visibilityEvents.length = 0;

      adapter.tasks.get(retryGid)!.status = 'removed';
      await runtime.downloadManager.pollOnce();
      expect(visibilityEvents).toEqual([
        { userId: aliceId, requestId: failedMovie.id, hidden: false, hiddenCount: 0 },
      ]);
    } finally {
      unsub();
    }
  });

  test('T21: GET /api/requests supports all sortBy/sortDir keys, pagination stability, NULLS LAST fulfilledAt, NOCASE, workflow status rank, hidden default createdAt DESC, and RBAC/visibility guards', async () => {
    const adapter = new MockDownloaderAdapter();
    const { runtime, adminCookie, aliceCookie, aliceId, bobId } = await setupRuntime({
      adapter,
    });
    const { app, db } = runtime;

    // Seed requests across users, statuses, case-mixed titles, and multi-episode series with distinct timestamps
    const insertReq = (params: {
      userId: number;
      mediaType: 'movie' | 'series';
      imdbId: string;
      title: string;
      status: string;
      createdAt: number;
      updatedAt: number;
      items: Array<{ season: number; episode: number; status: string; resolvedAt: number | null }>;
    }) => {
      const reqId = Number(
        db
          .query(
            `INSERT INTO requests (user_id, media_type, imdb_id, title, status, version, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
          )
          .run(
            params.userId,
            params.mediaType,
            params.imdbId,
            params.title,
            params.status,
            params.createdAt,
            params.updatedAt,
          ).lastInsertRowid,
      );
      for (const item of params.items) {
        db.query(
          `INSERT INTO request_items (request_id, season_key, episode_key, status, resolved_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          reqId,
          item.season,
          item.episode,
          item.status,
          item.resolvedAt,
          params.createdAt,
          params.updatedAt,
        );
      }
      return reqId;
    };

    const rPending = insertReq({
      userId: bobId,
      mediaType: 'movie',
      imdbId: 'tt3000001',
      title: 'beta Movie',
      status: 'pending',
      createdAt: 1000,
      updatedAt: 5000,
      items: [{ season: -1, episode: -1, status: 'pending', resolvedAt: null }],
    });
    const rDownloading = insertReq({
      userId: aliceId,
      mediaType: 'movie',
      imdbId: 'tt3000002',
      title: 'Alpha Movie',
      status: 'downloading',
      createdAt: 2000,
      updatedAt: 4000,
      items: [{ season: -1, episode: -1, status: 'downloading', resolvedAt: null }],
    });
    const rPartial = insertReq({
      userId: bobId,
      mediaType: 'series',
      imdbId: 'tt3000003',
      title: 'delta Show',
      status: 'partial',
      createdAt: 3000,
      updatedAt: 6000,
      items: [
        { season: 1, episode: 1, status: 'available', resolvedAt: 8000 },
        { season: 1, episode: 2, status: 'available', resolvedAt: 9500 },
        { season: 1, episode: 3, status: 'declined', resolvedAt: 9900 },
      ],
    });
    const rFailed = insertReq({
      userId: aliceId,
      mediaType: 'movie',
      imdbId: 'tt3000004',
      title: 'Charlie Film',
      status: 'failed',
      createdAt: 4000,
      updatedAt: 2000,
      items: [{ season: -1, episode: -1, status: 'failed', resolvedAt: null }],
    });
    const rAvailable = insertReq({
      userId: aliceId,
      mediaType: 'movie',
      imdbId: 'tt3000005',
      title: 'echo Film',
      status: 'available',
      createdAt: 5000,
      updatedAt: 7000,
      items: [{ season: -1, episode: -1, status: 'available', resolvedAt: 7500 }],
    });
    const rDeclined = insertReq({
      userId: bobId,
      mediaType: 'movie',
      imdbId: 'tt3000006',
      title: 'Foxtrot',
      status: 'declined',
      createdAt: 6000,
      updatedAt: 1000,
      items: [{ season: -1, episode: -1, status: 'declined', resolvedAt: 9999 }],
    });
    const rCancelled = insertReq({
      userId: aliceId,
      mediaType: 'movie',
      imdbId: 'tt3000007',
      title: 'golf',
      status: 'cancelled',
      createdAt: 6000, // intentional tie with rDeclined to verify r.id DESC tie-breaker
      updatedAt: 3000,
      items: [{ season: -1, episode: -1, status: 'cancelled', resolvedAt: null }],
    });

    type ExtendedRequestDTO = RequestDTO & { origin?: string; fulfilledAt?: number | null };

    // Validation & RBAC guards
    expect(
      (await app.request('/api/requests?sortBy=bogus', { headers: { Cookie: adminCookie } }))
        .status,
    ).toBe(400);
    expect(
      (await app.request('/api/requests?sortDir=sideways', { headers: { Cookie: adminCookie } }))
        .status,
    ).toBe(400);
    expect(
      (await app.request('/api/requests?sortBy=username', { headers: { Cookie: aliceCookie } }))
        .status,
    ).toBe(403);
    expect(
      (await app.request('/api/requests?sortBy=hiddenAt', { headers: { Cookie: adminCookie } }))
        .status,
    ).toBe(400);

    // Default active sort: createdAt DESC, r.id DESC (and DTO has origin + fulfilledAt)
    const defaultActive = (await (
      await app.request('/api/requests', { headers: { Cookie: adminCookie } })
    ).json()) as { requests: ExtendedRequestDTO[]; pagination: { total: number } };
    expect(defaultActive.pagination.total).toBe(7);
    expect(defaultActive.requests.map((r) => r.id)).toEqual([
      rCancelled,
      rDeclined,
      rAvailable,
      rFailed,
      rPartial,
      rDownloading,
      rPending,
    ]);
    const partialDto = defaultActive.requests.find((r) => r.id === rPartial)!;
    expect(partialDto.origin).toBe('request');
    expect(partialDto.fulfilledAt).toBe(9500); // max of available items ONLY (ignores declined 9900)
    expect(defaultActive.requests.find((r) => r.id === rDeclined)!.fulfilledAt).toBeNull();

    // Detail endpoint exposes identical origin & fulfilledAt
    const detailPartial = (
      (await (
        await app.request(`/api/requests/${rPartial}`, { headers: { Cookie: adminCookie } })
      ).json()) as { request: ExtendedRequestDTO }
    ).request;
    expect(detailPartial.origin).toBe('request');
    expect(detailPartial.fulfilledAt).toBe(9500);

    // fulfilledAt DESC NULLS LAST + multi-page stability (no row multiplication on 3-item series!)
    const fetchAllPages = async (query: string, cookie = adminCookie) => {
      const seen: ExtendedRequestDTO[] = [];
      for (let page = 1; page <= 4; page++) {
        const res = await app.request(`/api/requests?${query}&page=${page}&pageSize=2`, {
          headers: { Cookie: cookie },
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          requests: ExtendedRequestDTO[];
          pagination: { total: number };
        };
        expect(body.pagination.total).toBe(7);
        seen.push(...body.requests);
      }
      return seen.map((r) => r.id);
    };

    expect(await fetchAllPages('sortBy=fulfilledAt&sortDir=desc')).toEqual([
      rPartial, // 9500
      rAvailable, // 7500
      rCancelled, // NULL, tie-break r.id DESC
      rDeclined,
      rFailed,
      rDownloading,
      rPending,
    ]);

    expect(await fetchAllPages('sortBy=fulfilledAt&sortDir=asc')).toEqual([
      rAvailable, // 7500
      rPartial, // 9500
      rCancelled, // NULLS LAST even in ASC!
      rDeclined,
      rFailed,
      rDownloading,
      rPending,
    ]);

    // title COLLATE NOCASE ASC across pages
    expect(await fetchAllPages('sortBy=title&sortDir=asc')).toEqual([
      rDownloading, // Alpha Movie
      rPending, // beta Movie
      rFailed, // Charlie Film
      rPartial, // delta Show
      rAvailable, // echo Film
      rDeclined, // Foxtrot
      rCancelled, // golf
    ]);

    // status workflow rank ASC: pending -> downloading -> partial -> failed -> available -> declined -> cancelled
    expect(await fetchAllPages('sortBy=status&sortDir=asc')).toEqual([
      rPending,
      rDownloading,
      rPartial,
      rFailed,
      rAvailable,
      rDeclined,
      rCancelled,
    ]);
    expect(await fetchAllPages('sortBy=status&sortDir=desc')).toEqual([
      rCancelled,
      rDeclined,
      rAvailable,
      rFailed,
      rPartial,
      rDownloading,
      rPending,
    ]);

    // username COLLATE NOCASE ASC (admin only)
    expect(await fetchAllPages('sortBy=username&sortDir=asc')).toEqual([
      rCancelled, // alice (highest id)
      rAvailable, // alice
      rFailed, // alice
      rDownloading, // alice
      rDeclined, // bob (highest id)
      rPartial, // bob
      rPending, // bob
    ]);

    // updatedAt DESC
    expect(await fetchAllPages('sortBy=updatedAt&sortDir=desc')).toEqual([
      rAvailable, // 7000
      rPartial, // 6000
      rPending, // 5000
      rDownloading, // 4000
      rCancelled, // 3000
      rFailed, // 2000
      rDeclined, // 1000
    ]);

    // Hidden view: default is createdAt DESC (NOT hidden_at DESC!), while sortBy=hiddenAt uses hidden_at
    const adminId = db
      .query<{ id: number }, []>("SELECT id FROM users WHERE username = 'admin'")
      .get()!.id;
    // Hide rDeclined (createdAt 6000) earlier (hidden_at 100), and rFailed (createdAt 4000) later (hidden_at 500)
    db.query(
      'INSERT INTO user_hidden_requests (user_id, request_id, hidden_at) VALUES (?, ?, ?), (?, ?, ?)',
    ).run(adminId, rDeclined, 100, adminId, rFailed, 500);

    const hiddenDefault = (await (
      await app.request('/api/requests?visibility=hidden', { headers: { Cookie: adminCookie } })
    ).json()) as { requests: ExtendedRequestDTO[] };
    expect(hiddenDefault.requests.map((r) => r.id)).toEqual([rDeclined, rFailed]); // createdAt 6000 > 4000

    const hiddenByHiddenAt = (await (
      await app.request('/api/requests?visibility=hidden&sortBy=hiddenAt&sortDir=desc', {
        headers: { Cookie: adminCookie },
      })
    ).json()) as { requests: ExtendedRequestDTO[] };
    expect(hiddenByHiddenAt.requests.map((r) => r.id)).toEqual([rFailed, rDeclined]); // hidden_at 500 > 100

    const hiddenByHiddenAtAsc = (await (
      await app.request('/api/requests?visibility=hidden&sortBy=hiddenAt&sortDir=asc', {
        headers: { Cookie: adminCookie },
      })
    ).json()) as { requests: ExtendedRequestDTO[] };
    expect(hiddenByHiddenAtAsc.requests.map((r) => r.id)).toEqual([rDeclined, rFailed]);
  });

  test('T21: POST /api/requests/bulk-hide and bulk-unhide validate 1-200 IDs, enforce ownership/hideability, and emit SSE only on changes', async () => {
    const adapter = new MockDownloaderAdapter();
    const { runtime, adminCookie, aliceCookie, bobCookie, aliceId } = await setupRuntime({
      adapter,
    });
    const { app, eventBus } = runtime;

    const visibilityEvents: Array<{
      userId: number;
      requestId: number;
      requestIds?: number[];
      hidden: boolean;
      hiddenCount: number;
    }> = [];
    const unsub = eventBus.on('request.visibility_updated', (p) => {
      visibilityEvents.push(p);
    });

    try {
      // Create 2 hideable requests for Alice, 1 active (pending) for Alice, 1 hideable for Bob
      const aliceDone1 = (
        (await (
          await app.request('/api/requests', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
            body: JSON.stringify({
              mediaType: 'movie',
              imdbId: 'tt4000001',
              title: 'Alice Done 1',
            }),
          })
        ).json()) as { request: RequestDTO }
      ).request;
      const aliceDone2 = (
        (await (
          await app.request('/api/requests', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
            body: JSON.stringify({
              mediaType: 'movie',
              imdbId: 'tt4000002',
              title: 'Alice Done 2',
            }),
          })
        ).json()) as { request: RequestDTO }
      ).request;
      const alicePending = (
        (await (
          await app.request('/api/requests', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
            body: JSON.stringify({
              mediaType: 'movie',
              imdbId: 'tt4000003',
              title: 'Alice Pending',
            }),
          })
        ).json()) as { request: RequestDTO }
      ).request;
      const bobDone = (
        (await (
          await app.request('/api/requests', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: bobCookie },
            body: JSON.stringify({ mediaType: 'movie', imdbId: 'tt4000004', title: 'Bob Done' }),
          })
        ).json()) as { request: RequestDTO }
      ).request;

      for (const reqId of [aliceDone1.id, aliceDone2.id, bobDone.id]) {
        await app.request(`/api/requests/${reqId}/fulfill-external`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({}),
        });
      }

      // Validation errors: empty, >200, non-positive
      expect(
        (
          await app.request('/api/requests/bulk-hide', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
            body: JSON.stringify({ requestIds: [] }),
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await app.request('/api/requests/bulk-hide', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
            body: JSON.stringify({ requestIds: Array.from({ length: 201 }, (_, i) => i + 1) }),
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await app.request('/api/requests/bulk-unhide', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
            body: JSON.stringify({ requestIds: [0, -1] }),
          })
        ).status,
      ).toBe(400);

      // Alice bulk-hides her 2 done requests (with duplicate id), her active request, Bob's request, and a missing id
      const bulkHideRes = await app.request('/api/requests/bulk-hide', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
        body: JSON.stringify({
          requestIds: [
            aliceDone1.id,
            aliceDone1.id,
            aliceDone2.id,
            alicePending.id,
            bobDone.id,
            999999,
          ],
        }),
      });
      expect(bulkHideRes.status).toBe(200);
      expect(await bulkHideRes.json()).toEqual({
        hiddenIds: [aliceDone1.id, aliceDone2.id],
        skippedIds: [alicePending.id, bobDone.id, 999999],
        hiddenCount: 2,
      });
      expect(visibilityEvents).toEqual([
        {
          userId: aliceId,
          requestId: aliceDone1.id,
          requestIds: [aliceDone1.id, aliceDone2.id],
          hidden: true,
          hiddenCount: 2,
        },
      ]);

      // Repeating bulk-hide on already-hidden IDs is idempotent and emits NO SSE event
      visibilityEvents.length = 0;
      const repeatHideRes = await app.request('/api/requests/bulk-hide', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
        body: JSON.stringify({ requestIds: [aliceDone1.id, aliceDone2.id] }),
      });
      expect(repeatHideRes.status).toBe(200);
      expect(await repeatHideRes.json()).toEqual({
        hiddenIds: [aliceDone1.id, aliceDone2.id],
        skippedIds: [],
        hiddenCount: 2,
      });
      expect(visibilityEvents).toHaveLength(0);

      // Admin can bulk-hide both Alice's and Bob's done requests
      const adminHideRes = await app.request('/api/requests/bulk-hide', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ requestIds: [aliceDone1.id, bobDone.id, alicePending.id] }),
      });
      expect(adminHideRes.status).toBe(200);
      expect(await adminHideRes.json()).toEqual({
        hiddenIds: [aliceDone1.id, bobDone.id],
        skippedIds: [alicePending.id],
        hiddenCount: 2,
      });

      // Alice bulk-unhides one of hers + Bob's + non-hidden ID -> only deletes her actually hidden row
      visibilityEvents.length = 0;
      const bulkUnhideRes = await app.request('/api/requests/bulk-unhide', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
        body: JSON.stringify({ requestIds: [aliceDone1.id, bobDone.id, alicePending.id] }),
      });
      expect(bulkUnhideRes.status).toBe(200);
      expect(await bulkUnhideRes.json()).toEqual({
        unhiddenIds: [aliceDone1.id],
        hiddenCount: 1,
      });
      expect(visibilityEvents).toEqual([
        {
          userId: aliceId,
          requestId: aliceDone1.id,
          requestIds: [aliceDone1.id],
          hidden: false,
          hiddenCount: 1,
        },
      ]);

      // Repeating bulk-unhide on already unhidden ID emits NO SSE event
      visibilityEvents.length = 0;
      const repeatUnhideRes = await app.request('/api/requests/bulk-unhide', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
        body: JSON.stringify({ requestIds: [aliceDone1.id] }),
      });
      expect(repeatUnhideRes.status).toBe(200);
      expect(await repeatUnhideRes.json()).toEqual({
        unhiddenIds: [],
        hiddenCount: 1,
      });
      expect(visibilityEvents).toHaveLength(0);
    } finally {
      unsub();
    }
  });
});
