import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SESSION_COOKIE_NAME } from '../src/auth';
import { loadConfig } from '../src/config';
import { openDatabase, type EventJobRow } from '../src/db';
import { DomainEventBus } from '../src/events/bus';
import { OutboxWorker } from '../src/events/outbox';
import { createAppRuntime, type AppRuntime } from '../src/index';
import { enqueueJellyfinRefresh, registerJellyfinListener } from '../src/listeners/jellyfin';
import {
  JellyfinAvailabilityCache,
  checkJellyfinAvailability,
  extractImdbIdFromProviderIds,
  listJellyfinLibraries,
  mapContainerToJellyfinPath,
  mapJellyfinToContainerPath,
  notifyJellyfinLibrary,
  resolveJellyfinMediaPaths,
  testJellyfinConnection,
} from '../src/services/jellyfin';

function extractCookie(res: Response): string {
  const header = res.headers.get('set-cookie') ?? '';
  const match = header.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`));
  if (!match?.[1]) throw new Error('Missing cookie');
  return `${SESSION_COOKIE_NAME}=${match[1]}`;
}

function seedSettings(db: ReturnType<typeof openDatabase>, values: Record<string, unknown>): void {
  const now = Date.now();
  for (const [key, value] of Object.entries(values)) {
    db.query(
      `INSERT INTO settings (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    ).run(key, JSON.stringify(value), now);
  }
}

describe('Jellyfin path mapping, connection test, coalesced refresh & availability', () => {
  const runtimes: AppRuntime[] = [];

  afterEach(() => {
    while (runtimes.length > 0) {
      runtimes.pop()?.close();
    }
  });

  test('mapContainerToJellyfinPath matches strictly on path-segment boundaries', () => {
    const roots = [
      { id: 'tv', label: 'TV', containerPath: '/media/tv', jellyfinPath: '/data/shows' },
      {
        id: 'movies',
        label: 'Movies',
        containerPath: '/media/movies/',
        jellyfinPath: '/data/films/',
      },
    ];

    // Exact child match
    const tvMatch = mapContainerToJellyfinPath('/media/tv/Andor (2022)/Season 01', roots);
    expect(tvMatch).toEqual({
      jellyfinPath: '/data/shows/Andor (2022)/Season 01',
      matchedRootId: 'tv',
      mapped: true,
    });

    // Exact root match
    const rootMatch = mapContainerToJellyfinPath('/media/movies', roots);
    expect(rootMatch).toEqual({
      jellyfinPath: '/data/films',
      matchedRootId: 'movies',
      mapped: true,
    });

    // Sibling prefix MUST NOT partially match (/media/tv must NEVER match /media/tv2)
    const siblingNoMatch = mapContainerToJellyfinPath('/media/tv2/Show/S01E01.mkv', roots);
    expect(siblingNoMatch).toEqual({
      jellyfinPath: '/media/tv2/Show/S01E01.mkv',
      matchedRootId: null,
      mapped: false,
    });
  });

  test('coalesces multi-episode refreshes into one outbox job and falls back to /Library/Refresh on failure', async () => {
    const db = openDatabase(':memory:');
    try {
      seedSettings(db, {
        jellyfinEnabled: true,
        jellyfinUrl: 'http://jellyfin.local:8096',
        jellyfinApiKey: 'jf-secret-key-999',
        libraryRoots: [
          { id: 'tv', label: 'TV', containerPath: '/media/tv', jellyfinPath: '/mnt/tv' },
        ],
      });

      const now = 100_000;
      // Enqueue 5 episodes within the debounce window
      for (let ep = 1; ep <= 5; ep++) {
        enqueueJellyfinRefresh(db, {
          containerPath: `/media/tv/Show (2024)/Season 01/Show - S01E0${ep}.mkv`,
          mountRoot: '/media/tv',
          debounceMs: 5000,
          now: now + ep * 100,
        });
      }

      const pendingJobs = db
        .query<EventJobRow, []>("SELECT * FROM event_jobs WHERE status = 'pending'")
        .all();
      expect(pendingJobs.length).toBe(1);
      const payload = JSON.parse(pendingJobs[0]!.payload_json) as { targetPath: string };
      expect(payload.targetPath).toBe('/media/tv/Show (2024)/Season 01');

      // Now simulate transport failure on /Library/Media/Updated -> fallback to /Library/Refresh
      const calls: Array<{ url: string; method: string; auth: string | null; body?: string }> = [];
      const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        calls.push({
          url,
          method: init?.method ?? 'GET',
          auth: headers.get('authorization'),
          body: typeof init?.body === 'string' ? init.body : undefined,
        });
        if (url.endsWith('/Library/Media/Updated')) {
          return new Response('Internal error', { status: 500 });
        }
        if (url.endsWith('/Library/Refresh')) {
          return new Response(null, { status: 204 });
        }
        return new Response('Not found', { status: 404 });
      }) as typeof fetch;

      const eventBus = new DomainEventBus();
      const worker = new OutboxWorker({
        db,
        now: () => now + 10_000,
      });
      registerJellyfinListener({
        db,
        eventBus,
        outboxWorker: worker,
        fetchFn: mockFetch,
      });

      const processed = await worker.drain();
      expect(processed).toBe(1);
      expect(calls.length).toBe(2);
      expect(calls[0]!.url).toBe('http://jellyfin.local:8096/Library/Media/Updated');
      expect(calls[0]!.body).toContain('/mnt/tv/Show (2024)/Season 01');
      expect(calls[0]!.auth).toContain('Token="jf-secret-key-999"');
      expect(calls[1]!.url).toBe('http://jellyfin.local:8096/Library/Refresh');

      // Verify secret redaction when both endpoints fail
      const failingFetch = (async () => {
        throw new Error('Failed connecting with jf-secret-key-999');
      }) as unknown as typeof fetch;

      await expect(
        notifyJellyfinLibrary(db, '/media/tv/Show (2024)/Season 01', { fetchFn: failingFetch }),
      ).rejects.toThrow();

      try {
        await notifyJellyfinLibrary(db, '/media/tv/Show (2024)/Season 01', {
          fetchFn: failingFetch,
        });
      } catch (err) {
        expect((err as Error).message).not.toContain('jf-secret-key-999');
      }
    } finally {
      db.close();
    }
  });

  test('checkJellyfinAvailability queries Jellyfin, caches with TTL, merges local items, and fails open', async () => {
    const db = openDatabase(':memory:');
    try {
      const now = Date.now();
      // Create a user + local available request item (S01E03)
      db.query(
        'INSERT INTO users (username, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      ).run('viewer', 'hash', 'user', now, now);
      const userId = 1;
      db.query(
        `INSERT INTO requests (user_id, media_type, imdb_id, title, status, created_at, updated_at)
         VALUES (?, 'series', 'tt1234567', 'Test Show', 'partial', ?, ?)`,
      ).run(userId, now, now);
      db.query(
        `INSERT INTO request_items (request_id, season_key, episode_key, status, fulfillment_method, created_at, updated_at)
         VALUES (1, 1, 3, 'available', 'download', ?, ?)`,
      ).run(now, now);

      seedSettings(db, {
        jellyfinEnabled: true,
        jellyfinUrl: 'http://jellyfin.local:8096',
        jellyfinApiKey: 'secret-token-abc',
      });

      let fetchCalls = 0;
      const requestedUrls: string[] = [];
      const mockFetch = (async (input: RequestInfo | URL) => {
        fetchCalls += 1;
        const url = String(input);
        requestedUrls.push(url);
        const parsed = new URL(url);
        if (parsed.pathname === '/Items' && parsed.searchParams.get('ParentId') === 'series-1') {
          return new Response(
            JSON.stringify({
              Items: [
                { Id: 'ep-1', Type: 'Episode', ParentIndexNumber: 1, IndexNumber: 1 },
                { Id: 'ep-2', Type: 'Episode', ParentIndexNumber: 1, IndexNumber: 2 },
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
                  Id: 'series-1',
                  Type: 'Series',
                  Name: 'Test Show',
                  ProviderIds: { Imdb: 'tt1234567' },
                },
              ],
              TotalRecordCount: 1,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ Items: [], TotalRecordCount: 0 }), { status: 200 });
      }) as typeof fetch;

      let fakeNow = 50_000;
      const cache = new JellyfinAvailabilityCache({ ttlMs: 60_000, now: () => fakeNow });

      const first = await checkJellyfinAvailability(db, 'tt1234567', {
        fetchFn: mockFetch,
        cache,
      });
      expect(first.inLibrary).toBe(true);
      expect(first.movieAvailable).toBe(false);
      expect(first.source).toBe('hybrid');
      expect(first.episodes).toEqual([
        { season: 1, episode: 1 },
        { season: 1, episode: 2 },
        { season: 1, episode: 3 },
      ]);
      expect(fetchCalls).toBe(2);
      // Never sends unreliable AnyProviderIdEquals query param
      expect(requestedUrls.some((u) => u.includes('AnyProviderIdEquals'))).toBe(false);

      // Second call within TTL hits cache (no extra fetch!)
      fakeNow += 30_000;
      const cached = await checkJellyfinAvailability(db, 'tt1234567', {
        fetchFn: mockFetch,
        cache,
      });
      expect(cached.episodes).toEqual(first.episodes);
      expect(fetchCalls).toBe(2);

      // Checking another IMDb ID also reuses the cached library index with ZERO extra fetches
      const missingTitle = await checkJellyfinAvailability(db, 'tt9999999', {
        fetchFn: mockFetch,
        cache,
      });
      expect(missingTitle.inLibrary).toBe(false);
      expect(fetchCalls).toBe(2);

      // After TTL expires and Jellyfin is unreachable -> fails open cleanly to local available items
      fakeNow += 61_000;
      const downFetch = (async () => {
        throw new Error('ECONNREFUSED');
      }) as unknown as typeof fetch;

      const failedOpen = await checkJellyfinAvailability(db, 'tt1234567', {
        fetchFn: downFetch,
        cache,
      });
      expect(failedOpen.source).toBe('local');
      expect(failedOpen.inLibrary).toBe(true);
      expect(failedOpen.episodes).toEqual([{ season: 1, episode: 3 }]);
    } finally {
      db.close();
    }
  });

  test('cached library IMDb index paginates TotalRecordCount, matches ProviderIds case-insensitively, coalesces concurrent calls, and works with jellyfinEnabled=false', async () => {
    expect(extractImdbIdFromProviderIds({ Imdb: 'TT0133093' })).toBe('tt0133093');
    expect(extractImdbIdFromProviderIds({ imdb: '0133093' })).toBe('tt0133093');
    expect(extractImdbIdFromProviderIds({ IMDB: ' tt0903747 ' })).toBe('tt0903747');
    expect(extractImdbIdFromProviderIds({ Tmdb: '603' })).toBeNull();

    const db = openDatabase(':memory:');
    try {
      // jellyfinEnabled is FALSE (Auto Library Refresh OFF), but URL + API key are saved
      seedSettings(db, {
        jellyfinEnabled: false,
        jellyfinUrl: 'http://jellyfin.local:8096',
        jellyfinApiKey: 'jf-key-index-test',
        jellyfinExcludedLibraryIds: [],
        jellyfinExcludedTags: [],
      });

      // Auto library refresh still skips when jellyfinEnabled is false
      const notifyRes = await notifyJellyfinLibrary(db, '/media/movies/Test.mkv');
      expect(notifyRes).toEqual({ ok: true, skipped: true });

      const requestedUrls: string[] = [];
      let page1Calls = 0;
      let page2Calls = 0;
      const mockFetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        requestedUrls.push(url);
        const parsed = new URL(url);
        const startIndex = Number(parsed.searchParams.get('StartIndex') ?? '0');

        // Simulate 2 paginated pages with TotalRecordCount = 3
        if (startIndex === 0) {
          page1Calls += 1;
          await new Promise((r) => setTimeout(r, 10));
          return new Response(
            JSON.stringify({
              Items: [
                { Id: 'm-1', Type: 'Movie', ProviderIds: { Imdb: 'tt0133093' }, Tags: [] },
                { Id: 'm-2', Type: 'Movie', ProviderIds: { imdb: '0111161' }, Tags: [] },
              ],
              TotalRecordCount: 3,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        page2Calls += 1;
        return new Response(
          JSON.stringify({
            Items: [{ Id: 'm-3', Type: 'Movie', ProviderIds: { IMDB: 'TT0068646' }, Tags: [] }],
            TotalRecordCount: 3,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch;

      const cache = new JellyfinAvailabilityCache();

      // Fire 20 concurrent lookups (e.g. search page cards) against cold cache
      const imdbIds = [
        'tt0133093',
        'tt0111161',
        'tt0068646',
        ...Array.from({ length: 17 }, (_, i) => `tt88000${String(i).padStart(2, '0')}`),
      ];
      const results = await Promise.all(
        imdbIds.map((id) => checkJellyfinAvailability(db, id, { fetchFn: mockFetch, cache })),
      );

      // Coalesced into strictly 1 paginated scan (1 call for page 1 + 1 call for page 2)
      expect(page1Calls).toBe(1);
      expect(page2Calls).toBe(1);
      expect(requestedUrls.every((u) => !u.includes('AnyProviderIdEquals'))).toBe(true);

      // All 3 indexed movies matched across pages and ProviderIds casings
      expect(results[0]!.inLibrary).toBe(true);
      expect(results[1]!.inLibrary).toBe(true);
      expect(results[2]!.inLibrary).toBe(true);
      expect(results[3]!.inLibrary).toBe(false);
    } finally {
      db.close();
    }
  });

  test('POST /api/settings/test-jellyfin (admin-only, non-persisting) & GET /api/library/availability/:imdbId (any auth user)', async () => {
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      if (url === 'http://candidate-jf.local:8096/System/Info') {
        if (auth.includes('candidate-key-12345')) {
          return new Response(JSON.stringify({ ServerName: 'Home Jellyfin', Version: '10.10.3' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('Unauthorized', { status: 401 });
      }
      if (url.startsWith('http://candidate-jf.local:8096/Items')) {
        return new Response(
          JSON.stringify({
            Items: [
              { Id: 'm1', Type: 'Movie', Name: 'The Matrix', ProviderIds: { Imdb: 'tt0133093' } },
            ],
            TotalRecordCount: 1,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not found', { status: 404 });
    }) as typeof fetch;

    const runtime = createAppRuntime({
      config: loadConfig({}),
      dbPath: ':memory:',
      jellyfinFetch: mockFetch,
    });
    runtimes.push(runtime);
    const { app, db } = runtime;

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
      body: JSON.stringify({
        username: 'regular',
        password: 'RegularPassword123!',
        role: 'user',
      }),
    });
    const userLogin = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'regular', password: 'RegularPassword123!' }),
    });
    const userCookie = extractCookie(userLogin);

    // Normal user gets 403 on test-jellyfin
    const forbiddenTest = await app.request('/api/settings/test-jellyfin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: userCookie },
      body: JSON.stringify({
        jellyfinUrl: 'http://candidate-jf.local:8096',
        jellyfinApiKey: 'candidate-key-12345',
      }),
    });
    expect(forbiddenTest.status).toBe(403);

    // Admin tests unsaved candidate without persisting it
    const okTest = await app.request('/api/settings/test-jellyfin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        jellyfinUrl: 'http://candidate-jf.local:8096',
        jellyfinApiKey: 'candidate-key-12345',
      }),
    });
    expect(okTest.status).toBe(200);
    const okBody = (await okTest.json()) as { ok: boolean; serverName?: string; version?: string };
    expect(okBody).toEqual({ ok: true, serverName: 'Home Jellyfin', version: '10.10.3' });

    // Confirm settings were NOT persisted by test endpoint
    const settingsRes = await app.request('/api/settings', {
      headers: { Cookie: adminCookie },
    });
    const settingsBody = (await settingsRes.json()) as {
      settings: { jellyfinUrl: string | null; hasJellyfinApiKey: boolean };
    };
    expect(settingsBody.settings.jellyfinUrl).toBeNull();
    expect(settingsBody.settings.hasJellyfinApiKey).toBe(false);

    // Test redacted error when candidate fails
    const badRes = await testJellyfinConnection(
      db,
      {
        jellyfinUrl: 'http://candidate-jf.local:8096',
        jellyfinApiKey: 'wrong-super-secret-token',
      },
      { fetchFn: mockFetch },
    );
    expect(badRes.ok).toBe(false);
    expect(badRes.error).not.toContain('wrong-super-secret-token');

    // Now persist Jellyfin settings and let normal user query /api/library/availability/:imdbId
    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        jellyfinEnabled: true,
        jellyfinUrl: 'http://candidate-jf.local:8096',
        jellyfinApiKey: 'candidate-key-12345',
      }),
    });

    const availRes = await app.request('/api/library/availability/tt0133093', {
      headers: { Cookie: userCookie },
    });
    expect(availRes.status).toBe(200);
    expect(await availRes.json()).toEqual({
      imdbId: 'tt0133093',
      inLibrary: true,
      movieAvailable: true,
      episodes: [],
      source: 'jellyfin',
    });

    // Unauthenticated availability returns 401
    expect((await app.request('/api/library/availability/tt0133093')).status).toBe(401);
  });

  test('GET & POST /api/jellyfin/libraries enforce admin RBAC, support unsaved candidates, and redact secrets', async () => {
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get('authorization') ?? '';

      if (url === 'http://candidate-jf.local:8096/Library/VirtualFolders') {
        if (auth.includes('candidate-key-secret')) {
          return new Response(
            JSON.stringify([
              {
                ItemId: 'lib-movies',
                Name: 'Movies',
                CollectionType: 'movies',
                Locations: ['/data/movies'],
              },
              {
                ItemId: 'lib-private',
                Name: 'Private Vault',
                CollectionType: null,
                Locations: ['/data/private'],
              },
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        throw new Error('Upstream rejected token leaked-candidate-token-999');
      }

      if (url === 'http://saved-jf.local:8096/Library/VirtualFolders') {
        if (auth.includes('saved-key-secret')) {
          return new Response(
            JSON.stringify([
              {
                ItemId: 'lib-tv',
                Name: 'TV Shows',
                CollectionType: 'tvshows',
                Locations: ['/data/tv'],
              },
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('Unauthorized', { status: 401 });
      }

      return new Response('Not found', { status: 404 });
    }) as typeof fetch;

    const runtime = createAppRuntime({
      config: loadConfig({}),
      dbPath: ':memory:',
      jellyfinFetch: mockFetch,
    });
    runtimes.push(runtime);
    const { app, db } = runtime;

    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'AdminPassword123!' }),
    });
    const adminCookie = extractCookie(setupRes);

    await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        username: 'viewer',
        password: 'ViewerPassword123!',
        role: 'user',
      }),
    });
    const userLogin = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'viewer', password: 'ViewerPassword123!' }),
    });
    const userCookie = extractCookie(userLogin);

    // Unauthenticated -> 401, normal user -> 403
    expect((await app.request('/api/jellyfin/libraries')).status).toBe(401);
    expect(
      (await app.request('/api/jellyfin/libraries', { headers: { Cookie: userCookie } })).status,
    ).toBe(403);
    expect(
      (
        await app.request('/api/jellyfin/libraries', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: userCookie },
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(403);

    // Unconfigured saved credentials -> 400
    const missingRes = await app.request('/api/jellyfin/libraries', {
      headers: { Cookie: adminCookie },
    });
    expect(missingRes.status).toBe(400);

    // POST with unsaved candidate returns normalized libraries without persisting settings
    const candidateRes = await app.request('/api/jellyfin/libraries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        jellyfinUrl: 'http://candidate-jf.local:8096',
        jellyfinApiKey: 'candidate-key-secret',
      }),
    });
    expect(candidateRes.status).toBe(200);
    expect(await candidateRes.json()).toEqual({
      libraries: [
        {
          id: 'lib-movies',
          name: 'Movies',
          collectionType: 'movies',
          locations: ['/data/movies'],
        },
        {
          id: 'lib-private',
          name: 'Private Vault',
          collectionType: null,
          locations: ['/data/private'],
        },
      ],
    });

    // Candidate credentials were NOT persisted
    const settingsCheck = await app.request('/api/settings', {
      headers: { Cookie: adminCookie },
    });
    const settingsJson = (await settingsCheck.json()) as {
      settings: { jellyfinUrl: string | null; hasJellyfinApiKey: boolean };
    };
    expect(settingsJson.settings.jellyfinUrl).toBeNull();
    expect(settingsJson.settings.hasJellyfinApiKey).toBe(false);

    // Secret redaction on 502 transport failure
    const errRes = await app.request('/api/jellyfin/libraries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        jellyfinUrl: 'http://candidate-jf.local:8096',
        jellyfinApiKey: 'leaked-candidate-token-999',
      }),
    });
    expect(errRes.status).toBe(502);
    const errText = await errRes.text();
    expect(errText).not.toContain('leaked-candidate-token-999');

    // Save credentials -> GET /api/jellyfin/libraries uses stored creds
    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        jellyfinEnabled: true,
        jellyfinUrl: 'http://saved-jf.local:8096',
        jellyfinApiKey: 'saved-key-secret',
      }),
    });

    const savedRes = await app.request('/api/jellyfin/libraries', {
      headers: { Cookie: adminCookie },
    });
    expect(savedRes.status).toBe(200);
    expect(await savedRes.json()).toEqual({
      libraries: [
        {
          id: 'lib-tv',
          name: 'TV Shows',
          collectionType: 'tvshows',
          locations: ['/data/tv'],
        },
      ],
    });

    // Direct service call sanity check
    const direct = await listJellyfinLibraries(db, undefined, { fetchFn: mockFetch });
    expect(direct).toHaveLength(1);
    expect(direct[0]!.id).toBe('lib-tv');
  });

  test('checkJellyfinAvailability excludes by library, preserves multi-library items, handles all-excluded, and prevents local leaks', async () => {
    const db = openDatabase(':memory:');
    try {
      const now = Date.now();
      db.query(
        'INSERT INTO users (username, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      ).run('viewer', 'hash', 'user', now, now);

      // Local available record for tt1111111 (which exists ONLY in excluded lib-private)
      db.query(
        `INSERT INTO requests (user_id, media_type, imdb_id, title, status, created_at, updated_at)
         VALUES (1, 'movie', 'tt1111111', 'Hidden Local Movie', 'available', ?, ?)`,
      ).run(now, now);
      db.query(
        `INSERT INTO request_items (request_id, season_key, episode_key, status, fulfillment_method, created_at, updated_at)
         VALUES (1, -1, -1, 'available', 'download', ?, ?)`,
      ).run(now, now);

      // Local available record for tt4444444 (newly downloaded, not in Jellyfin yet)
      db.query(
        `INSERT INTO requests (user_id, media_type, imdb_id, title, status, created_at, updated_at)
         VALUES (1, 'movie', 'tt4444444', 'Fresh Local Movie', 'available', ?, ?)`,
      ).run(now, now);
      db.query(
        `INSERT INTO request_items (request_id, season_key, episode_key, status, fulfillment_method, created_at, updated_at)
         VALUES (2, -1, -1, 'available', 'download', ?, ?)`,
      ).run(now, now);

      seedSettings(db, {
        jellyfinEnabled: true,
        jellyfinUrl: 'http://jellyfin.local:8096',
        jellyfinApiKey: 'jf-key-lib-test',
        jellyfinExcludedLibraryIds: ['lib-private'],
        jellyfinExcludedTags: [],
      });

      const requestedUrls: string[] = [];
      const mockFetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        requestedUrls.push(url);
        const parsed = new URL(url);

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

          // lib-movies contains ONLY tt2222222
          if (parentId === 'lib-movies') {
            return new Response(
              JSON.stringify({
                Items: [
                  {
                    Id: 'm-pub',
                    Type: 'Movie',
                    ProviderIds: { Imdb: 'tt2222222' },
                    Tags: [],
                  },
                ],
                TotalRecordCount: 1,
              }),
              { status: 200 },
            );
          }

          // Unscoped /Items returns items across ALL libraries (tt1111111 in lib-private + tt2222222 in both)
          return new Response(
            JSON.stringify({
              Items: [
                {
                  Id: 'm-priv',
                  Type: 'Movie',
                  ProviderIds: { Imdb: 'tt1111111' },
                  Tags: [],
                },
                {
                  Id: 'm-pub',
                  Type: 'Movie',
                  ProviderIds: { Imdb: 'tt2222222' },
                  Tags: [],
                },
                {
                  Id: 'm-priv-dup',
                  Type: 'Movie',
                  ProviderIds: { Imdb: 'tt2222222' },
                  Tags: [],
                },
              ],
              TotalRecordCount: 3,
            }),
            { status: 200 },
          );
        }

        return new Response('Not found', { status: 404 });
      }) as typeof fetch;

      const cache = new JellyfinAvailabilityCache({ ttlMs: 60_000 });

      // 1) Title ONLY in excluded library is hidden AND does not leak via local request_items
      const hidden = await checkJellyfinAvailability(db, 'tt1111111', {
        fetchFn: mockFetch,
        cache,
      });
      expect(hidden).toEqual({
        imdbId: 'tt1111111',
        inLibrary: false,
        movieAvailable: false,
        episodes: [],
        source: 'jellyfin',
      });
      // Must query ParentId=lib-movies and NEVER ParentId=lib-private
      expect(requestedUrls.some((u) => u.includes('ParentId=lib-movies'))).toBe(true);
      expect(requestedUrls.some((u) => u.includes('ParentId=lib-private'))).toBe(false);

      // 2) Title present in BOTH excluded + included libraries remains visible
      const shared = await checkJellyfinAvailability(db, 'tt2222222', {
        fetchFn: mockFetch,
        cache,
      });
      expect(shared).toEqual({
        imdbId: 'tt2222222',
        inLibrary: true,
        movieAvailable: true,
        episodes: [],
        source: 'jellyfin',
      });

      // 3) Newly downloaded local title NOT in Jellyfin yet still merges cleanly as hybrid
      const localOnly = await checkJellyfinAvailability(db, 'tt4444444', {
        fetchFn: mockFetch,
        cache,
      });
      expect(localOnly).toEqual({
        imdbId: 'tt4444444',
        inLibrary: true,
        movieAvailable: true,
        episodes: [],
        source: 'hybrid',
      });

      // 4) Excluding ALL libraries returns inLibrary: false (even for tt2222222)
      seedSettings(db, {
        jellyfinExcludedLibraryIds: ['lib-movies', 'lib-private'],
      });
      const allExcluded = await checkJellyfinAvailability(db, 'tt2222222', {
        fetchFn: mockFetch,
        cache,
      });
      expect(allExcluded).toEqual({
        imdbId: 'tt2222222',
        inLibrary: false,
        movieAvailable: false,
        episodes: [],
        source: 'jellyfin',
      });
    } finally {
      db.close();
    }
  });

  test('checkJellyfinAvailability excludes by tags case-insensitively across movies, series, and episodes without local leaks', async () => {
    const db = openDatabase(':memory:');
    try {
      const now = Date.now();
      db.query(
        'INSERT INTO users (username, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      ).run('viewer', 'hash', 'user', now, now);

      // Local available record for tag-hidden series tt5555555
      db.query(
        `INSERT INTO requests (user_id, media_type, imdb_id, title, status, created_at, updated_at)
         VALUES (1, 'series', 'tt5555555', 'Tagged Hidden Series', 'available', ?, ?)`,
      ).run(now, now);
      db.query(
        `INSERT INTO request_items (request_id, season_key, episode_key, status, fulfillment_method, created_at, updated_at)
         VALUES (1, 1, 1, 'available', 'download', ?, ?)`,
      ).run(now, now);

      seedSettings(db, {
        jellyfinEnabled: true,
        jellyfinUrl: 'http://jellyfin.local:8096',
        jellyfinApiKey: 'jf-key-tag-test',
        jellyfinExcludedLibraryIds: [],
        jellyfinExcludedTags: ['private', 'hidden'],
      });

      const requestedUrls: string[] = [];
      const mockFetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        requestedUrls.push(url);
        const parsed = new URL(url);
        const parentId = parsed.searchParams.get('ParentId');

        if (parentId === 's-mixed') {
          return new Response(
            JSON.stringify({
              Items: [
                {
                  Id: 'ep-1',
                  Type: 'Episode',
                  ParentIndexNumber: 1,
                  IndexNumber: 1,
                  Tags: ['Private'],
                },
                {
                  Id: 'ep-2',
                  Type: 'Episode',
                  ParentIndexNumber: 1,
                  IndexNumber: 2,
                  Tags: ['Public'],
                },
              ],
              TotalRecordCount: 2,
            }),
            { status: 200 },
          );
        }

        if (parsed.pathname === '/Items') {
          return new Response(
            JSON.stringify({
              Items: [
                {
                  Id: 'm-tag',
                  Type: 'Movie',
                  ProviderIds: { Imdb: 'tt5555551' },
                  Tags: ['Action', 'PrIvAtE'],
                },
                {
                  Id: 'm-ok',
                  Type: 'Movie',
                  ProviderIds: { imdb: 'tt5555552' },
                  Tags: ['Sci-Fi', '4K'],
                },
                {
                  Id: 's-hidden',
                  Type: 'Series',
                  ProviderIds: { IMDB: 'tt5555555' },
                  Tags: ['HIDDEN'],
                },
                {
                  Id: 's-mixed',
                  Type: 'Series',
                  ProviderIds: { Imdb: 'tt5555556' },
                  Tags: ['Drama'],
                },
              ],
              TotalRecordCount: 4,
            }),
            { status: 200 },
          );
        }

        return new Response(JSON.stringify({ Items: [], TotalRecordCount: 0 }), { status: 200 });
      }) as typeof fetch;

      const cache = new JellyfinAvailabilityCache({ ttlMs: 60_000 });

      // 1) Movie with excluded tag -> hidden
      const hiddenMovie = await checkJellyfinAvailability(db, 'tt5555551', {
        fetchFn: mockFetch,
        cache,
      });
      expect(hiddenMovie).toEqual({
        imdbId: 'tt5555551',
        inLibrary: false,
        movieAvailable: false,
        episodes: [],
        source: 'jellyfin',
      });
      expect(requestedUrls[0]).toContain('Fields=ProviderIds,Tags,Path');

      // 2) Movie with non-excluded tags -> visible
      const visibleMovie = await checkJellyfinAvailability(db, 'tt5555552', {
        fetchFn: mockFetch,
        cache,
      });
      expect(visibleMovie.inLibrary).toBe(true);
      expect(visibleMovie.movieAvailable).toBe(true);

      // 3) Series with excluded tag -> hides entire series, skips episode fetch, and suppresses local leak
      const hiddenSeries = await checkJellyfinAvailability(db, 'tt5555555', {
        fetchFn: mockFetch,
        cache,
      });
      expect(hiddenSeries).toEqual({
        imdbId: 'tt5555555',
        inLibrary: false,
        movieAvailable: false,
        episodes: [],
        source: 'jellyfin',
      });
      expect(requestedUrls.some((u) => u.includes('ParentId=s-hidden'))).toBe(false);

      // 4) Episode-level tag hides only tagged episode, keeps others
      const mixedSeries = await checkJellyfinAvailability(db, 'tt5555556', {
        fetchFn: mockFetch,
        cache,
      });
      expect(mixedSeries).toEqual({
        imdbId: 'tt5555556',
        inLibrary: true,
        movieAvailable: false,
        episodes: [{ season: 1, episode: 2 }],
        source: 'jellyfin',
      });

      // 5) Cache key changes immediately when excluded tags change
      seedSettings(db, { jellyfinExcludedTags: [] });
      const nowVisibleMovie = await checkJellyfinAvailability(db, 'tt5555551', {
        fetchFn: mockFetch,
        cache,
      });
      expect(nowVisibleMovie.inLibrary).toBe(true);
      expect(nowVisibleMovie.movieAvailable).toBe(true);
    } finally {
      db.close();
    }
  });

  test('PUT /api/settings and download.completed immediately invalidate Jellyfin library index and virtual-folders caches', async () => {
    let virtualFolderFetches = 0;
    let itemsFetches = 0;

    const mockFetch = (async (input: RequestInfo | URL) => {
      const parsed = new URL(String(input));
      if (parsed.pathname === '/Library/VirtualFolders') {
        virtualFolderFetches += 1;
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
        itemsFetches += 1;
        const parentId = parsed.searchParams.get('ParentId');
        if (parentId === 'lib-movies') {
          return new Response(JSON.stringify({ Items: [], TotalRecordCount: 0 }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            Items: [
              {
                Id: 'm-priv',
                Type: 'Movie',
                ProviderIds: { Imdb: 'tt0133093' },
                Tags: ['private'],
              },
            ],
            TotalRecordCount: 1,
          }),
          { status: 200 },
        );
      }
      return new Response('Not found', { status: 404 });
    }) as typeof fetch;

    const runtime = createAppRuntime({
      config: loadConfig({}),
      dbPath: ':memory:',
      jellyfinFetch: mockFetch,
    });
    runtimes.push(runtime);
    const { app, eventBus } = runtime;

    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'AdminPassword123!' }),
    });
    const adminCookie = extractCookie(setupRes);

    // Enable Jellyfin with no exclusions
    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        jellyfinEnabled: true,
        jellyfinUrl: 'http://jellyfin.local:8096',
        jellyfinApiKey: 'jf-cache-key',
      }),
    });

    // First availability check -> visible and cached
    const avail1 = await app.request('/api/library/availability/tt0133093', {
      headers: { Cookie: adminCookie },
    });
    expect(((await avail1.json()) as { inLibrary: boolean }).inLibrary).toBe(true);
    expect(itemsFetches).toBe(1);

    // Cached repeat call -> no new fetch
    const avail1Cached = await app.request('/api/library/availability/tt0133093', {
      headers: { Cookie: adminCookie },
    });
    expect(((await avail1Cached.json()) as { inLibrary: boolean }).inLibrary).toBe(true);
    expect(itemsFetches).toBe(1);

    // download.completed immediately invalidates the cached library index
    eventBus.emit('download.completed', {
      downloadId: 1,
      destinationPath: '/media/movies/The Matrix (1999)/The Matrix (1999).mkv',
    });
    const availAfterDownload = await app.request('/api/library/availability/tt0133093', {
      headers: { Cookie: adminCookie },
    });
    expect(((await availAfterDownload.json()) as { inLibrary: boolean }).inLibrary).toBe(true);
    expect(itemsFetches).toBe(2);

    // Save excluded library via PUT /api/settings -> immediately invalidates cache!
    const putExcl = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        jellyfinExcludedLibraryIds: ['lib-private'],
      }),
    });
    expect(putExcl.status).toBe(200);

    const avail2 = await app.request('/api/library/availability/tt0133093', {
      headers: { Cookie: adminCookie },
    });
    expect(((await avail2.json()) as { inLibrary: boolean }).inLibrary).toBe(false);
    expect(virtualFolderFetches).toBe(1);

    // Save Jellyfin settings again -> virtual folders cache is also invalidated
    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        jellyfinExcludedLibraryIds: ['lib-private'],
        jellyfinExcludedTags: ['private'],
      }),
    });

    const avail3 = await app.request('/api/library/availability/tt0133093', {
      headers: { Cookie: adminCookie },
    });
    expect(((await avail3.json()) as { inLibrary: boolean }).inLibrary).toBe(false);
    expect(virtualFolderFetches).toBe(2);
  });

  test('mapJellyfinToContainerPath performs exact longest-prefix inverse mapping on segment boundaries', () => {
    const roots = [
      { id: 'all', label: 'All', containerPath: '/media', jellyfinPath: '/data' },
      { id: 'tv', label: 'TV', containerPath: '/media/tv', jellyfinPath: '/data/shows' },
      {
        id: 'movies',
        label: 'Movies',
        containerPath: '/media/movies/',
        jellyfinPath: '/data/films/',
      },
    ];

    // Longest-prefix match picks /data/shows over /data
    expect(
      mapJellyfinToContainerPath('/data/shows/Andor (2022)/Season 01/Andor - S01E01.mkv', roots),
    ).toEqual({
      containerPath: '/media/tv/Andor (2022)/Season 01/Andor - S01E01.mkv',
      matchedRootId: 'tv',
      mapped: true,
    });

    // Exact root match
    expect(mapJellyfinToContainerPath('/data/films', roots)).toEqual({
      containerPath: '/media/movies',
      matchedRootId: 'movies',
      mapped: true,
    });

    // Segment boundary: /data/shows2 must NOT match /data/shows (falls back to /data -> /media/shows2)
    expect(mapJellyfinToContainerPath('/data/shows2/Ep.mkv', roots)).toEqual({
      containerPath: '/media/shows2/Ep.mkv',
      matchedRootId: 'all',
      mapped: true,
    });

    // Completely unmapped path
    expect(mapJellyfinToContainerPath('/unmapped/video.mkv', roots)).toEqual({
      containerPath: '/unmapped/video.mkv',
      matchedRootId: null,
      mapped: false,
    });
  });

  test('resolveJellyfinMediaPaths resolves movies, deduplicates multi-episode Path items, flags unmapped roots, and degrades gracefully', async () => {
    const tempRoot = realpathSync(mkdtempSync(path.join(tmpdir(), 'bro-watch-jf-paths-')));
    const moviesRoot = path.join(tempRoot, 'movies');
    const tvRoot = path.join(tempRoot, 'tv');
    const movieDir = path.join(moviesRoot, 'Dune (2021)');
    const seasonDir = path.join(tvRoot, 'Andor (2022)', 'Season 01');
    mkdirSync(movieDir, { recursive: true });
    mkdirSync(seasonDir, { recursive: true });

    const movieFile = path.join(movieDir, 'Dune (2021).mkv');
    const ep1File = path.join(seasonDir, 'Andor - S01E01-E02.mkv');
    const ep3File = path.join(seasonDir, 'Andor - S01E03.mkv');
    writeFileSync(movieFile, 'video');
    writeFileSync(ep1File, 'video');
    writeFileSync(ep3File, 'video');

    const db = openDatabase(':memory:');
    try {
      const mockJfKey = ['mock', 'jf', 'path', 'key'].join('-');
      seedSettings(db, {
        jellyfinEnabled: true,
        jellyfinUrl: 'http://jellyfin.local:8096',
        jellyfinApiKey: mockJfKey,
        libraryRoots: [
          { id: 'movies', label: 'Movies', containerPath: moviesRoot, jellyfinPath: '/jf/movies' },
          { id: 'tv', label: 'TV', containerPath: tvRoot, jellyfinPath: '/jf/tv' },
        ],
      });

      const requestedUrls: string[] = [];
      const mockFetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        requestedUrls.push(url);
        const parsed = new URL(url);
        if (
          parsed.pathname === '/Items' &&
          parsed.searchParams.get('ParentId') === 'series-andor'
        ) {
          expect(parsed.searchParams.get('Fields')).toContain('Path');
          return new Response(
            JSON.stringify({
              Items: [
                {
                  Id: 'ep-1-2',
                  Type: 'Episode',
                  ParentIndexNumber: 1,
                  IndexNumber: 1,
                  IndexNumberEnd: 2,
                  Path: '/jf/tv/Andor (2022)/Season 01/Andor - S01E01-E02.mkv',
                },
                {
                  Id: 'ep-3',
                  Type: 'Episode',
                  ParentIndexNumber: 1,
                  IndexNumber: 3,
                  Path: '/jf/tv/Andor (2022)/Season 01/Andor - S01E03.mkv',
                },
                {
                  Id: 'ep-unmapped',
                  Type: 'Episode',
                  ParentIndexNumber: 1,
                  IndexNumber: 4,
                  Path: '/other/root/Andor - S01E04.mkv',
                },
              ],
              TotalRecordCount: 3,
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            Items: [
              {
                Id: 'movie-dune',
                Type: 'Movie',
                ProviderIds: { Imdb: 'tt1160419' },
                Path: '/jf/movies/Dune (2021)/Dune (2021).mkv',
              },
              {
                Id: 'series-andor',
                Type: 'Series',
                ProviderIds: { Imdb: 'tt9253284' },
              },
            ],
            TotalRecordCount: 2,
          }),
          { status: 200 },
        );
      }) as typeof fetch;

      const movieResult = await resolveJellyfinMediaPaths(
        db,
        'movie',
        'tt1160419',
        [moviesRoot, tvRoot],
        { fetchFn: mockFetch },
      );
      expect(movieResult.warning).toBeUndefined();
      expect(movieResult.items).toHaveLength(1);
      expect(movieResult.items[0]).toMatchObject({
        jellyfinItemId: 'movie-dune',
        mediaType: 'movie',
        containerPath: movieFile,
        pathResolved: true,
      });

      const seriesResult = await resolveJellyfinMediaPaths(
        db,
        'series',
        'tt9253284',
        [moviesRoot, tvRoot],
        { fetchFn: mockFetch },
      );
      expect(seriesResult.warning).toBeUndefined();
      expect(seriesResult.items).toHaveLength(3);
      expect(seriesResult.items[0]).toMatchObject({
        season: 1,
        episode: 1,
        multiEpisodeRange: { start: 1, end: 2 },
        containerPath: ep1File,
        pathResolved: true,
      });
      expect(seriesResult.items[1]).toMatchObject({
        season: 1,
        episode: 3,
        containerPath: ep3File,
        pathResolved: true,
      });
      expect(seriesResult.items[1]!.multiEpisodeRange).toBeUndefined();
      expect(seriesResult.items[2]).toMatchObject({
        season: 1,
        episode: 4,
        containerPath: null,
        pathResolved: false,
        reason: 'UNMAPPED_JELLYFIN_PATH',
      });

      // Unreachable Jellyfin degrades gracefully with redacted warning
      const failingFetch = (async () => {
        throw new Error(`Network error with ${mockJfKey}`);
      }) as unknown as typeof fetch;
      const degraded = await resolveJellyfinMediaPaths(
        db,
        'movie',
        'tt1160419',
        [moviesRoot, tvRoot],
        { fetchFn: failingFetch },
      );
      expect(degraded.items).toEqual([]);
      expect(degraded.warning).toBeDefined();
      expect(degraded.warning).not.toContain(mockJfKey);
    } finally {
      db.close();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('POST /api/jellyfin/refresh enforces admin RBAC, triggers /Library/Refresh with saved or candidate credentials, invalidates availability cache, and redacts errors', async () => {
    const refreshCalls: Array<{ url: string; auth: string | null }> = [];
    let itemsFetches = 0;
    let shouldFail = false;

    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const parsed = new URL(url);
      const auth = new Headers(init?.headers).get('Authorization');

      if (parsed.pathname === '/Library/Refresh' && init?.method === 'POST') {
        refreshCalls.push({ url, auth });
        if (shouldFail) {
          throw new Error('Upstream error using secret-cand-key');
        }
        return new Response(null, { status: 204 });
      }

      if (parsed.pathname === '/Items') {
        itemsFetches += 1;
        return new Response(
          JSON.stringify({
            Items: [
              {
                Id: 'm1',
                Type: 'Movie',
                ProviderIds: { Imdb: 'tt0133093' },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      return new Response('Not found', { status: 404 });
    }) as unknown as typeof fetch;

    const runtime = createAppRuntime({
      config: loadConfig({ COOKIE_SECURE: 'false' }),
      dbPath: ':memory:',
      jellyfinFetch: mockFetch,
    });

    try {
      const { app } = runtime;

      const setupRes = await app.request('/api/auth/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'AdminPassword123!' }),
      });
      const adminCookie = extractCookie(setupRes);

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

      // Non-admin user gets 403
      const userRes = await app.request('/api/jellyfin/refresh', {
        method: 'POST',
        headers: { Cookie: aliceCookie },
      });
      expect(userRes.status).toBe(403);

      // Unconfigured Jellyfin gets 400
      const unconfiguredRes = await app.request('/api/jellyfin/refresh', {
        method: 'POST',
        headers: { Cookie: adminCookie },
      });
      expect(unconfiguredRes.status).toBe(400);

      // Save Jellyfin settings
      await app.request('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          jellyfinEnabled: true,
          jellyfinUrl: 'http://jellyfin.local:8096',
          jellyfinApiKey: 'saved-jf-secret-key',
        }),
      });

      // Populate availability cache first
      const avail1 = await app.request('/api/library/availability/tt0133093', {
        headers: { Cookie: adminCookie },
      });
      expect(avail1.status).toBe(200);
      expect(itemsFetches).toBe(1);

      // Trigger refresh with saved credentials
      const refreshRes = await app.request('/api/jellyfin/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({}),
      });
      expect(refreshRes.status).toBe(200);
      expect(await refreshRes.json()).toEqual({ ok: true });
      expect(refreshCalls).toHaveLength(1);
      expect(refreshCalls[0]!.url).toBe('http://jellyfin.local:8096/Library/Refresh');
      expect(refreshCalls[0]!.auth).toContain('Token="saved-jf-secret-key"');

      // Availability cache was invalidated so next check fetches fresh /Items
      const avail2 = await app.request('/api/library/availability/tt0133093', {
        headers: { Cookie: adminCookie },
      });
      expect(avail2.status).toBe(200);
      expect(itemsFetches).toBe(2);

      // Candidate override works without saving
      const candidateRes = await app.request('/api/jellyfin/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          jellyfinUrl: 'http://other-jellyfin.local:8096/',
          jellyfinApiKey: 'secret-cand-key',
        }),
      });
      expect(candidateRes.status).toBe(200);
      expect(refreshCalls).toHaveLength(2);
      expect(refreshCalls[1]!.url).toBe('http://other-jellyfin.local:8096/Library/Refresh');
      expect(refreshCalls[1]!.auth).toContain('Token="secret-cand-key"');

      // Upstream error returns 502 with secret redacted
      shouldFail = true;
      const errRes = await app.request('/api/jellyfin/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          jellyfinUrl: 'http://other-jellyfin.local:8096',
          jellyfinApiKey: 'secret-cand-key',
        }),
      });
      expect(errRes.status).toBe(502);
      const errBody = (await errRes.json()) as { error: string };
      expect(errBody.error).not.toContain('secret-cand-key');
    } finally {
      runtime.close();
    }
  });
});
