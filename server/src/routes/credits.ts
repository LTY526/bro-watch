import type { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { createRequireAuth, type AuthVariables } from '../auth';
import type { CreditsService } from '../services/credits';
import { parsePaginationQuery } from './pagination';

export interface CreditsRouterDeps {
  db: Database;
  creditsService: CreditsService;
}

export function createCreditsRouter(
  deps: CreditsRouterDeps,
): Hono<{ Variables: AuthVariables }> {
  const { db, creditsService } = deps;
  const router = new Hono<{ Variables: AuthVariables }>();
  const requireAuth = createRequireAuth(db);

  router.use('*', requireAuth);

  router.get('/me', (c) => {
    const parsedPagination = parsePaginationQuery((name) => c.req.query(name));
    if (!parsedPagination.ok) {
      return c.json({ error: parsedPagination.error }, 400);
    }

    const user = c.get('user');
    const summary = creditsService.getUserCreditSummary(user);
    const ledger = creditsService.listLedgerEntries(user.id, parsedPagination.value);

    return c.json(
      {
        ...summary,
        entries: ledger.entries,
        pagination: ledger.pagination,
      },
      200,
    );
  });

  return router;
}
