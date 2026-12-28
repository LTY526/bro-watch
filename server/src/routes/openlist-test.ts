import type { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  createRequireAdmin,
  createRequireAuth,
  type AuthVariables,
} from '../auth';
import type { OpenListService } from '../services/openlist';

export interface OpenListTestRouterDeps {
  db: Database;
  openlistService: OpenListService;
}

const httpUrlSchema = z
  .string()
  .trim()
  .refine(
    (value) => {
      try {
        const parsed = new URL(value);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
      } catch {
        return false;
      }
    },
    { message: 'openlistUrl must be a valid http:// or https:// address' },
  );

const testOpenListSchema = z
  .object({
    openlistUrl: z
      .union([z.literal(''), httpUrlSchema])
      .nullable()
      .optional(),
    openlistToken: z.string().max(512).nullable().optional(),
    clearOpenlistToken: z.boolean().optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (
      data.clearOpenlistToken &&
      typeof data.openlistToken === 'string' &&
      data.openlistToken.trim().length > 0
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Cannot set openlistToken and clearOpenlistToken at the same time',
      });
    }
  });

export function createOpenListTestRouter(
  deps: OpenListTestRouterDeps,
): Hono<{ Variables: AuthVariables }> {
  const { db, openlistService } = deps;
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

    const parsed = testOpenListSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid OpenList test payload' },
        400,
      );
    }

    const result = await openlistService.testConnection(parsed.data);
    return c.json(result, 200);
  });

  return router;
}
