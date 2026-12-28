import type { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  createRequireAdmin,
  createRequireAuth,
  type AuthVariables,
} from '../auth';
import { OpenListError, type OpenListService } from '../services/openlist';

export interface OpenListRouterDeps {
  db: Database;
  openlistService: OpenListService;
}

const listDirectorySchema = z
  .object({
    path: z.string().min(1, 'path is required').max(2048).default('/'),
    refresh: z.boolean().optional(),
    page: z.number().int().min(1).max(10000).optional(),
    perPage: z.number().int().min(1).max(500).optional(),
  })
  .strict();

export function createOpenListRouter(
  deps: OpenListRouterDeps,
): Hono<{ Variables: AuthVariables }> {
  const { db, openlistService } = deps;
  const router = new Hono<{ Variables: AuthVariables }>();
  const requireAuth = createRequireAuth(db);
  const requireAdmin = createRequireAdmin();

  router.use('*', requireAuth, requireAdmin);

  router.post('/list', async (c) => {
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

    const parsed = listDirectorySchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid OpenList list payload' },
        400,
      );
    }

    try {
      const result = await openlistService.listDirectory(parsed.data);
      return c.json(result, 200);
    } catch (err) {
      if (err instanceof OpenListError) {
        return c.json({ error: err.message, code: err.code }, err.statusCode);
      }
      throw err;
    }
  });

  return router;
}
