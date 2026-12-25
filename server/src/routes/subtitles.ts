import type { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  createRequireAdmin,
  createRequireAuth,
  type AuthVariables,
} from '../auth';
import { SUBTITLE_LANGUAGE_PATTERN } from '../services/subtitles/naming';
import { SubtitleError } from '../services/subtitles/provider';
import type { SubtitlesService } from '../services/subtitles/service';

export interface SubtitlesRouterDeps {
  db: Database;
  subtitlesService: SubtitlesService;
}

const IMDB_ID_PATTERN = /^tt\d+$/i;

const languageCodeSchema = z
  .string()
  .trim()
  .min(2, 'Language code is too short')
  .max(12, 'Language code is too long')
  .transform((value) => value.toLowerCase())
  .refine((value) => SUBTITLE_LANGUAGE_PATTERN.test(value), 'Invalid subtitle language code');

export const subtitleSelectionInputSchema = z
  .object({
    provider: z.enum(['opensubtitles']).optional().default('opensubtitles'),
    providerFileId: z.union([
      z.string().trim().min(1, 'providerFileId is required').max(64),
      z.number().int().positive().transform(String),
    ]),
    language: languageCodeSchema,
    releaseName: z.string().max(512).nullable().optional(),
  })
  .strict();

const searchSubtitlesSchema = z
  .object({
    mediaType: z.enum(['movie', 'series']),
    imdbId: z
      .string()
      .trim()
      .regex(IMDB_ID_PATTERN, 'Invalid IMDb ID format (expected tt followed by digits)')
      .optional(),
    season: z.number().int().min(0).max(9999).optional(),
    episode: z.number().int().min(0).max(9999).optional(),
    query: z.string().trim().max(256).optional(),
    matchImdb: z.boolean().optional(),
    languages: z.array(languageCodeSchema).min(1).max(20).optional(),
    videoFilename: z.string().max(1024).optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    const matchImdb = data.matchImdb !== false;
    const hasQuery = Boolean(data.query && data.query.trim().length > 0);
    if (matchImdb && !data.imdbId && !hasQuery) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'imdbId or query is required',
      });
    }
    if (!matchImdb && !hasQuery) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'query is required when matchImdb is false',
      });
    }
  });

const batchEpisodeSchema = z
  .object({
    episode: z.number().int().min(0).max(9999),
    videoFilename: z.string().max(1024).optional(),
    targetKey: z.string().max(1024).optional(),
    downloadId: z.number().int().positive().optional(),
    videoPath: z.string().max(1024).optional(),
  })
  .strict();

const batchMatchSubtitlesSchema = z
  .object({
    imdbId: z
      .string()
      .trim()
      .regex(IMDB_ID_PATTERN, 'Invalid IMDb ID format (expected tt followed by digits)'),
    season: z.number().int().min(0).max(9999),
    languages: z.array(languageCodeSchema).min(1).max(20).optional(),
    releaseHint: z.string().trim().max(256).optional(),
    matchImdb: z.boolean().optional(),
    episodes: z.array(batchEpisodeSchema).min(1, 'At least one episode is required').max(50),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.matchImdb === false && (!data.releaseHint || data.releaseHint.trim().length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'releaseHint is required when matchImdb is false',
      });
    }
  });

const downloadSubtitleItemSchema = z
  .object({
    provider: z.enum(['opensubtitles']).optional().default('opensubtitles'),
    providerFileId: z.union([
      z.string().trim().min(1, 'providerFileId is required').max(64),
      z.number().int().positive().transform(String),
    ]),
    language: languageCodeSchema,
    releaseName: z.string().max(512).nullable().optional(),
    videoPath: z.string().trim().min(1).max(1024).optional(),
    downloadId: z.number().int().positive().optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.downloadId === undefined && !data.videoPath) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Either downloadId or videoPath is required',
      });
    }
  });

const downloadSubtitlesBatchSchema = z
  .object({
    items: z
      .array(downloadSubtitleItemSchema)
      .min(1, 'At least one subtitle item is required')
      .max(50),
  })
  .strict();

function handleSubtitleError(
  err: unknown,
): {
  status: 400 | 401 | 403 | 404 | 406 | 409 | 429 | 502;
  body: Record<string, unknown>;
} | null {
  if (err instanceof SubtitleError) {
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

export function createSubtitlesRouter(
  deps: SubtitlesRouterDeps,
): Hono<{ Variables: AuthVariables }> {
  const { db, subtitlesService } = deps;
  const router = new Hono<{ Variables: AuthVariables }>();
  const requireAuth = createRequireAuth(db);
  const requireAdmin = createRequireAdmin();

  router.use('*', requireAuth, requireAdmin);

  router.get('/targets', async (c) => {
    const mediaType = (c.req.query('mediaType') ?? '').trim().toLowerCase();
    const imdbId = (c.req.query('imdbId') ?? '').trim();

    if (mediaType !== 'movie' && mediaType !== 'series') {
      return c.json({ error: 'mediaType must be "movie" or "series"' }, 400);
    }
    if (!IMDB_ID_PATTERN.test(imdbId)) {
      return c.json({ error: 'Invalid IMDb ID format (expected tt followed by digits)' }, 400);
    }

    try {
      const result = await subtitlesService.getTargets(mediaType, imdbId);
      return c.json(result, 200);
    } catch (err) {
      const mapped = handleSubtitleError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  router.post('/search', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const parsed = searchSubtitlesSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid subtitle search payload' },
        400,
      );
    }

    try {
      const result = await subtitlesService.searchSubtitles(parsed.data);
      return c.json(result, 200);
    } catch (err) {
      const mapped = handleSubtitleError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  router.post('/batch-match', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const parsed = batchMatchSubtitlesSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid subtitle batch-match payload' },
        400,
      );
    }

    try {
      const result = await subtitlesService.batchMatchSubtitles(parsed.data);
      return c.json(result, 200);
    } catch (err) {
      const mapped = handleSubtitleError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  router.post('/download', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    try {
      if (body && typeof body === 'object' && 'items' in body) {
        const parsedBatch = downloadSubtitlesBatchSchema.safeParse(body);
        if (!parsedBatch.success) {
          return c.json(
            {
              error:
                parsedBatch.error.issues[0]?.message ?? 'Invalid subtitle batch download payload',
            },
            400,
          );
        }
        const batchResult = await subtitlesService.downloadSubtitlesBatch(parsedBatch.data.items);
        return c.json(batchResult, 200);
      }

      const parsedSingle = downloadSubtitleItemSchema.safeParse(body);
      if (!parsedSingle.success) {
        return c.json(
          { error: parsedSingle.error.issues[0]?.message ?? 'Invalid subtitle download payload' },
          400,
        );
      }

      const outcome = await subtitlesService.downloadSubtitleItem(parsedSingle.data);
      return c.json(outcome, 200);
    } catch (err) {
      const mapped = handleSubtitleError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  return router;
}
