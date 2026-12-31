import { afterEach, describe, expect, test } from 'bun:test';
import {
  MOBILE_SESSION_TTL_MS,
  SESSION_COOKIE_NAME,
  SLIDING_RENEWAL_THRESHOLD_MS,
  WEB_SESSION_TTL_MS,
  hashSessionToken,
} from '../src/auth';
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

    eventBus.emit('credits.updated', {
      userId: aliceId,
      creditSummary: sampleSummary(4, false),
    });
    eventBus.emit('credits.updated', {
      userId: admin2Id,
      creditSummary: sampleSummary(null, true),
    });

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

    expect(aliceOut.text).toContain('event: credits.updated');
    expect(aliceOut.text).toContain(`"userId":${aliceId}`);
    expect(aliceOut.text).toContain('"balance":4');
    expect(aliceOut.text).not.toContain(`"userId":${admin2Id}`);

    expect(bobOut.text).not.toContain('event: credits.updated');
    expect(bobOut.text).not.toContain(`"userId":${aliceId}`);

    expect(admin2Out.text).toContain('event: credits.updated');
    expect(admin2Out.text).toContain(`"userId":${admin2Id}`);
    expect(admin2Out.text).not.toContain(`"userId":${aliceId}`);
    expect(admin1Out.text).not.toContain('event: credits.updated');
    expect(admin1Out.text).not.toContain(`"userId":${admin2Id}`);

    for (const out of [admin1Out, admin2Out, aliceOut, bobOut]) {
      expect(out.text).toContain('event: credits.config_updated');
      expect(out.text).toContain('{"enabled":false}');
    }

    expect(bobId).not.toBe(aliceId);

    await Promise.all([
      admin1Reader.cancel(),
      admin2Reader.cancel(),
      aliceReader.cancel(),
      bobReader.cancel(),
    ]);
  });

  test('routes notification.created and notification.read strictly to the owning user across both SSE channels', async () => {
    const runtime = createAppRuntime({
      config: loadConfig({}),
      dbPath: ':memory:',
      sseOptions: { heartbeatIntervalMs: 60_000, revalidateIntervalMs: 60_000 },
    });
    runtimes.push(runtime);
    const { app } = runtime;
    const { adminCookie, aliceCookie, bobCookie, aliceId } = await setupUsers(runtime);

    const createAdmin2 = await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'admin2', password: 'Admin2Password123!', role: 'admin' }),
    });
    const admin2Id = ((await createAdmin2.json()) as { user: { id: number } }).user.id;
    const admin2Cookie = extractCookie(
      await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin2', password: 'Admin2Password123!' }),
      }),
    );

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

    await Promise.all([
      readChunksUntil(admin1Reader, (s) => s.includes(': connected\n\n')),
      readChunksUntil(admin2Reader, (s) => s.includes(': connected\n\n')),
      readChunksUntil(aliceReader, (s) => s.includes(': connected\n\n')),
      readChunksUntil(bobReader, (s) => s.includes(': connected\n\n')),
    ]);

    const reqRes = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({ mediaType: 'movie', imdbId: 'tt1375666', title: 'Inception' }),
    });
    expect(reqRes.status).toBe(201);
    const reqId = ((await reqRes.json()) as { request: { id: number } }).request.id;

    const fulfillRes = await app.request(`/api/requests/${reqId}/fulfill-external`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({}),
    });
    expect(fulfillRes.status).toBe(200);

    const admin2List = (await (
      await app.request('/api/notifications', { headers: { Cookie: admin2Cookie } })
    ).json()) as { notifications: Array<{ id: number }> };
    const admin2NotifId = admin2List.notifications[0]!.id;
    await app.request(`/api/notifications/${admin2NotifId}/read`, {
      method: 'POST',
      headers: { Cookie: admin2Cookie },
    });

    const aliceList = (await (
      await app.request('/api/notifications', { headers: { Cookie: aliceCookie } })
    ).json()) as { notifications: Array<{ id: number }> };
    const aliceNotifId = aliceList.notifications[0]!.id;
    await app.request(`/api/notifications/${aliceNotifId}/read`, {
      method: 'POST',
      headers: { Cookie: aliceCookie },
    });

    const [admin1Out, admin2Out, aliceOut, bobOut] = await Promise.all([
      readChunksUntil(admin1Reader, (s) => s.includes('event: notification.created')),
      readChunksUntil(admin2Reader, (s) => s.includes('event: notification.read')),
      readChunksUntil(aliceReader, (s) => s.includes('event: notification.read')),
      readChunksUntil(bobReader, () => false, 150),
    ]);

    const parseNotifEvents = (raw: string) =>
      raw
        .split('\n\n')
        .map((frame) => {
          const eventMatch = frame.match(/^event: (.+)$/m);
          const dataMatch = frame.match(/^data: (.+)$/m);
          if (!eventMatch || !dataMatch) return null;
          const event = eventMatch[1]!.trim();
          if (event !== 'notification.created' && event !== 'notification.read') return null;
          return {
            event,
            data: JSON.parse(dataMatch[1]!) as { userId: number; [k: string]: unknown },
          };
        })
        .filter(
          (item): item is { event: string; data: { userId: number; [k: string]: unknown } } =>
            item !== null,
        );

    const admin1NotifEvents = parseNotifEvents(admin1Out.text);
    const admin2NotifEvents = parseNotifEvents(admin2Out.text);
    const aliceNotifEvents = parseNotifEvents(aliceOut.text);
    const bobNotifEvents = parseNotifEvents(bobOut.text);

    const admin1Id = runtime.db
      .query<{ id: number }, []>("SELECT id FROM users WHERE username = 'admin'")
      .get()!.id;

    expect(admin1NotifEvents.map((e) => e.event)).toEqual(['notification.created']);
    expect(admin1NotifEvents.every((e) => e.data.userId === admin1Id)).toBe(true);

    expect(admin2NotifEvents.map((e) => e.event)).toEqual([
      'notification.created',
      'notification.read',
    ]);
    expect(admin2NotifEvents.every((e) => e.data.userId === admin2Id)).toBe(true);

    expect(aliceNotifEvents.map((e) => e.event)).toEqual([
      'notification.created',
      'notification.read',
    ]);
    expect(aliceNotifEvents.every((e) => e.data.userId === aliceId)).toBe(true);
    expect(aliceOut.text).toContain('Inception is now available');
    expect(aliceNotifEvents[1]!.data.notificationId).toBe(aliceNotifId);

    expect(bobNotifEvents).toHaveLength(0);

    await Promise.all([
      admin1Reader.cancel(),
      admin2Reader.cancel(),
      aliceReader.cancel(),
      bobReader.cancel(),
    ]);
  });

  test('supports Bearer auth on SSE streams with RBAC, immediate disconnect on Bearer logout, and non-sliding revalidation', async () => {
    const runtime = createAppRuntime({
      config: loadConfig({}),
      dbPath: ':memory:',
      sseOptions: { heartbeatIntervalMs: 60_000, revalidateIntervalMs: 60_000 },
    });
    runtimes.push(runtime);
    const { app, db, sseBroker } = runtime;
    const { adminCookie } = await setupUsers(runtime);

    // Issue two mobile Bearer tokens for admin and one for alice
    const adminBearer1 = (
      (await (
        await app.request('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: 'admin',
            password: 'AdminPassword123!',
            clientType: 'mobile',
          }),
        })
      ).json()) as { token: string }
    ).token;

    const adminBearer2 = (
      (await (
        await app.request('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: 'admin',
            password: 'AdminPassword123!',
            clientType: 'mobile',
          }),
        })
      ).json()) as { token: string }
    ).token;

    const aliceBearer = (
      (await (
        await app.request('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: 'alice',
            password: 'AlicePassword123!',
            clientType: 'mobile',
          }),
        })
      ).json()) as { token: string }
    ).token;

    // RBAC with Bearer tokens
    expect(
      (
        await app.request('/api/downloads/events', {
          headers: { Authorization: `Bearer ${aliceBearer}` },
        })
      ).status,
    ).toBe(403);

    // Strict non-fallback on SSE: invalid Bearer alongside valid admin cookie -> 401
    expect(
      (
        await app.request('/api/downloads/events', {
          headers: {
            Authorization: 'Bearer invalid-token',
            Cookie: adminCookie,
          },
        })
      ).status,
    ).toBe(401);

    // Open two admin SSE streams (Bearer 1 and Bearer 2) and one alice SSE stream (Bearer)
    const adminStream1 = await app.request('/api/downloads/events', {
      headers: { Authorization: `Bearer ${adminBearer1}` },
    });
    expect(adminStream1.status).toBe(200);
    expect(adminStream1.headers.get('set-cookie')).toBeNull();
    const adminReader1 = adminStream1.body!.getReader();
    await readChunksUntil(adminReader1, (s) => s.includes(': connected\n\n'));

    const adminStream2 = await app.request('/api/downloads/events', {
      headers: { Authorization: `Bearer ${adminBearer2}` },
    });
    expect(adminStream2.status).toBe(200);
    const adminReader2 = adminStream2.body!.getReader();
    await readChunksUntil(adminReader2, (s) => s.includes(': connected\n\n'));

    const aliceStream = await app.request('/api/requests/events', {
      headers: { Authorization: `Bearer ${aliceBearer}` },
    });
    expect(aliceStream.status).toBe(200);
    const aliceReader = aliceStream.body!.getReader();
    await readChunksUntil(aliceReader, (s) => s.includes(': connected\n\n'));

    // Bearer logout of adminBearer1 immediately disconnects stream 1 ONLY, omitting Set-Cookie
    const logoutRes = await app.request('/api/auth/logout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminBearer1}` },
    });
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get('set-cookie')).toBeNull();

    const stream1Closed = await readChunksUntil(adminReader1, () => false, 1000);
    expect(stream1Closed.done).toBe(true);
    expect(sseBroker.getClientCount()).toBe(2);

    // Age adminBearer2 past the 24h slide threshold and run revalidateAll(): must NOT slide or write SQLite
    const agedMobileExpiry =
      Date.now() + MOBILE_SESSION_TTL_MS - SLIDING_RENEWAL_THRESHOLD_MS - 60_000;
    db.query('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(
      agedMobileExpiry,
      hashSessionToken(adminBearer2),
    );
    const changesBeforeRevalidate = db
      .query<{ changes: number }, []>('SELECT total_changes() AS changes')
      .get()!.changes;
    sseBroker.revalidateAll();
    const changesAfterRevalidate = db
      .query<{ changes: number }, []>('SELECT total_changes() AS changes')
      .get()!.changes;
    expect(changesAfterRevalidate).toBe(changesBeforeRevalidate);

    const afterRevalidate = db
      .query<{ expires_at: number }, [string]>(
        'SELECT expires_at FROM sessions WHERE token_hash = ?',
      )
      .get(hashSessionToken(adminBearer2));
    expect(afterRevalidate?.expires_at).toBe(agedMobileExpiry);
    expect(sseBroker.getClientCount()).toBe(2);

    // Cookie SSE stream with aged session (>24h) omits Set-Cookie on text/event-stream response
    const cookieToken = adminCookie.split('=')[1]!;
    const agedWebExpiry = Date.now() + WEB_SESSION_TTL_MS - SLIDING_RENEWAL_THRESHOLD_MS - 60_000;
    db.query('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(
      agedWebExpiry,
      hashSessionToken(cookieToken),
    );
    const cookieSseRes = await app.request('/api/downloads/events', {
      headers: { Cookie: adminCookie },
    });
    expect(cookieSseRes.status).toBe(200);
    expect(cookieSseRes.headers.get('content-type')).toContain('text/event-stream');
    expect(cookieSseRes.headers.get('set-cookie')).toBeNull();

    const cookieReader = cookieSseRes.body!.getReader();
    await readChunksUntil(cookieReader, (s) => s.includes(': connected\n\n'));

    // Password change disconnects alice's Bearer SSE stream immediately
    const aliceId = db
      .query<{ id: number }, []>("SELECT id FROM users WHERE username = 'alice'")
      .get()!.id;
    const patchAlice = await app.request(`/api/users/${aliceId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ password: 'NewAlicePassword123!' }),
    });
    expect(patchAlice.status).toBe(200);

    const aliceClosed = await readChunksUntil(aliceReader, () => false, 1000);
    expect(aliceClosed.done).toBe(true);

    await Promise.all([adminReader2.cancel(), cookieReader.cancel()]);
  });

  test('broadcasts email.config_updated to all clients and strictly scopes request.visibility_updated per user', async () => {
    const runtime = createAppRuntime({
      config: loadConfig({}),
      dbPath: ':memory:',
      sseOptions: { heartbeatIntervalMs: 60_000, revalidateIntervalMs: 60_000 },
    });
    runtimes.push(runtime);
    const { app, db } = runtime;
    const { adminCookie, aliceCookie, bobCookie, aliceId } = await setupUsers(runtime);

    const createAdmin2 = await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'admin2', password: 'Admin2Password123!', role: 'admin' }),
    });
    const admin2Id = ((await createAdmin2.json()) as { user: { id: number } }).user.id;
    const admin2Cookie = extractCookie(
      await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin2', password: 'Admin2Password123!' }),
      }),
    );

    const admin1Id = db
      .query<{ id: number }, []>("SELECT id FROM users WHERE username = 'admin'")
      .get()!.id;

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

    await Promise.all([
      readChunksUntil(admin1Reader, (s) => s.includes(': connected\n\n')),
      readChunksUntil(admin2Reader, (s) => s.includes(': connected\n\n')),
      readChunksUntil(aliceReader, (s) => s.includes(': connected\n\n')),
      readChunksUntil(bobReader, (s) => s.includes(': connected\n\n')),
    ]);

    const enableRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        emailEnabled: true,
        emailFromAddress: 'alerts@example.com',
      }),
    });
    expect(enableRes.status).toBe(200);

    const disableRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ emailEnabled: false }),
    });
    expect(disableRes.status).toBe(200);

    const [a1Email, a2Email, aliceEmail, bobEmail] = await Promise.all([
      readChunksUntil(admin1Reader, (s) => s.includes('{"enabled":false}')),
      readChunksUntil(admin2Reader, (s) => s.includes('{"enabled":false}')),
      readChunksUntil(aliceReader, (s) => s.includes('{"enabled":false}')),
      readChunksUntil(bobReader, (s) => s.includes('{"enabled":false}')),
    ]);

    for (const out of [a1Email, a2Email, aliceEmail, bobEmail]) {
      expect(out.text).toContain('event: email.config_updated\ndata: {"enabled":true}');
      expect(out.text).toContain('event: email.config_updated\ndata: {"enabled":false}');
    }

    const reqRes = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({ mediaType: 'movie', imdbId: 'tt1375666', title: 'Inception' }),
    });
    const reqId = ((await reqRes.json()) as { request: { id: number } }).request.id;

    expect(
      (
        await app.request(`/api/requests/${reqId}/decline`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ reason: 'Not available' }),
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await app.request(`/api/requests/${reqId}/hide`, {
          method: 'POST',
          headers: { Cookie: aliceCookie },
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await app.request(`/api/requests/${reqId}/hide`, {
          method: 'POST',
          headers: { Cookie: adminCookie },
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await app.request(`/api/requests/${reqId}/reopen`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: admin2Cookie },
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(200);

    const [a1Vis, a2Vis, aliceVis, bobVis] = await Promise.all([
      readChunksUntil(
        admin1Reader,
        (s) => s.includes('event: request.visibility_updated') && s.includes('"hidden":false'),
      ),
      readChunksUntil(admin2Reader, () => false, 150),
      readChunksUntil(
        aliceReader,
        (s) => s.includes('event: request.visibility_updated') && s.includes('"hidden":false'),
      ),
      readChunksUntil(bobReader, () => false, 150),
    ]);

    const parseVis = (raw: string) =>
      raw
        .split('\n\n')
        .map((frame) => {
          const eventMatch = frame.match(/^event: (.+)$/m);
          const dataMatch = frame.match(/^data: (.+)$/m);
          if (!eventMatch || !dataMatch || eventMatch[1]!.trim() !== 'request.visibility_updated') {
            return null;
          }
          return JSON.parse(dataMatch[1]!) as {
            userId: number;
            requestId: number;
            hidden: boolean;
            hiddenCount: number;
          };
        })
        .filter((v): v is NonNullable<typeof v> => v !== null);

    expect(parseVis(aliceVis.text)).toEqual([
      { userId: aliceId, requestId: reqId, hidden: true, hiddenCount: 1 },
      { userId: aliceId, requestId: reqId, hidden: false, hiddenCount: 0 },
    ]);
    expect(parseVis(a1Vis.text)).toEqual([
      { userId: admin1Id, requestId: reqId, hidden: true, hiddenCount: 1 },
      { userId: admin1Id, requestId: reqId, hidden: false, hiddenCount: 0 },
    ]);
    expect(parseVis(a2Vis.text)).toEqual([]);
    expect(parseVis(bobVis.text)).toEqual([]);
    expect(admin2Id).not.toBe(admin1Id);

    await Promise.all([
      admin1Reader.cancel(),
      admin2Reader.cancel(),
      aliceReader.cancel(),
      bobReader.cancel(),
    ]);
  });

  test('T21: bulk-hide and bulk-unhide emit request.visibility_updated with requestIds strictly to acting user and only when rows change', async () => {
    const runtime = createAppRuntime({
      config: loadConfig({}),
      dbPath: ':memory:',
      sseOptions: { heartbeatIntervalMs: 60_000, revalidateIntervalMs: 60_000 },
    });
    runtimes.push(runtime);
    const { app } = runtime;
    const { adminCookie, aliceCookie, bobCookie, aliceId } = await setupUsers(runtime);

    const req1 = (
      (await (
        await app.request('/api/requests', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
          body: JSON.stringify({ mediaType: 'movie', imdbId: 'tt7000001', title: 'SSE Bulk 1' }),
        })
      ).json()) as { request: { id: number } }
    ).request.id;
    const req2 = (
      (await (
        await app.request('/api/requests', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
          body: JSON.stringify({ mediaType: 'movie', imdbId: 'tt7000002', title: 'SSE Bulk 2' }),
        })
      ).json()) as { request: { id: number } }
    ).request.id;

    for (const id of [req1, req2]) {
      await app.request(`/api/requests/${id}/fulfill-external`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({}),
      });
    }

    const aliceStream = await app.request('/api/requests/events', {
      headers: { Cookie: aliceCookie },
    });
    const bobStream = await app.request('/api/requests/events', {
      headers: { Cookie: bobCookie },
    });
    const aliceReader = aliceStream.body!.getReader();
    const bobReader = bobStream.body!.getReader();
    await readChunksUntil(aliceReader, (s) => s.includes(': connected\n\n'));
    await readChunksUntil(bobReader, (s) => s.includes(': connected\n\n'));

    expect(
      (
        await app.request('/api/requests/bulk-hide', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
          body: JSON.stringify({ requestIds: [req1, req2] }),
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await app.request('/api/requests/bulk-unhide', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
          body: JSON.stringify({ requestIds: [req1, req2] }),
        })
      ).status,
    ).toBe(200);

    const [aliceVis, bobVis] = await Promise.all([
      readChunksUntil(
        aliceReader,
        (s) => s.includes('event: request.visibility_updated') && s.includes('"hidden":false'),
      ),
      readChunksUntil(bobReader, () => false, 150),
    ]);

    const parseVis = (raw: string) =>
      raw
        .split('\n\n')
        .map((frame) => {
          const eventMatch = frame.match(/^event: (.+)$/m);
          const dataMatch = frame.match(/^data: (.+)$/m);
          if (!eventMatch || !dataMatch || eventMatch[1]!.trim() !== 'request.visibility_updated') {
            return null;
          }
          return JSON.parse(dataMatch[1]!) as {
            userId: number;
            requestId: number;
            requestIds?: number[];
            hidden: boolean;
            hiddenCount: number;
          };
        })
        .filter((v): v is NonNullable<typeof v> => v !== null);

    expect(parseVis(aliceVis.text)).toEqual([
      {
        userId: aliceId,
        requestId: req1,
        requestIds: [req1, req2],
        hidden: true,
        hiddenCount: 2,
      },
      {
        userId: aliceId,
        requestId: req1,
        requestIds: [req1, req2],
        hidden: false,
        hiddenCount: 0,
      },
    ]);
    expect(parseVis(bobVis.text)).toEqual([]);

    await Promise.all([aliceReader.cancel(), bobReader.cancel()]);
  });

  test('T21: origin=direct requests stay invisible to demoted admins across list, detail, visibility, cancel, and SSE', async () => {
    const runtime = createAppRuntime({
      config: loadConfig({}),
      dbPath: ':memory:',
      sseOptions: { heartbeatIntervalMs: 60_000, revalidateIntervalMs: 60_000 },
    });
    runtimes.push(runtime);
    const { app, db, eventBus } = runtime;
    const { adminCookie } = await setupUsers(runtime);

    // Create a second admin
    const createAdmin2 = await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        username: 'admin2',
        password: 'Admin2Password123!',
        role: 'admin',
      }),
    });
    const admin2Id = ((await createAdmin2.json()) as { user: { id: number } }).user.id;
    const now = Date.now();

    // Seed an origin='direct' request owned by admin2 (e.g. from a prior direct download)
    const directReqId = Number(
      db
        .query(
          `INSERT INTO requests (
             user_id, media_type, imdb_id, title, status, version, origin, created_at, updated_at
           ) VALUES (?, 'movie', 'tt7777001', 'Former Admin Direct', 'cancelled', 1, 'direct', ?, ?)`,
        )
        .run(admin2Id, now, now).lastInsertRowid,
    );
    db.query(
      `INSERT INTO request_items (
         request_id, season_key, episode_key, status, created_at, updated_at
       ) VALUES (?, -1, -1, 'cancelled', ?, ?)`,
    ).run(directReqId, now, now);
    // Also hide it while admin2 was still admin
    db.query(
      'INSERT INTO user_hidden_requests (user_id, request_id, hidden_at) VALUES (?, ?, ?)',
    ).run(admin2Id, directReqId, now);

    // Demote admin2 to normal user
    const demoteRes = await app.request(`/api/users/${admin2Id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ role: 'user' }),
    });
    expect(demoteRes.status).toBe(200);

    const demotedLogin = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin2', password: 'Admin2Password123!' }),
    });
    const demotedCookie = extractCookie(demotedLogin);

    // Active & hidden lists + statusCounts + hiddenCount must NOT include the direct request
    const activeBody = (await (
      await app.request('/api/requests', { headers: { Cookie: demotedCookie } })
    ).json()) as {
      requests: Array<{ id: number }>;
      statusCounts: { all: number };
      hiddenCount: number;
    };
    expect(activeBody.requests).toHaveLength(0);
    expect(activeBody.statusCounts.all).toBe(0);
    expect(activeBody.hiddenCount).toBe(0);

    const hiddenBody = (await (
      await app.request('/api/requests?visibility=hidden', { headers: { Cookie: demotedCookie } })
    ).json()) as { requests: Array<{ id: number }>; hiddenCount: number };
    expect(hiddenBody.requests).toHaveLength(0);
    expect(hiddenBody.hiddenCount).toBe(0);

    // Detail, single hide/unhide, and cancel return 403
    expect(
      (await app.request(`/api/requests/${directReqId}`, { headers: { Cookie: demotedCookie } }))
        .status,
    ).toBe(403);
    expect(
      (
        await app.request(`/api/requests/${directReqId}/hide`, {
          method: 'POST',
          headers: { Cookie: demotedCookie },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request(`/api/requests/${directReqId}/hide`, {
          method: 'DELETE',
          headers: { Cookie: demotedCookie },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request(`/api/requests/${directReqId}`, {
          method: 'DELETE',
          headers: { Cookie: demotedCookie },
        })
      ).status,
    ).toBe(403);

    // Bulk hide/unhide skip direct request without leaking existence or deleting hidden row
    const bulkHide = (await (
      await app.request('/api/requests/bulk-hide', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: demotedCookie },
        body: JSON.stringify({ requestIds: [directReqId] }),
      })
    ).json()) as { hiddenIds: number[]; skippedIds: number[]; hiddenCount: number };
    expect(bulkHide).toEqual({ hiddenIds: [], skippedIds: [directReqId], hiddenCount: 0 });

    const bulkUnhide = (await (
      await app.request('/api/requests/bulk-unhide', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: demotedCookie },
        body: JSON.stringify({ requestIds: [directReqId] }),
      })
    ).json()) as { unhiddenIds: number[]; hiddenCount: number };
    expect(bulkUnhide).toEqual({ unhiddenIds: [], hiddenCount: 0 });

    // SSE /api/requests/events must NOT deliver request.updated (with or without origin field) for direct requests to demoted user
    const demotedStream = await app.request('/api/requests/events', {
      headers: { Cookie: demotedCookie },
    });
    const adminStream = await app.request('/api/requests/events', {
      headers: { Cookie: adminCookie },
    });
    const demotedReader = demotedStream.body!.getReader();
    const adminReader = adminStream.body!.getReader();
    await readChunksUntil(demotedReader, (s) => s.includes(': connected\n\n'));
    await readChunksUntil(adminReader, (s) => s.includes(': connected\n\n'));

    eventBus.emit('request.updated', {
      requestId: directReqId,
      userId: admin2Id,
      origin: 'direct',
      status: 'downloading',
    });
    // Also test emission without explicit origin (DB fallback check)
    eventBus.emit('request.updated', {
      requestId: directReqId,
      userId: admin2Id,
      status: 'available',
    });

    const [adminOut, demotedOut] = await Promise.all([
      readChunksUntil(adminReader, (s) => s.includes('"status":"available"')),
      readChunksUntil(demotedReader, () => false, 150),
    ]);
    expect(adminOut.text).toContain(`"requestId":${directReqId}`);
    expect(demotedOut.text).toBe('');

    await Promise.all([adminReader.cancel(), demotedReader.cancel()]);
  });
});
