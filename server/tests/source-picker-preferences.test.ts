import { afterEach, describe, expect, test } from 'bun:test';
import { SESSION_COOKIE_NAME } from '../src/auth';
import { loadConfig } from '../src/config';
import { createAppRuntime, type AppRuntime } from '../src/index';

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

async function createUser(
  app: AppRuntime['app'],
  adminCookie: string,
  username: string,
  password: string,
  role: 'admin' | 'user' = 'user',
): Promise<number> {
  const res = await app.request('/api/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({ username, password, role }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { user: { id: number } }).user.id;
}

afterEach(() => {
  while (runtimes.length > 0) {
    runtimes.pop()?.close();
  }
});

describe('Per-admin Source Picker Preferences API (/api/me/source-picker-preferences)', () => {
  test('enforces 401 unauthenticated and 403 for non-admin users', async () => {
    const { app } = makeRuntime();
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');
    await createUser(app, adminCookie, 'alice', 'AlicePassword123!', 'user');
    const aliceCookie = await loginAs(app, 'alice', 'AlicePassword123!');

    expect((await app.request('/api/me/source-picker-preferences')).status).toBe(401);
    expect(
      (
        await app.request('/api/me/source-picker-preferences', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ resolution: '1080p', sortOrder: 'size_desc', cachedOnly: false }),
        })
      ).status,
    ).toBe(401);

    expect(
      (
        await app.request('/api/me/source-picker-preferences', {
          headers: { Cookie: aliceCookie },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request('/api/me/source-picker-preferences', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
          body: JSON.stringify({ resolution: '1080p', sortOrder: 'size_desc', cachedOnly: false }),
        })
      ).status,
    ).toBe(403);
  });

  test('returns defaults falling back to cachedOnlyDefault without writing a row', async () => {
    const { app, db } = makeRuntime();
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    const initialRes = await app.request('/api/me/source-picker-preferences', {
      headers: { Cookie: adminCookie },
    });
    expect(initialRes.status).toBe(200);
    expect(await initialRes.json()).toEqual({
      preferences: {
        resolution: 'all',
        sortOrder: 'addon',
        cachedOnly: true,
        isDefault: true,
        updatedAt: null,
      },
    });

    const toggleDefaultRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ cachedOnlyDefault: false }),
    });
    expect(toggleDefaultRes.status).toBe(200);

    const afterToggleRes = await app.request('/api/me/source-picker-preferences', {
      headers: { Cookie: adminCookie },
    });
    expect(afterToggleRes.status).toBe(200);
    expect(await afterToggleRes.json()).toEqual({
      preferences: {
        resolution: 'all',
        sortOrder: 'addon',
        cachedOnly: false,
        isDefault: true,
        updatedAt: null,
      },
    });

    const rowCount = db
      .query<{ count: number }, []>('SELECT COUNT(*) AS count FROM user_source_picker_preferences')
      .get();
    expect(rowCount?.count).toBe(0);
  });

  test('validates payload strictly, persists per-admin preferences, and isolates across admins', async () => {
    const { app, db } = makeRuntime();
    const admin1Cookie = await loginAs(app, 'admin', 'AdminPassword123!');
    const admin2Id = await createUser(app, admin1Cookie, 'admin2', 'Admin2Password123!', 'admin');
    const admin2Cookie = await loginAs(app, 'admin2', 'Admin2Password123!');

    const invalidJsonRes = await app.request('/api/me/source-picker-preferences', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: admin1Cookie },
      body: '{invalid',
    });
    expect(invalidJsonRes.status).toBe(400);

    const invalidPayloads: unknown[] = [
      null,
      {},
      { resolution: '4k', sortOrder: 'addon', cachedOnly: true },
      { resolution: '360p', sortOrder: 'addon', cachedOnly: true },
      { resolution: '1080p', sortOrder: 'newest', cachedOnly: true },
      { resolution: '1080p', sortOrder: 'size_desc', cachedOnly: 'true' },
      { resolution: '1080p', sortOrder: 'size_desc' },
      { resolution: '1080p', sortOrder: 'size_desc', cachedOnly: false, extraField: true },
      { resolution: '1080p', sortOrder: 'size_desc', cachedOnly: false, userId: admin2Id },
    ];

    for (const payload of invalidPayloads) {
      const res = await app.request('/api/me/source-picker-preferences', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: admin1Cookie },
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(400);
    }

    const put1 = await app.request('/api/me/source-picker-preferences', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: admin1Cookie },
      body: JSON.stringify({
        resolution: '2160p',
        sortOrder: 'size_desc',
        cachedOnly: false,
      }),
    });
    expect(put1.status).toBe(200);
    const put1Body = (await put1.json()) as {
      preferences: {
        resolution: string;
        sortOrder: string;
        cachedOnly: boolean;
        isDefault: boolean;
        updatedAt: number | null;
      };
    };
    expect(put1Body.preferences.resolution).toBe('2160p');
    expect(put1Body.preferences.sortOrder).toBe('size_desc');
    expect(put1Body.preferences.cachedOnly).toBe(false);
    expect(put1Body.preferences.isDefault).toBe(false);
    expect(typeof put1Body.preferences.updatedAt).toBe('number');

    const get1 = await app.request('/api/me/source-picker-preferences', {
      headers: { Cookie: admin1Cookie },
    });
    expect(get1.status).toBe(200);
    expect(await get1.json()).toEqual(put1Body);

    const settingsRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: admin1Cookie },
      body: JSON.stringify({ cachedOnlyDefault: true }),
    });
    expect(settingsRes.status).toBe(200);

    const get1AfterSettings = await app.request('/api/me/source-picker-preferences', {
      headers: { Cookie: admin1Cookie },
    });
    expect(await get1AfterSettings.json()).toEqual(put1Body);

    const get2Initial = await app.request('/api/me/source-picker-preferences', {
      headers: { Cookie: admin2Cookie },
    });
    expect(get2Initial.status).toBe(200);
    expect(await get2Initial.json()).toEqual({
      preferences: {
        resolution: 'all',
        sortOrder: 'addon',
        cachedOnly: true,
        isDefault: true,
        updatedAt: null,
      },
    });

    const put2 = await app.request('/api/me/source-picker-preferences', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: admin2Cookie },
      body: JSON.stringify({
        resolution: '480p',
        sortOrder: 'size_asc',
        cachedOnly: true,
      }),
    });
    expect(put2.status).toBe(200);

    const get1Still = (await (
      await app.request('/api/me/source-picker-preferences', { headers: { Cookie: admin1Cookie } })
    ).json()) as { preferences: { resolution: string; sortOrder: string; cachedOnly: boolean } };
    expect(get1Still.preferences.resolution).toBe('2160p');
    expect(get1Still.preferences.sortOrder).toBe('size_desc');
    expect(get1Still.preferences.cachedOnly).toBe(false);

    const delRes = await app.request(`/api/users/${admin2Id}`, {
      method: 'DELETE',
      headers: { Cookie: admin1Cookie },
    });
    expect(delRes.status).toBe(200);

    const admin2Row = db
      .query<{ user_id: number }, [number]>(
        'SELECT user_id FROM user_source_picker_preferences WHERE user_id = ?',
      )
      .get(admin2Id);
    expect(admin2Row).toBeNull();

    const admin1Row = db
      .query<{ user_id: number }, [number]>(
        'SELECT user_id FROM user_source_picker_preferences WHERE user_id = ?',
      )
      .get(1);
    expect(admin1Row?.user_id).toBe(1);
  });
});
