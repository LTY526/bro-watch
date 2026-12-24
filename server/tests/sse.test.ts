import { afterEach, describe, expect, test } from 'bun:test';
import { SESSION_COOKIE_NAME } from '../src/auth';
import { loadConfig } from '../src/config';
import { createAppRuntime, type AppRuntime } from '../src/index';

function extractCookie(res: Response): string {
  const header = res.headers.get('set-cookie') ?? '';
  const match = header.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`));
  if (!match?.[1]) throw new Error('Missing cookie');
  return `${SESSION_COOKIE_NAME}=${match[1]}`;
}

async function readChunksUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (accumulated: string) => boolean,
  timeoutMs = 2000,
): Promise<{ text: string; done: boolean }> {
  const decoder = new TextDecoder();
  let accumulated = '';
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const remaining = Math.max(10, deadline - Date.now());
    const result = await Promise.race([
      reader.read(),
      new Promise<{ timeout: true }>((resolve) =>
        setTimeout(() => resolve({ timeout: true }), remaining),
      ),
    ]);

    if ('timeout' in result) {
      return { text: accumulated, done: false };
    }
    if (result.done) {
      return { text: accumulated, done: true };
    }
    accumulated += decoder.decode(result.value, { stream: true });
    if (predicate(accumulated)) {
      return { text: accumulated, done: false };
    }
  }
  return { text: accumulated, done: false };
}

describe('Hardened SseBroker (auth, headers, heartbeats, isolation, revocation)', () => {
  const runtimes: AppRuntime[] = [];

  afterEach(() => {
    while (runtimes.length > 0) {
      runtimes.pop()?.close();
    }
  });

  async function setupUsers(runtime: AppRuntime) {
    const { app } = runtime;
    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'AdminPassword123!' }),
    });
    const adminCookie = extractCookie(setupRes);

    const createAlice = await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'alice', password: 'AlicePassword123!', role: 'user' }),
    });
    const aliceId = ((await createAlice.json()) as { user: { id: number } }).user.id;

    const createBob = await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'bob', password: 'BobPassword123!', role: 'user' }),
    });
    const bobId = ((await createBob.json()) as { user: { id: number } }).user.id;

    const aliceLogin = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'AlicePassword123!' }),
    });
    const aliceCookie = extractCookie(aliceLogin);

    const bobLogin = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'bob', password: 'BobPassword123!' }),
    });
    const bobCookie = extractCookie(bobLogin);

    return { adminCookie, aliceCookie, bobCookie, aliceId, bobId };
  }

  test('enforces auth/RBAC, sets proxy anti-buffering headers, and emits heartbeats', async () => {
    const runtime = createAppRuntime({
      config: loadConfig({}),
      dbPath: ':memory:',
      sseOptions: { heartbeatIntervalMs: 50, revalidateIntervalMs: 60_000 },
    });
    runtimes.push(runtime);
    const { app } = runtime;
    const { adminCookie, aliceCookie } = await setupUsers(runtime);

    // Unauthenticated -> 401
    expect((await app.request('/api/downloads/events')).status).toBe(401);
    expect((await app.request('/api/requests/events')).status).toBe(401);

    // Normal user gets 403 on admin downloads SSE
    expect(
      (await app.request('/api/downloads/events', { headers: { Cookie: aliceCookie } })).status,
    ).toBe(403);

    // Admin connects to /api/downloads/events
    const res = await app.request('/api/downloads/events', {
      headers: { Cookie: adminCookie },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('cache-control')).toContain('no-cache');
    expect(res.headers.get('connection')).toBe('keep-alive');
    expect(res.headers.get('x-accel-buffering')).toBe('no');

    const reader = res.body!.getReader();
    const { text } = await readChunksUntil(reader, (s) => s.includes(': ping\n\n'), 1500);
    expect(text).toContain(': ping\n\n');
    await reader.cancel();
  });

  test('isolates user channels so normal users only receive their own request events with zero admin/download data', async () => {
    const runtime = createAppRuntime({
      config: loadConfig({}),
      dbPath: ':memory:',
      sseOptions: { heartbeatIntervalMs: 60_000, revalidateIntervalMs: 60_000 },
    });
    runtimes.push(runtime);
    const { app, eventBus } = runtime;
    const { adminCookie, aliceCookie, aliceId, bobId } = await setupUsers(runtime);

    const adminRes = await app.request('/api/downloads/events', {
      headers: { Cookie: adminCookie },
    });
    const aliceRes = await app.request('/api/requests/events', {
      headers: { Cookie: aliceCookie },
    });

    const adminReader = adminRes.body!.getReader();
    const aliceReader = aliceRes.body!.getReader();

    // Wait for initial open frame
    await readChunksUntil(adminReader, (s) => s.includes(': connected\n\n'));
    await readChunksUntil(aliceReader, (s) => s.includes(': connected\n\n'));

    // Emit download event (admin only), Bob's request event (Bob only), and Alice's request event
    eventBus.emit('download.completed', {
      downloadId: 77,
      destinationPath: '/media/movies/Secret Path (2024)/Secret.mkv',
    });
    eventBus.emit('request.updated', {
      requestId: 200,
      userId: bobId,
      status: 'available',
    });
    eventBus.emit('request.updated', {
      requestId: 100,
      userId: aliceId,
      status: 'downloading',
      counts: { total: 2, downloading: 1, pending: 1 },
    });

    const adminOut = await readChunksUntil(
      adminReader,
      (s) => s.includes('event: download.completed') && s.includes('"requestId":100'),
    );
    expect(adminOut.text).toContain('event: download.completed');
    expect(adminOut.text).toContain('/media/movies/Secret Path (2024)/Secret.mkv');

    const aliceOut = await readChunksUntil(aliceReader, (s) => s.includes('"requestId":100'));
    expect(aliceOut.text).toContain('event: request.updated');
    expect(aliceOut.text).toContain('"requestId":100');
    expect(aliceOut.text).not.toContain('download.completed');
    expect(aliceOut.text).not.toContain('Secret Path');
    expect(aliceOut.text).not.toContain('"requestId":200');

    await adminReader.cancel();
    await aliceReader.cancel();
  });

  test('immediately disconnects SSE clients on logout, password change, role demotion, and periodic revalidation', async () => {
    const runtime = createAppRuntime({
      config: loadConfig({}),
      dbPath: ':memory:',
      sseOptions: { heartbeatIntervalMs: 60_000, revalidateIntervalMs: 60 },
    });
    runtimes.push(runtime);
    const { app, db } = runtime;
    const { adminCookie, aliceCookie, bobCookie, aliceId, bobId } = await setupUsers(runtime);

    // 1) Password change disconnects Alice immediately via user.sessions_revoked
    const aliceRes = await app.request('/api/requests/events', {
      headers: { Cookie: aliceCookie },
    });
    expect(aliceRes.status).toBe(200);
    const aliceReader = aliceRes.body!.getReader();
    const aliceInit = await readChunksUntil(aliceReader, (s) => s.includes(': connected\n\n'));
    expect(aliceInit.text).toContain(': connected\n\n');

    const patchRes = await app.request(`/api/users/${aliceId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ password: 'NewAlicePassword123!' }),
    });
    expect(patchRes.status).toBe(200);

    const aliceAfterRevoke = await readChunksUntil(aliceReader, () => false, 1000);
    expect(aliceAfterRevoke.done).toBe(true);

    // 2) Logout disconnects Bob immediately
    const bobRes = await app.request('/api/requests/events', {
      headers: { Cookie: bobCookie },
    });
    expect(bobRes.status).toBe(200);
    const bobReader = bobRes.body!.getReader();
    const bobInit = await readChunksUntil(bobReader, (s) => s.includes(': connected\n\n'));
    expect(bobInit.text).toContain(': connected\n\n');

    const logoutRes = await app.request('/api/auth/logout', {
      method: 'POST',
      headers: { Cookie: bobCookie },
    });
    expect(logoutRes.status).toBe(200);

    const bobAfterLogout = await readChunksUntil(bobReader, () => false, 1000);
    expect(bobAfterLogout.done).toBe(true);

    // 3) Direct DB session expiry / role change caught by periodic revalidation
    const bobLogin2 = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'bob', password: 'BobPassword123!' }),
    });
    const bobCookie2 = extractCookie(bobLogin2);
    const bobRes2 = await app.request('/api/requests/events', {
      headers: { Cookie: bobCookie2 },
    });
    expect(bobRes2.status).toBe(200);
    const bobReader2 = bobRes2.body!.getReader();
    const bobInit2 = await readChunksUntil(bobReader2, (s) => s.includes(': connected\n\n'));
    expect(bobInit2.text).toContain(': connected\n\n');

    // Simulate out-of-band session deletion in DB (no event emitted)
    db.query('DELETE FROM sessions WHERE user_id = ?').run(bobId);

    const bobAfterReval = await readChunksUntil(bobReader2, () => false, 1000);
    expect(bobAfterReval.done).toBe(true);

    // 4) Role demotion disconnects second admin from /api/downloads/events immediately
    const createAdmin2 = await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'admin2', password: 'Admin2Password123!', role: 'admin' }),
    });
    const admin2Id = ((await createAdmin2.json()) as { user: { id: number } }).user.id;
    const admin2Login = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin2', password: 'Admin2Password123!' }),
    });
    const admin2Cookie = extractCookie(admin2Login);

    const admin2Sse = await app.request('/api/downloads/events', {
      headers: { Cookie: admin2Cookie },
    });
    expect(admin2Sse.status).toBe(200);
    const admin2Reader = admin2Sse.body!.getReader();
    await readChunksUntil(admin2Reader, (s) => s.includes(': connected\n\n'));

    const demoteRes = await app.request(`/api/users/${admin2Id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ role: 'user' }),
    });
    expect(demoteRes.status).toBe(200);

    const admin2AfterDemote = await readChunksUntil(admin2Reader, () => false, 1000);
    expect(admin2AfterDemote.done).toBe(true);
  });

  test('routes credits.updated strictly to target user across both channels and broadcasts credits.config_updated to all clients', async () => {
    const runtime = createAppRuntime({
      config: loadConfig({}),
      dbPath: ':memory:',
      sseOptions: { heartbeatIntervalMs: 60_000, revalidateIntervalMs: 60_000 },
    });
    runtimes.push(runtime);
    const { app, eventBus } = runtime;
    const { adminCookie, aliceCookie, bobCookie, aliceId, bobId } = await setupUsers(runtime);

    // Create a second admin to verify admin-to-admin isolation on /api/downloads/events
    const createAdmin2 = await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'admin2', password: 'Admin2Password123!', role: 'admin' }),
    });
    const admin2Id = ((await createAdmin2.json()) as { user: { id: number } }).user.id;
    const admin2Login = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin2', password: 'Admin2Password123!' }),
    });
    const admin2Cookie = extractCookie(admin2Login);

    const admin1Stream = await app.request('/api/downloads/events', {
      headers: { Cookie: adminCookie },
    });
    const admin2Stream = await app.request('/api/downloads/events', {
      headers: { Cookie: admin2Cookie },
    });
    const aliceStream = await app.request('/api/requests/events', {
      headers: { Cookie: aliceCookie },
    });
    const bobStream = await app.request('/api/requests/events', {
      headers: { Cookie: bobCookie },
    });

    const admin1Reader = admin1Stream.body!.getReader();
    const admin2Reader = admin2Stream.body!.getReader();
    const aliceReader = aliceStream.body!.getReader();
    const bobReader = bobStream.body!.getReader();

    await readChunksUntil(admin1Reader, (s) => s.includes(': connected\n\n'));
    await readChunksUntil(admin2Reader, (s) => s.includes(': connected\n\n'));
    await readChunksUntil(aliceReader, (s) => s.includes(': connected\n\n'));
    await readChunksUntil(bobReader, (s) => s.includes(': connected\n\n'));

    const sampleSummary = (balance: number | null, unlimited: boolean) => ({
      enabled: true,
      unlimited,
      balance,
      dailyAllowance: unlimited ? null : 5,
      dailyAllowanceOverride: null,
      defaultDailyCredits: 5,
      serverTimezone: 'UTC',
      lastRefillDay: unlimited ? null : '2026-12-24',
      nextRefillAt: unlimited ? null : 1798156800000,
    });

    // Emit credits.updated for Alice and for admin2
    eventBus.emit('credits.updated', {
      userId: aliceId,
      creditSummary: sampleSummary(4, false),
    });
    eventBus.emit('credits.updated', {
      userId: admin2Id,
      creditSummary: sampleSummary(null, true),
    });

    // Toggle creditsEnabled via PUT /api/settings -> broadcasts credits.config_updated to ALL 4 clients
    const toggleOff = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ creditsEnabled: false }),
    });
    expect(toggleOff.status).toBe(200);

    const [admin1Out, admin2Out, aliceOut, bobOut] = await Promise.all([
      readChunksUntil(admin1Reader, (s) => s.includes('event: credits.config_updated')),
      readChunksUntil(admin2Reader, (s) => s.includes('event: credits.config_updated')),
      readChunksUntil(aliceReader, (s) => s.includes('event: credits.config_updated')),
      readChunksUntil(bobReader, (s) => s.includes('event: credits.config_updated')),
    ]);

    // Alice received her full un-sanitized credits.updated payload, not admin2's
    expect(aliceOut.text).toContain('event: credits.updated');
    expect(aliceOut.text).toContain(`"userId":${aliceId}`);
    expect(aliceOut.text).toContain('"balance":4');
    expect(aliceOut.text).not.toContain(`"userId":${admin2Id}`);

    // Bob received neither Alice's nor admin2's credits.updated
    expect(bobOut.text).not.toContain('event: credits.updated');
    expect(bobOut.text).not.toContain(`"userId":${aliceId}`);

    // admin2 received ONLY admin2's credits.updated (not Alice's); admin1 received NEITHER
    expect(admin2Out.text).toContain('event: credits.updated');
    expect(admin2Out.text).toContain(`"userId":${admin2Id}`);
    expect(admin2Out.text).not.toContain(`"userId":${aliceId}`);
    expect(admin1Out.text).not.toContain('event: credits.updated');
    expect(admin1Out.text).not.toContain(`"userId":${admin2Id}`);

    // All 4 clients received credits.config_updated { enabled: false }
    for (const out of [admin1Out, admin2Out, aliceOut, bobOut]) {
      expect(out.text).toContain('event: credits.config_updated');
      expect(out.text).toContain('{"enabled":false}');
    }

    // Confirm bobId was distinct from aliceId
    expect(bobId).not.toBe(aliceId);

    await Promise.all([
      admin1Reader.cancel(),
      admin2Reader.cancel(),
      aliceReader.cancel(),
      bobReader.cancel(),
    ]);
  });
});
