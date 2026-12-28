import type { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  createRequireAdmin,
  createRequireAuth,
  type AuthVariables,
} from '../auth';
import type { AppConfig } from '../config';
import type { DownloadStatus } from '../db';
import type { SseBroker } from '../listeners/sse';
import {
  DownloadError,
  type DownloadManager,
} from '../services/downloader';
import type { OpenListService } from '../services/openlist';
import {
  PROVIDER_ID_PATTERN,
  type FulfillmentProviderRegistry,
} from '../services/providers/registry';
import type { RequestDTO, RequestsService } from '../services/requests';
import { attachExternalSubtitlesToDownload } from '../services/subtitles/external';
import type {
  SubtitleWarningDTO,
  SubtitlesService,
} from '../services/subtitles/service';
import {
  downloadSourceRefSchema,
  externalSubtitleInputSchema,
} from './external-sources';
import { parsePaginationQuery } from './pagination';
import { subtitleSelectionInputSchema } from './subtitles';

export interface DownloadsRouterDeps {
  db: Database;
  config?: AppConfig;
  downloadManager: DownloadManager;
  sseBroker: SseBroker;
  subtitlesService?: SubtitlesService;
  requestsService?: RequestsService;
  openlistService?: OpenListService;
  providerRegistry?: FulfillmentProviderRegistry;
  externalSubtitleFetch?: typeof fetch;
  jellyfinDebounceMs?: number;
  denylistedSystemRoots?: readonly string[];
}

const VALID_STATUSES = new Set<DownloadStatus>([
  'queued',
  'downloading',
  'paused',
  'validating',
  'moving',
  'completed',
  'failed',
  'cancelled',
]);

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

const enqueueItemSchema = z
  .object({
    requestId: z.number().int().positive().nullable().optional(),
    requestItemId: z.number().int().positive().nullable().optional(),
    mediaType: z.enum(['movie', 'series']),
    imdbId: z.string().trim().min(1, 'imdbId is required').max(64),
    title: z.string().trim().min(1, 'title is required').max(512),
    year: z.union([z.string(), z.number()]).nullable().optional(),
    posterUrl: httpUrlOrEmptySchema.nullable().optional(),
    season: z.number().int().min(0).max(9999).nullable().optional(),
    episode: z.number().int().min(0).max(9999).nullable().optional(),
    episodeTitle: z.string().max(512).nullable().optional(),
    sourceUrl: z.string().trim().min(1).max(4096).nullable().optional(),
    sourceRef: downloadSourceRefSchema.nullable().optional(),
    sourceProvider: z
      .string()
      .trim()
      .min(1, 'sourceProvider cannot be empty')
      .max(64, 'sourceProvider is too long')
      .regex(PROVIDER_ID_PATTERN, 'Invalid sourceProvider')
      .optional(),
    fileRole: z.enum(['video', 'uncategorized']).optional(),
    skipRedirectResolve: z.boolean().optional(),
    splitOverride: z.number().int().min(1).max(16).nullable().optional(),
    sourceHeaders: z.record(z.string(), z.string()).nullable().optional(),
    sourceFingerprint: z.record(z.string(), z.unknown()).nullable().optional(),
    destinationBaseDir: z.string().trim().min(1, 'destinationBaseDir is required').max(1024),
    originalFilename: z.string().max(1024).nullable().optional(),
    extension: z.string().max(16).nullable().optional(),
    useJellyfinNaming: z.boolean().optional(),
    smartNaming: z.boolean().optional(),
    collisionPolicy: z.enum(['error', 'suffix', 'overwrite']).optional(),
    expectedBytes: z.number().int().positive().nullable().optional(),
    subtitles: z.array(subtitleSelectionInputSchema).max(20).optional(),
    externalSubtitles: z.array(externalSubtitleInputSchema).max(20).optional(),
  })
  .superRefine((data, ctx) => {
    const hasRef = Boolean(data.sourceRef);
    const hasUrl = typeof data.sourceUrl === 'string' && data.sourceUrl.trim().length > 0;
    if (!hasRef && !hasUrl) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Either sourceUrl or sourceRef is required',
      });
    }
    if (
      data.fileRole === 'uncategorized' &&
      ((data.externalSubtitles && data.externalSubtitles.length > 0) ||
        (data.subtitles && data.subtitles.length > 0))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Subtitles cannot be attached to uncategorized downloads',
      });
    }
  });

const batchEnqueueSchema = z.object({
  items: z.array(enqueueItemSchema).min(1, 'At least one download item is required').max(100),
});

const retrySchema = z
  .object({
    url: z.string().trim().min(1).max(4096).optional(),
    headers: z.record(z.string(), z.string()).nullable().optional(),
    expectedBytes: z.number().int().positive().nullable().optional(),
    collisionPolicy: z.enum(['error', 'suffix', 'overwrite']).optional(),
    sourceFingerprint: z.record(z.string(), z.unknown()).nullable().optional(),
    skipRedirectResolve: z.boolean().optional(),
    splitOverride: z.number().int().min(1).max(16).nullable().optional(),
  })
  .strict();

function parseDownloadId(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function handleDownloadError(
  err: unknown,
): { status: 400 | 403 | 404 | 409 | 502; body: Record<string, unknown> } | null {
  if (err instanceof DownloadError) {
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

export function createDownloadsRouter(
  deps: DownloadsRouterDeps,
): Hono<{ Variables: AuthVariables }> {
  const {
    db,
    config,
    downloadManager,
    sseBroker,
    subtitlesService,
    requestsService,
    openlistService,
    providerRegistry,
    externalSubtitleFetch,
    jellyfinDebounceMs,
    denylistedSystemRoots,
  } = deps;
  const router = new Hono<{ Variables: AuthVariables }>();
  const requireAuth = createRequireAuth(db);
  const requireAdmin = createRequireAdmin();

  router.use('*', requireAuth, requireAdmin);

  router.get('/events', (c) => sseBroker.createDownloadsStream(c));

  router.get('/last-destination', (c) => {
    const mediaType = (c.req.query('mediaType') ?? '').trim().toLowerCase();
    const imdbId = (c.req.query('imdbId') ?? '').trim();

    if (mediaType !== 'movie' && mediaType !== 'series') {
      return c.json({ error: 'mediaType must be "movie" or "series"' }, 400);
    }
    if (!imdbId || imdbId.length > 64) {
      return c.json({ error: 'imdbId is required' }, 400);
    }

    const lastDestination = downloadManager.getLastDestinationForTitle(mediaType, imdbId);
    return c.json({ lastDestination }, 200);
  });

  router.get('/', (c) => {
    const rawStatus = c.req.query('status');
    let statuses: DownloadStatus[] | undefined;

    if (rawStatus && rawStatus.trim().length > 0) {
      const requested = rawStatus
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter((s) => s.length > 0);
      for (const s of requested) {
        if (!VALID_STATUSES.has(s as DownloadStatus)) {
          return c.json({ error: `Invalid download status "${s}"` }, 400);
        }
      }
      statuses = requested as DownloadStatus[];
    }

    const rawSourceProvider = c.req.query('sourceProvider');
    let sourceProviders: string[] | undefined;

    if (rawSourceProvider && rawSourceProvider.trim().length > 0) {
      const requested = rawSourceProvider
        .split(',')
        .map((p) => p.trim())
        .filter((p) => p.length > 0);
      for (const p of requested) {
        if (!PROVIDER_ID_PATTERN.test(p)) {
          return c.json({ error: `Invalid sourceProvider "${p}"` }, 400);
        }
      }
      if (requested.length > 0) {
        sourceProviders = Array.from(new Set(requested));
      }
    }

    const parsedPagination = parsePaginationQuery((name) => c.req.query(name));
    if (!parsedPagination.ok) {
      return c.json({ error: parsedPagination.error }, 400);
    }

    const result = downloadManager.listDownloadsPaginated({
      status: statuses,
      sourceProviders,
      page: parsedPagination.value.page,
      pageSize: parsedPagination.value.pageSize,
      offset: parsedPagination.value.offset,
    });
    return c.json(result, 200);
  });

  router.post('/', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const user = c.get('user');

    try {
      if (body && typeof body === 'object' && 'items' in body) {
        const parsedBatch = batchEnqueueSchema.safeParse(body);
        if (!parsedBatch.success) {
          return c.json(
            { error: parsedBatch.error.issues[0]?.message ?? 'Invalid batch download payload' },
            400,
          );
        }
        const downloads = await downloadManager.enqueueBatch(
          parsedBatch.data.items.map(
            ({ subtitles: _subtitles, externalSubtitles: _extSubtitles, ...item }) => ({
              ...item,
              createdBy: user.id,
            }),
          ),
        );
        const subtitleWarnings: SubtitleWarningDTO[] = [];
        for (let i = 0; i < downloads.length; i++) {
          const download = downloads[i]!;
          if (download.status === 'failed' || download.status === 'cancelled') {
            continue;
          }
          const subtitles = parsedBatch.data.items[i]?.subtitles;
          if (subtitlesService && subtitles && subtitles.length > 0) {
            const warnings = await subtitlesService.attachSubtitlesToDownload(
              download.id,
              subtitles,
            );
            subtitleWarnings.push(...warnings);
          }
          const externalSubtitles = parsedBatch.data.items[i]?.externalSubtitles;
          if (config && externalSubtitles && externalSubtitles.length > 0) {
            const warnings = await attachExternalSubtitlesToDownload(
              download.id,
              externalSubtitles,
              {
                db,
                config,
                openlistService,
                providerRegistry,
                fetchFn: externalSubtitleFetch,
                jellyfinDebounceMs,
                denylistedSystemRoots,
              },
            );
            subtitleWarnings.push(...warnings);
          }
        }
        const requests: RequestDTO[] = [];
        if (requestsService) {
          const seenRequestIds = new Set<number>();
          for (const download of downloads) {
            if (download.requestId !== null && !seenRequestIds.has(download.requestId)) {
              seenRequestIds.add(download.requestId);
              try {
                requests.push(requestsService.getRequest(user, download.requestId));
              } catch {
                // Skip if request was removed concurrently
              }
            }
          }
        }
        return c.json(
          {
            downloads,
            ...(requests.length > 0 ? { requests } : {}),
            ...(subtitleWarnings.length > 0 ? { subtitleWarnings } : {}),
          },
          201,
        );
      }

      const parsedSingle = enqueueItemSchema.safeParse(body);
      if (!parsedSingle.success) {
        return c.json(
          { error: parsedSingle.error.issues[0]?.message ?? 'Invalid download payload' },
          400,
        );
      }

      const { subtitles, externalSubtitles, ...downloadInput } = parsedSingle.data;
      const download = await downloadManager.enqueueDownload({
        ...downloadInput,
        createdBy: user.id,
      });
      const subtitleWarnings: SubtitleWarningDTO[] = [];
      if (subtitlesService && subtitles && subtitles.length > 0) {
        const warnings = await subtitlesService.attachSubtitlesToDownload(download.id, subtitles);
        subtitleWarnings.push(...warnings);
      }
      if (config && externalSubtitles && externalSubtitles.length > 0) {
        const warnings = await attachExternalSubtitlesToDownload(
          download.id,
          externalSubtitles,
          {
            db,
            config,
            openlistService,
            providerRegistry,
            fetchFn: externalSubtitleFetch,
            jellyfinDebounceMs,
            denylistedSystemRoots,
          },
        );
        subtitleWarnings.push(...warnings);
      }
      let request: RequestDTO | undefined;
      if (requestsService && download.requestId !== null) {
        try {
          request = requestsService.getRequest(user, download.requestId);
        } catch {
          // Skip if request was removed concurrently
        }
      }
      return c.json(
        {
          download,
          ...(request ? { request } : {}),
          ...(subtitleWarnings.length > 0 ? { subtitleWarnings } : {}),
        },
        201,
      );
    } catch (err) {
      const mapped = handleDownloadError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  router.post('/:id/pause', async (c) => {
    const id = parseDownloadId(c.req.param('id'));
    if (id === null) return c.json({ error: 'Invalid download ID' }, 400);

    try {
      const download = await downloadManager.pauseDownload(id);
      return c.json({ download }, 200);
    } catch (err) {
      const mapped = handleDownloadError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  router.post('/:id/resume', async (c) => {
    const id = parseDownloadId(c.req.param('id'));
    if (id === null) return c.json({ error: 'Invalid download ID' }, 400);

    try {
      const download = await downloadManager.resumeDownload(id);
      return c.json({ download }, 200);
    } catch (err) {
      const mapped = handleDownloadError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  router.post('/:id/cancel', async (c) => {
    const id = parseDownloadId(c.req.param('id'));
    if (id === null) return c.json({ error: 'Invalid download ID' }, 400);

    try {
      const download = await downloadManager.cancelDownload(id);
      return c.json({ download }, 200);
    } catch (err) {
      const mapped = handleDownloadError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  router.post('/:id/retry', async (c) => {
    const id = parseDownloadId(c.req.param('id'));
    if (id === null) return c.json({ error: 'Invalid download ID' }, 400);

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

    const parsed = retrySchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid retry payload' },
        400,
      );
    }

    try {
      const download = await downloadManager.retryDownload(id, parsed.data);
      return c.json({ download }, 200);
    } catch (err) {
      const mapped = handleDownloadError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  router.delete('/:id', (c) => {
    const id = parseDownloadId(c.req.param('id'));
    if (id === null) return c.json({ error: 'Invalid download ID' }, 400);

    try {
      const deleted = downloadManager.deleteDownloadHistory(id);
      if (!deleted) {
        return c.json({ error: 'Download not found' }, 404);
      }
      return c.json({ ok: true }, 200);
    } catch (err) {
      const mapped = handleDownloadError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  return router;
}
