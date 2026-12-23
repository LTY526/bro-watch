import { afterEach, describe, expect, test } from 'bun:test';
import { SESSION_COOKIE_NAME } from '../src/auth';
import { loadConfig } from '../src/config';
import { createAppRuntime, type AppRuntime } from '../src/index';
import {
  CinemetaService,
  type CatalogMetaDTO,
  type CatalogSearchCard,
  type FetchLike,
} from '../src/services/cinemeta';

const runtimes: AppRuntime[] = [];

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...(headers ?? {}),
    },
  });
}

function makeRuntime(options?: {
  fetchFn?: FetchLike;
  cinemetaService?: CinemetaService;
}): AppRuntime {
  const runtime = createAppRuntime({
    config: loadConfig({
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'AdminPassword123!',
    }),
    dbPath: ':memory:',
    fetchFn: options?.fetchFn,
    cinemetaService: options?.cinemetaService,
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

describe('Cinemeta Catalog Service & Router', () => {
  test('requires authentication and allows both admin and normal user roles', async () => {
    const fetchFn: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/catalog/movie/')) {
        return jsonResponse({
          metas: [
            {
              id: 'tt1375666',
              type: 'movie',
              name: 'Inception',
              releaseInfo: '2010',
              poster: 'https://images.example.com/inception.jpg',
              description: 'A mind-bending thriller.',
            },
          ],
        });
      }
      if (url.includes('/catalog/series/')) {
        return jsonResponse({ metas: [] });
      }
      if (url.includes('/meta/movie/tt1375666.json')) {
        return jsonResponse({
          meta: {
            id: 'tt1375666',
            type: 'movie',
            name: 'Inception',
            releaseInfo: '2010',
            poster: 'https://images.example.com/inception.jpg',
            description: 'A mind-bending thriller.',
            genres: ['Sci-Fi', 'Action'],
            imdbRating: '8.8',
            runtime: '148 min',
          },
        });
      }
      return jsonResponse({}, 404);
    };

    const { app } = makeRuntime({ fetchFn });
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    const createUserRes = await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'viewer', password: 'ViewerPassword123!', role: 'user' }),
    });
    expect(createUserRes.status).toBe(201);
    const userCookie = await loginAs(app, 'viewer', 'ViewerPassword123!');

    // Unauthenticated rejected with 401
    expect((await app.request('/api/catalog/search?q=inception')).status).toBe(401);
    expect((await app.request('/api/catalog/meta/movie/tt1375666')).status).toBe(401);

    // Normal user succeeds
    const userSearch = await app.request('/api/catalog/search?q=inception', {
      headers: { Cookie: userCookie },
    });
    expect(userSearch.status).toBe(200);
    const searchBody = (await userSearch.json()) as { results: CatalogSearchCard[] };
    expect(searchBody.results).toHaveLength(1);
    expect(searchBody.results[0]?.imdbId).toBe('tt1375666');

    const userMeta = await app.request('/api/catalog/meta/movie/tt1375666', {
      headers: { Cookie: userCookie },
    });
    expect(userMeta.status).toBe(200);
    const metaBody = (await userMeta.json()) as { meta: CatalogMetaDTO };
    expect(metaBody.meta.title).toBe('Inception');
    expect(metaBody.meta.year).toBe('2010');

    // Admin succeeds
    const adminSearch = await app.request('/api/catalog/search?q=inception', {
      headers: { Cookie: adminCookie },
    });
    expect(adminSearch.status).toBe(200);
  });

  test('merges movie & series search, filters non-IMDb IDs, and deduplicates by imdbId', async () => {
    const requestedUrls: string[] = [];
    const fetchFn: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      if (url.includes('/catalog/movie/')) {
        return jsonResponse({
          metas: [
            {
              id: 'tt0133093',
              type: 'movie',
              name: 'The Matrix',
              releaseInfo: '1999',
              poster: 'https://images.example.com/matrix.jpg',
              description: 'Simulation reality.',
            },
            {
              id: 'tmdb:99999',
              type: 'movie',
              name: 'Unsupported TMDB Item',
              releaseInfo: '2022',
            },
            {
              id: 'tt9999999',
              type: 'movie',
              name: 'Duplicate Title',
              releaseInfo: '2020',
            },
          ],
        });
      }
      if (url.includes('/catalog/series/')) {
        return jsonResponse({
          metas: [
            {
              id: 'tt9999999',
              type: 'series',
              name: 'Duplicate Title (Series Copy)',
              releaseInfo: '2020–2023',
            },
            {
              id: 'tt0944947',
              type: 'series',
              name: 'Game of Thrones',
              releaseInfo: '2011–2019',
              poster: 'https://images.example.com/got.jpg',
              description: 'Noble families.',
            },
            {
              id: 'kitsu:1234',
              type: 'series',
              name: 'Unsupported Kitsu Item',
            },
          ],
        });
      }
      return jsonResponse({}, 404);
    };

    const { app } = makeRuntime({ fetchFn });
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    const res = await app.request('/api/catalog/search?q=matrix&type=all', {
      headers: { Cookie: adminCookie },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { results: CatalogSearchCard[] };

    expect(body.results.map((r) => r.imdbId)).toEqual(['tt0133093', 'tt9999999', 'tt0944947']);
    expect(body.results[0]).toEqual({
      imdbId: 'tt0133093',
      mediaType: 'movie',
      title: 'The Matrix',
      year: '1999',
      posterUrl: 'https://images.example.com/matrix.jpg',
      overview: 'Simulation reality.',
    });
    expect(body.results[2]?.year).toBe('2011');
    expect(body.results[2]?.mediaType).toBe('series');

    // Type-scoped search only queries that catalog
    requestedUrls.length = 0;
    const movieOnly = await app.request('/api/catalog/search?q=onlymovie&type=movie', {
      headers: { Cookie: adminCookie },
    });
    expect(movieOnly.status).toBe(200);
    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).toContain('/catalog/movie/top/search=onlymovie.json');

    // Validation errors
    expect(
      (await app.request('/api/catalog/search?q=   ', { headers: { Cookie: adminCookie } })).status,
    ).toBe(400);
    expect(
      (
        await app.request('/api/catalog/search?q=matrix&type=anime', {
          headers: { Cookie: adminCookie },
        })
      ).status,
    ).toBe(400);
  });

  test('series meta preserves Season 00 Specials, air dates, unreleased flags, canonical IDs, and deduplicates episodes', async () => {
    const fixedNow = Date.parse('2026-06-15T12:00:00.000Z');
    const fetchFn: FetchLike = async () =>
      jsonResponse({
        meta: {
          id: 'tt0903747',
          type: 'series',
          name: 'Sample Show',
          releaseInfo: '2024–',
          poster: 'https://images.example.com/show.jpg',
          background: 'https://images.example.com/bg.jpg',
          description: 'A serialized drama.',
          genres: ['Drama'],
          status: 'Continuing',
          videos: [
            // Season 00 Special
            {
              id: 'weird-special-id',
              season: 0,
              episode: 1,
              title: 'Pilot Behind the Scenes',
              released: '2024-01-10T00:00:00.000Z',
              overview: 'Making of the pilot.',
              thumbnail: 'https://images.example.com/s0e1.jpg',
            },
            // Duplicate S01E01 — sparse entry first, richer entry second
            {
              id: 'tt0903747:1:1:dupA',
              season: 1,
              episode: 1,
              title: '',
            },
            {
              id: 'tt0903747:1:1:dupB',
              season: 1,
              episode: 1,
              title: 'Episode One',
              overview: 'The real description.',
              released: '2024-02-01T00:00:00.000Z',
              thumbnail: 'https://images.example.com/s1e1.jpg',
            },
            // Unreleased future episode
            {
              id: 'tt0903747:1:2',
              season: 1,
              number: 2,
              name: 'Future Finale',
              released: '2026-12-01T00:00:00.000Z',
            },
            // Malformed entry (negative season) should be skipped cleanly
            {
              id: 'bad',
              season: -1,
              episode: 5,
              title: 'Broken Entry',
            },
          ],
        },
      });

    const service = new CinemetaService({ fetchFn, now: () => fixedNow });
    const { app } = makeRuntime({ cinemetaService: service });
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    const res = await app.request('/api/catalog/meta/series/tt0903747', {
      headers: { Cookie: adminCookie },
    });
    expect(res.status).toBe(200);
    const { meta } = (await res.json()) as { meta: CatalogMetaDTO };

    expect(meta.seasons).toHaveLength(2);
    const specials = meta.seasons?.find((s) => s.season === 0);
    expect(specials).toBeDefined();
    expect(specials?.isSpecials).toBe(true);
    expect(specials?.label).toBe('Specials');
    expect(specials?.episodes).toHaveLength(1);
    expect(specials?.episodes[0]?.stremioId).toBe('tt0903747:0:1');
    expect(specials?.episodes[0]?.isUnreleased).toBe(false);

    const season1 = meta.seasons?.find((s) => s.season === 1);
    expect(season1).toBeDefined();
    expect(season1?.isSpecials).toBe(false);
    expect(season1?.episodes).toHaveLength(2);

    // Richer duplicate won and got canonical stremioId
    expect(season1?.episodes[0]?.stremioId).toBe('tt0903747:1:1');
    expect(season1?.episodes[0]?.title).toBe('Episode One');
    expect(season1?.episodes[0]?.overview).toBe('The real description.');
    expect(season1?.episodes[0]?.isUnreleased).toBe(false);

    // Future episode flagged as unreleased with normalized ISO released date
    expect(season1?.episodes[1]?.stremioId).toBe('tt0903747:1:2');
    expect(season1?.episodes[1]?.title).toBe('Future Finale');
    expect(season1?.episodes[1]?.released).toBe('2026-12-01T00:00:00.000Z');
    expect(season1?.episodes[1]?.isUnreleased).toBe(true);
  });

  test('handles missing videos on series and rejects invalid types or non-IMDb IDs', async () => {
    const fetchFn: FetchLike = async () =>
      jsonResponse({
        meta: {
          id: 'tt1234567',
          type: 'series',
          name: 'Empty Videos Series',
          releaseInfo: '2025',
        },
      });

    const { app } = makeRuntime({ fetchFn });
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    const emptySeriesRes = await app.request('/api/catalog/meta/series/tt1234567', {
      headers: { Cookie: adminCookie },
    });
    expect(emptySeriesRes.status).toBe(200);
    const { meta } = (await emptySeriesRes.json()) as { meta: CatalogMetaDTO };
    expect(meta.seasons).toEqual([]);
    expect(meta.warnings).toContain('NO_EPISODES_AVAILABLE');

    // Invalid IDs return explicit 400
    const nonImdb = await app.request('/api/catalog/meta/movie/kitsu:456', {
      headers: { Cookie: adminCookie },
    });
    expect(nonImdb.status).toBe(400);
    const nonImdbBody = (await nonImdb.json()) as { code?: string; error: string };
    expect(nonImdbBody.code).toBe('UNSUPPORTED_ID');

    const badType = await app.request('/api/catalog/meta/anime/tt1234567', {
      headers: { Cookie: adminCookie },
    });
    expect(badType.status).toBe(400);
  });

  test('enforces bounded 10-minute TTL cache and maps upstream errors/timeouts to 502', async () => {
    let currentTime = 1_700_000_000_000;
    let calls = 0;

    const fetchFn: FetchLike = async (input, init) => {
      calls += 1;
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (url.includes('tt0000500')) {
        return jsonResponse({ error: 'upstream boom' }, 503);
      }
      if (url.includes('tt0000404')) {
        return jsonResponse({ meta: null }, 200);
      }
      if (url.includes('tt0000999')) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted', 'AbortError'));
          });
        });
      }

      const idMatch = url.match(/(tt\d+)\.json/);
      const id = idMatch?.[1] ?? 'tt1111111';
      return jsonResponse({
        meta: {
          id,
          type: 'movie',
          name: `Movie ${id} call ${calls}`,
          releaseInfo: '2025',
        },
      });
    };

    const service = new CinemetaService({
      fetchFn,
      now: () => currentTime,
      cacheTtlMs: 10 * 60 * 1000,
      maxCacheEntries: 2,
      timeoutMs: 30,
    });
    const { app } = makeRuntime({ cinemetaService: service });
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    // First fetch populates cache
    const first = await app.request('/api/catalog/meta/movie/tt1111111', {
      headers: { Cookie: adminCookie },
    });
    expect(first.status).toBe(200);
    expect(calls).toBe(1);

    // Within 10-min TTL: served from cache
    currentTime += 5 * 60 * 1000;
    const cached = await app.request('/api/catalog/meta/movie/tt1111111', {
      headers: { Cookie: adminCookie },
    });
    expect(cached.status).toBe(200);
    expect(calls).toBe(1);

    // Past 10-min TTL: re-fetched
    currentTime += 6 * 60 * 1000;
    const refreshed = await app.request('/api/catalog/meta/movie/tt1111111', {
      headers: { Cookie: adminCookie },
    });
    expect(refreshed.status).toBe(200);
    expect(calls).toBe(2);

    // Bounded cache eviction (maxCacheEntries = 2)
    await app.request('/api/catalog/meta/movie/tt2222222', { headers: { Cookie: adminCookie } });
    await app.request('/api/catalog/meta/movie/tt3333333', { headers: { Cookie: adminCookie } });
    expect(calls).toBe(4);
    // tt1111111 was evicted so it must re-fetch
    await app.request('/api/catalog/meta/movie/tt1111111', { headers: { Cookie: adminCookie } });
    expect(calls).toBe(5);

    // Upstream 503 -> 502
    const errRes = await app.request('/api/catalog/meta/movie/tt0000500', {
      headers: { Cookie: adminCookie },
    });
    expect(errRes.status).toBe(502);

    // Upstream null meta -> 404
    const notFoundRes = await app.request('/api/catalog/meta/movie/tt0000404', {
      headers: { Cookie: adminCookie },
    });
    expect(notFoundRes.status).toBe(404);

    // Upstream timeout -> 502
    const timeoutRes = await app.request('/api/catalog/meta/movie/tt0000999', {
      headers: { Cookie: adminCookie },
    });
    expect(timeoutRes.status).toBe(502);
  });

  test('extracts extended credits & metadata from arrays, comma strings, and links with case-insensitive deduplication', async () => {
    const fetchFn: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (url.includes('/meta/movie/tt15239678.json')) {
        return jsonResponse({
          meta: {
            id: 'tt15239678',
            type: 'movie',
            name: 'Dune: Part Two',
            releaseInfo: '2024',
            runtime: ' 166 min ',
            imdbRating: '8.5',
            country: 'United States, Canada',
            awards: 'Won 2 Oscars. 100 wins & 250 nominations total',
            cast: ['  Timothée Chalamet ', 'Zendaya', 'zendaya', '', 'Rebecca Ferguson'],
            director: ['Denis Villeneuve'],
            writer: 'Denis Villeneuve, Jon Spaihts,  Frank Herbert , ',
            links: [
              { name: 'TIMOTHÉE CHALAMET', category: 'Cast', url: 'stremio:///search?search=Timothee' },
              { name: 'Javier Bardem', category: 'cast', url: 'stremio:///search?search=Javier' },
              { name: 'Josh Brolin', category: 'Actors', url: 'stremio:///search?search=Josh' },
              { name: 'denis villeneuve', category: 'Directors', url: 'stremio:///search?search=Denis' },
              { name: 'Second Unit Director', category: 'director', url: 'stremio:///search?search=Second' },
              { name: 'JON SPAIHTS', category: 'Writers', url: 'stremio:///search?search=Jon' },
              { name: 'Eric Roth', category: 'writer', url: 'stremio:///search?search=Eric' },
              { name: 'Sci-Fi', category: 'Genres', url: 'stremio:///discover/...' },
              { name: '8.5', category: 'imdb', url: 'https://imdb.com/title/tt15239678' },
            ],
          },
        });
      }

      if (url.includes('/meta/movie/tt0000101.json')) {
        return jsonResponse({
          meta: {
            id: 'tt0000101',
            type: 'movie',
            name: 'Comma String Movie',
            imdbRating: 7.9,
            country: ['United Kingdom', 'united kingdom', 'France'],
            cast: 'Actor One, Actor Two, actor one',
            director: 'Director Alpha, Director Beta',
            writer: ['Writer One', 123, null, '  Writer Two  '],
          },
        });
      }

      if (url.includes('/meta/movie/tt0000102.json')) {
        return jsonResponse({
          meta: {
            id: 'tt0000102',
            type: 'movie',
            name: 'Minimal Metadata Movie',
          },
        });
      }

      return jsonResponse({}, 404);
    };

    const { app } = makeRuntime({ fetchFn });
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    // Rich array + comma string + links deduplication preserving order
    const richRes = await app.request('/api/catalog/meta/movie/tt15239678', {
      headers: { Cookie: adminCookie },
    });
    expect(richRes.status).toBe(200);
    const { meta: rich } = (await richRes.json()) as { meta: CatalogMetaDTO };
    expect(rich.runtime).toBe('166 min');
    expect(rich.imdbRating).toBe('8.5');
    expect(rich.country).toBe('United States, Canada');
    expect(rich.awards).toBe('Won 2 Oscars. 100 wins & 250 nominations total');
    expect(rich.cast).toEqual(['Timothée Chalamet', 'Zendaya', 'Rebecca Ferguson', 'Javier Bardem', 'Josh Brolin']);
    expect(rich.directors).toEqual(['Denis Villeneuve', 'Second Unit Director']);
    expect(rich.writers).toEqual(['Denis Villeneuve', 'Jon Spaihts', 'Frank Herbert', 'Eric Roth']);

    // Comma-separated strings, array country, numeric imdbRating
    const commaRes = await app.request('/api/catalog/meta/movie/tt0000101', {
      headers: { Cookie: adminCookie },
    });
    expect(commaRes.status).toBe(200);
    const { meta: comma } = (await commaRes.json()) as { meta: CatalogMetaDTO };
    expect(comma.imdbRating).toBe('7.9');
    expect(comma.country).toBe('United Kingdom, France');
    expect(comma.cast).toEqual(['Actor One', 'Actor Two']);
    expect(comma.directors).toEqual(['Director Alpha', 'Director Beta']);
    expect(comma.writers).toEqual(['Writer One', 'Writer Two']);

    // Graceful nulls and empty arrays when fields are absent
    const minimalRes = await app.request('/api/catalog/meta/movie/tt0000102', {
      headers: { Cookie: adminCookie },
    });
    expect(minimalRes.status).toBe(200);
    const { meta: minimal } = (await minimalRes.json()) as { meta: CatalogMetaDTO };
    expect(minimal.runtime).toBeNull();
    expect(minimal.imdbRating).toBeNull();
    expect(minimal.country).toBeNull();
    expect(minimal.awards).toBeNull();
    expect(minimal.cast).toEqual([]);
    expect(minimal.directors).toEqual([]);
    expect(minimal.writers).toEqual([]);
  });
});
