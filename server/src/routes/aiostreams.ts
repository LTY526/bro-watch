import type { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { z } from 'zod';
import { createRequireAdmin, createRequireAuth, type AuthVariables } from '../auth';
import type { AppConfig } from '../config';
import { maskManifestHost, sanitizeErrorMessage } from '../security/redact';
import {
  AioStreamsError,
  AioStreamsService,
  MOVIE_STREMIO_ID_PATTERN,
  validateStreamRequest,
} from '../services/aiostreams';
import type { FulfillmentProviderRegistry } from '../services/providers/registry';
import { getKnownSecrets, getRawSettings } from './settings';

export interface AioStreamsRouterDeps {
  db: Database;
  config?: AppConfig;
  aiostreamsService?: AioStreamsService;
  providerRegistry?: FulfillmentProviderRegistry;
}

const testAioStreamsSchema = z
  .object({
    manifestUrl: z.string().trim().optional(),
  })
  .strict();

const sourceFingerprintSchema = z.object({
  releaseGroup: z.string().nullable().optional().default(null),
  resolution: z.string().nullable().optional().default(null),
  codec: z.string().nullable().optional().default(null),
  hdr: z.array(z.string()).optional().default([]),
  audio: z.array(z.string()).optional().default([]),
  sizeBytes: z.number().nonnegative().nullable().optional().default(null),
  bingeGroup: z.string().nullable().optional().default(null),
  filename: z.string().nullable().optional().default(null),
  cacheStatus: z.enum(['cached', 'uncached', 'unknown']).optional(),
});

const batchMatchSchema = z
  .object({
    imdbId: z.string().trim().regex(MOVIE_STREMIO_ID_PATTERN, 'imdbId must match ^tt\\d+$'),
    season: z.number().int().min(0),
    anchorEpisode: z.number().int().min(0),
    anchorFingerprint: sourceFingerprintSchema,
    anchorBingeGroup: z.string().nullable().optional(),
    targetEpisodes: z.array(z.number().int().min(0)).min(1).max(200),
    preferCached: z.boolean().optional(),
  })
  .strict();

export function createAioStreamsRouter(
  deps: AioStreamsRouterDeps,
): Hono<{ Variables: AuthVariables }> {
  const { db, config, providerRegistry } = deps;
  const service = deps.aiostreamsService ?? new AioStreamsService();
  const router = new Hono<{ Variables: AuthVariables }>();
  const requireAuth = createRequireAuth(db);
  const requireAdmin = createRequireAdmin();

  // Apply admin RBAC strictly to the paths owned by this router (never wildcard '*')
  router.use('/settings/test-aiostreams', requireAuth, requireAdmin);
  router.use('/streams/*', requireAuth, requireAdmin);

  router.post('/settings/test-aiostreams', async (c) => {
    let rawBody: unknown = {};
    const rawText = await c.req.text();
    if (rawText.trim().length > 0) {
      try {
        rawBody = JSON.parse(rawText);
      } catch {
        return c.json({ ok: false, error: 'Invalid JSON body' }, 400);
      }
    }

    const parsed = testAioStreamsSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid request payload' },
        400,
      );
    }

    const candidateUrl =
      parsed.data.manifestUrl && parsed.data.manifestUrl.length > 0
        ? parsed.data.manifestUrl
        : null;
    const savedUrl = getRawSettings(db).aiostreamsManifestUrl;
    const targetUrl = candidateUrl ?? savedUrl;

    if (!targetUrl) {
      return c.json({ ok: false, error: 'No AIOStreams manifest URL configured' }, 400);
    }

    const secrets = [...getKnownSecrets(db, config), targetUrl];
    const hostHint = maskManifestHost(targetUrl) ?? '';

    try {
      const result = await service.testManifest(targetUrl, secrets);
      return c.json(result, 200);
    } catch (err) {
      const safeError = sanitizeErrorMessage(err, secrets);
      if (err instanceof AioStreamsError) {
        return c.json(
          { ok: false, ...(hostHint ? { hostHint } : {}), error: safeError },
          err.status,
        );
      }
      return c.json(
        { ok: false, ...(hostHint ? { hostHint } : {}), error: safeError },
        502,
      );
    }
  });

  router.get('/streams/:type/:id', async (c) => {
    const rawType = c.req.param('type').trim().toLowerCase();
    const rawId = c.req.param('id').trim();

    let validated: { type: 'movie' | 'series'; stremioId: string };
    try {
      validated = validateStreamRequest(rawType, rawId);
    } catch (err) {
      if (err instanceof AioStreamsError) {
        return c.json({ error: err.message, code: err.code }, err.status);
      }
      return c.json({ error: 'Invalid stream request' }, 400);
    }

    if (providerRegistry && !providerRegistry.isEnabled(db, 'aiostreams')) {
      return c.json(
        { error: 'AIOStreams provider is disabled', code: 'PROVIDER_DISABLED' },
        400,
      );
    }

    const manifestUrl = getRawSettings(db).aiostreamsManifestUrl;
    if (!manifestUrl) {
      return c.json(
        { error: 'AIOStreams manifest URL is not configured', code: 'NOT_CONFIGURED' },
        400,
      );
    }

    const secrets = [...getKnownSecrets(db, config), manifestUrl];

    try {
      const streams = await service.fetchParsedStreams(
        manifestUrl,
        validated.type,
        validated.stremioId,
        secrets,
      );
      return c.json({ type: validated.type, id: validated.stremioId, streams }, 200);
    } catch (err) {
      const safeError = sanitizeErrorMessage(err, secrets);
      if (err instanceof AioStreamsError) {
        return c.json({ error: safeError, code: err.code }, err.status);
      }
      return c.json({ error: safeError, code: 'UPSTREAM_ERROR' }, 502);
    }
  });

  router.post('/streams/batch-match', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const parsed = batchMatchSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid batch match payload' },
        400,
      );
    }

    if (providerRegistry && !providerRegistry.isEnabled(db, 'aiostreams')) {
      return c.json(
        { error: 'AIOStreams provider is disabled', code: 'PROVIDER_DISABLED' },
        400,
      );
    }

    const manifestUrl = getRawSettings(db).aiostreamsManifestUrl;
    if (!manifestUrl) {
      return c.json(
        { error: 'AIOStreams manifest URL is not configured', code: 'NOT_CONFIGURED' },
        400,
      );
    }

    const secrets = [...getKnownSecrets(db, config), manifestUrl];

    try {
      const results = await service.matchSeasonBatch(manifestUrl, parsed.data, secrets);
      return c.json({ results }, 200);
    } catch (err) {
      const safeError = sanitizeErrorMessage(err, secrets);
      if (err instanceof AioStreamsError) {
        return c.json({ error: safeError, code: err.code }, err.status);
      }
      return c.json({ error: safeError, code: 'UPSTREAM_ERROR' }, 502);
    }
  });

  return router;
}
