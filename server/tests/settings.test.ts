import { afterEach, describe, expect, test } from 'bun:test';
import { loadConfig } from '../src/config';
import { SESSION_COOKIE_NAME } from '../src/auth';
import { createAppRuntime, type AppRuntime } from '../src/index';
import { getRawSettings } from '../src/routes/settings';

const runtimes: AppRuntime[] = [];

function makeRuntime(): AppRuntime {
  const runtime = createAppRuntime({
    config: loadConfig({
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'AdminPassword123!',
    }),
    dbPath: ':memory:',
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

describe('Admin Write-Only Settings API', () => {
  test('enforces 401 unauthenticated and 403 for normal users', async () => {
    const { app } = makeRuntime();
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'viewer', password: 'ViewerPassword123!', role: 'user' }),
    });
    const userCookie = await loginAs(app, 'viewer', 'ViewerPassword123!');

    expect((await app.request('/api/settings')).status).toBe(401);
    expect((await app.request('/api/settings', { headers: { Cookie: userCookie } })).status).toBe(403);
    expect(
      (
        await app.request('/api/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: userCookie },
          body: JSON.stringify({ cachedOnlyDefault: false }),
        })
      ).status,
    ).toBe(403);
  });

  test('write-only secrets are never returned over HTTP, preserved on blank/omitted PUT, and clearable explicitly', async () => {
    const { app, db } = makeRuntime();
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    // Initial defaults
    const initialRes = await app.request('/api/settings', {
      headers: { Cookie: adminCookie },
    });
    expect(initialRes.status).toBe(200);
    const initialBody = (await initialRes.json()) as {
      settings: {
        hasAIOStreamsUrl: boolean;
        aiostreamsHostHint: string | null;
        hasJellyfinApiKey: boolean;
        jellyfinEnabled: boolean;
        jellyfinNamingEnabled: boolean;
        cachedOnlyDefault: boolean;
      };
    };
    expect(initialBody.settings.hasAIOStreamsUrl).toBe(false);
    expect(initialBody.settings.aiostreamsHostHint).toBeNull();
    expect(initialBody.settings.hasJellyfinApiKey).toBe(false);
    expect(initialBody.settings.jellyfinEnabled).toBe(false);
    expect(initialBody.settings.jellyfinNamingEnabled).toBe(true);
    expect(initialBody.settings.cachedOnlyDefault).toBe(true);

    const secretManifest = 'https://addon.example.com/ultra-secret-config-token/manifest.json';
    const secretJellyfinKey = 'jf_secret_api_key_abc123';

    // Save secrets and non-secret settings
    const putRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        aiostreamsManifestUrl: secretManifest,
        jellyfinEnabled: true,
        jellyfinUrl: 'http://192.168.1.20:8096',
        jellyfinApiKey: secretJellyfinKey,
        jellyfinNamingEnabled: true,
        libraryRoots: [
          {
            id: 'movies',
            label: 'Movies',
            containerPath: '/media/movies',
            jellyfinPath: '/data/movies',
          },
          {
            id: 'tv',
            label: 'TV Shows',
            containerPath: '/media/tv',
            jellyfinPath: '/data/tv',
          },
        ],
        maxConcurrentDownloads: 4,
        downloadSplit: 8,
        downloadSpeedLimit: '25M',
        downloadPerFileSpeedLimit: '10M',
        cachedOnlyDefault: false,
      }),
    });
    expect(putRes.status).toBe(200);
    const putText = await putRes.text();
    expect(putText).not.toContain(secretManifest);
    expect(putText).not.toContain('ultra-secret-config-token');
    expect(putText).not.toContain(secretJellyfinKey);

    // GET never leaks raw secrets and shows host hint + booleans
    const getRes = await app.request('/api/settings', {
      headers: { Cookie: adminCookie },
    });
    expect(getRes.status).toBe(200);
    const getText = await getRes.text();
    expect(getText).not.toContain(secretManifest);
    expect(getText).not.toContain('ultra-secret-config-token');
    expect(getText).not.toContain(secretJellyfinKey);

    const parsed = JSON.parse(getText) as {
      settings: {
        hasAIOStreamsUrl: boolean;
        aiostreamsHostHint: string | null;
        hasJellyfinApiKey: boolean;
        jellyfinEnabled: boolean;
        jellyfinUrl: string | null;
        libraryRoots: Array<{ id: string; containerPath: string; jellyfinPath?: string }>;
        maxConcurrentDownloads: number;
        downloadSplit: number;
        downloadSpeedLimit: string;
        downloadPerFileSpeedLimit: string;
        cachedOnlyDefault: boolean;
      };
    };
    expect(parsed.settings.hasAIOStreamsUrl).toBe(true);
    expect(parsed.settings.aiostreamsHostHint).toBe('addon.example.com');
    expect(parsed.settings.hasJellyfinApiKey).toBe(true);
    expect(parsed.settings.jellyfinEnabled).toBe(true);
    expect(parsed.settings.jellyfinUrl).toBe('http://192.168.1.20:8096');
    expect(parsed.settings.libraryRoots).toHaveLength(2);
    expect(parsed.settings.maxConcurrentDownloads).toBe(4);
    expect(parsed.settings.downloadSplit).toBe(8);
    expect(parsed.settings.downloadSpeedLimit).toBe('25M');
    expect(parsed.settings.downloadPerFileSpeedLimit).toBe('10M');
    expect(parsed.settings.cachedOnlyDefault).toBe(false);

    // Server-side internal getRawSettings returns actual stored secrets
    const raw = getRawSettings(db);
    expect(raw.aiostreamsManifestUrl).toBe(secretManifest);
    expect(raw.jellyfinApiKey).toBe(secretJellyfinKey);

    // PUT with omitted or empty secret fields preserves existing secrets
    const preserveRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        aiostreamsManifestUrl: '',
        jellyfinApiKey: '',
        maxConcurrentDownloads: 2,
      }),
    });
    expect(preserveRes.status).toBe(200);
    const rawAfterPreserve = getRawSettings(db);
    expect(rawAfterPreserve.aiostreamsManifestUrl).toBe(secretManifest);
    expect(rawAfterPreserve.jellyfinApiKey).toBe(secretJellyfinKey);
    expect(rawAfterPreserve.maxConcurrentDownloads).toBe(2);

    // Explicit clear booleans clear stored secrets
    const clearRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        clearAIOStreamsUrl: true,
        clearJellyfinApiKey: true,
      }),
    });
    expect(clearRes.status).toBe(200);
    const rawAfterClear = getRawSettings(db);
    expect(rawAfterClear.aiostreamsManifestUrl).toBeNull();
    expect(rawAfterClear.jellyfinApiKey).toBeNull();
  });

  test('validates settings payload strictly with Zod', async () => {
    const { app } = makeRuntime();
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    const badManifest = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ aiostreamsManifestUrl: 'ftp://invalid.example.com/manifest.json' }),
    });
    expect(badManifest.status).toBe(400);

    const badSpeed = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ downloadSpeedLimit: 'fast-please' }),
    });
    expect(badSpeed.status).toBe(400);

    const duplicateRootIds = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        libraryRoots: [
          { id: 'dup', label: 'A', containerPath: '/media/a' },
          { id: 'dup', label: 'B', containerPath: '/media/b' },
        ],
      }),
    });
    expect(duplicateRootIds.status).toBe(400);

    const nullSecret = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ aiostreamsManifestUrl: null }),
    });
    expect(nullSecret.status).toBe(400);

    const emptyExcludedLib = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ jellyfinExcludedLibraryIds: ['   '] }),
    });
    expect(emptyExcludedLib.status).toBe(400);

    const emptyExcludedTag = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ jellyfinExcludedTags: [''] }),
    });
    expect(emptyExcludedTag.status).toBe(400);
  });

  test('persists, normalizes, and round-trips jellyfinExcludedLibraryIds and jellyfinExcludedTags', async () => {
    const { app, db } = makeRuntime();
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    // Defaults are empty arrays
    const initRes = await app.request('/api/settings', { headers: { Cookie: adminCookie } });
    expect(initRes.status).toBe(200);
    const initBody = (await initRes.json()) as {
      settings: {
        jellyfinExcludedLibraryIds: string[];
        jellyfinExcludedTags: string[];
      };
    };
    expect(initBody.settings.jellyfinExcludedLibraryIds).toEqual([]);
    expect(initBody.settings.jellyfinExcludedTags).toEqual([]);

    // Trims, deduplicates, and normalizes tags to lowercase
    const putRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        jellyfinExcludedLibraryIds: [' lib-private ', 'lib-archive', 'lib-private'],
        jellyfinExcludedTags: [' Private ', 'HIDDEN', 'private', 'Kids-Only '],
      }),
    });
    expect(putRes.status).toBe(200);
    const putBody = (await putRes.json()) as {
      settings: {
        jellyfinExcludedLibraryIds: string[];
        jellyfinExcludedTags: string[];
      };
    };
    expect(putBody.settings.jellyfinExcludedLibraryIds).toEqual(['lib-private', 'lib-archive']);
    expect(putBody.settings.jellyfinExcludedTags).toEqual(['private', 'hidden', 'kids-only']);

    // Persisted in DB and preserved across unrelated PUT updates
    const unrelatedRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ maxConcurrentDownloads: 5 }),
    });
    expect(unrelatedRes.status).toBe(200);

    const getRes = await app.request('/api/settings', { headers: { Cookie: adminCookie } });
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as {
      settings: {
        jellyfinExcludedLibraryIds: string[];
        jellyfinExcludedTags: string[];
        maxConcurrentDownloads: number;
      };
    };
    expect(getBody.settings.jellyfinExcludedLibraryIds).toEqual(['lib-private', 'lib-archive']);
    expect(getBody.settings.jellyfinExcludedTags).toEqual(['private', 'hidden', 'kids-only']);
    expect(getBody.settings.maxConcurrentDownloads).toBe(5);

    const raw = getRawSettings(db);
    expect(raw.jellyfinExcludedLibraryIds).toEqual(['lib-private', 'lib-archive']);
    expect(raw.jellyfinExcludedTags).toEqual(['private', 'hidden', 'kids-only']);

    // Explicit empty arrays clear exclusions
    const clearRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        jellyfinExcludedLibraryIds: [],
        jellyfinExcludedTags: [],
      }),
    });
    expect(clearRes.status).toBe(200);
    expect(getRawSettings(db).jellyfinExcludedLibraryIds).toEqual([]);
    expect(getRawSettings(db).jellyfinExcludedTags).toEqual([]);
  });

  test('persists and validates creditsEnabled, defaultDailyCredits, and serverTimezone', async () => {
    const { app, db } = makeRuntime();
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    const initRes = await app.request('/api/settings', { headers: { Cookie: adminCookie } });
    expect(initRes.status).toBe(200);
    const initBody = (await initRes.json()) as {
      settings: {
        creditsEnabled: boolean;
        defaultDailyCredits: number;
        serverTimezone: string;
      };
    };
    expect(initBody.settings.creditsEnabled).toBe(true);
    expect(initBody.settings.defaultDailyCredits).toBe(5);
    expect(initBody.settings.serverTimezone).toBe('UTC');

    const updateRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        creditsEnabled: false,
        defaultDailyCredits: 0,
        serverTimezone: 'America/New_York',
      }),
    });
    expect(updateRes.status).toBe(200);
    const updatedBody = (await updateRes.json()) as {
      settings: {
        creditsEnabled: boolean;
        defaultDailyCredits: number;
        serverTimezone: string;
      };
    };
    expect(updatedBody.settings.creditsEnabled).toBe(false);
    expect(updatedBody.settings.defaultDailyCredits).toBe(0);
    expect(updatedBody.settings.serverTimezone).toBe('America/New_York');

    const raw = getRawSettings(db);
    expect(raw.creditsEnabled).toBe(false);
    expect(raw.defaultDailyCredits).toBe(0);
    expect(raw.serverTimezone).toBe('America/New_York');

    // Validation rejections
    for (const badPayload of [
      { defaultDailyCredits: -1 },
      { defaultDailyCredits: 1001 },
      { defaultDailyCredits: 2.5 },
      { serverTimezone: '' },
      { serverTimezone: '   ' },
      { serverTimezone: 'Mars/Olympus_Mons' },
      { serverTimezone: '+05:00' },
    ]) {
      const badRes = await app.request('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify(badPayload),
      });
      expect(badRes.status).toBe(400);
    }
  });
});
