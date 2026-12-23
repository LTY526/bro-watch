import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config';
import { checkStorageReadiness, createApp } from '../src/index';

describe('loadConfig', () => {
  test('applies sensible defaults when env is empty', () => {
    const cfg = loadConfig({});
    expect(cfg.port).toBe(8080);
    expect(cfg.configDir).toBe('./data/config');
    expect(cfg.mediaDir).toBe('./data/media');
    expect(cfg.mediaRoots).toEqual(['./data/media']);
    expect(cfg.staticDir).toBeUndefined();
    expect(cfg.cookieSecure).toBe('auto');
    expect(cfg.trustProxy).toBe(true);
    expect(cfg.adminUsername).toBeUndefined();
    expect(cfg.adminPassword).toBeUndefined();
    expect(cfg.aria2RpcUrl).toBeUndefined();
    expect(cfg.aria2RpcSecret).toBeUndefined();
  });

  test('parses comma-separated MEDIA_ROOTS and overrides MEDIA_DIR fallback', () => {
    const cfg = loadConfig({
      PORT: '9090',
      CONFIG_DIR: '/config',
      MEDIA_ROOTS: ' /media/movies , /media/tv, /media/movies , ',
      MEDIA_DIR: '/media/fallback',
      STATIC_DIR: '/app/static',
      COOKIE_SECURE: 'true',
      TRUST_PROXY: 'false',
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'super-secret-password',
      ARIA2_RPC_URL: 'http://127.0.0.1:6800/jsonrpc',
      ARIA2_RPC_SECRET: 'rpc-token',
    });

    expect(cfg.port).toBe(9090);
    expect(cfg.configDir).toBe('/config');
    expect(cfg.mediaRoots).toEqual(['/media/movies', '/media/tv']);
    expect(cfg.mediaDir).toBe('/media/movies');
    expect(cfg.staticDir).toBe('/app/static');
    expect(cfg.cookieSecure).toBe('true');
    expect(cfg.trustProxy).toBe(false);
    expect(cfg.adminUsername).toBe('admin');
    expect(cfg.adminPassword).toBe('super-secret-password');
    expect(cfg.aria2RpcUrl).toBe('http://127.0.0.1:6800/jsonrpc');
    expect(cfg.aria2RpcSecret).toBe('rpc-token');
  });

  test('falls back to MEDIA_DIR when MEDIA_ROOTS is blank', () => {
    const cfg = loadConfig({
      MEDIA_ROOTS: ' ,  , ',
      MEDIA_DIR: '/srv/media',
    });
    expect(cfg.mediaRoots).toEqual(['/srv/media']);
    expect(cfg.mediaDir).toBe('/srv/media');
  });

  test('rejects invalid PORT, COOKIE_SECURE, TRUST_PROXY, or ARIA2_RPC_URL', () => {
    expect(() => loadConfig({ PORT: '0' })).toThrow();
    expect(() => loadConfig({ PORT: '70000' })).toThrow();
    expect(() => loadConfig({ COOKIE_SECURE: 'always' })).toThrow();
    expect(() => loadConfig({ TRUST_PROXY: 'maybe' })).toThrow();
    expect(() => loadConfig({ ARIA2_RPC_URL: 'not-a-url' })).toThrow();
  });
});

describe('createApp API & static SPA serving', () => {
  let rootTempDir: string;
  let staticDir: string;
  let outsideSecretPath: string;

  beforeAll(() => {
    rootTempDir = mkdtempSync(path.join(tmpdir(), 'bro-watch-t01-'));
    staticDir = path.join(rootTempDir, 'static');
    mkdirSync(path.join(staticDir, 'assets'), { recursive: true });

    outsideSecretPath = path.join(rootTempDir, 'secret.txt');
    writeFileSync(outsideSecretPath, 'TOP_SECRET_VALUE', 'utf8');

    writeFileSync(
      path.join(staticDir, 'index.html'),
      '<!doctype html><html><body><app-root>bro-watch</app-root></body></html>',
      'utf8',
    );
    writeFileSync(
      path.join(staticDir, 'main-4XQ2P7AB.js'),
      'console.log("bro-watch");',
      'utf8',
    );
    writeFileSync(
      path.join(staticDir, 'styles-A1B2C3D4.css'),
      'body { background: #0b1120; }',
      'utf8',
    );
    writeFileSync(path.join(staticDir, 'favicon.ico'), 'ico-bytes', 'utf8');
    symlinkSync(outsideSecretPath, path.join(staticDir, 'assets', 'escape.txt'));
  });

  afterAll(() => {
    rmSync(rootTempDir, { recursive: true, force: true });
  });

  test('GET /api/health returns minimal 200 JSON with zero secrets', async () => {
    const app = createApp({
      config: loadConfig({
        ADMIN_PASSWORD: 'do-not-leak-password',
        ARIA2_RPC_SECRET: 'do-not-leak-secret',
      }),
    });

    const res = await app.request('/api/health');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = await res.json();
    expect(body).toEqual({ ok: true });
    expect(JSON.stringify(body)).not.toContain('do-not-leak');
  });

  test('GET /api/ready returns 200 when all checks pass and 503 when any check fails', async () => {
    const healthyApp = createApp({
      config: loadConfig({}),
      readinessChecks: {
        database: () => ({ ok: true }),
        media: async () => ({ ok: true, detail: 'mounted' }),
      },
    });

    const okRes = await healthyApp.request('/api/ready');
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      ok: true,
      checks: {
        database: { ok: true },
        media: { ok: true, detail: 'mounted' },
      },
    });

    const unhealthyApp = createApp({
      config: loadConfig({}),
      readinessChecks: {
        database: () => ({ ok: true }),
        aria2: () => ({ ok: false, detail: 'RPC unavailable' }),
        throwing: () => {
          throw new Error('sensitive connection string');
        },
      },
    });

    const failRes = await unhealthyApp.request('/api/ready');
    expect(failRes.status).toBe(503);
    const failBody = (await failRes.json()) as {
      ok: boolean;
      checks: Record<string, { ok: boolean; detail?: string }>;
    };
    expect(failBody.ok).toBe(false);
    expect(failBody.checks.database).toEqual({ ok: true });
    expect(failBody.checks.aria2).toEqual({ ok: false, detail: 'RPC unavailable' });
    expect(failBody.checks.throwing?.ok).toBe(false);
    expect(JSON.stringify(failBody)).not.toContain('sensitive connection string');
  });

  test('supports pluggable feature routers via registerRoutes', async () => {
    const app = createApp({
      config: loadConfig({}),
      registerRoutes(hono) {
        hono.get('/api/ping', (c) => c.json({ pong: true }));
      },
    });

    const res = await app.request('/api/ping');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ pong: true });
  });

  test('unknown /api/* routes return JSON 404 even when STATIC_DIR is configured', async () => {
    const app = createApp({
      config: loadConfig({ STATIC_DIR: staticDir }),
    });

    for (const target of [
      '/api/does-not-exist',
      '/api/v1/unknown',
      '/api',
      '/api%2fdoes-not-exist',
    ]) {
      const res = await app.request(target);
      expect(res.status).toBe(404);
      expect(res.headers.get('content-type')).toContain('application/json');
      expect(await res.json()).toEqual({ error: 'Not found' });
    }
  });

  test('serves hashed static assets with immutable Cache-Control headers', async () => {
    const app = createApp({
      config: loadConfig({ STATIC_DIR: staticDir }),
    });

    const jsRes = await app.request('/main-4XQ2P7AB.js');
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(await jsRes.text()).toContain('bro-watch');

    const cssRes = await app.request('/styles-A1B2C3D4.css');
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(await cssRes.text()).toContain('#0b1120');

    const faviconRes = await app.request('/favicon.ico');
    expect(faviconRes.status).toBe(200);
    expect(faviconRes.headers.get('cache-control')).not.toContain('immutable');
  });

  test('serves SPA deep-link routes with index.html and Cache-Control: no-cache', async () => {
    const app = createApp({
      config: loadConfig({ STATIC_DIR: staticDir }),
    });

    for (const route of ['/', '/title/series/tt1375666', '/requests', '/setup', '/index.html']) {
      const res = await app.request(route);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/html');
      expect(res.headers.get('cache-control')).toBe('no-cache');
      const html = await res.text();
      expect(html).toContain('<app-root>bro-watch</app-root>');
    }
  });

  test('returns 404 for missing static asset files instead of SPA HTML', async () => {
    const app = createApp({
      config: loadConfig({ STATIC_DIR: staticDir }),
    });

    const res = await app.request('/missing-chunk-1234ABCD.js');
    expect(res.status).toBe(404);
  });

  test('rejects path-traversal and symlink-escape attempts against STATIC_DIR', async () => {
    const app = createApp({
      config: loadConfig({ STATIC_DIR: staticDir }),
    });

    const attackUrls = [
      'http://localhost/%2e%2e/secret.txt',
      'http://localhost/%2e%2e%2fsecret.txt',
      'http://localhost/assets/%2e%2e/%2e%2e/secret.txt',
      'http://localhost/%2e%2e%5csecret.txt',
      'http://localhost/assets/escape.txt',
      'http://localhost/index.html%00.js',
    ];

    for (const url of attackUrls) {
      const res = await app.request(url);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
      const body = await res.text();
      expect(body).not.toContain('TOP_SECRET_VALUE');
      expect(body).not.toContain('<app-root>');
    }

    const encodedTraversalRes = await app.request('http://localhost/%2e%2e%2fsecret.txt');
    expect(encodedTraversalRes.status).toBe(403);

    const backslashTraversalRes = await app.request('http://localhost/%2e%2e%5csecret.txt');
    expect(backslashTraversalRes.status).toBe(400);
  });

  test('checkStorageReadiness verifies CONFIG_DIR and all MEDIA_ROOTS exist and are writable', () => {
    const cfgDir = path.join(rootTempDir, 'ready-cfg');
    const moviesDir = path.join(rootTempDir, 'ready-movies');
    const tvDir = path.join(rootTempDir, 'ready-tv');
    mkdirSync(cfgDir, { recursive: true });
    mkdirSync(moviesDir, { recursive: true });
    mkdirSync(tvDir, { recursive: true });

    const okResult = checkStorageReadiness(
      loadConfig({
        CONFIG_DIR: cfgDir,
        MEDIA_ROOTS: `${moviesDir},${tvDir}`,
      }),
    );
    expect(okResult).toEqual({ ok: true });

    const missingResult = checkStorageReadiness(
      loadConfig({
        CONFIG_DIR: cfgDir,
        MEDIA_ROOTS: `${moviesDir},${path.join(rootTempDir, 'does-not-exist')}`,
      }),
    );
    expect(missingResult.ok).toBe(false);

    const roDir = path.join(rootTempDir, 'ready-ro');
    mkdirSync(roDir, { recursive: true });
    chmodSync(roDir, 0o555);
    try {
      const roResult = checkStorageReadiness(
        loadConfig({
          CONFIG_DIR: cfgDir,
          MEDIA_ROOTS: roDir,
        }),
      );
      if (process.getuid?.() !== 0) {
        expect(roResult.ok).toBe(false);
      }
    } finally {
      chmodSync(roDir, 0o755);
    }
  });
});
