import type { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  createRequireAdmin,
  createRequireAuth,
  type AuthVariables,
} from '../auth';
import type { AppConfig } from '../config';
import { getKnownSecrets } from '../routes/settings';
import type { EpisodeMapperService } from '../services/episode-mapper';
import type { OpenListService } from '../services/openlist';
import {
  PROVIDER_ID_PATTERN,
  type FulfillmentProviderRegistry,
} from '../services/providers/registry';
import {
  installStandaloneExternalSubtitles,
} from '../services/subtitles/external';
import { MAX_PROBE_URLS, probeUrls } from '../services/url-probe';

export interface ExternalSourcesRouterDeps {
  db: Database;
  config: AppConfig;
  episodeMapperService: EpisodeMapperService;
  openlistService?: OpenListService;
  providerRegistry?: FulfillmentProviderRegistry;
  probeFetch?: typeof fetch;
  externalSubtitleFetch?: typeof fetch;
  jellyfinDebounceMs?: number;
  denylistedSystemRoots?: readonly string[];
}

export const downloadSourceRefSchema = z
  .object({
    kind: z
      .string()
      .trim()
      .min(1, 'sourceRef.kind is required')
      .max(64, 'sourceRef.kind is too long')
      .regex(PROVIDER_ID_PATTERN, 'Invalid sourceRef.kind'),
    path: z.string().min(1, 'sourceRef.path is required').max(2048),
  })
  .strict();

export const externalSubtitleInputSchema = z
  .object({
    language: z.string().trim().min(2).max(12),
    extension: z.string().trim().max(16).nullable().optional(),
    originalFilename: z.string().max(1024).nullable().optional(),
    sourceRef: downloadSourceRefSchema.nullable().optional(),
    sourceUrl: z.string().trim().min(1).max(4096).nullable().optional(),
    sourceHeaders: z.record(z.string(), z.string()).nullable().optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    const hasRef = Boolean(data.sourceRef);
    const hasUrl = typeof data.sourceUrl === 'string' && data.sourceUrl.trim().length > 0;
    if (!hasRef && !hasUrl) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'External subtitle requires either sourceRef or sourceUrl',
      });
    }
  });

const mapEpisodesSchema = z
  .object({
    mediaType: z.enum(['movie', 'series']),
    imdbId: z.string().trim().min(1, 'imdbId is required').max(64),
    seasonHint: z.number().int().min(0).max(9999).nullable().optional(),
    episodeOffset: z.number().int().min(-9999).max(9999).optional(),
    files: z
      .array(
        z
          .object({
            id: z.string().min(1).max(256),
            filename: z.string().min(1).max(1024),
            sizeBytes: z.number().nonnegative().nullable().optional(),
            extension: z.string().max(16).nullable().optional(),
          })
          .strict(),
      )
      .min(1, 'At least one file is required')
      .max(500),
    targetEpisodes: z
      .array(
        z
          .object({
            season: z.number().int().min(0).max(9999),
            episode: z.number().int().min(0).max(9999),
            title: z.string().max(512).nullable().optional(),
            requestItemId: z.number().int().positive().nullable().optional(),
            inLibrary: z.boolean().optional(),
          })
          .strict(),
      )
      .max(2000)
      .optional(),
  })
  .strict();

const probeUrlsSchema = z
  .object({
    items: z
      .array(
        z
          .object({
            id: z.string().min(1).max(256),
            url: z.string().trim().min(1, 'url is required').max(4096),
            headers: z.record(z.string(), z.string()).nullable().optional(),
          })
          .strict(),
      )
      .min(1, 'At least one URL is required')
      .max(MAX_PROBE_URLS, `At most ${MAX_PROBE_URLS} URLs can be probed at once`),
  })
  .strict();

const standaloneSubtitleItemSchema = z
  .object({
    season: z.number().int().min(0).max(9999).nullable().optional(),
    episode: z.number().int().min(0).max(9999).nullable().optional(),
    episodeTitle: z.string().max(512).nullable().optional(),
    language: z.string().trim().min(2).max(12),
    extension: z.string().trim().max(16).nullable().optional(),
    originalFilename: z.string().max(1024).nullable().optional(),
    sourceRef: downloadSourceRefSchema.nullable().optional(),
    sourceUrl: z.string().trim().min(1).max(4096).nullable().optional(),
    sourceHeaders: z.record(z.string(), z.string()).nullable().optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    const hasRef = Boolean(data.sourceRef);
    const hasUrl = typeof data.sourceUrl === 'string' && data.sourceUrl.trim().length > 0;
    if (!hasRef && !hasUrl) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Subtitle item requires either sourceRef or sourceUrl',
      });
    }
  });

const standaloneSubtitlesSchema = z
  .object({
    mediaType: z.enum(['movie', 'series']),
    imdbId: z.string().trim().min(1, 'imdbId is required').max(64),
    title: z.string().trim().min(1, 'title is required').max(512),
    year: z.union([z.string(), z.number()]).nullable().optional(),
    destinationBaseDir: z.string().trim().min(1, 'destinationBaseDir is required').max(1024),
    useJellyfinNaming: z.boolean().optional(),
    smartNaming: z.boolean().optional(),
    items: z
      .array(standaloneSubtitleItemSchema)
      .min(1, 'At least one subtitle item is required')
      .max(100),
  })
  .strict();

export function createExternalSourcesRouter(
  deps: ExternalSourcesRouterDeps,
): Hono<{ Variables: AuthVariables }> {
  const {
    db,
    config,
    episodeMapperService,
    openlistService,
    providerRegistry,
    probeFetch,
    externalSubtitleFetch,
    jellyfinDebounceMs,
    denylistedSystemRoots,
  } = deps;
  const router = new Hono<{ Variables: AuthVariables }>();
  const requireAuth = createRequireAuth(db);
  const requireAdmin = createRequireAdmin();

  router.use('*', requireAuth, requireAdmin);

  router.post('/map-episodes', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const parsed = mapEpisodesSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid episode mapping payload' },
        400,
      );
    }

    const result = await episodeMapperService.mapEpisodes(parsed.data);
    return c.json(result, 200);
  });

  router.post('/probe-urls', async (c) => {
    if (providerRegistry && !providerRegistry.isEnabled(db, 'direct_url')) {
      return c.json(
        { error: 'Direct URLs provider is disabled', code: 'PROVIDER_DISABLED' },
        400,
      );
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const parsed = probeUrlsSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid URL probe payload' },
        400,
      );
    }

    const result = await probeUrls(parsed.data.items, {
      fetchFn: probeFetch,
      knownSecrets: getKnownSecrets(db, config),
    });
    return c.json(result, 200);
  });

  router.post('/subtitles', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const parsed = standaloneSubtitlesSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid external subtitles payload' },
        400,
      );
    }

    if (providerRegistry) {
      for (const item of parsed.data.items) {
        const targetProviderId = item.sourceRef ? item.sourceRef.kind : 'direct_url';
        const def = providerRegistry.get(targetProviderId);
        if (!def) {
          return c.json(
            { error: `Unknown provider "${targetProviderId}"`, code: 'UNKNOWN_PROVIDER' },
            400,
          );
        }
        if (!providerRegistry.isEnabled(db, def.id)) {
          return c.json(
            {
              error: `Provider "${def.displayName}" is disabled`,
              code: 'PROVIDER_DISABLED',
            },
            400,
          );
        }
      }
    }

    const outcome = await installStandaloneExternalSubtitles(parsed.data, {
      db,
      config,
      openlistService,
      providerRegistry,
      fetchFn: externalSubtitleFetch,
      jellyfinDebounceMs,
      denylistedSystemRoots,
    });
    return c.json(outcome, 200);
  });

  return router;
}
