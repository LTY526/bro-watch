import type { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  createRequireAdmin,
  createRequireAuth,
  type AuthVariables,
} from '../auth';
import type { SubtitleProvider } from '../services/subtitles/provider';

export interface OpenSubtitlesTestRouterDeps {
  db: Database;
  subtitleProvider: SubtitleProvider;
}

const testOpenSubtitlesSchema = z
  .object({
    opensubtitlesApiKey: z.string().max(512).nullable().optional(),
    clearOpensubtitlesApiKey: z.boolean().optional(),
    opensubtitlesUsername: z
      .string()
      .trim()
      .max(255)
      .refine((value) => !/[\r\n]/.test(value), 'Invalid opensubtitlesUsername')
      .nullable()
      .optional(),
    opensubtitlesPassword: z.string().max(512).nullable().optional(),
    clearOpensubtitlesPassword: z.boolean().optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (
      data.clearOpensubtitlesApiKey &&
      typeof data.opensubtitlesApiKey === 'string' &&
      data.opensubtitlesApiKey.trim().length > 0
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Cannot set opensubtitlesApiKey and clearOpensubtitlesApiKey at the same time',
      });
    }
    if (
      data.clearOpensubtitlesPassword &&
      typeof data.opensubtitlesPassword === 'string' &&
      data.opensubtitlesPassword.trim().length > 0
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Cannot set opensubtitlesPassword and clearOpensubtitlesPassword at the same time',
      });
    }
  });

export function createOpenSubtitlesTestRouter(
  deps: OpenSubtitlesTestRouterDeps,
): Hono<{ Variables: AuthVariables }> {
  const { db, subtitleProvider } = deps;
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

    const parsed = testOpenSubtitlesSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid OpenSubtitles test payload' },
        400,
      );
    }

    const result = await subtitleProvider.testConnection(parsed.data);
    return c.json(result, 200);
  });

  return router;
}
