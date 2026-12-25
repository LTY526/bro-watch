import type { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { z } from 'zod';
import { createRequireAuth, type AuthVariables } from '../auth';
import {
  MAX_NOTIFICATION_TARGETS_PER_CHANNEL,
  NotificationError,
  SUPPORTED_NOTIFICATION_CHANNELS,
  type NotificationsService,
} from '../services/notifications';
import { getRawSettings } from './settings';

export interface NotificationTargetsRouterDeps {
  db: Database;
  notificationsService: NotificationsService;
}

const VALID_CHANNELS = new Set<string>(SUPPORTED_NOTIFICATION_CHANNELS);

const emailTargetSchema = z
  .string()
  .trim()
  .min(3, 'Must be a valid email address')
  .max(254, 'Email address is too long')
  .email('Must be a valid email address')
  .refine((v) => !/[\r\n]/.test(v), 'Invalid email address');

const createTargetSchema = z
  .object({
    channel: z.enum(['email']),
    target: emailTargetSchema,
    label: z.string().max(100, 'Label must be at most 100 characters').nullable().optional(),
    isDefault: z.boolean().optional(),
    receiveAdminAlerts: z.boolean().optional(),
  })
  .strict();

const updateTargetSchema = z
  .object({
    label: z.string().max(100, 'Label must be at most 100 characters').nullable().optional(),
    isDefault: z.boolean().optional(),
    receiveAdminAlerts: z.boolean().optional(),
  })
  .strict()
  .refine(
    (data) =>
      data.label !== undefined ||
      data.isDefault !== undefined ||
      data.receiveAdminAlerts !== undefined,
    { message: 'Provide at least one field to update (label, isDefault, or receiveAdminAlerts)' },
  );

function parseTargetId(raw: string): number | null {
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

export function createNotificationTargetsRouter(
  deps: NotificationTargetsRouterDeps,
): Hono<{ Variables: AuthVariables }> {
  const { db, notificationsService } = deps;
  const router = new Hono<{ Variables: AuthVariables }>();
  const requireAuth = createRequireAuth(db);

  router.use('*', requireAuth);

  router.get('/', (c) => {
    const rawChannel = c.req.query('channel');
    let channel: string | undefined;
    if (rawChannel !== undefined && rawChannel.trim().length > 0) {
      const normalized = rawChannel.trim().toLowerCase();
      if (!VALID_CHANNELS.has(normalized)) {
        return c.json({ error: `Invalid notification channel "${rawChannel}"` }, 400);
      }
      channel = normalized;
    }

    const targets = notificationsService.listTargets(c.get('user'), channel);
    return c.json(
      {
        targets,
        maxPerChannel: MAX_NOTIFICATION_TARGETS_PER_CHANNEL,
        emailEnabled: getRawSettings(db).emailEnabled,
      },
      200,
    );
  });

  router.post('/', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const parsed = createTargetSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid notification target payload' },
        400,
      );
    }

    try {
      const target = notificationsService.addTarget(c.get('user'), parsed.data);
      return c.json({ target }, 201);
    } catch (err) {
      const mapped = mapNotificationError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  router.patch('/:id', async (c) => {
    const id = parseTargetId(c.req.param('id'));
    if (id === null) {
      return c.json({ error: 'Invalid notification target ID' }, 400);
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const parsed = updateTargetSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid notification target update payload' },
        400,
      );
    }

    try {
      const target = notificationsService.updateTarget(c.get('user'), id, parsed.data);
      return c.json({ target }, 200);
    } catch (err) {
      const mapped = mapNotificationError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  router.delete('/:id', (c) => {
    const id = parseTargetId(c.req.param('id'));
    if (id === null) {
      return c.json({ error: 'Invalid notification target ID' }, 400);
    }

    try {
      const result = notificationsService.deleteTarget(c.get('user'), id);
      return c.json(result, 200);
    } catch (err) {
      const mapped = mapNotificationError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  return router;
}
