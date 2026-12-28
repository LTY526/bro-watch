import type { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  createRequireAdmin,
  createRequireAuth,
  type AuthVariables,
} from '../auth';
import {
  PROVIDER_ID_PATTERN,
  type FulfillmentProviderRegistry,
} from '../services/providers/registry';
import { ProviderError } from '../services/providers/types';
import { getRawSettings } from './settings';

export interface ProvidersRouterDeps {
  db: Database;
  providerRegistry: FulfillmentProviderRegistry;
  onProviderLimitsChanged?: () => void | Promise<void>;
}

const configScalarSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);

const downloadLimitsPatchSchema = z
  .object({
    maxConcurrentDownloads: z.number().int().min(1).max(16).nullable().optional(),
    maxSpeedLimit: z.string().max(64).nullable().optional(),
    perFileSpeedLimit: z.string().max(64).nullable().optional(),
    split: z.number().int().min(1).max(16).nullable().optional(),
  })
  .strict();

const updateProviderSchema = z
  .object({
    enabled: z.boolean().optional(),
    config: z.record(z.string(), configScalarSchema).optional(),
    clearSecrets: z.array(z.string().min(1).max(128)).max(50).optional(),
    downloadLimits: downloadLimitsPatchSchema.optional(),
  })
  .strict();

const testProviderSchema = z
  .object({
    config: z.record(z.string(), configScalarSchema).optional(),
    clearSecrets: z.array(z.string().min(1).max(128)).max(50).optional(),
  })
  .strict();

const listDirectorySchema = z
  .object({
    path: z.string().min(1, 'path is required').max(2048).default('/'),
    refresh: z.boolean().optional(),
    page: z.number().int().min(1).max(10000).optional(),
    perPage: z.number().int().min(1).max(500).optional(),
  })
  .strict();

function normalizeProviderIdParam(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || !PROVIDER_ID_PATTERN.test(trimmed)) return null;
  return trimmed;
}

export function createProvidersRouter(
  deps: ProvidersRouterDeps,
): Hono<{ Variables: AuthVariables }> {
  const { db, providerRegistry, onProviderLimitsChanged } = deps;
  const router = new Hono<{ Variables: AuthVariables }>();
  const requireAuth = createRequireAuth(db);
  const requireAdmin = createRequireAdmin();

  router.use('*', requireAuth, requireAdmin);

  router.get('/', (c) => {
    const raw = getRawSettings(db);
    return c.json(
      {
        providers: providerRegistry.listDTOs(db),
        globalLimits: {
          maxConcurrentDownloads: raw.maxConcurrentDownloads,
          downloadSpeedLimit: raw.downloadSpeedLimit,
          downloadPerFileSpeedLimit: raw.downloadPerFileSpeedLimit,
          downloadSplit: raw.downloadSplit,
        },
      },
      200,
    );
  });

  router.put('/:id', async (c) => {
    const id = normalizeProviderIdParam(c.req.param('id'));
    if (!id || !providerRegistry.has(id)) {
      return c.json({ error: 'Provider not found', code: 'PROVIDER_NOT_FOUND' }, 404);
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const parsed = updateProviderSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid provider update payload' },
        400,
      );
    }

    try {
      const { provider, limitsChanged } = providerRegistry.updateProvider(db, id, parsed.data);
      if (limitsChanged || parsed.data.downloadLimits !== undefined) {
        await onProviderLimitsChanged?.();
      }
      return c.json({ provider }, 200);
    } catch (err) {
      if (err instanceof ProviderError) {
        return c.json(
          {
            error: err.message,
            code: err.code,
            ...(err.details ?? {}),
          },
          err.statusCode,
        );
      }
      throw err;
    }
  });

  router.post('/:id/test', async (c) => {
    const id = normalizeProviderIdParam(c.req.param('id'));
    if (!id || !providerRegistry.has(id)) {
      return c.json({ error: 'Provider not found', code: 'PROVIDER_NOT_FOUND' }, 404);
    }

    let body: unknown = {};
    const contentLength = c.req.header('content-length');
    const contentType = c.req.header('content-type') ?? '';
    if (contentType.includes('application/json') || (contentLength && Number(contentLength) > 0)) {
      const rawText = await c.req.text();
      if (rawText.trim().length > 0) {
        try {
          body = JSON.parse(rawText);
        } catch {
          return c.json({ ok: false, error: 'Invalid JSON body' }, 200);
        }
      }
    }

    const parsed = testProviderSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid provider test payload' },
        200,
      );
    }

    const result = await providerRegistry.testProvider(db, id, parsed.data);
    return c.json(result, 200);
  });

  router.post('/:id/list', async (c) => {
    const id = normalizeProviderIdParam(c.req.param('id'));
    const def = id ? providerRegistry.get(id) : undefined;
    if (!def) {
      return c.json({ error: 'Provider not found', code: 'PROVIDER_NOT_FOUND' }, 404);
    }

    if (!def.browse) {
      return c.json(
        {
          error: `Provider "${def.displayName}" does not support directory browsing`,
          code: 'PROVIDER_BROWSE_UNSUPPORTED',
        },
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
        { error: parsed.error.issues[0]?.message ?? 'Invalid directory list payload' },
        400,
      );
    }

    try {
      const result = await def.browse(parsed.data);
      return c.json(result, 200);
    } catch (err) {
      if (err instanceof ProviderError) {
        return c.json({ error: err.message, code: err.code }, err.statusCode);
      }
      throw err;
    }
  });

  return router;
}
