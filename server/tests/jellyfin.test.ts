import { afterEach, describe, expect, test } from 'bun:test';
import { SESSION_COOKIE_NAME } from '../src/auth';
import { loadConfig } from '../src/config';
import { openDatabase, type EventJobRow } from '../src/db';
import { DomainEventBus } from '../src/events/bus';
import { OutboxWorker } from '../src/events/outbox';
import { createAppRuntime, type AppRuntime } from '../src/index';
import {
  enqueueJellyfinRefresh,
  registerJellyfinListener,
} from '../src/listeners/jellyfin';
import {
  JellyfinAvailabilityCache,
  checkJellyfinAvailability,
  mapContainerToJellyfinPath,
  notifyJellyfinLibrary,
  testJellyfinConnection,
} from '../src/services/jellyfin';

function extractCookie(res: Response): string {
  const header = res.headers.get('set-cookie') ?? '';
  const match = header.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`));
  if (!match?.[1]) throw new Error('Missing cookie');
  return `${SESSION_COOKIE_NAME}=${match[1]}`;
}

function seedSettings(
  db: ReturnType<typeof openDatabase>,
  values: Record<string, unknown>,
): void {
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

      let now = 100_000;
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
      const mockFetch = (async (input: RequestInfo | URL) => {
        fetchCalls += 1;
        const url = String(input);
        if (url.includes('AnyProviderIdEquals=imdb.tt1234567')) {
          return new Response(
            JSON.stringify({
              Items: [{ Id: 'series-1', Type: 'Series', Name: 'Test Show' }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('ParentId=series-1')) {
          return new Response(
            JSON.stringify({
              Items: [
                { Id: 'ep-1', Type: 'Episode', ParentIndexNumber: 1, IndexNumber: 1 },
                { Id: 'ep-2', Type: 'Episode', ParentIndexNumber: 1, IndexNumber: 2 },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ Items: [] }), { status: 200 });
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

      // Second call within TTL hits cache (no extra fetch!)
      fakeNow += 30_000;
      const cached = await checkJellyfinAvailability(db, 'tt1234567', {
        fetchFn: mockFetch,
        cache,
      });
      expect(cached.episodes).toEqual(first.episodes);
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

  test('POST /api/settings/test-jellyfin (admin-only, non-persisting) & GET /api/library/availability/:imdbId (any auth user)', async () => {
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      if (url === 'http://candidate-jf.local:8096/System/Info') {
        if (auth.includes('candidate-key-12345')) {
          return new Response(
            JSON.stringify({ ServerName: 'Home Jellyfin', Version: '10.10.3' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('Unauthorized', { status: 401 });
      }
      if (url.includes('AnyProviderIdEquals=imdb.tt0133093')) {
        return new Response(
          JSON.stringify({ Items: [{ Id: 'm1', Type: 'Movie', Name: 'The Matrix' }] }),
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
});
