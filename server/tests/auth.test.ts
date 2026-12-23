import { afterEach, describe, expect, test } from 'bun:test';
import { loadConfig } from '../src/config';
import {
  AuthRateLimiter,
  SESSION_COOKIE_NAME,
  cleanupExpiredSessions,
  hashSessionToken,
  requireAdmin,
  requireAuth,
} from '../src/auth';
import { createAppRuntime, type AppRuntime } from '../src/index';

const runtimes: AppRuntime[] = [];

function makeRuntime(overrides: {
  env?: Record<string, string | undefined>;
  rateLimiter?: AuthRateLimiter;
} = {}): AppRuntime {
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
      .query<{ password_hash: string }, [string]>('SELECT password_hash FROM users WHERE username = ?')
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
    const forceInsecureRes = await forceInsecure.app.request('https://watch.example.com/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'Password123!' }),
    });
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
