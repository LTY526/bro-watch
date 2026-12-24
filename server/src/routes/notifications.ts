import type { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { createRequireAuth, type AuthVariables } from '../auth';
import { NotificationError, type NotificationsService } from '../services/notifications';
import { parsePaginationQuery } from './pagination';

export interface NotificationsRouterDeps {
  db: Database;
  notificationsService: NotificationsService;
}

function parseNotificationId(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function mapNotificationError(
  err: unknown,
): { status: 400 | 403 | 404 | 409; body: Record<string, unknown> } | null {
  if (err instanceof NotificationError) {
    return {
      status: err.statusCode,
      body: {
        error: err.message,
        code: err.code,
        ...(err.details ?? {}),
      },
    };
  }
  return null;
}

export function createNotificationsRouter(
  deps: NotificationsRouterDeps,
): Hono<{ Variables: AuthVariables }> {
  const { db, notificationsService } = deps;
  const router = new Hono<{ Variables: AuthVariables }>();
  const requireAuth = createRequireAuth(db);

  router.use('*', requireAuth);

  router.get('/', (c) => {
    const parsedPagination = parsePaginationQuery((name) => c.req.query(name));
    if (!parsedPagination.ok) {
      return c.json({ error: parsedPagination.error }, 400);
    }

    const rawUnreadOnly = c.req.query('unreadOnly');
    const unreadOnly = rawUnreadOnly === 'true' || rawUnreadOnly === '1';

    const result = notificationsService.listNotifications(c.get('user'), {
      page: parsedPagination.value.page,
      pageSize: parsedPagination.value.pageSize,
      offset: parsedPagination.value.offset,
      unreadOnly,
    });
    return c.json(result, 200);
  });

  router.post('/read-all', (c) => {
    const result = notificationsService.markAllRead(c.get('user'));
    return c.json(result, 200);
  });

  router.post('/:id/read', (c) => {
    const id = parseNotificationId(c.req.param('id'));
    if (id === null) {
      return c.json({ error: 'Invalid notification ID' }, 400);
    }

    try {
      const result = notificationsService.markRead(c.get('user'), id);
      return c.json(result, 200);
    } catch (err) {
      const mapped = mapNotificationError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  return router;
}
