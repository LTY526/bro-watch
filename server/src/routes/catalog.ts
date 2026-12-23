import type { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { createRequireAuth, type AuthVariables } from '../auth';
import {
  CatalogError,
  CinemetaService,
  isValidCatalogSearchType,
} from '../services/cinemeta';

export interface CatalogRouterDeps {
  db: Database;
  cinemetaService?: CinemetaService;
}

export function createCatalogRouter(
  deps: CatalogRouterDeps,
): Hono<{ Variables: AuthVariables }> {
  const { db } = deps;
  const cinemeta = deps.cinemetaService ?? new CinemetaService();
  const router = new Hono<{ Variables: AuthVariables }>();
  const requireAuth = createRequireAuth(db);

  router.use('*', requireAuth);

  router.get('/search', async (c) => {
    const rawQuery = c.req.query('q') ?? '';
    const query = rawQuery.trim();
    if (!query) {
      return c.json({ error: 'Query parameter q is required', code: 'INVALID_QUERY' }, 400);
    }
    if (query.length > 200) {
      return c.json({ error: 'Query parameter q is too long', code: 'INVALID_QUERY' }, 400);
    }

    const rawType = (c.req.query('type') ?? 'all').trim().toLowerCase();
    if (!isValidCatalogSearchType(rawType)) {
      return c.json(
        { error: 'Query parameter type must be one of: all, movie, series', code: 'INVALID_MEDIA_TYPE' },
        400,
      );
    }

    try {
      const results = await cinemeta.searchCatalog(query, rawType);
      return c.json({ query, type: rawType, results }, 200);
    } catch (err) {
      if (err instanceof CatalogError) {
        return c.json({ error: err.message, code: err.code }, err.status);
      }
      return c.json({ error: 'Catalog search failed', code: 'UPSTREAM_ERROR' }, 502);
    }
  });

  router.get('/meta/:type/:id', async (c) => {
    const type = c.req.param('type').trim().toLowerCase();
    const id = c.req.param('id').trim();

    try {
      const meta = await cinemeta.getTitleMeta(type, id);
      return c.json({ meta }, 200);
    } catch (err) {
      if (err instanceof CatalogError) {
        return c.json({ error: err.message, code: err.code }, err.status);
      }
      return c.json({ error: 'Catalog metadata request failed', code: 'UPSTREAM_ERROR' }, 502);
    }
  });

  return router;
}
