import { afterEach, describe, expect, test } from 'bun:test';
import { SESSION_COOKIE_NAME } from '../src/auth';
import { loadConfig } from '../src/config';
import { openDatabase } from '../src/db';
import { createAppRuntime, type AppRuntime } from '../src/index';
import {
  CatalogPreferencesError,
  MAX_SHELF_ID_LENGTH,
  MAX_SHELF_LABEL_LENGTH,
  MAX_USER_CATALOG_SHELVES,
  MIN_CATALOG_YEAR,
  MAX_CATALOG_YEAR,
  getDefaultCatalogPreferences,
  getUserCatalogPreferences,
  parseUserCatalogPreferencesInput,
  resetUserCatalogPreferences,
  saveUserCatalogPreferences,
  type UserCatalogShelf,
} from '../src/services/catalog-preferences';

const runtimes: AppRuntime[] = [];

const EXPECTED_DEFAULT_SHELVES: UserCatalogShelf[] = [
  {
    id: 'default-movie-top',
    mediaType: 'movie',
    catalogId: 'top',
    genre: null,
    label: null,
    enabled: true,
  },
  {
    id: 'default-series-top',
    mediaType: 'series',
    catalogId: 'top',
    genre: null,
    label: null,
    enabled: true,
  },
  {
    id: 'default-movie-imdbRating',
    mediaType: 'movie',
    catalogId: 'imdbRating',
    genre: null,
    label: null,
    enabled: true,
  },
  {
    id: 'default-series-imdbRating',
    mediaType: 'series',
    catalogId: 'imdbRating',
    genre: null,
    label: null,
    enabled: true,
  },
  {
    id: 'default-movie-year',
    mediaType: 'movie',
    catalogId: 'year',
    genre: 'current',
    label: null,
    enabled: false,
  },
  {
    id: 'default-series-year',
    mediaType: 'series',
    catalogId: 'year',
    genre: 'current',
    label: null,
    enabled: false,
  },
];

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
  const body = (await res.json()) as { user: { id: number } };
  return body.user.id;
}

afterEach(() => {
  while (runtimes.length > 0) {
    runtimes.pop()?.close();
  }
});

describe('Catalog Preferences HTTP API', () => {
  test('returns 401 when unauthenticated on GET, PUT, and DELETE', async () => {
    const { app } = makeRuntime();

    expect((await app.request('/api/catalog/preferences')).status).toBe(401);
    expect(
      (
        await app.request('/api/catalog/preferences', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ shelves: EXPECTED_DEFAULT_SHELVES }),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await app.request('/api/catalog/preferences', {
          method: 'DELETE',
        })
      ).status,
    ).toBe(401);
  });

  test('GET returns default shelf arrangement without writing to DB for admin and normal users (D02, D03)', async () => {
    const { app, db } = makeRuntime();
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');
    await createUser(app, adminCookie, 'alice', 'AlicePassword123!', 'user');
    const aliceCookie = await loginAs(app, 'alice', 'AlicePassword123!');

    for (const cookie of [adminCookie, aliceCookie]) {
      const res = await app.request('/api/catalog/preferences', {
        headers: { Cookie: cookie },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { preferences: Record<string, unknown> };
      expect(body.preferences).toEqual({
        shelves: EXPECTED_DEFAULT_SHELVES,
        isDefault: true,
        updatedAt: null,
      });
      expect('hideInJellyfin' in body.preferences).toBe(false);
    }

    const rowCount = db
      .query<{ count: number }, []>('SELECT COUNT(*) AS count FROM user_catalog_preferences')
      .get();
    expect(rowCount?.count).toBe(0);
  });

  test('PUT validates payload strictly via Zod, normalizes fields, persists, and returns isDefault: false', async () => {
    const { app } = makeRuntime();
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    // Invalid JSON
    const invalidJsonRes = await app.request('/api/catalog/preferences', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: '{bad json',
    });
    expect(invalidJsonRes.status).toBe(400);

    // Invalid payloads
    const thirteenShelves = Array.from({ length: 13 }, (_, idx) => ({
      id: `shelf-${idx + 1}`,
      mediaType: 'movie',
      catalogId: 'top',
      genre: null,
      label: null,
      enabled: true,
    }));

    const invalidPayloads: unknown[] = [
      null,
      [],
      {},
      { shelves: [] },
      { shelves: thirteenShelves },
      // Duplicate shelf IDs (exact & trimmed)
      {
        shelves: [
          { id: 'dup-id', mediaType: 'movie', catalogId: 'top', enabled: true },
          { id: ' dup-id ', mediaType: 'series', catalogId: 'top', enabled: true },
        ],
      },
      // Invalid shelf ID
      {
        shelves: [{ id: '', mediaType: 'movie', catalogId: 'top', enabled: true }],
      },
      {
        shelves: [{ id: 'bad id with space', mediaType: 'movie', catalogId: 'top', enabled: true }],
      },
      {
        shelves: [{ id: 'a'.repeat(65), mediaType: 'movie', catalogId: 'top', enabled: true }],
      },
      // Invalid mediaType / catalogId
      {
        shelves: [{ id: 's1', mediaType: 'anime', catalogId: 'top', enabled: true }],
      },
      {
        shelves: [{ id: 's1', mediaType: 'movie', catalogId: 'last-videos', enabled: true }],
      },
      // Year catalog missing / invalid genre
      {
        shelves: [{ id: 'y1', mediaType: 'movie', catalogId: 'year', enabled: true }],
      },
      {
        shelves: [{ id: 'y2', mediaType: 'movie', catalogId: 'year', genre: null, enabled: true }],
      },
      {
        shelves: [{ id: 'y3', mediaType: 'movie', catalogId: 'year', genre: '   ', enabled: true }],
      },
      {
        shelves: [
          { id: 'y4', mediaType: 'movie', catalogId: 'year', genre: 'Sci-Fi', enabled: true },
        ],
      },
      {
        shelves: [
          { id: 'y5', mediaType: 'movie', catalogId: 'year', genre: '1879', enabled: true },
        ],
      },
      {
        shelves: [
          { id: 'y6', mediaType: 'movie', catalogId: 'year', genre: '2101', enabled: true },
        ],
      },
      {
        shelves: [
          { id: 'y7', mediaType: 'movie', catalogId: 'year', genre: '2026x', enabled: true },
        ],
      },
      // Label too long / control chars
      {
        shelves: [
          { id: 'l1', mediaType: 'movie', catalogId: 'top', label: 'a'.repeat(81), enabled: true },
        ],
      },
      {
        shelves: [
          { id: 'l2', mediaType: 'movie', catalogId: 'top', label: 'Bad\nLabel', enabled: true },
        ],
      },
      // Genre too long / control chars
      {
        shelves: [
          { id: 'g1', mediaType: 'movie', catalogId: 'top', genre: 'g'.repeat(101), enabled: true },
        ],
      },
      {
        shelves: [
          { id: 'g2', mediaType: 'movie', catalogId: 'top', genre: 'Action\x00', enabled: true },
        ],
      },
      // D03: hideInJellyfin rejected at top-level and per-shelf; userId spoofing rejected
      {
        shelves: [{ id: 's1', mediaType: 'movie', catalogId: 'top', enabled: true }],
        hideInJellyfin: true,
      },
      {
        shelves: [
          { id: 's1', mediaType: 'movie', catalogId: 'top', enabled: true, hideInJellyfin: true },
        ],
      },
      {
        shelves: [{ id: 's1', mediaType: 'movie', catalogId: 'top', enabled: true }],
        userId: 999,
      },
    ];

    for (const payload of invalidPayloads) {
      const res = await app.request('/api/catalog/preferences', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(400);
    }

    // Valid save with trimming, normalization, dynamic "CURRENT" year, explicit year, and all-disabled check
    const validSaveRes = await app.request('/api/catalog/preferences', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        shelves: [
          {
            id: ' custom-scifi ',
            mediaType: 'movie',
            catalogId: 'top',
            genre: '  Sci-Fi  ',
            label: '  Space Epics  ',
            enabled: true,
          },
          {
            id: 'custom-new-series',
            mediaType: 'series',
            catalogId: 'year',
            genre: ' CURRENT ',
            label: '   ',
            enabled: true,
          },
          {
            id: 'custom-1999',
            mediaType: 'movie',
            catalogId: 'year',
            genre: '1999',
            enabled: false,
          },
          {
            id: 'custom-top-no-genre',
            mediaType: 'series',
            catalogId: 'imdbRating',
            genre: '   ',
            label: null,
            enabled: false,
          },
        ],
      }),
    });

    expect(validSaveRes.status).toBe(200);
    const savedBody = (await validSaveRes.json()) as {
      preferences: {
        shelves: unknown[];
        isDefault: boolean;
        updatedAt: number | null;
      };
    };
    expect(savedBody.preferences.isDefault).toBe(false);
    expect(typeof savedBody.preferences.updatedAt).toBe('number');
    expect('hideInJellyfin' in savedBody.preferences).toBe(false);
    expect(savedBody.preferences.shelves).toEqual([
      {
        id: 'custom-scifi',
        mediaType: 'movie',
        catalogId: 'top',
        genre: 'Sci-Fi',
        label: 'Space Epics',
        enabled: true,
      },
      {
        id: 'custom-new-series',
        mediaType: 'series',
        catalogId: 'year',
        genre: 'current',
        label: null,
        enabled: true,
      },
      {
        id: 'custom-1999',
        mediaType: 'movie',
        catalogId: 'year',
        genre: '1999',
        label: null,
        enabled: false,
      },
      {
        id: 'custom-top-no-genre',
        mediaType: 'series',
        catalogId: 'imdbRating',
        genre: null,
        label: null,
        enabled: false,
      },
    ]);

    // GET reflects saved preferences
    const getAfterSave = await app.request('/api/catalog/preferences', {
      headers: { Cookie: adminCookie },
    });
    expect(getAfterSave.status).toBe(200);
    expect(await getAfterSave.json()).toEqual(savedBody);

    // 12 shelves max boundary succeeds, and 1 shelf with enabled: false succeeds
    const twelveShelves = Array.from({ length: 12 }, (_, idx) => ({
      id: `cap-${idx + 1}`,
      mediaType: idx % 2 === 0 ? 'movie' : 'series',
      catalogId: 'top',
      genre: null,
      label: `Shelf ${idx + 1}`,
      enabled: false,
    }));
    const twelveRes = await app.request('/api/catalog/preferences', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ shelves: twelveShelves }),
    });
    expect(twelveRes.status).toBe(200);
    const twelveBody = (await twelveRes.json()) as {
      preferences: { shelves: unknown[]; isDefault: boolean };
    };
    expect(twelveBody.preferences.shelves).toHaveLength(12);
    expect(twelveBody.preferences.isDefault).toBe(false);
  });

  test('isolates preferences across users, resets only caller on DELETE, and cascades on user deletion', async () => {
    const { app, db } = makeRuntime();
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');
    const aliceId = await createUser(app, adminCookie, 'alice', 'AlicePassword123!', 'user');
    const bobId = await createUser(app, adminCookie, 'bob', 'BobPassword123!', 'user');
    const aliceCookie = await loginAs(app, 'alice', 'AlicePassword123!');
    const bobCookie = await loginAs(app, 'bob', 'BobPassword123!');

    const aliceShelf = [
      {
        id: 'alice-only',
        mediaType: 'movie',
        catalogId: 'top',
        genre: 'Action',
        label: 'Alice Action',
        enabled: true,
      },
    ];
    const bobShelf = [
      {
        id: 'bob-only',
        mediaType: 'series',
        catalogId: 'imdbRating',
        genre: 'Drama',
        label: 'Bob Drama',
        enabled: true,
      },
    ];

    // Alice saves her layout
    const alicePut = await app.request('/api/catalog/preferences', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({ shelves: aliceShelf }),
    });
    expect(alicePut.status).toBe(200);

    // Bob still sees default preferences
    const bobInitialGet = await app.request('/api/catalog/preferences', {
      headers: { Cookie: bobCookie },
    });
    expect(bobInitialGet.status).toBe(200);
    const bobInitialBody = (await bobInitialGet.json()) as {
      preferences: { isDefault: boolean; shelves: unknown[] };
    };
    expect(bobInitialBody.preferences.isDefault).toBe(true);
    expect(bobInitialBody.preferences.shelves).toEqual(EXPECTED_DEFAULT_SHELVES);

    // Bob saves his own layout
    const bobPut = await app.request('/api/catalog/preferences', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: bobCookie },
      body: JSON.stringify({ shelves: bobShelf }),
    });
    expect(bobPut.status).toBe(200);

    // Alice still sees Alice's layout, Admin still sees defaults
    const aliceGet = (await (
      await app.request('/api/catalog/preferences', { headers: { Cookie: aliceCookie } })
    ).json()) as { preferences: { isDefault: boolean; shelves: unknown[] } };
    expect(aliceGet.preferences.isDefault).toBe(false);
    expect(aliceGet.preferences.shelves).toEqual(aliceShelf);

    const adminGet = (await (
      await app.request('/api/catalog/preferences', { headers: { Cookie: adminCookie } })
    ).json()) as { preferences: { isDefault: boolean; shelves: unknown[] } };
    expect(adminGet.preferences.isDefault).toBe(true);

    // Bob resets his preferences via DELETE -> returns defaults, leaves Alice untouched
    const bobDelete = await app.request('/api/catalog/preferences', {
      method: 'DELETE',
      headers: { Cookie: bobCookie },
    });
    expect(bobDelete.status).toBe(200);
    expect(await bobDelete.json()).toEqual({
      preferences: {
        shelves: EXPECTED_DEFAULT_SHELVES,
        isDefault: true,
        updatedAt: null,
      },
    });

    // Idempotent second DELETE returns defaults cleanly
    const bobDeleteAgain = await app.request('/api/catalog/preferences', {
      method: 'DELETE',
      headers: { Cookie: bobCookie },
    });
    expect(bobDeleteAgain.status).toBe(200);
    expect(
      ((await bobDeleteAgain.json()) as { preferences: { isDefault: boolean } }).preferences
        .isDefault,
    ).toBe(true);

    // Alice still has her saved preferences
    const aliceStillSaved = (await (
      await app.request('/api/catalog/preferences', { headers: { Cookie: aliceCookie } })
    ).json()) as { preferences: { isDefault: boolean; shelves: unknown[] } };
    expect(aliceStillSaved.preferences.isDefault).toBe(false);
    expect(aliceStillSaved.preferences.shelves).toEqual(aliceShelf);

    // Save Bob again, then delete Alice's user account and confirm FK cascade removes only Alice's row
    expect(
      (
        await app.request('/api/catalog/preferences', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: bobCookie },
          body: JSON.stringify({ shelves: bobShelf }),
        })
      ).status,
    ).toBe(200);

    const deleteAliceUserRes = await app.request(`/api/users/${aliceId}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    expect(deleteAliceUserRes.status).toBe(200);

    const aliceRow = db
      .query<{ user_id: number }, [number]>(
        'SELECT user_id FROM user_catalog_preferences WHERE user_id = ?',
      )
      .get(aliceId);
    expect(aliceRow).toBeNull();

    const bobRow = db
      .query<{ user_id: number }, [number]>(
        'SELECT user_id FROM user_catalog_preferences WHERE user_id = ?',
      )
      .get(bobId);
    expect(bobRow?.user_id).toBe(bobId);
  });

  test('falls back gracefully to default preferences when shelves_json in SQLite is corrupted', async () => {
    const { app, db } = makeRuntime();
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');
    const adminRow = db
      .query<{ id: number }, [string]>('SELECT id FROM users WHERE username = ?')
      .get('admin')!;

    const corruptedPayloads = [
      '{not-valid-json',
      'null',
      '{}',
      '[]',
      JSON.stringify([{ id: 'bad', mediaType: 'anime', catalogId: 'top', enabled: true }]),
      JSON.stringify([
        { id: 'bad-year', mediaType: 'movie', catalogId: 'year', genre: null, enabled: true },
      ]),
      JSON.stringify([
        {
          id: 'dup',
          mediaType: 'movie',
          catalogId: 'top',
          genre: null,
          label: null,
          enabled: true,
        },
        {
          id: 'dup',
          mediaType: 'series',
          catalogId: 'top',
          genre: null,
          label: null,
          enabled: true,
        },
      ]),
      JSON.stringify(
        Array.from({ length: 13 }, (_, idx) => ({
          id: `s-${idx}`,
          mediaType: 'movie',
          catalogId: 'top',
          genre: null,
          label: null,
          enabled: true,
        })),
      ),
    ];

    for (const badJson of corruptedPayloads) {
      db.query(
        `INSERT INTO user_catalog_preferences (user_id, shelves_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET shelves_json = excluded.shelves_json, updated_at = excluded.updated_at`,
      ).run(adminRow.id, badJson, Date.now());

      const res = await app.request('/api/catalog/preferences', {
        headers: { Cookie: adminCookie },
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        preferences: {
          shelves: EXPECTED_DEFAULT_SHELVES,
          isDefault: true,
          updatedAt: null,
        },
      });
    }
  });
});

describe('Catalog Preferences Service (unit)', () => {
  test('getDefaultCatalogPreferences returns fresh clones without shared mutable references', () => {
    const first = getDefaultCatalogPreferences();
    const second = getDefaultCatalogPreferences();

    expect(first.isDefault).toBe(true);
    expect(first.updatedAt).toBeNull();
    expect(first.shelves).toEqual(EXPECTED_DEFAULT_SHELVES);

    first.shelves[0]!.enabled = false;
    first.shelves[0]!.label = 'Mutated';
    first.shelves.push({
      id: 'injected',
      mediaType: 'movie',
      catalogId: 'top',
      genre: null,
      label: null,
      enabled: true,
    });

    expect(second.shelves).toEqual(EXPECTED_DEFAULT_SHELVES);
    expect(getDefaultCatalogPreferences().shelves).toEqual(EXPECTED_DEFAULT_SHELVES);
  });

  test('parseUserCatalogPreferencesInput enforces exact boundaries and throws CatalogPreferencesError', () => {
    const boundaryValid = parseUserCatalogPreferencesInput({
      shelves: [
        {
          id: 'a'.repeat(MAX_SHELF_ID_LENGTH),
          mediaType: 'movie',
          catalogId: 'year',
          genre: String(MIN_CATALOG_YEAR),
          label: 'L'.repeat(MAX_SHELF_LABEL_LENGTH),
          enabled: true,
        },
        {
          id: 'b_1.2-3',
          mediaType: 'series',
          catalogId: 'year',
          genre: String(MAX_CATALOG_YEAR),
          label: '   ',
          enabled: false,
        },
      ],
    });
    expect(boundaryValid.shelves).toHaveLength(2);
    expect(boundaryValid.shelves[1]!.label).toBeNull();

    try {
      parseUserCatalogPreferencesInput({ shelves: [] });
      throw new Error('Expected parseUserCatalogPreferencesInput to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(CatalogPreferencesError);
      expect((err as CatalogPreferencesError).status).toBe(400);
      expect((err as CatalogPreferencesError).code).toBe('INVALID_PREFERENCES');
    }

    expect(MAX_USER_CATALOG_SHELVES).toBe(12);
  });

  test('service CRUD supports deterministic timestamps, upserts, reset, and rejects non-existent userId via FK', () => {
    const db = openDatabase(':memory:');
    try {
      const now = 1_700_000_000_000;
      const userId = Number(
        db
          .query(
            'INSERT INTO users (username, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
          )
          .run('charlie', 'hash', 'user', now, now).lastInsertRowid,
      );

      // Default before save
      const initial = getUserCatalogPreferences(db, userId);
      expect(initial.isDefault).toBe(true);
      expect(initial.updatedAt).toBeNull();

      // Save with deterministic timestamp
      const saved1 = saveUserCatalogPreferences(
        db,
        userId,
        {
          shelves: [
            {
              id: 'first',
              mediaType: 'movie',
              catalogId: 'top',
              genre: 'Horror',
              label: 'Spooky',
              enabled: true,
            },
          ],
        },
        now + 1000,
      );
      expect(saved1.isDefault).toBe(false);
      expect(saved1.updatedAt).toBe(now + 1000);

      // Mutating returned object does not affect DB
      saved1.shelves[0]!.label = 'Tampered';
      const loaded1 = getUserCatalogPreferences(db, userId);
      expect(loaded1.shelves[0]!.label).toBe('Spooky');
      expect(loaded1.updatedAt).toBe(now + 1000);

      // Upsert overwrites cleanly
      const saved2 = saveUserCatalogPreferences(
        db,
        userId,
        {
          shelves: [
            {
              id: 'second',
              mediaType: 'series',
              catalogId: 'year',
              genre: 'current',
              label: null,
              enabled: true,
            },
          ],
        },
        now + 2000,
      );
      expect(saved2.updatedAt).toBe(now + 2000);
      expect(getUserCatalogPreferences(db, userId).shelves[0]!.id).toBe('second');

      // Reset removes row and returns defaults
      const reset = resetUserCatalogPreferences(db, userId);
      expect(reset.isDefault).toBe(true);
      expect(reset.updatedAt).toBeNull();
      expect(getUserCatalogPreferences(db, userId).isDefault).toBe(true);

      // Foreign key prevents orphan rows for non-existent userId
      expect(() => {
        saveUserCatalogPreferences(db, 999_999, {
          shelves: [
            {
              id: 'orphan',
              mediaType: 'movie',
              catalogId: 'top',
              enabled: true,
            },
          ],
        });
      }).toThrow();
    } finally {
      db.close();
    }
  });
});
