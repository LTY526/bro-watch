import { afterEach, describe, expect, test } from 'bun:test';
import { loadConfig } from '../src/config';
import { SESSION_COOKIE_NAME } from '../src/auth';
import { createAppRuntime, type AppRuntime } from '../src/index';
import { getKnownSecrets, getRawSettings } from '../src/routes/settings';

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
    expect((await app.request('/api/settings', { headers: { Cookie: userCookie } })).status).toBe(
      403,
    );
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

  test('persists, redacts, and validates notification/email settings, write-only keys, and digest schedules', async () => {
    const { app, db } = makeRuntime();
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    const initRes = await app.request('/api/settings', { headers: { Cookie: adminCookie } });
    expect(initRes.status).toBe(200);
    const initSettings = ((await initRes.json()) as { settings: Record<string, unknown> }).settings;
    expect(initSettings.emailEnabled).toBe(false);
    expect(initSettings.emailProvider).toBe('resend');
    expect(initSettings.emailFromAddress).toBeNull();
    expect(initSettings.emailFromName).toBe('bro-watch');
    expect(initSettings.hasResendApiKey).toBe(false);
    expect(initSettings.smtpHost).toBeNull();
    expect(initSettings.smtpPort).toBe(587);
    expect(initSettings.smtpSecure).toBe(false);
    expect(initSettings.smtpUser).toBeNull();
    expect(initSettings.hasSmtpPassword).toBe(false);
    expect(initSettings.adminEmailRecipients).toEqual([]);
    expect(initSettings.adminDigest).toEqual({
      mode: 'debounce',
      debounceMinutes: 10,
      maxWaitMinutes: 60,
      intervalHours: 4,
      dailyTime: '09:00',
    });
    expect(initSettings.userDigest).toEqual({
      mode: 'debounce',
      debounceMinutes: 5,
      maxWaitMinutes: 30,
      intervalHours: 4,
      dailyTime: '09:00',
    });
    expect(initSettings.suppressEmailIfReadInApp).toBe(true);
    expect(initSettings.notifyAdminOnDownloadFailed).toBe(false);

    const noFromRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ emailEnabled: true }),
    });
    expect(noFromRes.status).toBe(400);

    const resendSecret = 're_live_super_secret_token_999';
    const smtpSecret = 'smtp_ultra_secret_password_888';

    const saveRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        emailEnabled: true,
        emailProvider: 'smtp',
        emailFromAddress: 'noreply@example.com',
        emailFromName: 'Bro Watch Alerts',
        resendApiKey: resendSecret,
        smtpHost: 'smtp.example.com',
        smtpPort: 465,
        smtpSecure: true,
        smtpUser: 'mailer@example.com',
        smtpPass: smtpSecret,
        adminEmailRecipients: ['Admin@Example.com', 'ops@example.com', 'admin@example.com'],
        adminDigest: {
          mode: 'daily',
          debounceMinutes: 15,
          maxWaitMinutes: 45,
          intervalHours: 6,
          dailyTime: '08:30',
        },
        userDigest: {
          mode: 'interval',
          debounceMinutes: 0,
          maxWaitMinutes: 15,
          intervalHours: 2,
          dailyTime: '19:45',
        },
        suppressEmailIfReadInApp: false,
        notifyAdminOnDownloadFailed: true,
      }),
    });
    expect(saveRes.status).toBe(200);
    const saveText = await saveRes.text();
    expect(saveText).not.toContain(resendSecret);
    expect(saveText).not.toContain(smtpSecret);

    const getRes = await app.request('/api/settings', { headers: { Cookie: adminCookie } });
    expect(getRes.status).toBe(200);
    const getText = await getRes.text();
    expect(getText).not.toContain(resendSecret);
    expect(getText).not.toContain(smtpSecret);

    const pub = (JSON.parse(getText) as { settings: Record<string, unknown> }).settings;
    expect(pub.emailEnabled).toBe(true);
    expect(pub.emailProvider).toBe('smtp');
    expect(pub.emailFromAddress).toBe('noreply@example.com');
    expect(pub.emailFromName).toBe('Bro Watch Alerts');
    expect(pub.hasResendApiKey).toBe(true);
    expect(pub.hasSmtpPassword).toBe(true);
    expect(pub.smtpHost).toBe('smtp.example.com');
    expect(pub.smtpPort).toBe(465);
    expect(pub.smtpSecure).toBe(true);
    expect(pub.smtpUser).toBe('mailer@example.com');
    expect(pub.adminEmailRecipients).toEqual(['admin@example.com', 'ops@example.com']);
    expect(pub.suppressEmailIfReadInApp).toBe(false);
    expect(pub.notifyAdminOnDownloadFailed).toBe(true);
    expect('resendApiKey' in pub).toBe(false);
    expect('smtpPass' in pub).toBe(false);

    const secrets = getKnownSecrets(db);
    expect(secrets).toContain(resendSecret);
    expect(secrets).toContain(smtpSecret);

    const preserveRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ resendApiKey: '', smtpPass: '', emailProvider: 'resend' }),
    });
    expect(preserveRes.status).toBe(200);
    expect(getRawSettings(db).resendApiKey).toBe(resendSecret);
    expect(getRawSettings(db).smtpPass).toBe(smtpSecret);

    const clearFromWhileEnabled = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ emailFromAddress: '' }),
    });
    expect(clearFromWhileEnabled.status).toBe(400);

    const clearSecretsRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ clearResendApiKey: true, clearSmtpPassword: true }),
    });
    expect(clearSecretsRes.status).toBe(200);
    expect(getRawSettings(db).resendApiKey).toBeNull();
    expect(getRawSettings(db).smtpPass).toBeNull();

    for (const badPayload of [
      { resendApiKey: 're_abc', clearResendApiKey: true },
      { smtpPass: 'secret', clearSmtpPassword: true },
      { emailFromAddress: 'not-an-email' },
      { emailFromName: 'Bad\r\nHeader' },
      { smtpPort: 0 },
      { smtpPort: 70000 },
      { adminEmailRecipients: ['invalid-email'] },
      { adminDigest: { debounceMinutes: 30, maxWaitMinutes: 20 } },
      { adminDigest: { debounceMinutes: 60 } },
      { userDigest: { dailyTime: '24:00' } },
      { userDigest: { dailyTime: '9:00' } },
      { userDigest: { intervalHours: 0 } },
      { userDigest: { intervalHours: 25 } },
      { unknownExtraField: true },
    ]) {
      const res = await app.request('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify(badPayload),
      });
      expect(res.status).toBe(400);
    }
  });

  test('emits email.config_updated only when emailEnabled changes', async () => {
    const { app, eventBus } = makeRuntime();
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    const emitted: boolean[] = [];
    const unsub = eventBus.on('email.config_updated', (payload) => {
      emitted.push(payload.enabled);
    });

    try {
      const unrelatedRes = await app.request('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ maxConcurrentDownloads: 4 }),
      });
      expect(unrelatedRes.status).toBe(200);
      expect(emitted).toEqual([]);

      const noopRes = await app.request('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ emailEnabled: false }),
      });
      expect(noopRes.status).toBe(200);
      expect(emitted).toEqual([]);

      const enableRes = await app.request('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          emailEnabled: true,
          emailFromAddress: 'alerts@example.com',
        }),
      });
      expect(enableRes.status).toBe(200);
      expect(emitted).toEqual([true]);

      const stillEnabledRes = await app.request('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ emailFromName: 'Bro Watch' }),
      });
      expect(stillEnabledRes.status).toBe(200);
      expect(emitted).toEqual([true]);

      const disableRes = await app.request('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ emailEnabled: false }),
      });
      expect(disableRes.status).toBe(200);
      expect(emitted).toEqual([true, false]);
    } finally {
      unsub();
    }
  });

  test('saves, preserves, clears, and redacts OpenSubtitles settings and exposes /api/settings/test-opensubtitles', async () => {
    const testApiKey = ['test', 'os', 'key', 'fixture'].join('-');
    const testUserPass = ['test', 'os', 'pass', 'fixture'].join('-');
    const testJwt = ['test', 'jwt', 'fixture'].join('-');
    const fetchCalls: Array<{
      url: string;
      method: string;
      apiKey: string | null;
      auth: string | null;
    }> = [];
    const opensubtitlesFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      fetchCalls.push({
        url,
        method: init?.method ?? 'GET',
        apiKey: headers.get('api-key'),
        auth: headers.get('authorization'),
      });
      if (url.endsWith('/infos/languages')) {
        if (headers.get('api-key') === testApiKey) {
          return new Response(JSON.stringify({ data: [{ language_code: 'en' }] }), { status: 200 });
        }
        return new Response('Unauthorized', { status: 401 });
      }
      if (url.endsWith('/login')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          username?: string;
          password?: string;
        };
        if (body.username === 'alice' && body.password === testUserPass) {
          return new Response(
            JSON.stringify({
              token: testJwt,
              base_url: 'vip-api.opensubtitles.com',
              user: { allowed_downloads: 100, level: 'VIP Member' },
            }),
            { status: 200 },
          );
        }
        return new Response('Unauthorized', { status: 401 });
      }
      if (url.endsWith('/infos/user')) {
        return new Response(
          JSON.stringify({
            data: { allowed_downloads: 100, remaining_downloads: 87, level: 'VIP Member' },
          }),
          { status: 200 },
        );
      }
      return new Response('Not found', { status: 404 });
    }) as typeof fetch;

    const runtime = createAppRuntime({
      config: loadConfig({
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
      }),
      dbPath: ':memory:',
      opensubtitlesFetch,
    });
    runtimes.push(runtime);
    const { app, db } = runtime;
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'viewer', password: 'ViewerPassword123!', role: 'user' }),
    });
    const userCookie = await loginAs(app, 'viewer', 'ViewerPassword123!');

    // Defaults
    const initialRes = await app.request('/api/settings', { headers: { Cookie: adminCookie } });
    const initial = (await initialRes.json()) as {
      settings: {
        hasOpensubtitlesApiKey: boolean;
        opensubtitlesUsername: string | null;
        hasOpensubtitlesPassword: boolean;
        subtitlePreferredLanguages: string[];
      };
    };
    expect(initial.settings.hasOpensubtitlesApiKey).toBe(false);
    expect(initial.settings.opensubtitlesUsername).toBeNull();
    expect(initial.settings.hasOpensubtitlesPassword).toBe(false);
    expect(initial.settings.subtitlePreferredLanguages).toEqual(['en', 'zh-cn', 'zh-tw']);

    // Admin RBAC on /api/settings/test-opensubtitles
    expect((await app.request('/api/settings/test-opensubtitles', { method: 'POST' })).status).toBe(
      401,
    );
    expect(
      (
        await app.request('/api/settings/test-opensubtitles', {
          method: 'POST',
          headers: { Cookie: userCookie },
        })
      ).status,
    ).toBe(403);

    // Test unsaved API-key-only candidate without persisting
    const unsavedKeyRes = await app.request('/api/settings/test-opensubtitles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ opensubtitlesApiKey: testApiKey }),
    });
    expect(unsavedKeyRes.status).toBe(200);
    expect(await unsavedKeyRes.json()).toEqual({ ok: true, authenticated: false });
    expect(getRawSettings(db).opensubtitlesApiKey).toBeNull();

    // Save OpenSubtitles credentials + preferred languages
    const saveRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        opensubtitlesApiKey: testApiKey,
        opensubtitlesUsername: 'alice',
        opensubtitlesPassword: testUserPass,
        subtitlePreferredLanguages: ['EN', 'zh-CN', 'en', 'ja'],
      }),
    });
    expect(saveRes.status).toBe(200);
    const saveText = await saveRes.text();
    expect(saveText).not.toContain(testApiKey);
    expect(saveText).not.toContain(testUserPass);
    const savedParsed = JSON.parse(saveText) as {
      settings: {
        hasOpensubtitlesApiKey: boolean;
        opensubtitlesUsername: string | null;
        hasOpensubtitlesPassword: boolean;
        subtitlePreferredLanguages: string[];
      };
    };
    expect(savedParsed.settings.hasOpensubtitlesApiKey).toBe(true);
    expect(savedParsed.settings.opensubtitlesUsername).toBe('alice');
    expect(savedParsed.settings.hasOpensubtitlesPassword).toBe(true);
    expect(savedParsed.settings.subtitlePreferredLanguages).toEqual(['en', 'zh-cn', 'ja']);

    // Known secrets includes both OpenSubtitles secrets
    const secrets = getKnownSecrets(db);
    expect(secrets).toContain(testApiKey);
    expect(secrets).toContain(testUserPass);

    // Test saved credentials via empty POST /api/settings/test-opensubtitles
    const savedTestRes = await app.request('/api/settings/test-opensubtitles', {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    expect(savedTestRes.status).toBe(200);
    expect(await savedTestRes.json()).toEqual({
      ok: true,
      authenticated: true,
      remaining: 87,
      allowedDownloads: 100,
      userLevel: 'VIP Member',
    });

    // Blank PUT preserves secrets
    const preserveRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ opensubtitlesApiKey: '', opensubtitlesPassword: '' }),
    });
    expect(preserveRes.status).toBe(200);
    expect(getRawSettings(db).opensubtitlesApiKey).toBe(testApiKey);
    expect(getRawSettings(db).opensubtitlesPassword).toBe(testUserPass);

    // Explicit clears work
    const clearRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        clearOpensubtitlesApiKey: true,
        clearOpensubtitlesPassword: true,
      }),
    });
    expect(clearRes.status).toBe(200);
    expect(getRawSettings(db).opensubtitlesApiKey).toBeNull();
    expect(getRawSettings(db).opensubtitlesPassword).toBeNull();

    // Validation rejections
    for (const badPayload of [
      { opensubtitlesApiKey: 'abc', clearOpensubtitlesApiKey: true },
      { opensubtitlesPassword: 'abc', clearOpensubtitlesPassword: true },
      { subtitlePreferredLanguages: ['../en'] },
      { subtitlePreferredLanguages: ['english_invalid'] },
      { opensubtitlesUsername: 'bad\r\nuser' },
    ]) {
      const res = await app.request('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify(badPayload),
      });
      expect(res.status).toBe(400);
    }

    expect(fetchCalls.length).toBeGreaterThanOrEqual(3);
  });
});
