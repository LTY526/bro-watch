import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { loadConfig, type AppConfig } from './config';

export interface ReadinessCheckResult {
  ok: boolean;
  detail?: string;
}

export type ReadinessCheck = () => ReadinessCheckResult | Promise<ReadinessCheckResult>;

export interface CreateAppOptions {
  config?: AppConfig;
  registerRoutes?: (app: Hono, config: AppConfig) => void;
  readinessChecks?: Record<string, ReadinessCheck>;
}

const HASHED_ASSET_PATTERN =
  /(?:^|\/)[^/]+[.-](?:[a-f0-9]{8,}|[A-Z0-9]{8,}|(?=[A-Za-z0-9]{8,}\.)[A-Za-z0-9]*\d[A-Za-z0-9]*)\.(?:js|mjs|css|woff2?|ttf|otf|eot|png|jpe?g|gif|webp|avif|svg|ico|mp4|webm|wasm)$/;

const STATIC_ASSET_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.css',
  '.map',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.avif',
  '.svg',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.otf',
  '.json',
  '.txt',
  '.xml',
  '.wasm',
  '.mp4',
  '.webm',
]);

function extractRawPathname(rawUrl: string): string {
  const withoutHash = rawUrl.split('#')[0] ?? rawUrl;
  const withoutQuery = withoutHash.split('?')[0] ?? withoutHash;
  const schemeIdx = withoutQuery.indexOf('://');
  if (schemeIdx !== -1) {
    const pathStart = withoutQuery.indexOf('/', schemeIdx + 3);
    return pathStart === -1 ? '/' : withoutQuery.slice(pathStart);
  }
  return withoutQuery.startsWith('/') ? withoutQuery : `/${withoutQuery}`;
}

function isWithinRoot(targetPath: string, rootPath: string): boolean {
  return targetPath === rootPath || targetPath.startsWith(`${rootPath}${path.sep}`);
}

function isHashedAsset(pathname: string): boolean {
  return HASHED_ASSET_PATTERN.test(pathname);
}

function looksLikeStaticAsset(pathname: string): boolean {
  const ext = path.extname(pathname).toLowerCase();
  return ext.length > 0 && STATIC_ASSET_EXTENSIONS.has(ext);
}

function getContentType(filePath: string, fallbackType: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.html':
      return 'text/html; charset=utf-8';
    case '.js':
    case '.mjs':
      return 'application/javascript; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.json':
      return 'application/json; charset=utf-8';
    case '.svg':
      return 'image/svg+xml';
    case '.ico':
      return 'image/x-icon';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.woff2':
      return 'font/woff2';
    case '.woff':
      return 'font/woff';
    default:
      return fallbackType || 'application/octet-stream';
  }
}

function buildFileResponse(
  filePath: string,
  cacheControl: string,
  method: string,
): Response {
  const file = Bun.file(filePath);
  const headers = new Headers({
    'Content-Type': getContentType(filePath, file.type),
    'Cache-Control': cacheControl,
    'Content-Length': String(file.size),
  });

  if (method === 'HEAD') {
    return new Response(null, { status: 200, headers });
  }
  return new Response(file, { status: 200, headers });
}

function resolveStaticRoot(staticDir: string | undefined): string | undefined {
  if (!staticDir || !existsSync(staticDir)) {
    return undefined;
  }
  try {
    const resolved = realpathSync(staticDir);
    return statSync(resolved).isDirectory() ? resolved : undefined;
  } catch {
    return undefined;
  }
}

export function createApp(options: CreateAppOptions = {}): Hono {
  const config = options.config ?? loadConfig();
  const app = new Hono();

  app.get('/api/health', (c) => c.json({ ok: true }, 200));

  app.get('/api/ready', async (c) => {
    const checks: Record<string, ReadinessCheckResult> = {};
    let allOk = true;

    for (const [name, check] of Object.entries(options.readinessChecks ?? {})) {
      try {
        const result = await check();
        checks[name] = result;
        if (!result.ok) {
          allOk = false;
        }
      } catch {
        checks[name] = { ok: false, detail: 'Check failed' };
        allOk = false;
      }
    }

    return c.json({ ok: allOk, checks }, allOk ? 200 : 503);
  });

  options.registerRoutes?.(app, config);

  app.all('/api', (c) => c.json({ error: 'Not found' }, 404));
  app.all('/api/*', (c) => c.json({ error: 'Not found' }, 404));

  const staticRoot = resolveStaticRoot(config.staticDir);
  if (staticRoot) {
    const indexFilePath = path.join(staticRoot, 'index.html');

    app.all('*', (c) => {
      const method = c.req.method.toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') {
        return c.json({ error: 'Method not allowed' }, 405);
      }

      const rawPathname = extractRawPathname(c.req.raw.url);
      if (
        rawPathname.includes('\0') ||
        /%00/i.test(rawPathname) ||
        rawPathname.includes('\\') ||
        /%5c/i.test(rawPathname)
      ) {
        return c.json({ error: 'Invalid path' }, 400);
      }

      const rawSegments = rawPathname.split('/');
      if (rawSegments.some((seg) => seg === '..' || /^%2e%2e$/i.test(seg))) {
        return c.json({ error: 'Forbidden' }, 403);
      }

      let decodedPathname: string;
      try {
        decodedPathname = decodeURIComponent(rawPathname);
      } catch {
        return c.json({ error: 'Invalid path' }, 400);
      }

      if (decodedPathname.includes('\0') || decodedPathname.includes('\\')) {
        return c.json({ error: 'Invalid path' }, 400);
      }

      if (decodedPathname.split('/').some((seg) => seg === '..')) {
        return c.json({ error: 'Forbidden' }, 403);
      }

      if (decodedPathname === '/api' || decodedPathname.startsWith('/api/')) {
        return c.json({ error: 'Not found' }, 404);
      }

      const relativePath = decodedPathname.replace(/^\/+/, '');
      const candidatePath = path.resolve(staticRoot, relativePath);
      if (!isWithinRoot(candidatePath, staticRoot)) {
        return c.json({ error: 'Forbidden' }, 403);
      }

      if (relativePath.length > 0) {
        let lstat;
        try {
          lstat = lstatSync(candidatePath);
        } catch {
          lstat = undefined;
        }

        if (lstat) {
          let realFilePath: string;
          try {
            realFilePath = realpathSync(candidatePath);
          } catch {
            return c.json({ error: 'Forbidden' }, 403);
          }

          if (!isWithinRoot(realFilePath, staticRoot)) {
            return c.json({ error: 'Forbidden' }, 403);
          }

          const targetStat = statSync(realFilePath);
          if (targetStat.isFile()) {
            const cacheControl =
              realFilePath === indexFilePath
                ? 'no-cache'
                : isHashedAsset(decodedPathname)
                  ? 'public, max-age=31536000, immutable'
                  : 'public, max-age=3600';
            return buildFileResponse(realFilePath, cacheControl, method);
          }
        } else if (looksLikeStaticAsset(decodedPathname)) {
          return c.json({ error: 'Not found' }, 404);
        }
      }

      if (existsSync(indexFilePath)) {
        let realIndexPath: string;
        try {
          realIndexPath = realpathSync(indexFilePath);
        } catch {
          return c.json({ error: 'Not found' }, 404);
        }
        if (!isWithinRoot(realIndexPath, staticRoot)) {
          return c.json({ error: 'Forbidden' }, 403);
        }
        return buildFileResponse(realIndexPath, 'no-cache', method);
      }

      return c.json({ error: 'Not found' }, 404);
    });
  }

  return app;
}

if (import.meta.main) {
  const config = loadConfig();
  const app = createApp({ config });
  const server = Bun.serve({
    port: config.port,
    fetch: app.fetch,
  });
  console.log(`bro-watch server listening on http://127.0.0.1:${server.port}`);
}
