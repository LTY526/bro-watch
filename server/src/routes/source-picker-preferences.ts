import type { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import {
  createRequireAdmin,
  createRequireAuth,
  type AuthVariables,
} from '../auth';
import {
  SourcePickerPreferencesError,
  getUserSourcePickerPreferences,
  saveUserSourcePickerPreferences,
} from '../services/source-picker-preferences';

export interface SourcePickerPreferencesRouterDeps {
  db: Database;
}

export function createSourcePickerPreferencesRouter(
  deps: SourcePickerPreferencesRouterDeps,
): Hono<{ Variables: AuthVariables }> {
  const { db } = deps;
  const router = new Hono<{ Variables: AuthVariables }>();
  const requireAuth = createRequireAuth(db);
  const requireAdmin = createRequireAdmin();

  router.use('*', requireAuth, requireAdmin);

  router.get('/', (c) => {
    const user = c.get('user');
    const preferences = getUserSourcePickerPreferences(db, user.id);
    return c.json({ preferences }, 200);
  });

  router.put('/', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body', code: 'INVALID_PAYLOAD' }, 400);
    }

    try {
      const user = c.get('user');
      const preferences = saveUserSourcePickerPreferences(db, user.id, body);
      return c.json({ preferences }, 200);
    } catch (err) {
      if (err instanceof SourcePickerPreferencesError) {
        return c.json({ error: err.message, code: err.code }, err.status);
      }
      throw err;
    }
  });

  return router;
}
