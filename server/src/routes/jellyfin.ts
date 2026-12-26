import type { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  createRequireAdmin,
  createRequireAuth,
  type AuthVariables,
} from '../auth';
import {
  JellyfinServiceError,
  checkJellyfinAvailability,
  listJellyfinLibraries,
  testJellyfinConnection,
  triggerJellyfinLibraryRefresh,
  type JellyfinAvailabilityCache,
} from '../services/jellyfin';

export interface JellyfinRoutesDeps {
  db: Database;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  availabilityCache?: JellyfinAvailabilityCache;
}

const IMDB_ID_PATTERN = /^tt\d+$/i;

const testJellyfinSchema = z
  .object({
    jellyfinUrl: z.string().max(1024).nullable().optional(),
    jellyfinApiKey: z.string().max(512).nullable().optional(),
  })
  .strict();

export function createJellyfinTestRouter(
  deps: JellyfinRoutesDeps,
): Hono<{ Variables: AuthVariables }> {
  const { db, fetchFn, timeoutMs } = deps;
  const router = new Hono<{ Variables: AuthVariables }>();
  const requireAuth = createRequireAuth(db);
  const requireAdmin = createRequireAdmin();

  router.post('/', requireAuth, requireAdmin, async (c) => {
    let body: unknown = {};
    const contentLength = c.req.header('content-length');
    const contentType = c.req.header('content-type') ?? '';

    if (contentType.includes('application/json') || (contentLength && Number(contentLength) > 0)) {
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid JSON body' }, 400);
      }
    }

    const parsed = testJellyfinSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid Jellyfin test payload' },
        400,
      );
    }

    const result = await testJellyfinConnection(db, parsed.data, { fetchFn, timeoutMs });
    return c.json(result, 200);
  });

  return router;
}

export function createJellyfinAdminRouter(
  deps: JellyfinRoutesDeps,
): Hono<{ Variables: AuthVariables }> {
  const { db, fetchFn, timeoutMs, availabilityCache } = deps;
  const router = new Hono<{ Variables: AuthVariables }>();
  const requireAuth = createRequireAuth(db);
  const requireAdmin = createRequireAdmin();

  router.use('*', requireAuth, requireAdmin);

  router.get('/libraries', async (c) => {
    try {
      const libraries = await listJellyfinLibraries(db, undefined, { fetchFn, timeoutMs });
      return c.json({ libraries }, 200);
    } catch (err) {
      if (err instanceof JellyfinServiceError) {
        return c.json({ error: err.message, code: err.code }, err.status);
      }
      return c.json({ error: 'Failed to load Jellyfin libraries' }, 502);
    }
  });

  router.post('/libraries', async (c) => {
    let body: unknown = {};
    const contentLength = c.req.header('content-length');
    const contentType = c.req.header('content-type') ?? '';

    if (contentType.includes('application/json') || (contentLength && Number(contentLength) > 0)) {
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid JSON body' }, 400);
      }
    }

    const parsed = testJellyfinSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid Jellyfin libraries payload' },
        400,
      );
    }

    try {
      const libraries = await listJellyfinLibraries(db, parsed.data, { fetchFn, timeoutMs });
      return c.json({ libraries }, 200);
    } catch (err) {
      if (err instanceof JellyfinServiceError) {
        return c.json({ error: err.message, code: err.code }, err.status);
      }
      return c.json({ error: 'Failed to load Jellyfin libraries' }, 502);
    }
  });

  router.post('/refresh', async (c) => {
    let body: unknown = {};
    const contentLength = c.req.header('content-length');
    const contentType = c.req.header('content-type') ?? '';

    if (contentType.includes('application/json') || (contentLength && Number(contentLength) > 0)) {
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid JSON body' }, 400);
      }
    }

    const parsed = testJellyfinSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid Jellyfin refresh payload' },
        400,
      );
    }

    try {
      const result = await triggerJellyfinLibraryRefresh(db, parsed.data, {
        fetchFn,
        timeoutMs,
        cache: availabilityCache,
      });
      return c.json(result, 200);
    } catch (err) {
      if (err instanceof JellyfinServiceError) {
        return c.json({ error: err.message, code: err.code }, err.status);
      }
      return c.json({ error: 'Failed to trigger Jellyfin library refresh' }, 502);
    }
  });

  return router;
}

export function createLibraryRouter(
  deps: JellyfinRoutesDeps,
): Hono<{ Variables: AuthVariables }> {
  const { db, fetchFn, timeoutMs, availabilityCache } = deps;
  const router = new Hono<{ Variables: AuthVariables }>();
  const requireAuth = createRequireAuth(db);

  router.use('*', requireAuth);

  router.get('/availability/:imdbId', async (c) => {
    const imdbId = c.req.param('imdbId').trim();
    if (!IMDB_ID_PATTERN.test(imdbId)) {
      return c.json({ error: 'Invalid IMDb ID format (expected tt followed by digits)' }, 400);
    }

    const result = await checkJellyfinAvailability(db, imdbId, {
      fetchFn,
      timeoutMs,
      cache: availabilityCache,
    });
    return c.json(result, 200);
  });

  return router;
}
