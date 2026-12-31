import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SESSION_COOKIE_NAME } from '../src/auth';
import { loadConfig } from '../src/config';
import { createAppRuntime, type AppRuntime } from '../src/index';
import { getKnownSecrets, getRawSettings } from '../src/routes/settings';
import type { DownloaderAdapter, DownloadTaskStatus } from '../src/services/aria2';
import {
  FulfillmentProviderRegistry,
  computeTaskSpeedLimitBytes,
  formatBytesForAria2SpeedLimit,
  parseSpeedLimitToBytesPerSec,
} from '../src/services/providers/registry';
import type { FulfillmentProviderDefinition } from '../src/services/providers/types';

const runtimes: AppRuntime[] = [];

function makeFakeAdapter(): DownloaderAdapter {
  let counter = 0;
  const statuses = new Map<string, DownloadTaskStatus>();
  return {
    addUri: async () => {
      const gid = `gid-${++counter}`;
      statuses.set(gid, {
        gid,
        status: 'active',
        totalLength: 4096,
        completedLength: 512,
        downloadSpeed: 100,
        files: [],
      });
      return gid;
    },
    tellStatus: async (gid) => statuses.get(gid) ?? null,
    pause: async (gid) => {
      const s = statuses.get(gid);
      if (s) s.status = 'paused';
    },
    unpause: async (gid) => {
      const s = statuses.get(gid);
      if (s) s.status = 'active';
    },
    forceRemove: async (gid) => {
      statuses.delete(gid);
    },
    ping: async () => ({ ok: true, version: '1.37.0' }),
    changeGlobalOption: async () => {},
    changeOption: async () => {},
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

describe('T01: FulfillmentProviderRegistry, Dynamic Provider APIs, Bidirectional Sync, and PROVIDER_DISABLED', () => {
  let tempRoot: string;
  let mediaRoot: string;

  beforeEach(() => {
    tempRoot = realpathSync(mkdtempSync(path.join(tmpdir(), 'bro-watch-providers-')));
    mediaRoot = path.join(tempRoot, 'media');
    mkdirSync(mediaRoot, { recursive: true });
  });

  afterEach(() => {
    while (runtimes.length > 0) {
      runtimes.pop()?.close();
    }
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test('pure speed-limit parsing, formatting, and per-provider share math (D04, D10, V03)', () => {
    expect(parseSpeedLimitToBytesPerSec('0')).toBe(0);
    expect(parseSpeedLimitToBytesPerSec(null)).toBe(0);
    expect(parseSpeedLimitToBytesPerSec('bad')).toBe(0);
    expect(parseSpeedLimitToBytesPerSec('500K')).toBe(500 * 1024);
    expect(parseSpeedLimitToBytesPerSec('20m')).toBe(20 * 1024 * 1024);
    expect(parseSpeedLimitToBytesPerSec('1G')).toBe(1024 * 1024 * 1024);

    expect(formatBytesForAria2SpeedLimit(0)).toBe('0');
    expect(formatBytesForAria2SpeedLimit(20 * 1024 * 1024)).toBe('20M');
    expect(formatBytesForAria2SpeedLimit(500 * 1024)).toBe('500K');
    expect(formatBytesForAria2SpeedLimit(1024 * 1024 * 1024)).toBe('1024M');
    // Non-multiple of 1024 emits integer bytes (never fractional strings like 2.5M)
    expect(formatBytesForAria2SpeedLimit(Math.floor((20 * 1024 * 1024) / 3))).toBe('6990506');

    // 20M provider with 1 vs 2 active tasks
    expect(
      computeTaskSpeedLimitBytes({
        providerMaxSpeedBytes: 20 * 1024 * 1024,
        providerPerFileLimit: null,
        globalPerFileBytes: 0,
        activeCountForProvider: 1,
      }),
    ).toEqual({ limitBytes: 20 * 1024 * 1024, explicitUnlimited: false });

    expect(
      computeTaskSpeedLimitBytes({
        providerMaxSpeedBytes: 20 * 1024 * 1024,
        providerPerFileLimit: null,
        globalPerFileBytes: 0,
        activeCountForProvider: 2,
      }),
    ).toEqual({ limitBytes: 10 * 1024 * 1024, explicitUnlimited: false });

    // Clamped by inherited global per-file cap (5M < 10M share)
    expect(
      computeTaskSpeedLimitBytes({
        providerMaxSpeedBytes: 20 * 1024 * 1024,
        providerPerFileLimit: null,
        globalPerFileBytes: 5 * 1024 * 1024,
        activeCountForProvider: 2,
      }),
    ).toEqual({ limitBytes: 5 * 1024 * 1024, explicitUnlimited: false });

    // Explicit perFileSpeedLimit: '0' overrides non-zero global per-file cap (V03)
    expect(
      computeTaskSpeedLimitBytes({
        providerMaxSpeedBytes: 0,
        providerPerFileLimit: '0',
        globalPerFileBytes: 5 * 1024 * 1024,
        activeCountForProvider: 1,
      }),
    ).toEqual({ limitBytes: 0, explicitUnlimited: true });

    // Minimum floor of 1024 bytes/sec when dividing very small cap
    expect(
      computeTaskSpeedLimitBytes({
        providerMaxSpeedBytes: 1500,
        providerPerFileLimit: null,
        globalPerFileBytes: 0,
        activeCountForProvider: 4,
      }),
    ).toEqual({ limitBytes: 1024, explicitUnlimited: false });
  });

  test('GET /api/providers enforces RBAC and returns ordered built-in descriptors with schema metadata (R01, R02, V16)', async () => {
    const runtime = createAppRuntime({
      config: loadConfig({
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
        MEDIA_ROOTS: mediaRoot,
      }),
      dbPath: ':memory:',
      downloaderAdapter: makeFakeAdapter(),
    });
    runtimes.push(runtime);
    const { app } = runtime;
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'viewer', password: 'ViewerPassword123!', role: 'user' }),
    });
    const userCookie = await loginAs(app, 'viewer', 'ViewerPassword123!');

    expect((await app.request('/api/providers')).status).toBe(401);
    expect((await app.request('/api/providers', { headers: { Cookie: userCookie } })).status).toBe(
      403,
    );

    const res = await app.request('/api/providers', { headers: { Cookie: adminCookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      providers: Array<{
        id: string;
        order: number;
        enabled: boolean;
        configured: boolean;
        showBadge: boolean;
        uiKind: string;
        retryStrategy: string;
        supportsTest: boolean;
        endpoints: { browse?: string | null; probe?: string | null; test?: string | null };
        configSchema: Array<{
          key: string;
          type: string;
          sensitive?: boolean;
          requiredWhenEnabled?: boolean;
          requiredForTest?: boolean;
          maxLength?: number;
        }>;
        config: Record<string, unknown>;
        secretFields: Record<string, { hasValue: boolean; hint?: string | null }>;
        downloadLimits: {
          maxConcurrentDownloads: number | null;
          maxSpeedLimit: string | null;
          perFileSpeedLimit: string | null;
          split: number | null;
        };
      }>;
      globalLimits: {
        maxConcurrentDownloads: number;
        downloadSpeedLimit: string;
        downloadPerFileSpeedLimit: string;
        downloadSplit: number;
      };
    };

    expect(body.providers.map((p) => p.id)).toEqual(['aiostreams', 'openlist', 'direct_url']);
    expect(body.providers.every((p) => p.showBadge === true)).toBe(true);

    const [aio, ol, direct] = body.providers;
    expect(aio).toMatchObject({
      id: 'aiostreams',
      enabled: true,
      configured: false,
      uiKind: 'stream_search',
      retryStrategy: 'auto_refetch_stream',
      supportsTest: true,
      endpoints: { browse: null, probe: null, test: '/api/providers/aiostreams/test' },
    });
    const manifestField = aio!.configSchema.find((f) => f.key === 'manifestUrl');
    expect(manifestField).toMatchObject({
      type: 'url',
      sensitive: true,
      requiredWhenEnabled: true,
      requiredForTest: true,
      maxLength: 2048,
    });
    expect(aio!.config).toEqual({ cachedOnlyDefault: true });
    expect(aio!.secretFields).toEqual({ manifestUrl: { hasValue: false, hint: null } });

    expect(ol).toMatchObject({
      id: 'openlist',
      enabled: false,
      configured: false,
      uiKind: 'remote_browser',
      retryStrategy: 'auto_resolve_ref',
      supportsTest: true,
      endpoints: {
        browse: '/api/providers/openlist/list',
        probe: null,
        test: '/api/providers/openlist/test',
      },
    });
    expect(direct).toMatchObject({
      id: 'direct_url',
      enabled: true,
      configured: true,
      uiKind: 'url_paste',
      retryStrategy: 'fresh_url_required',
      supportsTest: false,
      endpoints: { browse: null, probe: '/api/external/probe-urls', test: null },
    });

    expect(body.globalLimits).toEqual({
      maxConcurrentDownloads: 3,
      downloadSpeedLimit: '0',
      downloadPerFileSpeedLimit: '0',
      downloadSplit: 16,
    });
  });

  test('PUT /api/providers/:id validates, redacts secrets via providerSecrets.*, and bidirectionally syncs legacy /api/settings (R02, R03, V07, V08)', async () => {
    const runtime = createAppRuntime({
      config: loadConfig({
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
        MEDIA_ROOTS: mediaRoot,
      }),
      dbPath: ':memory:',
      downloaderAdapter: makeFakeAdapter(),
    });
    runtimes.push(runtime);
    const { app, db } = runtime;
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    // Unknown provider -> 404
    expect(
      (
        await app.request('/api/providers/nonexistent', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ enabled: true }),
        })
      ).status,
    ).toBe(404);

    // Invalid config key, invalid speed string, simultaneous secret + clearSecrets -> 400
    expect(
      (
        await app.request('/api/providers/openlist', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ config: { unknownKey: 'x' } }),
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await app.request('/api/providers/openlist', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ downloadLimits: { maxSpeedLimit: '2.5M' } }),
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await app.request('/api/providers/aiostreams', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({
            config: { manifestUrl: 'https://addon.example/secret/manifest.json' },
            clearSecrets: ['manifestUrl'],
          }),
        })
      ).status,
    ).toBe(400);

    // Update aiostreams via /api/providers/aiostreams -> syncs to legacy /api/settings
    const aioSecret = 'https://addon.example.com/secret-token-xyz/manifest.json';
    const putAio = await app.request('/api/providers/aiostreams', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        enabled: true,
        config: { manifestUrl: aioSecret, cachedOnlyDefault: false },
        downloadLimits: {
          maxConcurrentDownloads: 2,
          maxSpeedLimit: '20m',
          perFileSpeedLimit: '0',
          split: 8,
        },
      }),
    });
    expect(putAio.status).toBe(200);
    const putAioText = await putAio.text();
    expect(putAioText).not.toContain('secret-token-xyz');
    const putAioBody = JSON.parse(putAioText) as {
      provider: {
        configured: boolean;
        secretFields: { manifestUrl: { hasValue: boolean; hint: string | null } };
        downloadLimits: {
          maxConcurrentDownloads: number | null;
          maxSpeedLimit: string | null;
          perFileSpeedLimit: string | null;
          split: number | null;
        };
      };
    };
    expect(putAioBody.provider.configured).toBe(true);
    expect(putAioBody.provider.secretFields.manifestUrl).toEqual({
      hasValue: true,
      hint: 'addon.example.com',
    });
    expect(putAioBody.provider.downloadLimits).toEqual({
      maxConcurrentDownloads: 2,
      maxSpeedLimit: '20M',
      perFileSpeedLimit: '0',
      split: 8,
    });

    // Legacy GET /api/settings reflects update
    const legacySettings = (
      (await (await app.request('/api/settings', { headers: { Cookie: adminCookie } })).json()) as {
        settings: {
          hasAIOStreamsUrl: boolean;
          aiostreamsHostHint: string | null;
          cachedOnlyDefault: boolean;
        };
      }
    ).settings;
    expect(legacySettings.hasAIOStreamsUrl).toBe(true);
    expect(legacySettings.aiostreamsHostHint).toBe('addon.example.com');
    expect(legacySettings.cachedOnlyDefault).toBe(false);
    expect(getKnownSecrets(db)).toContain(aioSecret);

    // Disable aiostreams via /api/providers/aiostreams
    const disableAio = await app.request('/api/providers/aiostreams', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ enabled: false }),
    });
    expect(disableAio.status).toBe(200);

    // V08: Legacy PUT /api/settings with empty manifestUrl or unrelated keys MUST NOT re-enable aiostreams!
    const unrelatedPut = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        aiostreamsManifestUrl: '',
        maxConcurrentDownloads: 4,
      }),
    });
    expect(unrelatedPut.status).toBe(200);
    expect(runtime.providerRegistry.isEnabled(db, 'aiostreams')).toBe(false);
    expect(getRawSettings(db).aiostreamsManifestUrl).toBe(aioSecret);

    // V08: Legacy PUT /api/settings with a NON-EMPTY manifestUrl DOES re-enable aiostreams
    const newManifest = 'https://addon2.example.com/fresh-secret/manifest.json';
    const reenablePut = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ aiostreamsManifestUrl: newManifest }),
    });
    expect(reenablePut.status).toBe(200);
    expect(runtime.providerRegistry.isEnabled(db, 'aiostreams')).toBe(true);
    expect(getRawSettings(db).aiostreamsManifestUrl).toBe(newManifest);

    // Legacy OpenList update syncs to /api/providers/openlist and vice versa
    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        openlistEnabled: true,
        openlistUrl: 'http://openlist.local:5244/',
        openlistToken: 'ol-legacy-token',
        openlistDownloadMode: 'direct',
      }),
    });
    const olDto = runtime.providerRegistry.toDTO(db, 'openlist');
    expect(olDto.enabled).toBe(true);
    expect(olDto.configured).toBe(true);
    expect(olDto.config).toEqual({
      url: 'http://openlist.local:5244',
      downloadMode: 'direct',
    });
    expect(olDto.secretFields).toEqual({ token: { hasValue: true, hint: null } });

    // Clear secret via /api/providers/openlist -> syncs to legacy settings
    await app.request('/api/providers/openlist', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ clearSecrets: ['token'], config: { downloadMode: 'proxy' } }),
    });
    expect(getRawSettings(db).openlistToken).toBeNull();
    expect(getRawSettings(db).openlistDownloadMode).toBe('proxy');
  });

  test('POST /api/providers/:id/test always returns HTTP 200 for upstream/config errors and redacts secrets (R02, V16)', async () => {
    const fetchFn: typeof fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('good-manifest')) {
        return new Response(
          JSON.stringify({
            id: 'org.aio.test',
            name: 'AIO Test Addon',
            version: '1.2.3',
            resources: ['stream'],
            types: ['movie', 'series'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('bad-manifest')) {
        return new Response('Upstream exploded with super-secret-key-42', { status: 500 });
      }
      if (url.endsWith('/api/fs/list')) {
        return new Response(
          JSON.stringify({
            code: 200,
            message: 'success',
            data: { total: 1, content: [{ name: 'quark', is_dir: true, size: 0 }] },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const runtime = createAppRuntime({
      config: loadConfig({
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
        MEDIA_ROOTS: mediaRoot,
      }),
      dbPath: ':memory:',
      downloaderAdapter: makeFakeAdapter(),
      fetchFn,
      openlistFetch: fetchFn,
    });
    runtimes.push(runtime);
    const { app } = runtime;
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    // Unknown provider -> 404
    expect(
      (
        await app.request('/api/providers/unknown/test', {
          method: 'POST',
          headers: { Cookie: adminCookie },
        })
      ).status,
    ).toBe(404);

    // Unsupported provider (direct_url) -> HTTP 200 { ok: false, error }
    const directTest = await app.request('/api/providers/direct_url/test', {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    expect(directTest.status).toBe(200);
    expect(((await directTest.json()) as { ok: boolean }).ok).toBe(false);

    // Unconfigured AIOStreams -> HTTP 200 { ok: false, error }
    const uncfgAio = await app.request('/api/providers/aiostreams/test', {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    expect(uncfgAio.status).toBe(200);
    expect(((await uncfgAio.json()) as { ok: boolean }).ok).toBe(false);

    // Upstream failure -> HTTP 200 { ok: false, error } with secret redacted
    const badAio = await app.request('/api/providers/aiostreams/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        config: {
          manifestUrl: 'https://addon.example/bad-manifest/super-secret-key-42/manifest.json',
        },
      }),
    });
    expect(badAio.status).toBe(200);
    const badAioBody = (await badAio.json()) as { ok: boolean; error?: string };
    expect(badAioBody.ok).toBe(false);
    expect(badAioBody.error).not.toContain('super-secret-key-42');

    // Successful AIOStreams draft test -> normalized details[]
    const goodAio = await app.request('/api/providers/aiostreams/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        config: { manifestUrl: 'https://addon.example/good-manifest/manifest.json' },
      }),
    });
    expect(goodAio.status).toBe(200);
    const goodAioBody = (await goodAio.json()) as {
      ok: boolean;
      details?: Array<{ label: string; value: string }>;
    };
    expect(goodAioBody.ok).toBe(true);
    expect(goodAioBody.details).toContainEqual({ label: 'Addon Name', value: 'AIO Test Addon' });
    expect(goodAioBody.details).toContainEqual({ label: 'Version', value: '1.2.3' });

    // Successful OpenList draft test -> normalized items[]
    const goodOl = await app.request('/api/providers/openlist/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        config: { url: 'http://openlist.local:5244', token: 'draft-tok' },
      }),
    });
    expect(goodOl.status).toBe(200);
    const goodOlBody = (await goodOl.json()) as {
      ok: boolean;
      items?: Array<{ name: string; path: string }>;
    };
    expect(goodOlBody.ok).toBe(true);
    expect(goodOlBody.items).toEqual([{ name: 'quark', path: '/quark' }]);
  });

  test('PROVIDER_DISABLED enforcement across streams, browse, probe, external subtitles, enqueue, fulfill, and retry while preserving legacy NOT_CONFIGURED (R04, V02, V06)', async () => {
    const runtime = createAppRuntime({
      config: loadConfig({
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
        MEDIA_ROOTS: mediaRoot,
      }),
      dbPath: ':memory:',
      downloaderAdapter: makeFakeAdapter(),
    });
    runtimes.push(runtime);
    const { app, db, requestsService } = runtime;
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    // V02: Fresh unconfigured DB returns legacy NOT_CONFIGURED / OPENLIST_NOT_CONFIGURED
    const uncfgStream = await app.request('/api/streams/movie/tt1375666', {
      headers: { Cookie: adminCookie },
    });
    expect(uncfgStream.status).toBe(400);
    expect(((await uncfgStream.json()) as { code: string }).code).toBe('NOT_CONFIGURED');

    const uncfgOl = await app.request('/api/openlist/list', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ path: '/' }),
    });
    expect(uncfgOl.status).toBe(400);
    expect(((await uncfgOl.json()) as { code: string }).code).toBe('OPENLIST_NOT_CONFIGURED');

    // Configure OpenList and AIOStreams, then create a failed direct_url download before disabling
    await app.request('/api/providers/openlist', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ enabled: true, config: { url: 'http://openlist.local:5244' } }),
    });
    await app.request('/api/providers/aiostreams', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        enabled: true,
        config: { manifestUrl: 'https://addon.example/tok/manifest.json' },
      }),
    });

    const dlRes = await app.request('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt1375666',
        title: 'Inception',
        sourceProvider: 'direct_url',
        sourceUrl: 'https://cdn.example/inception.mkv',
        destinationBaseDir: mediaRoot,
      }),
    });
    expect(dlRes.status).toBe(201);
    const dlId = ((await dlRes.json()) as { download: { id: number } }).download.id;
    db.query("UPDATE downloads SET status = 'failed' WHERE id = ?").run(dlId);

    // Disable all 3 providers
    for (const pid of ['aiostreams', 'openlist', 'direct_url']) {
      const dis = await app.request(`/api/providers/${pid}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ enabled: false }),
      });
      expect(dis.status).toBe(200);
    }

    // Stream search + batch-match -> 400 PROVIDER_DISABLED
    const disStream = await app.request('/api/streams/movie/tt1375666', {
      headers: { Cookie: adminCookie },
    });
    expect(disStream.status).toBe(400);
    expect(((await disStream.json()) as { code: string }).code).toBe('PROVIDER_DISABLED');

    const disBatch = await app.request('/api/streams/batch-match', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        imdbId: 'tt1375666',
        season: 1,
        anchorEpisode: 1,
        anchorFingerprint: {},
        targetEpisodes: [1],
      }),
    });
    expect(disBatch.status).toBe(400);
    expect(((await disBatch.json()) as { code: string }).code).toBe('PROVIDER_DISABLED');

    // Directory browse (both generic & legacy alias) -> 400 PROVIDER_DISABLED
    const disBrowseNew = await app.request('/api/providers/openlist/list', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ path: '/' }),
    });
    expect(disBrowseNew.status).toBe(400);
    expect(((await disBrowseNew.json()) as { code: string }).code).toBe('PROVIDER_DISABLED');

    const disBrowseLegacy = await app.request('/api/openlist/list', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ path: '/' }),
    });
    expect(disBrowseLegacy.status).toBe(400);
    expect(((await disBrowseLegacy.json()) as { code: string }).code).toBe('PROVIDER_DISABLED');

    // URL probe -> 400 PROVIDER_DISABLED
    const disProbe = await app.request('/api/external/probe-urls', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ items: [{ id: '1', url: 'https://cdn.example/a.mkv' }] }),
    });
    expect(disProbe.status).toBe(400);
    expect(((await disProbe.json()) as { code: string }).code).toBe('PROVIDER_DISABLED');

    // Standalone external subtitles -> 400 PROVIDER_DISABLED (V06)
    const disExtSubUrl = await app.request('/api/external/subtitles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt1375666',
        title: 'Inception',
        destinationBaseDir: mediaRoot,
        items: [{ language: 'en', sourceUrl: 'https://cdn.example/a.srt' }],
      }),
    });
    expect(disExtSubUrl.status).toBe(400);
    expect(((await disExtSubUrl.json()) as { code: string }).code).toBe('PROVIDER_DISABLED');

    const disExtSubOl = await app.request('/api/external/subtitles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt1375666',
        title: 'Inception',
        destinationBaseDir: mediaRoot,
        items: [{ language: 'en', sourceRef: { kind: 'openlist', path: '/quark/a.srt' } }],
      }),
    });
    expect(disExtSubOl.status).toBe(400);
    expect(((await disExtSubOl.json()) as { code: string }).code).toBe('PROVIDER_DISABLED');

    // Enqueue -> 400 PROVIDER_DISABLED
    const disEnqueue = await app.request('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt1375666',
        title: 'Inception',
        sourceRef: { kind: 'openlist', path: '/quark/a.mkv' },
        destinationBaseDir: mediaRoot,
      }),
    });
    expect(disEnqueue.status).toBe(400);
    expect(((await disEnqueue.json()) as { code: string }).code).toBe('PROVIDER_DISABLED');

    // Retry -> 400 PROVIDER_DISABLED
    const disRetry = await app.request(`/api/downloads/${dlId}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ url: 'https://cdn.example/inception-v2.mkv' }),
    });
    expect(disRetry.status).toBe(400);
    expect(((await disRetry.json()) as { code: string }).code).toBe('PROVIDER_DISABLED');

    // Request fulfill -> 400 PROVIDER_DISABLED
    const admin = db
      .query<{ id: number; username: string; role: 'admin' }, [string]>(
        'SELECT id, username, role FROM users WHERE username = ?',
      )
      .get('admin')!;
    const reqCreated = await requestsService.createRequest(admin, {
      mediaType: 'movie',
      imdbId: 'tt0816692',
      title: 'Interstellar',
    });
    const reqId = reqCreated.body.request!.id;
    const itemId = reqCreated.body.request!.items[0]!.id;

    const disFulfill = await app.request(`/api/requests/${reqId}/fulfill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        dispositions: [
          {
            requestItemId: itemId,
            action: 'download',
            stream: { sourceProvider: 'aiostreams', url: 'https://cdn.example/interstellar.mkv' },
            destination: { dir: mediaRoot },
          },
        ],
      }),
    });
    expect(disFulfill.status).toBe(400);
    expect(((await disFulfill.json()) as { code: string }).code).toBe('PROVIDER_DISABLED');
  });

  test('synthetic 4th provider (webdav) works end-to-end across settings, redaction, browse, enqueue, subtitles, filter, retry, and startup recovery (R01, R07, V06, V07, V08)', async () => {
    const registry = new FulfillmentProviderRegistry();
    const resolvedPaths: string[] = [];

    const webdavProvider: FulfillmentProviderDefinition = {
      id: 'webdav',
      displayName: 'WebDAV Server',
      shortLabel: 'WebDAV',
      description: 'Custom WebDAV storage',
      icon: 'folder',
      accentToken: 'indigo',
      showBadge: true,
      order: 40,
      uiKind: 'remote_browser',
      retryStrategy: 'auto_resolve_ref',
      supportsTest: true,
      endpoints: {
        browse: '/api/providers/webdav/list',
        probe: null,
        test: '/api/providers/webdav/test',
      },
      configSchema: [
        { key: 'url', label: 'WebDAV URL', type: 'url', requiredWhenEnabled: true },
        { key: 'password', label: 'Password', type: 'secret', sensitive: true },
      ],
      defaultEnabled: false,
      defaultSkipRedirectResolve: true,
      hostPacingKey: () => 'webdav',
      normalizeSourceRef: (rawRef) => ({
        sourceRef: { kind: 'webdav', path: rawRef.path.trim() },
        redactedUrl: `webdav:${rawRef.path.trim()}`,
        defaultFilename: path.posix.basename(rawRef.path.trim()) || null,
        persistedPath: rawRef.path.trim(),
      }),
      buildStartupPendingSourceRef: (prov) =>
        prov.sourceRefPath ? { kind: 'webdav', path: prov.sourceRefPath } : null,
      buildRetrySourceRef: (prov) =>
        prov.sourceRefPath
          ? {
              sourceRef: { kind: 'webdav', path: prov.sourceRefPath },
              redactedUrl: `webdav:${prov.sourceRefPath}`,
            }
          : null,
      resolveRef: async (ref) => {
        resolvedPaths.push(ref.path);
        return {
          url: `https://webdav.example.com${ref.path}`,
          headers: { Authorization: 'Basic dGVzdDpzZWNyZXQ=' },
          expectedBytes: 4096,
          filename: path.posix.basename(ref.path),
        };
      },
      browse: async (input) => ({
        path: input.path,
        parentPath: null,
        total: 1,
        entries: [
          {
            name: 'demo.mkv',
            path: '/movies/demo.mkv',
            isDir: false,
            sizeBytes: 4096,
            modifiedAt: null,
            extension: '.mkv',
            detectedRole: 'video',
          },
        ],
      }),
      testConnection: async () => ({
        ok: true,
        message: 'Connected to WebDAV',
        details: [{ label: 'Protocol', value: 'WebDAV' }],
      }),
    };
    registry.register(webdavProvider);

    const subFetch: typeof fetch = (async () =>
      new Response('1\n00:00:01,000 --> 00:00:02,000\nWebDAV Sub\n', {
        status: 200,
      })) as unknown as typeof fetch;

    const runtime = createAppRuntime({
      config: loadConfig({
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
        MEDIA_ROOTS: mediaRoot,
      }),
      dbPath: ':memory:',
      downloaderAdapter: makeFakeAdapter(),
      providerRegistry: registry,
      externalSubtitleFetch: subFetch,
    });
    runtimes.push(runtime);
    const { app, db, downloadManager } = runtime;
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    // Enable and configure webdav with a secret password
    const putRes = await app.request('/api/providers/webdav', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        enabled: true,
        config: { url: 'https://webdav.example.com', password: 'webdav-super-secret-999' },
      }),
    });
    expect(putRes.status).toBe(200);
    expect(await putRes.text()).not.toContain('webdav-super-secret-999');

    // V07: getKnownSecrets(db) automatically includes webdav's secret from providerSecrets.webdav!
    expect(getKnownSecrets(db)).toContain('webdav-super-secret-999');

    // Browse via generic /api/providers/webdav/list
    const listRes = await app.request('/api/providers/webdav/list', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ path: '/' }),
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { entries: Array<{ name: string }> };
    expect(listBody.entries[0]?.name).toBe('demo.mkv');

    // Enqueue via sourceRef: { kind: 'webdav', path: '/movies/demo.mkv' }
    const enqRes = await app.request('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt1234567',
        title: 'WebDAV Demo',
        sourceRef: { kind: 'webdav', path: '/movies/demo.mkv' },
        destinationBaseDir: mediaRoot,
      }),
    });
    expect(enqRes.status).toBe(201);
    const enqBody = (await enqRes.json()) as {
      download: { id: number; sourceProvider: string; sourceUrlRedacted: string; status: string };
    };
    expect(enqBody.download.sourceProvider).toBe('webdav');
    expect(enqBody.download.sourceUrlRedacted).toBe('webdav:/movies/demo.mkv');
    expect(enqBody.download.status).toBe('downloading');
    expect(resolvedPaths).toEqual(['/movies/demo.mkv']);

    // Filter via GET /api/downloads?sourceProvider=webdav
    const filterRes = await app.request('/api/downloads?sourceProvider=webdav', {
      headers: { Cookie: adminCookie },
    });
    expect(filterRes.status).toBe(200);
    const filterBody = (await filterRes.json()) as {
      downloads: Array<{ id: number; sourceProvider: string }>;
      pagination: { total: number };
    };
    expect(filterBody.pagination.total).toBe(1);
    expect(filterBody.downloads[0]?.sourceProvider).toBe('webdav');

    // Standalone subtitle via webdav sourceRef (V06)
    const subRes = await app.request('/api/external/subtitles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt1234567',
        title: 'WebDAV Demo',
        destinationBaseDir: mediaRoot,
        items: [{ language: 'en', sourceRef: { kind: 'webdav', path: '/movies/demo.en.srt' } }],
      }),
    });
    expect(subRes.status).toBe(200);
    const subBody = (await subRes.json()) as { results: Array<{ status: string }> };
    expect(subBody.results[0]?.status).toBe('saved');

    // Lazy retry via registry buildRetrySourceRef
    db.query("UPDATE downloads SET status = 'failed', aria2_gid = NULL WHERE id = ?").run(
      enqBody.download.id,
    );
    const retryRes = await app.request(`/api/downloads/${enqBody.download.id}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({}),
    });
    expect(retryRes.status).toBe(200);
    expect(resolvedPaths).toContain('/movies/demo.mkv');

    // Startup recovery for undispatched webdav row
    const durable = downloadManager.createDownloadRecordInTx({
      mediaType: 'movie',
      imdbId: 'tt7654321',
      title: 'WebDAV Restart',
      sourceRef: { kind: 'webdav', path: '/movies/restart.mkv' },
      destinationBaseDir: mediaRoot,
    });
    const rec = await downloadManager.reconcileOnStartup();
    expect(rec.failed).toBe(0);
    expect(downloadManager.getDownload(durable.download.id)?.aria2Gid).not.toBeNull();
    expect(resolvedPaths).toContain('/movies/restart.mkv');
  });
});
