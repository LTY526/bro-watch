import type { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  createRequireAdmin,
  createRequireAuth,
  type AuthVariables,
} from '../auth';
import type { AppConfig } from '../config';
import {
  FilesystemError,
  browseFilesystemDir,
  browseMediaDir,
  buildDestinationPath,
  buildUncategorizedDestinationPath,
  checkDestinationCollision,
  createMediaDir,
  getEffectiveMediaRoots,
  listMediaRoots,
} from '../services/filesystem';

export interface FilesRouterDeps {
  db: Database;
  config: AppConfig;
  denylistedSystemRoots?: readonly string[];
}

const mkdirSchema = z.object({
  parentPath: z.string().min(1, 'parentPath is required'),
  name: z.string().min(1, 'name is required').max(255),
});

const previewPathSchema = z.object({
  baseDir: z.string().min(1, 'baseDir is required'),
  mediaType: z.enum(['movie', 'series']),
  title: z.string().min(1, 'title is required').max(512),
  year: z.union([z.string(), z.number()]).nullable().optional(),
  season: z.number().int().min(0).max(9999).nullable().optional(),
  episode: z.number().int().min(0).max(9999).nullable().optional(),
  episodeTitle: z.string().max(512).nullable().optional(),
  originalFilename: z.string().max(1024).nullable().optional(),
  extension: z.string().max(16).nullable().optional(),
  useJellyfinNaming: z.boolean().default(true),
  smartNaming: z.boolean().optional(),
  collisionPolicy: z.enum(['error', 'suffix', 'overwrite']).default('error'),
  fileRole: z.enum(['video', 'uncategorized']).optional(),
});

function handleFsError(err: unknown): { body: Record<string, unknown>; status: 400 | 403 | 404 | 409 } | null {
  if (err instanceof FilesystemError) {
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

export function createFilesRouter(deps: FilesRouterDeps): Hono<{ Variables: AuthVariables }> {
  const { db, config, denylistedSystemRoots } = deps;
  const router = new Hono<{ Variables: AuthVariables }>();
  const requireAuth = createRequireAuth(db);
  const requireAdmin = createRequireAdmin();

  const resolveEffectiveRoots = () =>
    getEffectiveMediaRoots(db, config, denylistedSystemRoots);

  router.use('*', requireAuth, requireAdmin);

  router.get('/roots', (c) => {
    const roots = listMediaRoots(resolveEffectiveRoots());
    const mode = config.mediaRootsExplicit ? 'explicit' : 'dynamic';
    const browseFilesystemAllowed = !config.mediaRootsExplicit;
    return c.json({ roots, mode, browseFilesystemAllowed }, 200);
  });

  router.get('/browse', (c) => {
    const requestedPath = c.req.query('path');
    const rawScope = c.req.query('scope')?.trim() || 'roots';
    if (rawScope !== 'roots' && rawScope !== 'filesystem') {
      return c.json(
        {
          error: 'Invalid browse scope; expected "roots" or "filesystem"',
          code: 'INVALID_SCOPE',
        },
        400,
      );
    }

    if (rawScope === 'filesystem') {
      if (config.mediaRootsExplicit) {
        return c.json(
          {
            error: 'Filesystem browsing is disabled when MEDIA_ROOTS is explicitly configured',
            code: 'FILESYSTEM_BROWSE_DISABLED',
          },
          403,
        );
      }
      try {
        const result = browseFilesystemDir(requestedPath, {
          configDir: config.configDir,
          denylistedSystemRoots,
        });
        return c.json(result, 200);
      } catch (err) {
        const mapped = handleFsError(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    }

    try {
      const result = browseMediaDir(requestedPath, resolveEffectiveRoots());
      return c.json(result, 200);
    } catch (err) {
      const mapped = handleFsError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  router.post('/mkdir', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const parsed = mkdirSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid directory payload' },
        400,
      );
    }

    try {
      const created = createMediaDir(
        parsed.data.parentPath,
        parsed.data.name,
        resolveEffectiveRoots(),
      );
      return c.json(created, 201);
    } catch (err) {
      const mapped = handleFsError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  router.post('/preview-path', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const parsed = previewPathSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid preview payload' },
        400,
      );
    }

    try {
      const pathInput = {
        baseDir: parsed.data.baseDir,
        mediaRoots: resolveEffectiveRoots(),
        mediaType: parsed.data.mediaType,
        title: parsed.data.title,
        year: parsed.data.year,
        season: parsed.data.season,
        episode: parsed.data.episode,
        episodeTitle: parsed.data.episodeTitle,
        originalFilename: parsed.data.originalFilename,
        extension: parsed.data.extension,
        useJellyfinNaming: parsed.data.useJellyfinNaming,
        smartNaming: parsed.data.smartNaming,
      };
      const built =
        parsed.data.fileRole === 'uncategorized'
          ? buildUncategorizedDestinationPath(pathInput)
          : buildDestinationPath(pathInput);

      let exists = false;
      let resolvedPath = built.fullPath;
      let collision = false;

      try {
        const check = checkDestinationCollision(built.fullPath, parsed.data.collisionPolicy);
        exists = check.exists || check.renamed;
        resolvedPath = check.targetPath;
        collision = check.exists;
      } catch (err) {
        if (err instanceof FilesystemError && err.code === 'DESTINATION_EXISTS') {
          exists = true;
          collision = true;
        } else {
          throw err;
        }
      }

      return c.json(
        {
          ...built,
          exists,
          collision,
          resolvedPath,
        },
        200,
      );
    } catch (err) {
      const mapped = handleFsError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  return router;
}
