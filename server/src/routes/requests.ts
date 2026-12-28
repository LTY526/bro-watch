import type { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  createRequireAdmin,
  createRequireAuth,
  type AuthVariables,
} from '../auth';
import type { RequestStatus } from '../db';
import type { SseBroker } from '../listeners/sse';
import {
  MAX_BULK_VISIBILITY_IDS,
  RequestError,
  VALID_REQUEST_SORT_BY,
  VALID_REQUEST_SORT_DIR,
  type RequestSortBy,
  type RequestSortDir,
  type RequestVisibility,
  type RequestsService,
} from '../services/requests';
import { PROVIDER_ID_PATTERN } from '../services/providers/registry';
import {
  downloadSourceRefSchema,
  externalSubtitleInputSchema,
} from './external-sources';
import { parsePaginationQuery } from './pagination';
import { subtitleSelectionInputSchema } from './subtitles';

export interface RequestsRouterDeps {
  db: Database;
  requestsService: RequestsService;
  sseBroker: SseBroker;
}

const VALID_REQUEST_STATUSES = new Set<RequestStatus>([
  'pending',
  'downloading',
  'available',
  'partial',
  'failed',
  'declined',
  'cancelled',
]);

const VALID_SORT_BY_SET = new Set<string>(VALID_REQUEST_SORT_BY);
const VALID_SORT_DIR_SET = new Set<string>(VALID_REQUEST_SORT_DIR);

const bulkVisibilitySchema = z
  .object({
    requestIds: z
      .array(z.number().int().positive())
      .min(1, 'At least one requestId is required')
      .max(
        MAX_BULK_VISIBILITY_IDS,
        `At most ${MAX_BULK_VISIBILITY_IDS} requestIds can be updated at once`,
      ),
  })
  .strict();

const IMDB_ID_PATTERN = /^tt\d+$/i;

const httpUrlOrEmptySchema = z
  .string()
  .trim()
  .max(2048)
  .refine(
    (value) => {
      if (value.length === 0) return true;
      try {
        const parsed = new URL(value);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
      } catch {
        return false;
      }
    },
    { message: 'posterUrl must be a valid http:// or https:// URL' },
  );

const episodeInputSchema = z
  .object({
    season: z.number().int().min(0).max(9999),
    episode: z.number().int().min(0).max(9999),
    title: z.string().max(512).nullable().optional(),
    episodeTitle: z.string().max(512).nullable().optional(),
  })
  .strict();

const notifyTargetInputSchema = z
  .object({
    channel: z.enum(['email']),
    target: z.string().trim().min(1, 'Notification target is required').max(254),
  })
  .strict();

const createRequestSchema = z
  .object({
    mediaType: z.enum(['movie', 'series']),
    imdbId: z
      .string()
      .trim()
      .regex(IMDB_ID_PATTERN, 'Invalid IMDb ID format (expected tt followed by digits)'),
    title: z.string().trim().min(1, 'title is required').max(512),
    year: z.union([z.string().max(16), z.number().int().min(1800).max(3000)]).nullable().optional(),
    posterUrl: httpUrlOrEmptySchema.nullable().optional(),
    note: z.string().max(1000).nullable().optional(),
    episodes: z.array(episodeInputSchema).min(1).max(500).optional(),
    items: z.array(episodeInputSchema).min(1).max(500).optional(),
    notifyTargets: z.array(notifyTargetInputSchema).max(50).optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.episodes && data.items) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Provide either episodes or items, not both',
      });
    }
    if (data.mediaType === 'series' && !data.episodes && !data.items) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'episodes is required for series requests',
      });
    }
  });

const streamInputSchema = z
  .object({
    url: z.string().trim().min(1).max(4096).nullable().optional(),
    sourceRef: downloadSourceRefSchema.nullable().optional(),
    sourceProvider: z
      .string()
      .trim()
      .min(1, 'sourceProvider cannot be empty')
      .max(64, 'sourceProvider is too long')
      .regex(PROVIDER_ID_PATTERN, 'Invalid sourceProvider')
      .optional(),
    skipRedirectResolve: z.boolean().optional(),
    splitOverride: z.number().int().min(1).max(16).nullable().optional(),
    headers: z.record(z.string(), z.string()).nullable().optional(),
    sourceName: z.string().max(1024).nullable().optional(),
    expectedBytes: z.number().int().positive().nullable().optional(),
    fingerprint: z.record(z.string(), z.unknown()).nullable().optional(),
    originalFilename: z.string().max(1024).nullable().optional(),
    extension: z.string().max(16).nullable().optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    const hasRef = Boolean(data.sourceRef);
    const hasUrl = typeof data.url === 'string' && data.url.trim().length > 0;
    if (!hasRef && !hasUrl) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'stream requires either url or sourceRef',
      });
    }
  });

const destinationInputSchema = z
  .object({
    dir: z.string().trim().min(1, 'destination.dir is required').max(1024),
    useJellyfinNaming: z.boolean().optional(),
    smartNaming: z.boolean().optional(),
    collisionPolicy: z.enum(['error', 'suffix', 'overwrite']).optional(),
  })
  .strict();

const dispositionSchema = z
  .object({
    requestItemId: z.number().int().positive(),
    action: z.enum(['download', 'external', 'decline', 'pending']),
    stream: streamInputSchema.optional(),
    destination: destinationInputSchema.optional(),
    subtitles: z.array(subtitleSelectionInputSchema).max(20).optional(),
    externalSubtitles: z.array(externalSubtitleInputSchema).max(20).optional(),
    note: z.string().max(1000).nullable().optional(),
    reason: z.string().max(1000).nullable().optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.action === 'download') {
      if (!data.stream) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'stream is required for download disposition',
        });
      }
      if (!data.destination) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'destination is required for download disposition',
        });
      }
    } else {
      if (data.subtitles && data.subtitles.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'subtitles are only valid for download dispositions',
        });
      }
      if (data.externalSubtitles && data.externalSubtitles.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'externalSubtitles are only valid for download dispositions',
        });
      }
    }
    if (data.action === 'decline' && (!data.reason || data.reason.trim().length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'reason is required for decline disposition',
      });
    }
  });

const fulfillRequestSchema = z
  .object({
    expectedVersion: z.number().int().positive().optional(),
    triggerJellyfinRefresh: z.boolean().optional(),
    dispositions: z.array(dispositionSchema).min(1, 'At least one disposition is required').max(500),
  })
  .strict();

const fulfillExternalSchema = z
  .object({
    expectedVersion: z.number().int().positive().optional(),
    requestItemIds: z.array(z.number().int().positive()).max(500).optional(),
    note: z.string().max(1000).nullable().optional(),
    triggerJellyfinRefresh: z.boolean().optional(),
  })
  .strict();

const declineRequestSchema = z
  .object({
    expectedVersion: z.number().int().positive().optional(),
    requestItemIds: z.array(z.number().int().positive()).max(500).optional(),
    reason: z.string().trim().min(1, 'reason is required').max(1000),
  })
  .strict();

const reopenRequestSchema = z
  .object({
    expectedVersion: z.number().int().positive().optional(),
    requestItemIds: z.array(z.number().int().positive()).max(500).optional(),
  })
  .strict();

function parseRequestId(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function handleRequestError(
  err: unknown,
): { status: 400 | 403 | 404 | 409 | 502; body: Record<string, unknown> } | null {
  if (err instanceof RequestError) {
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

async function parseOptionalJsonBody(c: {
  req: { header: (name: string) => string | undefined; json: () => Promise<unknown> };
}): Promise<{ ok: true; body: unknown } | { ok: false }> {
  const contentLength = c.req.header('content-length');
  const contentType = c.req.header('content-type') ?? '';
  if (contentType.includes('application/json') || (contentLength && Number(contentLength) > 0)) {
    try {
      const body = await c.req.json();
      return { ok: true, body };
    } catch {
      return { ok: false };
    }
  }
  return { ok: true, body: {} };
}

export function createRequestsRouter(
  deps: RequestsRouterDeps,
): Hono<{ Variables: AuthVariables }> {
  const { db, requestsService, sseBroker } = deps;
  const router = new Hono<{ Variables: AuthVariables }>();
  const requireAuth = createRequireAuth(db);
  const requireAdmin = createRequireAdmin();

  router.use('*', requireAuth);

  // Register static routes BEFORE /:id so they never collide with numeric lookup
  router.get('/events', (c) => sseBroker.createRequestsStream(c));

  router.post('/bulk-hide', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const parsed = bulkVisibilitySchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid bulk hide payload' },
        400,
      );
    }

    try {
      const result = requestsService.bulkHideRequests(c.get('user'), parsed.data.requestIds);
      return c.json(result, 200);
    } catch (err) {
      const mapped = handleRequestError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  router.post('/bulk-unhide', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const parsed = bulkVisibilitySchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid bulk unhide payload' },
        400,
      );
    }

    try {
      const result = requestsService.bulkUnhideRequests(c.get('user'), parsed.data.requestIds);
      return c.json(result, 200);
    } catch (err) {
      const mapped = handleRequestError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  router.post('/', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const parsed = createRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid request payload' },
        400,
      );
    }

    const user = c.get('user');
    const idempotencyKey = c.req.header('idempotency-key');

    try {
      const result = await requestsService.createRequest(user, parsed.data, idempotencyKey);
      return c.json(result.body, result.statusCode);
    } catch (err) {
      const mapped = handleRequestError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  router.get('/', (c) => {
    const rawStatus = c.req.query('status');
    let statuses: RequestStatus[] | undefined;

    if (rawStatus && rawStatus.trim().length > 0) {
      const requested = rawStatus
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter((s) => s.length > 0);
      for (const s of requested) {
        if (!VALID_REQUEST_STATUSES.has(s as RequestStatus)) {
          return c.json({ error: `Invalid request status "${s}"` }, 400);
        }
      }
      statuses = requested as RequestStatus[];
    }

    const rawVisibility = c.req.query('visibility');
    let visibility: RequestVisibility = 'active';
    if (rawVisibility !== undefined && rawVisibility.trim().length > 0) {
      const normalized = rawVisibility.trim().toLowerCase();
      if (normalized !== 'active' && normalized !== 'hidden') {
        return c.json({ error: `Invalid request visibility "${rawVisibility}"` }, 400);
      }
      visibility = normalized;
    }

    const rawSortBy = c.req.query('sortBy');
    let sortBy: RequestSortBy = 'createdAt';
    if (rawSortBy !== undefined && rawSortBy.trim().length > 0) {
      const trimmed = rawSortBy.trim();
      if (!VALID_SORT_BY_SET.has(trimmed)) {
        return c.json({ error: `Invalid sortBy "${rawSortBy}"` }, 400);
      }
      sortBy = trimmed as RequestSortBy;
    }

    const rawSortDir = c.req.query('sortDir');
    let sortDir: RequestSortDir = 'desc';
    if (rawSortDir !== undefined && rawSortDir.trim().length > 0) {
      const normalized = rawSortDir.trim().toLowerCase();
      if (!VALID_SORT_DIR_SET.has(normalized)) {
        return c.json({ error: `Invalid sortDir "${rawSortDir}"` }, 400);
      }
      sortDir = normalized as RequestSortDir;
    }

    const parsedPagination = parsePaginationQuery((name) => c.req.query(name));
    if (!parsedPagination.ok) {
      return c.json({ error: parsedPagination.error }, 400);
    }

    const user = c.get('user');
    try {
      const result = requestsService.listRequestsPaginated(user, {
        statuses,
        visibility,
        sortBy,
        sortDir,
        page: parsedPagination.value.page,
        pageSize: parsedPagination.value.pageSize,
        offset: parsedPagination.value.offset,
      });
      return c.json(result, 200);
    } catch (err) {
      const mapped = handleRequestError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  router.get('/:id', (c) => {
    const id = parseRequestId(c.req.param('id'));
    if (id === null) return c.json({ error: 'Invalid request ID' }, 400);

    try {
      const request = requestsService.getRequest(c.get('user'), id);
      return c.json({ request }, 200);
    } catch (err) {
      const mapped = handleRequestError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  router.post('/:id/fulfill', requireAdmin, async (c) => {
    const id = parseRequestId(c.req.param('id'));
    if (id === null) return c.json({ error: 'Invalid request ID' }, 400);

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const parsed = fulfillRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid fulfillment payload' },
        400,
      );
    }

    const admin = c.get('user');
    const idempotencyKey = c.req.header('idempotency-key');

    try {
      const result = await requestsService.fulfillRequestAtomic(
        admin,
        id,
        parsed.data,
        idempotencyKey,
      );
      return c.json(result, 200);
    } catch (err) {
      const mapped = handleRequestError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  router.post('/:id/fulfill-external', requireAdmin, async (c) => {
    const id = parseRequestId(c.req.param('id'));
    if (id === null) return c.json({ error: 'Invalid request ID' }, 400);

    const parsedJson = await parseOptionalJsonBody(c);
    if (!parsedJson.ok) {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const parsed = fulfillExternalSchema.safeParse(parsedJson.body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid external fulfillment payload' },
        400,
      );
    }

    const admin = c.get('user');
    const idempotencyKey = c.req.header('idempotency-key');

    try {
      const request = await requestsService.fulfillExternal(
        admin,
        id,
        parsed.data,
        idempotencyKey,
      );
      return c.json({ request }, 200);
    } catch (err) {
      const mapped = handleRequestError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  router.post('/:id/decline', requireAdmin, async (c) => {
    const id = parseRequestId(c.req.param('id'));
    if (id === null) return c.json({ error: 'Invalid request ID' }, 400);

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const parsed = declineRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid decline payload' },
        400,
      );
    }

    const admin = c.get('user');
    const idempotencyKey = c.req.header('idempotency-key');

    try {
      const request = await requestsService.declineRequest(
        admin,
        id,
        parsed.data,
        idempotencyKey,
      );
      return c.json({ request }, 200);
    } catch (err) {
      const mapped = handleRequestError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  router.post('/:id/reopen', requireAdmin, async (c) => {
    const id = parseRequestId(c.req.param('id'));
    if (id === null) return c.json({ error: 'Invalid request ID' }, 400);

    const parsedJson = await parseOptionalJsonBody(c);
    if (!parsedJson.ok) {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const parsed = reopenRequestSchema.safeParse(parsedJson.body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid reopen payload' },
        400,
      );
    }

    try {
      const request = requestsService.reopenRequestItems(c.get('user'), id, parsed.data);
      return c.json({ request }, 200);
    } catch (err) {
      const mapped = handleRequestError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  router.post('/:id/hide', (c) => {
    const id = parseRequestId(c.req.param('id'));
    if (id === null) return c.json({ error: 'Invalid request ID' }, 400);

    try {
      const result = requestsService.hideRequest(c.get('user'), id);
      return c.json(result, 200);
    } catch (err) {
      const mapped = handleRequestError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  router.delete('/:id/hide', (c) => {
    const id = parseRequestId(c.req.param('id'));
    if (id === null) return c.json({ error: 'Invalid request ID' }, 400);

    try {
      const result = requestsService.unhideRequest(c.get('user'), id);
      return c.json(result, 200);
    } catch (err) {
      const mapped = handleRequestError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  router.delete('/:id', async (c) => {
    const id = parseRequestId(c.req.param('id'));
    if (id === null) return c.json({ error: 'Invalid request ID' }, 400);

    try {
      const request = await requestsService.cancelRequest(c.get('user'), id);
      return c.json({ request }, 200);
    } catch (err) {
      const mapped = handleRequestError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  return router;
}
