import type { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { createRequireAuth, type AuthVariables } from '../auth';
import { sanitizeErrorMessage } from '../security/redact';
import {
  CatalogPreferencesError,
  getUserCatalogPreferences,
  resetUserCatalogPreferences,
  saveUserCatalogPreferences,
} from '../services/catalog-preferences';
import {
  CatalogError,
  CinemetaService,
  MAX_DISCOVER_SKIP,
  isValidCatalogMediaType,
  isValidCatalogSearchType,
  isValidDiscoverCatalogId,
} from '../services/cinemeta';

export interface CatalogRouterDeps {
  db: Database;
  cinemetaService?: CinemetaService;
}

export function createCatalogRouter(deps: CatalogRouterDeps): Hono<{ Variables: AuthVariables }> {
  const { db } = deps;
  const cinemeta = deps.cinemetaService ?? new CinemetaService();
  const router = new Hono<{ Variables: AuthVariables }>();
  const requireAuth = createRequireAuth(db);

  router.use('*', requireAuth);

  router.get('/preferences', (c) => {
    const user = c.get('user');
    const preferences = getUserCatalogPreferences(db, user.id);
    return c.json({ preferences }, 200);
  });

  router.put('/preferences', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body', code: 'INVALID_PAYLOAD' }, 400);
    }

    try {
      const user = c.get('user');
      const preferences = saveUserCatalogPreferences(db, user.id, body);
      return c.json({ preferences }, 200);
    } catch (err) {
      if (err instanceof CatalogPreferencesError) {
        return c.json({ error: err.message, code: err.code }, err.status);
      }
      throw err;
    }
  });

  router.delete('/preferences', (c) => {
    const user = c.get('user');
    const preferences = resetUserCatalogPreferences(db, user.id);
    return c.json({ preferences }, 200);
  });

  router.get('/discover/manifest', async (c) => {
    try {
      const manifest = await cinemeta.getDiscoverManifest();
      return c.json(manifest, 200);
    } catch (err) {
      if (err instanceof CatalogError) {
        return c.json({ error: err.message, code: err.code }, err.status);
      }
      return c.json(
        {
          error: `Catalog discover manifest request failed: ${sanitizeErrorMessage(err)}`,
          code: 'UPSTREAM_ERROR',
        },
        502,
      );
    }
  });

  router.get('/discover/browse', async (c) => {
    const rawType = (c.req.query('type') ?? '').trim().toLowerCase();
    if (!isValidCatalogMediaType(rawType)) {
      return c.json(
        { error: 'Query parameter type must be movie or series', code: 'INVALID_MEDIA_TYPE' },
        400,
      );
    }

    const rawCatalogId = (c.req.query('catalogId') ?? '').trim();
    if (!isValidDiscoverCatalogId(rawCatalogId)) {
      return c.json(
        {
          error: 'Query parameter catalogId must be one of: top, imdbRating, year',
          code: 'INVALID_CATALOG_ID',
        },
        400,
      );
    }

    const rawGenre = c.req.query('genre');
    const rawSkip = c.req.query('skip');
    let skip = 0;

    if (rawSkip !== undefined) {
      const trimmedSkip = rawSkip.trim();
      if (!/^\d+$/.test(trimmedSkip)) {
        return c.json(
          {
            error: `Query parameter skip must be an integer between 0 and ${MAX_DISCOVER_SKIP}`,
            code: 'INVALID_SKIP',
          },
          400,
        );
      }
      const parsedSkip = Number(trimmedSkip);
      if (!Number.isSafeInteger(parsedSkip) || parsedSkip < 0 || parsedSkip > MAX_DISCOVER_SKIP) {
        return c.json(
          {
            error: `Query parameter skip must be an integer between 0 and ${MAX_DISCOVER_SKIP}`,
            code: 'INVALID_SKIP',
          },
          400,
        );
      }
      skip = parsedSkip;
    }

    try {
      const result = await cinemeta.browseCatalog({
        type: rawType,
        catalogId: rawCatalogId,
        genre: rawGenre,
        skip,
      });
      return c.json(result, 200);
    } catch (err) {
      if (err instanceof CatalogError) {
        return c.json({ error: err.message, code: err.code }, err.status);
      }
      return c.json(
        {
          error: `Catalog discover browse failed: ${sanitizeErrorMessage(err)}`,
          code: 'UPSTREAM_ERROR',
        },
        502,
      );
    }
  });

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
        {
          error: 'Query parameter type must be one of: all, movie, series',
          code: 'INVALID_MEDIA_TYPE',
        },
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
