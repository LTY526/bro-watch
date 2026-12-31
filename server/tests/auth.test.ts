import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { loadConfig } from '../src/config';
import {
  AuthRateLimiter,
  DEFAULT_SESSION_TTL_MS,
  MOBILE_SESSION_TTL_MS,
  SESSION_COOKIE_NAME,
  SLIDING_RENEWAL_THRESHOLD_MS,
  WEB_SESSION_TTL_MS,
  cleanupExpiredSessions,
  createSession,
  getSessionUser,
  hashSessionToken,
  requireAdmin,
  requireAuth,
} from '../src/auth';
import { openDatabase } from '../src/db';
import { createAppRuntime, type AppRuntime } from '../src/index';
import { createAuthRouter } from '../src/routes/auth';
import { redactSecrets } from '../src/security/redact';

const runtimes: AppRuntime[] = [];

function makeRuntime(
  overrides: { env?: Record<string, string | undefined>; rateLimiter?: AuthRateLimiter } = {},
): AppRuntime {
  const runtime = createAppRuntime({
    config: loadConfig(overrides.env ?? {}),
    dbPath: ':memory:',
    rateLimiter: overrides.rateLimiter,
  });
  runtimes.push(runtime);
  return runtime;
}

function extractCookieToken(setCookieHeader: string | null): string | null {
  if (!setCookieHeader) return null;
  const match = setCookieHeader.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`));
  return match?.[1] ?? null;
}

afterEach(() => {
  while (runtimes.length > 0) {
    runtimes.pop()?.close();
  }
});

describe('Auth setup, startup seed, and session security', () => {
  test('GET /api/auth/status reports needsSetup true then false after atomic setup', async () => {
    const { app, db } = makeRuntime();

    const statusBefore = await app.request('/api/auth/status');
    expect(statusBefore.status).toBe(200);
    expect(await statusBefore.json()).toEqual({ needsSetup: true });

    // Rejects weak password (< 8 chars)
    const weakRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'short' }),
    });
    expect(weakRes.status).toBe(400);

    // Valid setup creates admin with Argon2id hash and SHA-256 hashed session token
    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'AdminUser', password: 'StrongPassword123!' }),
    });
    expect(setupRes.status).toBe(201);
    const setupBody = (await setupRes.json()) as {
      user: { id: number; username: string; role: string };
    };
    expect(setupBody.user.username).toBe('AdminUser');
    expect(setupBody.user.role).toBe('admin');

    const setCookie = setupRes.headers.get('set-cookie');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Path=/');

    const rawToken = extractCookieToken(setCookie);
    expect(rawToken).toBeTruthy();

    const userRow = db
      .query<{ password_hash: string }, [string]>(
        'SELECT password_hash FROM users WHERE username = ?',
      )
      .get('AdminUser');
    expect(userRow?.password_hash.startsWith('$argon2id$')).toBe(true);
    expect(userRow?.password_hash).not.toContain('StrongPassword123!');

    const sessionRow = db
      .query<{ token_hash: string }, []>('SELECT token_hash FROM sessions LIMIT 1')
      .get();
    expect(sessionRow?.token_hash).toBe(hashSessionToken(rawToken!));
    expect(sessionRow?.token_hash).not.toBe(rawToken);
    expect(sessionRow?.token_hash).toMatch(/^[a-f0-9]{64}$/);

    const statusAfter = await app.request('/api/auth/status');
    expect(await statusAfter.json()).toEqual({ needsSetup: false });

    // Second setup attempt is rejected
    const secondSetup = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'hacker', password: 'AnotherPassword123!' }),
    });
    expect([403, 409]).toContain(secondSetup.status);
  });

  test('concurrent POST /api/auth/setup calls create strictly one admin', async () => {
    const { app, db } = makeRuntime({
      rateLimiter: new AuthRateLimiter({ maxAttempts: 50, windowMs: 60_000 }),
    });

    const responses = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        app.request('/api/auth/setup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: `admin${i}`, password: 'ValidPassword123!' }),
        }),
      ),
    );

    const created = responses.filter((r) => r.status === 201);
    const rejected = responses.filter((r) => r.status === 403 || r.status === 409);
    expect(created.length).toBe(1);
    expect(rejected.length).toBe(4);

    const userCount = db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM users').get();
    expect(userCount?.count).toBe(1);
  });

  test('optional startup ADMIN_USERNAME + ADMIN_PASSWORD env seeds admin when DB is empty', async () => {
    const { app } = makeRuntime({
      env: {
        ADMIN_USERNAME: 'seedadmin',
        ADMIN_PASSWORD: 'SeedPassword123!',
      },
    });

    const status = await app.request('/api/auth/status');
    expect(await status.json()).toEqual({ needsSetup: false });

    const loginRes = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'SEEDADMIN', password: 'SeedPassword123!' }),
    });
    expect(loginRes.status).toBe(200);
    const body = (await loginRes.json()) as { user: { username: string; role: string } };
    expect(body.user.username).toBe('seedadmin');
    expect(body.user.role).toBe('admin');

    // Weak env password must NOT seed
    const weakSeed = makeRuntime({
      env: {
        ADMIN_USERNAME: 'weakadmin',
        ADMIN_PASSWORD: '123',
      },
    });
    const weakStatus = await weakSeed.app.request('/api/auth/status');
    expect(await weakStatus.json()).toEqual({ needsSetup: true });
  });

  test('login returns generic error, /api/auth/me requires valid session, logout invalidates session', async () => {
    const { app, db } = makeRuntime({
      env: { ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'Password123!' },
    });

    const unauthMe = await app.request('/api/auth/me');
    expect(unauthMe.status).toBe(401);

    const wrongPass = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'WrongPassword!' }),
    });
    expect(wrongPass.status).toBe(401);
    const wrongPassBody = await wrongPass.json();

    const missingUser = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'nobody', password: 'WrongPassword!' }),
    });
    expect(missingUser.status).toBe(401);
    const missingUserBody = await missingUser.json();

    expect(wrongPassBody).toEqual({ error: 'Invalid username or password' });
    expect(missingUserBody).toEqual(wrongPassBody);

    const okLogin = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'Password123!' }),
    });
    expect(okLogin.status).toBe(200);
    const token = extractCookieToken(okLogin.headers.get('set-cookie'));
    expect(token).toBeTruthy();

    const meRes = await app.request('/api/auth/me', {
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${token}` },
    });
    expect(meRes.status).toBe(200);
    expect(await meRes.json()).toEqual({
      user: { id: 1, username: 'admin', role: 'admin' },
      emailEnabled: false,
    });

    // Logout removes session from DB and clears cookie
    const logoutRes = await app.request('/api/auth/logout', {
      method: 'POST',
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${token}` },
    });
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get('set-cookie')).toContain('Max-Age=0');

    const meAfterLogout = await app.request('/api/auth/me', {
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${token}` },
    });
    expect(meAfterLogout.status).toBe(401);

    const sessionCount = db
      .query<{ count: number }, []>('SELECT COUNT(*) AS count FROM sessions')
      .get();
    expect(sessionCount?.count).toBe(0);
  });

  test('cookie Secure flag respects COOKIE_SECURE=auto|true|false and TRUST_PROXY', async () => {
    // 1. auto + TRUST_PROXY=true -> Secure on X-Forwarded-Proto: https, non-Secure on LAN HTTP
    const autoProxy = makeRuntime({
      env: {
        COOKIE_SECURE: 'auto',
        TRUST_PROXY: 'true',
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'Password123!',
      },
    });

    const proxyHttpsLogin = await autoProxy.app.request('http://127.0.0.1:8080/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'watch.example.com',
        Origin: 'https://watch.example.com',
      },
      body: JSON.stringify({ username: 'admin', password: 'Password123!' }),
    });
    expect(proxyHttpsLogin.status).toBe(200);
    expect(proxyHttpsLogin.headers.get('set-cookie')).toContain('; Secure');

    const lanHttpLogin = await autoProxy.app.request('http://192.168.1.50:8080/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Host: '192.168.1.50:8080',
        Origin: 'http://192.168.1.50:8080',
      },
      body: JSON.stringify({ username: 'admin', password: 'Password123!' }),
    });
    expect(lanHttpLogin.status).toBe(200);
    expect(lanHttpLogin.headers.get('set-cookie')).not.toContain('Secure');

    // 2. auto + TRUST_PROXY=false -> ignores X-Forwarded-Proto: https
    const autoNoProxy = makeRuntime({
      env: {
        COOKIE_SECURE: 'auto',
        TRUST_PROXY: 'false',
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'Password123!',
      },
    });
    const spoofedProto = await autoNoProxy.app.request('http://192.168.1.50:8080/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-Proto': 'https',
      },
      body: JSON.stringify({ username: 'admin', password: 'Password123!' }),
    });
    expect(spoofedProto.status).toBe(200);
    expect(spoofedProto.headers.get('set-cookie')).not.toContain('Secure');

    // 3. COOKIE_SECURE=true -> always Secure even on HTTP
    const forceSecure = makeRuntime({
      env: {
        COOKIE_SECURE: 'true',
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'Password123!',
      },
    });
    const forceSecureRes = await forceSecure.app.request('http://127.0.0.1:8080/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'Password123!' }),
    });
    expect(forceSecureRes.status).toBe(200);
    expect(forceSecureRes.headers.get('set-cookie')).toContain('; Secure');

    // 4. COOKIE_SECURE=false -> never Secure even on HTTPS
    const forceInsecure = makeRuntime({
      env: {
        COOKIE_SECURE: 'false',
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'Password123!',
      },
    });
    const forceInsecureRes = await forceInsecure.app.request(
      'https://watch.example.com/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'Password123!' }),
      },
    );
    expect(forceInsecureRes.status).toBe(200);
    expect(forceInsecureRes.headers.get('set-cookie')).not.toContain('Secure');
  });

  test('enforces per-IP and per-username rate limiting on login and setup (429)', async () => {
    const limiter = new AuthRateLimiter({ maxAttempts: 3, windowMs: 60_000 });
    const { app } = makeRuntime({
      env: { ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'Password123!', TRUST_PROXY: 'true' },
      rateLimiter: limiter,
    });

    // 3 failed logins for 'admin' from different IPs hit per-username limit on 4th
    for (let i = 0; i < 3; i++) {
      const res = await app.request('/api/auth/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': `10.0.0.${i + 1}`,
        },
        body: JSON.stringify({ username: 'admin', password: 'wrong-password' }),
      });
      expect(res.status).toBe(401);
    }

    const throttledUser = await app.request('/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '10.0.0.99',
      },
      body: JSON.stringify({ username: 'admin', password: 'Password123!' }),
    });
    expect(throttledUser.status).toBe(429);
    expect(throttledUser.headers.get('retry-after')).toBeTruthy();

    // Per-IP limit across different usernames
    for (let i = 0; i < 3; i++) {
      const res = await app.request('/api/auth/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '10.1.1.5',
        },
        body: JSON.stringify({ username: `user${i}`, password: 'wrong-password' }),
      });
      expect(res.status).toBe(401);
    }

    const throttledIp = await app.request('/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '10.1.1.5',
      },
      body: JSON.stringify({ username: 'another-user', password: 'wrong-password' }),
    });
    expect(throttledIp.status).toBe(429);

    // Setup endpoint also enforces per-IP rate limiting
    const setupLimiter = new AuthRateLimiter({ maxAttempts: 2, windowMs: 60_000 });
    const setupRuntime = makeRuntime({
      env: { TRUST_PROXY: 'true' },
      rateLimiter: setupLimiter,
    });
    for (let i = 0; i < 2; i++) {
      const res = await setupRuntime.app.request('/api/auth/setup', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '10.2.2.2',
        },
        body: JSON.stringify({ username: 'admin', password: 'short' }),
      });
      expect(res.status).toBe(400);
    }
    const throttledSetup = await setupRuntime.app.request('/api/auth/setup', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '10.2.2.2',
      },
      body: JSON.stringify({ username: 'admin', password: 'ValidPassword123!' }),
    });
    expect(throttledSetup.status).toBe(429);

    // Concurrent burst from same IP cannot bypass maxAttempts=1
    const burstIpRuntime = makeRuntime({
      env: { ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'Password123!', TRUST_PROXY: 'true' },
      rateLimiter: new AuthRateLimiter({ maxAttempts: 1, windowMs: 60_000 }),
    });
    const sameIpBurst = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        burstIpRuntime.app.request('/api/auth/login', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Forwarded-For': '10.9.9.9',
          },
          body: JSON.stringify({ username: `user${i}`, password: 'wrong-password' }),
        }),
      ),
    );
    expect(sameIpBurst.filter((r) => r.status === 401).length).toBe(1);
    expect(sameIpBurst.filter((r) => r.status === 429).length).toBe(4);

    // Concurrent burst across distinct IPs targeting same username cannot bypass maxAttempts=1
    const burstUserRuntime = makeRuntime({
      env: { ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'Password123!', TRUST_PROXY: 'true' },
      rateLimiter: new AuthRateLimiter({ maxAttempts: 1, windowMs: 60_000 }),
    });
    const sameUserBurst = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        burstUserRuntime.app.request('/api/auth/login', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Forwarded-For': `10.8.8.${i + 1}`,
          },
          body: JSON.stringify({ username: 'admin', password: 'wrong-password' }),
        }),
      ),
    );
    expect(sameUserBurst.filter((r) => r.status === 401).length).toBe(1);
    expect(sameUserBurst.filter((r) => r.status === 429).length).toBe(4);
  });

  test('Origin / Sec-Fetch-Site / Referer CSRF guard rejects cross-origin mutations and allows proxy + LAN', async () => {
    const { app } = makeRuntime({
      env: {
        TRUST_PROXY: 'true',
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'Password123!',
      },
    });

    // Cross-origin Origin header rejected
    const evilOrigin = await app.request('http://192.168.1.50:8080/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Host: '192.168.1.50:8080',
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ username: 'admin', password: 'Password123!' }),
    });
    expect(evilOrigin.status).toBe(403);

    // Null Origin rejected
    const nullOrigin = await app.request('http://192.168.1.50:8080/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Host: '192.168.1.50:8080',
        Origin: 'null',
      },
      body: JSON.stringify({ username: 'admin', password: 'Password123!' }),
    });
    expect(nullOrigin.status).toBe(403);

    // Sec-Fetch-Site: cross-site rejected
    const crossSite = await app.request('http://192.168.1.50:8080/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Host: '192.168.1.50:8080',
        'Sec-Fetch-Site': 'cross-site',
      },
      body: JSON.stringify({ username: 'admin', password: 'Password123!' }),
    });
    expect(crossSite.status).toBe(403);

    // Cross-origin Referer rejected when Origin is absent
    const evilReferer = await app.request('http://192.168.1.50:8080/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Host: '192.168.1.50:8080',
        Referer: 'https://evil.example/form',
      },
      body: JSON.stringify({ username: 'admin', password: 'Password123!' }),
    });
    expect(evilReferer.status).toBe(403);

    // Trusted reverse proxy Origin allowed
    const proxyAllowed = await app.request('http://127.0.0.1:8080/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Host: '127.0.0.1:8080',
        'X-Forwarded-Host': 'watch.example.com',
        'X-Forwarded-Proto': 'https',
        Origin: 'https://watch.example.com',
        'Sec-Fetch-Site': 'same-origin',
      },
      body: JSON.stringify({ username: 'admin', password: 'Password123!' }),
    });
    expect(proxyAllowed.status).toBe(200);

    // Direct LAN HTTP Origin allowed simultaneously
    const lanAllowed = await app.request('http://192.168.1.50:8080/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Host: '192.168.1.50:8080',
        Origin: 'http://192.168.1.50:8080',
        'Sec-Fetch-Site': 'same-origin',
      },
      body: JSON.stringify({ username: 'admin', password: 'Password123!' }),
    });
    expect(lanAllowed.status).toBe(200);

    // Angular dev proxy (changeOrigin: false, xfwd: true) allowed
    const devProxyAllowed = await app.request('http://127.0.0.1:8080/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Host: 'localhost:4200',
        'X-Forwarded-Host': 'localhost:4200',
        'X-Forwarded-Proto': 'http',
        Origin: 'http://localhost:4200',
        'Sec-Fetch-Site': 'same-origin',
      },
      body: JSON.stringify({ username: 'admin', password: 'Password123!' }),
    });
    expect(devProxyAllowed.status).toBe(200);

    // Spoofed X-Forwarded-Host rejected when TRUST_PROXY=false
    const noProxy = makeRuntime({
      env: {
        TRUST_PROXY: 'false',
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'Password123!',
      },
    });
    const spoofedProxy = await noProxy.app.request('http://192.168.1.50:8080/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Host: '192.168.1.50:8080',
        'X-Forwarded-Host': 'evil.example',
        'X-Forwarded-Proto': 'https',
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ username: 'admin', password: 'Password123!' }),
    });
    expect(spoofedProxy.status).toBe(403);
  });

  test('expired sessions are rejected and purged by cleanupExpiredSessions, and /api/ready checks DB health', async () => {
    const runtime = makeRuntime({
      env: { ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'Password123!' },
    });

    const loginRes = await runtime.app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'Password123!' }),
    });
    const token = extractCookieToken(loginRes.headers.get('set-cookie'))!;

    // Force session expiration in DB
    runtime.db.query('UPDATE sessions SET expires_at = ?').run(Date.now() - 1000);

    const meExpired = await runtime.app.request('/api/auth/me', {
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${token}` },
    });
    expect(meExpired.status).toBe(401);

    const cleaned = cleanupExpiredSessions(runtime.db);
    expect(cleaned).toBe(1);

    const readyOk = await runtime.app.request('/api/ready');
    expect(readyOk.status).toBe(200);

    runtime.db.close();
    const readyFail = await runtime.app.request('/api/ready');
    expect(readyFail.status).toBe(503);
  });

  test('exports requireAuth(db) and requireAdmin middleware aliases for downstream routers', async () => {
    const runtime = createAppRuntime({
      config: loadConfig({
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'Password123!',
      }),
      dbPath: ':memory:',
      registerRoutes(app, _config, ctx) {
        app.get('/api/custom-admin', requireAuth(ctx!.db), requireAdmin, (c) =>
          c.json({ ok: true }),
        );
      },
    });
    runtimes.push(runtime);

    expect((await runtime.app.request('/api/custom-admin')).status).toBe(401);

    const loginRes = await runtime.app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'Password123!' }),
    });
    const token = extractCookieToken(loginRes.headers.get('set-cookie'))!;

    const okRes = await runtime.app.request('/api/custom-admin', {
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${token}` },
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ ok: true });
  });
});

describe('Server info API, mobile Bearer auth, and sliding sessions', () => {
  test('GET /api/info is unauthenticated and returns app, package.json version, and apiVersion without altering /api/health or /api/auth/status', async () => {
    const pkg = JSON.parse(
      readFileSync(path.resolve(import.meta.dir, '../package.json'), 'utf8'),
    ) as { version: string };
    const { app } = makeRuntime();

    const infoRes = await app.request('/api/info');
    expect(infoRes.status).toBe(200);
    expect(await infoRes.json()).toEqual({
      app: 'bro-watch',
      version: pkg.version,
      apiVersion: 1,
    });

    const healthRes = await app.request('/api/health');
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ ok: true });

    const statusRes = await app.request('/api/auth/status');
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toEqual({ needsSetup: true });
  });

  test('opt-in mobile setup and login return bearer token with 90-day TTL, Cache-Control: no-store, no Set-Cookie, and web keeps 30-day cookie contract', async () => {
    expect(WEB_SESSION_TTL_MS).toBe(30 * 24 * 60 * 60 * 1000);
    expect(MOBILE_SESSION_TTL_MS).toBe(90 * 24 * 60 * 60 * 1000);
    expect(DEFAULT_SESSION_TTL_MS).toBe(WEB_SESSION_TTL_MS);
    expect(SLIDING_RENEWAL_THRESHOLD_MS).toBe(24 * 60 * 60 * 1000);

    const { app, db } = makeRuntime();

    // Invalid clientType on setup -> 400
    const badSetup = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'admin',
        password: 'StrongPassword123!',
        clientType: 'ios',
      }),
    });
    expect(badSetup.status).toBe(400);

    // Valid mobile setup -> 201, { user, token, expiresAt }, Cache-Control: no-store, no Set-Cookie
    const beforeSetup = Date.now();
    const mobileSetup = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'admin',
        password: 'StrongPassword123!',
        clientType: 'mobile',
      }),
    });
    const afterSetup = Date.now();
    expect(mobileSetup.status).toBe(201);
    expect(mobileSetup.headers.get('set-cookie')).toBeNull();
    expect(mobileSetup.headers.get('cache-control')).toBe('no-store');

    const setupBody = (await mobileSetup.json()) as {
      user: { id: number; username: string; role: string };
      token: string;
      expiresAt: number;
    };
    expect(setupBody.user).toEqual({ id: 1, username: 'admin', role: 'admin' });
    expect(typeof setupBody.token).toBe('string');
    expect(setupBody.token.length).toBeGreaterThanOrEqual(32);
    expect(setupBody.expiresAt).toBeGreaterThanOrEqual(beforeSetup + MOBILE_SESSION_TTL_MS);
    expect(setupBody.expiresAt).toBeLessThanOrEqual(afterSetup + MOBILE_SESSION_TTL_MS);

    const setupSessionRow = db
      .query<{ token_hash: string; client_type: string; expires_at: number }, [string]>(
        'SELECT token_hash, client_type, expires_at FROM sessions WHERE token_hash = ?',
      )
      .get(hashSessionToken(setupBody.token));
    expect(setupSessionRow?.client_type).toBe('mobile');
    expect(setupSessionRow?.expires_at).toBe(setupBody.expiresAt);

    // Invalid clientType on login -> 400 (even with missing/valid credentials)
    for (const badClientType of ['ios', '', null, 123]) {
      const badLogin = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'admin',
          password: 'StrongPassword123!',
          clientType: badClientType,
        }),
      });
      expect(badLogin.status).toBe(400);
    }

    // Missing/empty username or password on login still returns 401 generic error
    const emptyLogin = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: '', password: '' }),
    });
    expect(emptyLogin.status).toBe(401);
    expect(await emptyLogin.json()).toEqual({ error: 'Invalid username or password' });

    // Mobile login -> 200, { user, token, expiresAt }, Cache-Control: no-store, no Set-Cookie
    const beforeLogin = Date.now();
    const mobileLogin = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'admin',
        password: 'StrongPassword123!',
        clientType: 'mobile',
      }),
    });
    const afterLogin = Date.now();
    expect(mobileLogin.status).toBe(200);
    expect(mobileLogin.headers.get('set-cookie')).toBeNull();
    expect(mobileLogin.headers.get('cache-control')).toBe('no-store');

    const mobileLoginBody = (await mobileLogin.json()) as {
      user: { id: number; username: string; role: string };
      token: string;
      expiresAt: number;
    };
    expect(mobileLoginBody.user).toEqual({ id: 1, username: 'admin', role: 'admin' });
    expect(mobileLoginBody.expiresAt).toBeGreaterThanOrEqual(beforeLogin + MOBILE_SESSION_TTL_MS);
    expect(mobileLoginBody.expiresAt).toBeLessThanOrEqual(afterLogin + MOBILE_SESSION_TTL_MS);

    // redactSecrets scrubs the issued Bearer token in Authorization headers
    expect(redactSecrets(`Authorization: Bearer ${mobileLoginBody.token}`)).not.toContain(
      mobileLoginBody.token,
    );

    // Web login (explicit "web" and omitted) returns exact { user } and 30-day Max-Age=2592000 cookie
    for (const payload of [
      { username: 'admin', password: 'StrongPassword123!' },
      { username: 'admin', password: 'StrongPassword123!', clientType: 'web' },
    ]) {
      const webLogin = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      expect(webLogin.status).toBe(200);
      expect(await webLogin.json()).toEqual({
        user: { id: 1, username: 'admin', role: 'admin' },
        emailEnabled: false,
      });
      const cookieHeader = webLogin.headers.get('set-cookie');
      expect(cookieHeader).toContain('HttpOnly');
      expect(cookieHeader).toContain('SameSite=Lax');
      expect(cookieHeader).toContain('Path=/');
      expect(cookieHeader).toContain('Max-Age=2592000');

      const cookieToken = extractCookieToken(cookieHeader)!;
      const webRow = db
        .query<{ client_type: string }, [string]>(
          'SELECT client_type FROM sessions WHERE token_hash = ?',
        )
        .get(hashSessionToken(cookieToken));
      expect(webRow?.client_type).toBe('web');
    }
  });

  test('mobile setup and login enforce per-IP and per-username rate limiting (429 + Retry-After)', async () => {
    const setupRuntime = makeRuntime({
      env: { TRUST_PROXY: 'true' },
      rateLimiter: new AuthRateLimiter({ maxAttempts: 2, windowMs: 60_000 }),
    });
    for (let i = 0; i < 2; i++) {
      const res = await setupRuntime.app.request('/api/auth/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.7.7.1' },
        body: JSON.stringify({ username: 'admin', password: 'short', clientType: 'mobile' }),
      });
      expect(res.status).toBe(400);
    }
    const throttledMobileSetup = await setupRuntime.app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.7.7.1' },
      body: JSON.stringify({
        username: 'admin',
        password: 'ValidPassword123!',
        clientType: 'mobile',
      }),
    });
    expect(throttledMobileSetup.status).toBe(429);
    expect(throttledMobileSetup.headers.get('retry-after')).toBeTruthy();

    const loginRuntime = makeRuntime({
      env: { ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'Password123!', TRUST_PROXY: 'true' },
      rateLimiter: new AuthRateLimiter({ maxAttempts: 2, windowMs: 60_000 }),
    });
    for (let i = 0; i < 2; i++) {
      const res = await loginRuntime.app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.6.6.${i + 1}` },
        body: JSON.stringify({ username: 'admin', password: 'wrong', clientType: 'mobile' }),
      });
      expect(res.status).toBe(401);
    }
    const throttledMobileUser = await loginRuntime.app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.6.6.99' },
      body: JSON.stringify({ username: 'admin', password: 'Password123!', clientType: 'mobile' }),
    });
    expect(throttledMobileUser.status).toBe(429);
    expect(throttledMobileUser.headers.get('retry-after')).toBeTruthy();

    for (let i = 0; i < 2; i++) {
      const res = await loginRuntime.app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.6.7.5' },
        body: JSON.stringify({ username: `other${i}`, password: 'wrong', clientType: 'mobile' }),
      });
      expect(res.status).toBe(401);
    }
    const throttledMobileIp = await loginRuntime.app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.6.7.5' },
      body: JSON.stringify({ username: 'another', password: 'wrong', clientType: 'mobile' }),
    });
    expect(throttledMobileIp.status).toBe(429);
    expect(throttledMobileIp.headers.get('retry-after')).toBeTruthy();
  });

  test('createAuthRouter honors explicit deps.sessionTtlMs override for web and mobile initial sessions', async () => {
    const db = openDatabase(':memory:');
    try {
      const customTtlMs = 120_000;
      const app = new Hono();
      app.route(
        '/api/auth',
        createAuthRouter({
          db,
          config: loadConfig({}),
          rateLimiter: new AuthRateLimiter({ maxAttempts: 20, windowMs: 60_000 }),
          sessionTtlMs: customTtlMs,
        }),
      );

      const beforeSetup = Date.now();
      const setupRes = await app.request('/api/auth/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'admin',
          password: 'Password123!',
          clientType: 'mobile',
        }),
      });
      const afterSetup = Date.now();
      expect(setupRes.status).toBe(201);
      const setupBody = (await setupRes.json()) as { token: string; expiresAt: number };
      expect(setupBody.expiresAt).toBeGreaterThanOrEqual(beforeSetup + customTtlMs);
      expect(setupBody.expiresAt).toBeLessThanOrEqual(afterSetup + customTtlMs);

      const beforeWeb = Date.now();
      const webLogin = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'Password123!', clientType: 'web' }),
      });
      const afterWeb = Date.now();
      expect(webLogin.status).toBe(200);
      expect(webLogin.headers.get('set-cookie')).toContain('Max-Age=120');
      const webToken = extractCookieToken(webLogin.headers.get('set-cookie'))!;
      const webRow = db
        .query<{ expires_at: number }, [string]>(
          'SELECT expires_at FROM sessions WHERE token_hash = ?',
        )
        .get(hashSessionToken(webToken));
      expect(webRow?.expires_at).toBeGreaterThanOrEqual(beforeWeb + customTtlMs);
      expect(webRow?.expires_at).toBeLessThanOrEqual(afterWeb + customTtlMs);
    } finally {
      db.close();
    }
  });

  test('enforces strict Bearer non-fallback, reverse-proxy Basic auth compatibility, RBAC, CSRF preservation, and Bearer logout', async () => {
    const { app, db } = makeRuntime({
      env: { ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'AdminPassword123!' },
    });

    // Admin web cookie + mobile Bearer token
    const webLogin = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'AdminPassword123!' }),
    });
    const adminCookieToken = extractCookieToken(webLogin.headers.get('set-cookie'))!;

    const mobileLogin = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'admin',
        password: 'AdminPassword123!',
        clientType: 'mobile',
      }),
    });
    const adminBearerToken = ((await mobileLogin.json()) as { token: string }).token;

    // Create normal user via headerless native Bearer mutation (passes CSRF guard + admin RBAC)
    const createUserRes = await app.request('/api/users', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `bearer ${adminBearerToken}`,
      },
      body: JSON.stringify({ username: 'alice', password: 'AlicePassword123!', role: 'user' }),
    });
    expect(createUserRes.status).toBe(201);

    // Case-insensitive BEARER works on /api/auth/me and feature routers
    const meUpper = await app.request('/api/auth/me', {
      headers: { Authorization: `BEARER   ${adminBearerToken}  ` },
    });
    expect(meUpper.status).toBe(200);
    expect(await meUpper.json()).toEqual({
      user: { id: 1, username: 'admin', role: 'admin' },
      emailEnabled: false,
    });

    // Normal user Bearer token enforces RBAC (200 on /api/auth/me, 403 on admin /api/users)
    const aliceMobile = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'alice',
        password: 'AlicePassword123!',
        clientType: 'mobile',
      }),
    });
    const aliceBearer = ((await aliceMobile.json()) as { token: string }).token;

    expect(
      (await app.request('/api/auth/me', { headers: { Authorization: `Bearer ${aliceBearer}` } }))
        .status,
    ).toBe(200);
    expect(
      (await app.request('/api/users', { headers: { Authorization: `Bearer ${aliceBearer}` } }))
        .status,
    ).toBe(403);

    // Strict non-fallback: invalid, empty, or expired Bearer NEVER falls back to valid bw_session cookie
    for (const headerVal of ['Bearer invalid-token', 'Bearer ', 'Bearer', 'bearer   ']) {
      const res = await app.request('/api/auth/me', {
        headers: {
          Authorization: headerVal,
          Cookie: `${SESSION_COOKIE_NAME}=${adminCookieToken}`,
        },
      });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'Authentication required' });
    }

    // Expired Bearer token alongside valid cookie -> 401
    const expiredMobile = createSession(db, 1, -1000, Date.now(), 'mobile');
    const expiredBearerRes = await app.request('/api/auth/me', {
      headers: {
        Authorization: `Bearer ${expiredMobile.token}`,
        Cookie: `${SESSION_COOKIE_NAME}=${adminCookieToken}`,
      },
    });
    expect(expiredBearerRes.status).toBe(401);

    // Non-Bearer Authorization (e.g., reverse-proxy Basic auth) does NOT interfere with cookie auth
    const basicProxyRes = await app.request('/api/auth/me', {
      headers: {
        Authorization: 'Basic dXNlcjpwYXNz',
        Cookie: `${SESSION_COOKIE_NAME}=${adminCookieToken}`,
      },
    });
    expect(basicProxyRes.status).toBe(200);

    // CSRF guard remains enforced even when Authorization: Bearer is present
    const csrfOrigin = await app.request('http://192.168.1.50:8080/api/users', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Host: '192.168.1.50:8080',
        Origin: 'https://evil.example',
        Authorization: `Bearer ${adminBearerToken}`,
      },
      body: JSON.stringify({ username: 'bob', password: 'BobPassword123!', role: 'user' }),
    });
    expect(csrfOrigin.status).toBe(403);

    const csrfFetchSite = await app.request('http://192.168.1.50:8080/api/users', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Host: '192.168.1.50:8080',
        'Sec-Fetch-Site': 'cross-site',
        Authorization: `Bearer ${adminBearerToken}`,
      },
      body: JSON.stringify({ username: 'bob', password: 'BobPassword123!', role: 'user' }),
    });
    expect(csrfFetchSite.status).toBe(403);

    // Bearer logout revokes ONLY the Bearer session and omits Set-Cookie
    const bearerLogout = await app.request('/api/auth/logout', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminBearerToken}`,
        Cookie: `${SESSION_COOKIE_NAME}=${adminCookieToken}`,
      },
    });
    expect(bearerLogout.status).toBe(200);
    expect(await bearerLogout.json()).toEqual({ ok: true });
    expect(bearerLogout.headers.get('set-cookie')).toBeNull();

    // Revoked Bearer fails with 401 (even alongside valid cookie), while cookie alone still works
    expect(
      (
        await app.request('/api/auth/me', {
          headers: {
            Authorization: `Bearer ${adminBearerToken}`,
            Cookie: `${SESSION_COOKIE_NAME}=${adminCookieToken}`,
          },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await app.request('/api/auth/me', {
          headers: { Cookie: `${SESSION_COOKIE_NAME}=${adminCookieToken}` },
        })
      ).status,
    ).toBe(200);
  });

  test('24-hour-throttled atomic sliding renewal updates web cookies and mobile tokens cleanly without redundant writes', async () => {
    const runtime = makeRuntime({
      env: {
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'Password123!',
        COOKIE_SECURE: 'auto',
        TRUST_PROXY: 'true',
      },
    });
    const { app, db } = runtime;

    // Unit-level sliding throttle, concurrency atomicity, and { slide: false }
    const t0 = 1_700_000_000_000;
    const webSession = createSession(db, 1, WEB_SESSION_TTL_MS, t0, 'web');
    const mobileSession = createSession(db, 1, MOBILE_SESSION_TTL_MS, t0, 'mobile');

    // Within 24h -> no slide, zero SQLite writes
    const changesBeforeEarly = db
      .query<{ changes: number }, []>('SELECT total_changes() AS changes')
      .get()!.changes;
    const within24h = t0 + SLIDING_RENEWAL_THRESHOLD_MS - 1_000;
    const webEarly = getSessionUser(db, webSession.token, within24h);
    expect(webEarly?.slid).toBe(false);
    expect(webEarly?.expiresAt).toBe(t0 + WEB_SESSION_TTL_MS);

    const mobileEarly = getSessionUser(db, mobileSession.token, within24h);
    expect(mobileEarly?.slid).toBe(false);
    expect(mobileEarly?.expiresAt).toBe(t0 + MOBILE_SESSION_TTL_MS);
    const changesAfterEarly = db
      .query<{ changes: number }, []>('SELECT total_changes() AS changes')
      .get()!.changes;
    expect(changesAfterEarly).toBe(changesBeforeEarly);

    // At 24h + 1s with { slide: false } -> no slide, zero SQLite writes
    const past24h = t0 + SLIDING_RENEWAL_THRESHOLD_MS + 1_000;
    const noSlideCheck = getSessionUser(db, webSession.token, past24h, { slide: false });
    expect(noSlideCheck?.slid).toBe(false);
    expect(noSlideCheck?.expiresAt).toBe(t0 + WEB_SESSION_TTL_MS);
    expect(
      db.query<{ changes: number }, []>('SELECT total_changes() AS changes').get()!.changes,
    ).toBe(changesBeforeEarly);

    // At 24h + 1s -> first caller wins atomic slide, second caller sees slid: false
    const webWin = getSessionUser(db, webSession.token, past24h);
    const webSecond = getSessionUser(db, webSession.token, past24h);
    expect(webWin?.slid).toBe(true);
    expect(webWin?.expiresAt).toBe(past24h + WEB_SESSION_TTL_MS);
    expect(webSecond?.slid).toBe(false);

    const mobileWin = getSessionUser(db, mobileSession.token, past24h);
    const mobileSecond = getSessionUser(db, mobileSession.token, past24h);
    expect(mobileWin?.slid).toBe(true);
    expect(mobileWin?.expiresAt).toBe(past24h + MOBILE_SESSION_TTL_MS);
    expect(mobileSecond?.slid).toBe(false);

    // HTTP-level web cookie sliding via createSessionSlideMiddleware
    const webLogin = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'Password123!' }),
    });
    const webToken = extractCookieToken(webLogin.headers.get('set-cookie'))!;

    // Fresh web session (< 24h old) -> NO Set-Cookie header emitted
    const freshMe = await app.request('/api/auth/me', {
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${webToken}` },
    });
    expect(freshMe.status).toBe(200);
    expect(freshMe.headers.get('set-cookie')).toBeNull();

    // Age web session past 24h threshold -> slides and emits refreshed Set-Cookie (respecting X-Forwarded-Proto)
    const agedWebExpiry = Date.now() + WEB_SESSION_TTL_MS - SLIDING_RENEWAL_THRESHOLD_MS - 60_000;
    db.query('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(
      agedWebExpiry,
      hashSessionToken(webToken),
    );

    const slidWebResponses = await Promise.all(
      Array.from({ length: 5 }, () =>
        app.request('http://127.0.0.1:8080/api/auth/me', {
          headers: {
            Cookie: `${SESSION_COOKIE_NAME}=${webToken}`,
            'X-Forwarded-Proto': 'https',
          },
        }),
      ),
    );
    for (const res of slidWebResponses) {
      expect(res.status).toBe(200);
    }
    const refreshedCookies = slidWebResponses
      .map((res) => res.headers.get('set-cookie'))
      .filter((v): v is string => v !== null);
    expect(refreshedCookies).toHaveLength(1);
    const refreshedCookie = refreshedCookies[0]!;
    expect(refreshedCookie).toContain(`${SESSION_COOKIE_NAME}=${webToken}`);
    expect(refreshedCookie).toContain('HttpOnly');
    expect(refreshedCookie).toContain('SameSite=Lax');
    expect(refreshedCookie).toContain('Max-Age=2592000');
    expect(refreshedCookie).toContain('; Secure');

    const dbAfterWebSlide = db
      .query<{ expires_at: number }, [string]>(
        'SELECT expires_at FROM sessions WHERE token_hash = ?',
      )
      .get(hashSessionToken(webToken));
    expect(dbAfterWebSlide!.expires_at).toBeGreaterThan(
      agedWebExpiry + SLIDING_RENEWAL_THRESHOLD_MS,
    );

    // Subsequent immediate request -> NO Set-Cookie header emitted
    const afterSlideRes = await app.request('http://127.0.0.1:8080/api/auth/me', {
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${webToken}` },
    });
    expect(afterSlideRes.status).toBe(200);
    expect(afterSlideRes.headers.get('set-cookie')).toBeNull();

    // HTTP-level mobile Bearer sliding -> updates DB expires_at to ~90d, emits NO Set-Cookie
    const mobileLogin = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'admin',
        password: 'Password123!',
        clientType: 'mobile',
      }),
    });
    const mobileToken = ((await mobileLogin.json()) as { token: string }).token;

    const agedMobileExpiry =
      Date.now() + MOBILE_SESSION_TTL_MS - SLIDING_RENEWAL_THRESHOLD_MS - 60_000;
    db.query('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(
      agedMobileExpiry,
      hashSessionToken(mobileToken),
    );

    const slidMobileRes = await app.request('/api/auth/me', {
      headers: { Authorization: `Bearer ${mobileToken}` },
    });
    expect(slidMobileRes.status).toBe(200);
    expect(slidMobileRes.headers.get('set-cookie')).toBeNull();

    const dbAfterMobileSlide = db
      .query<{ expires_at: number }, [string]>(
        'SELECT expires_at FROM sessions WHERE token_hash = ?',
      )
      .get(hashSessionToken(mobileToken));
    expect(dbAfterMobileSlide!.expires_at).toBeGreaterThan(
      agedMobileExpiry + SLIDING_RENEWAL_THRESHOLD_MS,
    );
  });

  test('propagates emailEnabled across setup, login, and /api/auth/me for web and mobile clients', async () => {
    const { app } = makeRuntime();

    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'StrongPassword123!' }),
    });
    expect(setupRes.status).toBe(201);
    const setupBody = (await setupRes.json()) as {
      user: { id: number; username: string; role: string };
      emailEnabled: boolean;
    };
    expect(setupBody.emailEnabled).toBe(false);
    const adminCookie = `${SESSION_COOKIE_NAME}=${extractCookieToken(setupRes.headers.get('set-cookie'))}`;

    const createAlice = await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'alice', password: 'AlicePassword123!', role: 'user' }),
    });
    expect(createAlice.status).toBe(201);

    const enableRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        emailEnabled: true,
        emailFromAddress: 'alerts@example.com',
      }),
    });
    expect(enableRes.status).toBe(200);

    const adminMe = (await (
      await app.request('/api/auth/me', { headers: { Cookie: adminCookie } })
    ).json()) as { emailEnabled: boolean };
    expect(adminMe.emailEnabled).toBe(true);

    const aliceWebLogin = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'AlicePassword123!' }),
    });
    expect(aliceWebLogin.status).toBe(200);
    expect(((await aliceWebLogin.json()) as { emailEnabled: boolean }).emailEnabled).toBe(true);

    const aliceMobileLogin = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'alice',
        password: 'AlicePassword123!',
        clientType: 'mobile',
      }),
    });
    expect(aliceMobileLogin.status).toBe(200);
    const mobileBody = (await aliceMobileLogin.json()) as {
      token: string;
      emailEnabled: boolean;
    };
    expect(mobileBody.emailEnabled).toBe(true);

    const aliceMe = (await (
      await app.request('/api/auth/me', {
        headers: { Authorization: `Bearer ${mobileBody.token}` },
      })
    ).json()) as { emailEnabled: boolean };
    expect(aliceMe.emailEnabled).toBe(true);

    const mobileRuntime = makeRuntime();
    const mobileSetupRes = await mobileRuntime.app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'mobileadmin',
        password: 'StrongPassword123!',
        clientType: 'mobile',
      }),
    });
    expect(mobileSetupRes.status).toBe(201);
    expect(((await mobileSetupRes.json()) as { emailEnabled: boolean }).emailEnabled).toBe(false);
  });
});
