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
import type {
  AddDownloadTaskInput,
  DownloadTaskStatus,
  DownloaderAdapter,
} from '../src/services/aria2';
import {
  SubtitleError,
  type SubtitleCandidateDTO,
  type SubtitleDownloadResult,
  type SubtitleProvider,
  type SubtitleProviderTestResult,
  type SubtitleQuotaInfo,
  type SubtitleSearchQuery,
} from '../src/services/subtitles/provider';

function extractCookie(res: Response): string {
  const header = res.headers.get('set-cookie') ?? '';
  const match = header.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`));
  if (!match?.[1]) throw new Error('Missing session cookie');
  return `${SESSION_COOKIE_NAME}=${match[1]}`;
}

class FakeAdapter implements DownloaderAdapter {
  public failNextUrls = new Set<string>();
  public tasks = new Map<string, DownloadTaskStatus>();
  private nextId = 1;

  async addUri(input: AddDownloadTaskInput): Promise<string> {
    if (this.failNextUrls.has(input.url)) {
      throw new Error('aria2 addUri failed');
    }
    const gid = `gid-${this.nextId++}`;
    this.tasks.set(gid, {
      gid,
      status: 'active',
      totalLength: 4096,
      completedLength: 512,
      downloadSpeed: 1024,
      files: [
        {
          path: path.join(input.dir, input.out ?? 'file.mkv'),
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
  async pause(): Promise<void> {}
  async unpause(): Promise<void> {}
  async forceRemove(gid: string): Promise<void> {
    this.tasks.delete(gid);
  }
  async ping(): Promise<{ ok: boolean; version?: string }> {
    return { ok: true, version: '1.37.0-fake' };
  }
  async changeGlobalOption(): Promise<void> {}
}

class MockSubtitleProvider implements SubtitleProvider {
  public readonly id = 'opensubtitles';
  public downloadCalls: string[] = [];
  public failFileIds = new Set<string>();
  public onBeforeDownload?: (fileId: string) => void;
  public quota: SubtitleQuotaInfo = { remaining: 18, resetTimeUtc: '2026-12-26T00:00:00Z' };

  async search(query: SubtitleSearchQuery): Promise<SubtitleCandidateDTO[]> {
    return [
      {
        provider: this.id,
        providerFileId: '5001',
        fileName: 'Movie.2024.en.srt',
        release:
          (Array.isArray(query.videoFilename) ? query.videoFilename[0] : query.videoFilename) ??
          'Movie.2024.1080p.WEB-DL',
        language: query.languages[0] ?? 'en',
        extension: '.srt',
        downloadCount: 300,
        rating: 8,
        fromTrusted: true,
        hearingImpaired: false,
        foreignPartsOnly: false,
        aiTranslated: false,
        machineTranslated: false,
        fps: 23.976,
        uploader: 'subber',
        matchScore: 90,
        bestMatch: true,
      },
    ];
  }

  async downloadFile(fileId: string): Promise<SubtitleDownloadResult> {
    this.downloadCalls.push(fileId);
    this.onBeforeDownload?.(fileId);
    if (this.failFileIds.has(fileId)) {
      throw new SubtitleError(
        'OPENSUBTITLES_QUOTA_EXCEEDED',
        'Daily subtitle quota exceeded',
        406,
        { remaining: 0 },
      );
    }
    return {
      provider: this.id,
      providerFileId: fileId,
      fileName: `subtitle-${fileId}.srt`,
      extension: '.srt',
      bytes: Buffer.from(`1\n00:00:01,000 --> 00:00:02,000\nLine ${fileId}\n`, 'utf8'),
      quota: this.quota,
    };
  }

  async testConnection(): Promise<SubtitleProviderTestResult> {
    return { ok: true, remaining: 18, allowedDownloads: 20, userLevel: 'Free' };
  }

  getLastKnownQuota(): SubtitleQuotaInfo {
    return { ...this.quota };
  }
}

describe('Subtitle Routes, Admin RBAC, Atomic Status Re-check, Downloads & Fulfill Integration', () => {
  let tempRoot: string;
  let moviesRoot: string;
  const runtimes: AppRuntime[] = [];

  beforeEach(() => {
    tempRoot = realpathSync(mkdtempSync(path.join(tmpdir(), 'bro-watch-subroutes-')));
    moviesRoot = path.join(tempRoot, 'movies');
    mkdirSync(moviesRoot, { recursive: true });
  });

  afterEach(() => {
    while (runtimes.length > 0) {
      runtimes.pop()?.close();
    }
    rmSync(tempRoot, { recursive: true, force: true });
  });

  async function setupRuntime(provider = new MockSubtitleProvider(), adapter = new FakeAdapter()) {
    const runtime = createAppRuntime({
      config: loadConfig({
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
        MEDIA_ROOTS: moviesRoot,
      }),
      dbPath: ':memory:',
      downloaderAdapter: adapter,
      subtitleProvider: provider,
      subtitleBatchDelayMs: 0,
      jellyfinDebounceMs: 0,
    });
    runtimes.push(runtime);

    const loginAdmin = await runtime.app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'AdminPassword123!' }),
    });
    const adminCookie = extractCookie(loginAdmin);

    await runtime.app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'regular', password: 'RegularPassword123!', role: 'user' }),
    });
    const loginUser = await runtime.app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'regular', password: 'RegularPassword123!' }),
    });
    const userCookie = extractCookie(loginUser);

    return { runtime, adminCookie, userCookie, provider, adapter };
  }

  test('enforces 401 unauthenticated and 403 for regular users on every subtitle endpoint', async () => {
    const { runtime, userCookie } = await setupRuntime();
    const { app } = runtime;

    const endpoints: Array<{ method: string; path: string; body?: unknown }> = [
      { method: 'GET', path: '/api/subtitles/targets?mediaType=movie&imdbId=tt1160419' },
      {
        method: 'POST',
        path: '/api/subtitles/search',
        body: { mediaType: 'movie', imdbId: 'tt1160419' },
      },
      {
        method: 'POST',
        path: '/api/subtitles/batch-match',
        body: { imdbId: 'tt9253284', season: 1, episodes: [{ episode: 1 }] },
      },
      {
        method: 'POST',
        path: '/api/subtitles/download',
        body: { providerFileId: '5001', language: 'en', downloadId: 1 },
      },
      { method: 'POST', path: '/api/settings/test-opensubtitles', body: {} },
    ];

    for (const ep of endpoints) {
      const unauth = await app.request(ep.path, {
        method: ep.method,
        headers: ep.body ? { 'Content-Type': 'application/json' } : undefined,
        body: ep.body ? JSON.stringify(ep.body) : undefined,
      });
      expect(unauth.status).toBe(401);

      const nonAdmin = await app.request(ep.path, {
        method: ep.method,
        headers: {
          Cookie: userCookie,
          ...(ep.body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: ep.body ? JSON.stringify(ep.body) : undefined,
      });
      expect(nonAdmin.status).toBe(403);
    }
  });

  test('POST /api/subtitles/download stages for active downloads, deduplicates, handles race-to-completed atomically, and returns 409 for cancelled/failed', async () => {
    const provider = new MockSubtitleProvider();
    const { runtime, adminCookie } = await setupRuntime(provider);
    const { app, db } = runtime;

    db.query('INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)').run(
      'jellyfinEnabled',
      'true',
      Date.now(),
    );

    // Enqueue a movie download
    const dlRes = await app.request('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt1160419',
        title: 'Dune',
        year: '2021',
        sourceUrl: 'https://cdn.example.com/dune.mkv',
        destinationBaseDir: moviesRoot,
        useJellyfinNaming: true,
      }),
    });
    expect(dlRes.status).toBe(201);
    const { download } = (await dlRes.json()) as {
      download: { id: number; destinationPath: string };
    };

    // 1. Stage subtitle for active download
    const stage1 = await app.request('/api/subtitles/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        providerFileId: '5001',
        language: 'en',
        downloadId: download.id,
      }),
    });
    expect(stage1.status).toBe(200);
    const stage1Body = (await stage1.json()) as {
      result: { status: string; stagedPath: string };
    };
    expect(stage1Body.result.status).toBe('staged');
    expect(existsSync(stage1Body.result.stagedPath)).toBe(true);
    expect(provider.downloadCalls).toEqual(['5001']);

    // Repeat same (download_id, provider, provider_file_id) deduplicates without extra provider call
    const stageDup = await app.request('/api/subtitles/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        providerFileId: '5001',
        language: 'en',
        downloadId: download.id,
      }),
    });
    expect(stageDup.status).toBe(200);
    expect(
      ((await stageDup.json()) as { result: { deduplicated?: boolean } }).result.deduplicated,
    ).toBe(true);
    expect(provider.downloadCalls).toEqual(['5001']);

    // 2. Simulate race: download completes while provider.downloadFile('5002') is in flight!
    provider.onBeforeDownload = (fileId) => {
      if (fileId === '5002') {
        mkdirSync(path.dirname(download.destinationPath), { recursive: true });
        writeFileSync(download.destinationPath, 'video');
        db.query("UPDATE downloads SET status = 'completed' WHERE id = ?").run(download.id);
      }
    };

    const raceRes = await app.request('/api/subtitles/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        providerFileId: '5002',
        language: 'zh-CN',
        downloadId: download.id,
      }),
    });
    expect(raceRes.status).toBe(200);
    const raceBody = (await raceRes.json()) as {
      result: { status: string; finalPath: string; filename: string };
    };
    expect(raceBody.result.status).toBe('saved');
    expect(raceBody.result.filename).toBe('Dune (2021).zh-cn.srt');
    expect(readFileSync(raceBody.result.finalPath, 'utf8')).toContain('Line 5002');
    const jfJobs = db
      .query<EventJobRow, []>("SELECT * FROM event_jobs WHERE event_type = 'jellyfin.refresh'")
      .all();
    expect(jfJobs.length).toBeGreaterThanOrEqual(1);

    // 3. Cancelled download returns 409
    provider.onBeforeDownload = undefined;
    db.query("UPDATE downloads SET status = 'cancelled' WHERE id = ?").run(download.id);
    const cancelledRes = await app.request('/api/subtitles/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        providerFileId: '5003',
        language: 'en',
        downloadId: download.id,
      }),
    });
    expect(cancelledRes.status).toBe(409);
  });

  test('POST /api/downloads (single and batch) stages optional subtitles and returns subtitleWarnings without rolling back queued videos', async () => {
    const provider = new MockSubtitleProvider();
    provider.failFileIds.add('9999');
    const { runtime, adminCookie } = await setupRuntime(provider);
    const { app, db } = runtime;

    // Single download with one valid and one failing subtitle
    const singleRes = await app.request('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt1160419',
        title: 'Dune',
        year: '2021',
        sourceUrl: 'https://cdn.example.com/dune.mkv',
        destinationBaseDir: moviesRoot,
        subtitles: [
          { providerFileId: '5001', language: 'en' },
          { providerFileId: '9999', language: 'zh-cn' },
        ],
      }),
    });
    expect(singleRes.status).toBe(201);
    const singleBody = (await singleRes.json()) as {
      download: { id: number };
      subtitleWarnings?: Array<{ providerFileId: string; code: string }>;
    };
    expect(singleBody.download.id).toBeGreaterThan(0);
    expect(singleBody.subtitleWarnings).toHaveLength(1);
    expect(singleBody.subtitleWarnings![0]!.providerFileId).toBe('9999');
    expect(singleBody.subtitleWarnings![0]!.code).toBe('OPENSUBTITLES_QUOTA_EXCEEDED');

    const stagedRows = db
      .query<DownloadSubtitleRow, [number]>(
        'SELECT * FROM download_subtitles WHERE download_id = ?',
      )
      .all(singleBody.download.id);
    expect(stagedRows).toHaveLength(1);
    expect(stagedRows[0]!.provider_file_id).toBe('5001');

    // Batch { items } download with subtitles
    const batchRes = await app.request('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        items: [
          {
            mediaType: 'series',
            imdbId: 'tt9253284',
            title: 'Andor',
            season: 1,
            episode: 1,
            sourceUrl: 'https://cdn.example.com/s01e01.mkv',
            destinationBaseDir: moviesRoot,
            subtitles: [{ providerFileId: '5010', language: 'en' }],
          },
          {
            mediaType: 'series',
            imdbId: 'tt9253284',
            title: 'Andor',
            season: 1,
            episode: 2,
            sourceUrl: 'https://cdn.example.com/s01e02.mkv',
            destinationBaseDir: moviesRoot,
            subtitles: [{ providerFileId: '9999', language: 'en' }],
          },
        ],
      }),
    });
    expect(batchRes.status).toBe(201);
    const batchBody = (await batchRes.json()) as {
      downloads: Array<{ id: number }>;
      subtitleWarnings?: Array<{ downloadId?: number; providerFileId: string }>;
    };
    expect(batchBody.downloads).toHaveLength(2);
    expect(batchBody.subtitleWarnings).toHaveLength(1);
    expect(batchBody.subtitleWarnings![0]!.downloadId).toBe(batchBody.downloads[1]!.id);
  });

  test('POST /api/requests/:id/fulfill stages subtitles only for successful dispatches, persists subtitleWarnings in idempotency_keys, and never re-stages on replay', async () => {
    const provider = new MockSubtitleProvider();
    provider.failFileIds.add('9999');
    const adapter = new FakeAdapter();
    adapter.failNextUrls.add('https://cdn.example.com/fail-ep2.mkv');

    const { runtime, adminCookie, userCookie } = await setupRuntime(provider, adapter);
    const { app, db } = runtime;

    // Create a 2-episode series request
    const createReq = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: userCookie },
      body: JSON.stringify({
        mediaType: 'series',
        imdbId: 'tt9253284',
        title: 'Andor',
        year: '2022',
        episodes: [
          { season: 1, episode: 1, title: 'Kassa' },
          { season: 1, episode: 2, title: 'That Would Be Me' },
        ],
      }),
    });
    expect(createReq.status).toBe(201);
    const created = (await createReq.json()) as {
      request: { id: number; items: Array<{ id: number }> };
    };
    const item1Id = created.request.items[0]!.id;
    const item2Id = created.request.items[1]!.id;

    // Reject subtitles on non-download disposition
    const badDispRes = await app.request(`/api/requests/${created.request.id}/fulfill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        dispositions: [
          {
            requestItemId: item1Id,
            action: 'external',
            subtitles: [{ providerFileId: '5001', language: 'en' }],
          },
        ],
      }),
    });
    expect(badDispRes.status).toBe(400);

    // Fulfill both items: item1 dispatches OK (1 ok sub + 1 failing sub -> warning), item2 fails dispatch (MUST NOT stage sub)
    const fulfillPayload = {
      dispositions: [
        {
          requestItemId: item1Id,
          action: 'download',
          stream: { url: 'https://cdn.example.com/ok-ep1.mkv' },
          destination: { dir: moviesRoot, useJellyfinNaming: true },
          subtitles: [
            { providerFileId: '6001', language: 'en' },
            { providerFileId: '9999', language: 'zh-cn' },
          ],
        },
        {
          requestItemId: item2Id,
          action: 'download',
          stream: { url: 'https://cdn.example.com/fail-ep2.mkv' },
          destination: { dir: moviesRoot, useJellyfinNaming: true },
          subtitles: [{ providerFileId: '6002', language: 'en' }],
        },
      ],
    };

    const fulfillRes1 = await app.request(`/api/requests/${created.request.id}/fulfill`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'Idempotency-Key': 'fulfill-sub-idem-1',
      },
      body: JSON.stringify(fulfillPayload),
    });
    expect(fulfillRes1.status).toBe(200);
    const body1 = (await fulfillRes1.json()) as {
      queuedDownloads: Array<{ id: number; status: string }>;
      subtitleWarnings?: Array<{ requestItemId?: number; providerFileId: string }>;
    };
    expect(body1.queuedDownloads).toHaveLength(2);
    expect(body1.queuedDownloads[0]!.status).toBe('downloading');
    expect(body1.queuedDownloads[1]!.status).toBe('failed');
    expect(body1.subtitleWarnings).toHaveLength(1);
    expect(body1.subtitleWarnings![0]!.requestItemId).toBe(item1Id);
    expect(body1.subtitleWarnings![0]!.providerFileId).toBe('9999');

    // Only item1's subtitles were attempted; item2's 6002 was NEVER fetched!
    expect(provider.downloadCalls).toEqual(['6001', '9999']);
    const stagedRows = db
      .query<DownloadSubtitleRow, []>('SELECT * FROM download_subtitles ORDER BY id ASC')
      .all();
    expect(stagedRows).toHaveLength(1);
    expect(stagedRows[0]!.provider_file_id).toBe('6001');

    // Idempotency replay MUST return identical subtitleWarnings and NEVER re-stage
    const fulfillRes2 = await app.request(`/api/requests/${created.request.id}/fulfill`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'Idempotency-Key': 'fulfill-sub-idem-1',
      },
      body: JSON.stringify(fulfillPayload),
    });
    expect(fulfillRes2.status).toBe(200);
    const body2 = (await fulfillRes2.json()) as typeof body1;
    expect(body2.subtitleWarnings).toEqual(body1.subtitleWarnings);
    expect(provider.downloadCalls).toEqual(['6001', '9999']);
  });
});
