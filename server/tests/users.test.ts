import { afterEach, describe, expect, test } from 'bun:test';
import { loadConfig } from '../src/config';
import { SESSION_COOKIE_NAME } from '../src/auth';
import { createAppRuntime, type AppRuntime } from '../src/index';

const runtimes: AppRuntime[] = [];

function makeRuntime(): AppRuntime {
  const runtime = createAppRuntime({
    config: loadConfig({
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'AdminPassword123!',
    }),
    dbPath: ':memory:',
  });
  runtimes.push(runtime);
  return runtime;
}

async function loginAs(
  app: AppRuntime['app'],
  username: string,
  password: string,
): Promise<string> {
  const res = await app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  expect(res.status).toBe(200);
  const setCookie = res.headers.get('set-cookie') ?? '';
  const match = setCookie.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`));
  expect(match?.[1]).toBeTruthy();
  return `${SESSION_COOKIE_NAME}=${match![1]}`;
}

afterEach(() => {
  while (runtimes.length > 0) {
    runtimes.pop()?.close();
  }
});

describe('Admin Users CRUD, RBAC, sole-admin protection, and session revocation', () => {
  test('enforces 401 unauthenticated and 403 for normal users on /api/users', async () => {
    const { app } = makeRuntime();

    expect((await app.request('/api/users')).status).toBe(401);
    expect(
      (
        await app.request('/api/users', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'bob', password: 'Password123!', role: 'user' }),
        })
      ).status,
    ).toBe(401);

    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    const createUser = await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'bob', password: 'BobPassword123!', role: 'user' }),
    });
    expect(createUser.status).toBe(201);

    const userCookie = await loginAs(app, 'bob', 'BobPassword123!');

    expect((await app.request('/api/users', { headers: { Cookie: userCookie } })).status).toBe(403);
    expect(
      (
        await app.request('/api/users', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: userCookie },
          body: JSON.stringify({ username: 'charlie', password: 'Password123!', role: 'user' }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request('/api/users/1', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: userCookie },
          body: JSON.stringify({ role: 'user' }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request('/api/users/1', {
          method: 'DELETE',
          headers: { Cookie: userCookie },
        })
      ).status,
    ).toBe(403);
  });

  test('protects against self-deletion and deleting or demoting the sole remaining admin', async () => {
    const { app } = makeRuntime();
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    // Sole admin cannot be demoted
    const demoteSole = await app.request('/api/users/1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ role: 'user' }),
    });
    expect([400, 409]).toContain(demoteSole.status);

    // Admin cannot self-delete
    const selfDelete = await app.request('/api/users/1', {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    expect(selfDelete.status).toBe(400);

    // Create second admin
    const createAdmin2 = await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'admin2', password: 'Admin2Password123!', role: 'admin' }),
    });
    expect(createAdmin2.status).toBe(201);
    const admin2Body = (await createAdmin2.json()) as { user: { id: number } };

    // Now admin1 CAN demote admin2
    const demoteAdmin2 = await app.request(`/api/users/${admin2Body.user.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ role: 'user' }),
    });
    expect(demoteAdmin2.status).toBe(200);

    // And now admin1 is sole admin again, so demoting admin1 fails
    const demoteSoleAgain = await app.request('/api/users/1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ role: 'user' }),
    });
    expect([400, 409]).toContain(demoteSoleAgain.status);
  });

  test('immediately revokes active sessions and emits event on password reset, role change, and user deletion', async () => {
    const { app, eventBus } = makeRuntime();
    const revokedEvents: Array<{ userId: number; reason: string }> = [];
    eventBus.on('user.sessions_revoked', (payload) => {
      revokedEvents.push(payload);
    });

    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    // Create alice (admin)
    const createRes = await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'alice', password: 'AlicePassword1!', role: 'admin' }),
    });
    expect(createRes.status).toBe(201);
    const aliceId = ((await createRes.json()) as { user: { id: number } }).user.id;

    // GET /api/users never exposes password_hash
    const listRes = await app.request('/api/users', { headers: { Cookie: adminCookie } });
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain('password_hash');
    expect(listText).not.toContain('$argon2id$');

    // 1. Password change revokes alice's active session
    let aliceCookie = await loginAs(app, 'alice', 'AlicePassword1!');
    expect((await app.request('/api/auth/me', { headers: { Cookie: aliceCookie } })).status).toBe(
      200,
    );

    const resetPass = await app.request(`/api/users/${aliceId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ password: 'AliceNewPassword2!' }),
    });
    expect(resetPass.status).toBe(200);
    expect((await app.request('/api/auth/me', { headers: { Cookie: aliceCookie } })).status).toBe(
      401,
    );

    // 2. Role change revokes alice's new active session
    aliceCookie = await loginAs(app, 'alice', 'AliceNewPassword2!');
    expect((await app.request('/api/auth/me', { headers: { Cookie: aliceCookie } })).status).toBe(
      200,
    );

    const demoteRes = await app.request(`/api/users/${aliceId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ role: 'user' }),
    });
    expect(demoteRes.status).toBe(200);
    expect((await app.request('/api/auth/me', { headers: { Cookie: aliceCookie } })).status).toBe(
      401,
    );

    // 3. Deleting user revokes alice's active session
    aliceCookie = await loginAs(app, 'alice', 'AliceNewPassword2!');
    expect((await app.request('/api/auth/me', { headers: { Cookie: aliceCookie } })).status).toBe(
      200,
    );

    const deleteRes = await app.request(`/api/users/${aliceId}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    expect(deleteRes.status).toBe(200);
    expect((await app.request('/api/auth/me', { headers: { Cookie: aliceCookie } })).status).toBe(
      401,
    );

    expect(revokedEvents.filter((e) => e.userId === aliceId).length).toBe(3);
  });

  test('enriches GET, POST, and PATCH /api/users with role-aware credit summaries', async () => {
    const { app } = makeRuntime();
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    const createUser = await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'dana', password: 'DanaPassword123!', role: 'user' }),
    });
    expect(createUser.status).toBe(201);
    const createdBody = (await createUser.json()) as {
      user: {
        id: number;
        role: string;
        credits: {
          enabled: boolean;
          unlimited: boolean;
          balance: number | null;
          dailyAllowance: number | null;
          dailyAllowanceOverride: number | null;
        };
      };
    };
    expect(createdBody.user.credits.enabled).toBe(true);
    expect(createdBody.user.credits.unlimited).toBe(false);
    expect(createdBody.user.credits.balance).toBe(5);
    expect(createdBody.user.credits.dailyAllowance).toBe(5);
    expect(createdBody.user.credits.dailyAllowanceOverride).toBeNull();

    const listRes = await app.request('/api/users', { headers: { Cookie: adminCookie } });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      users: Array<{
        id: number;
        username: string;
        role: string;
        credits: { unlimited: boolean; balance: number | null; dailyAllowance: number | null };
      }>;
    };
    const adminEntry = listBody.users.find((u) => u.username === 'admin')!;
    const danaEntry = listBody.users.find((u) => u.username === 'dana')!;
    expect(adminEntry.credits.unlimited).toBe(true);
    expect(adminEntry.credits.balance).toBeNull();
    expect(danaEntry.credits.unlimited).toBe(false);
    expect(danaEntry.credits.balance).toBe(5);
    expect(danaEntry.credits.dailyAllowance).toBe(5);

    const promoteRes = await app.request(`/api/users/${createdBody.user.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ role: 'admin' }),
    });
    expect(promoteRes.status).toBe(200);
    const promotedBody = (await promoteRes.json()) as {
      user: { credits: { unlimited: boolean; balance: number | null } };
    };
    expect(promotedBody.user.credits.unlimited).toBe(true);
    expect(promotedBody.user.credits.balance).toBeNull();

    const demoteRes = await app.request(`/api/users/${createdBody.user.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ role: 'user' }),
    });
    expect(demoteRes.status).toBe(200);
    const demotedBody = (await demoteRes.json()) as {
      user: {
        credits: { unlimited: boolean; balance: number | null; dailyAllowance: number | null };
      };
    };
    expect(demotedBody.user.credits.unlimited).toBe(false);
    expect(demotedBody.user.credits.balance).toBe(5);
    expect(demotedBody.user.credits.dailyAllowance).toBe(5);
  });

  test('includes registered user emails on GET, POST, and PATCH /api/users ordered with default first', async () => {
    const { app, db } = makeRuntime();
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    // Create a normal user and verify POST returns emails: []
    const createRes = await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'maya', password: 'MayaPassword123!', role: 'user' }),
    });
    expect(createRes.status).toBe(201);
    const createdBody = (await createRes.json()) as {
      user: { id: number; emails: unknown[] };
    };
    expect(createdBody.user.emails).toEqual([]);
    const mayaId = createdBody.user.id;

    // Admin registers an email with receiveAdminAlerts enabled
    const adminEmailRes = await app.request('/api/me/notification-targets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        channel: 'email',
        target: 'Admin@Example.com',
        label: 'Ops',
        isDefault: true,
        receiveAdminAlerts: true,
      }),
    });
    expect(adminEmailRes.status).toBe(201);

    // Maya registers two emails: second one marked as default
    const mayaCookie = await loginAs(app, 'maya', 'MayaPassword123!');
    const mayaFirst = await app.request('/api/me/notification-targets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mayaCookie },
      body: JSON.stringify({
        channel: 'email',
        target: 'maya.secondary@example.com',
        label: 'Personal',
        isDefault: false,
      }),
    });
    expect(mayaFirst.status).toBe(201);

    const mayaSecond = await app.request('/api/me/notification-targets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mayaCookie },
      body: JSON.stringify({
        channel: 'email',
        target: 'maya.primary@example.com',
        label: 'Work',
        isDefault: true,
      }),
    });
    expect(mayaSecond.status).toBe(201);

    // Non-email channel rows (if present) must not leak into emails
    db.query(
      `INSERT INTO user_notification_targets (user_id, channel, target, label, is_default, receive_admin_alerts, created_at, updated_at)
       VALUES (?, 'webhook', 'https://hooks.example.com/maya', 'Hook', 0, 0, ?, ?)`,
    ).run(mayaId, Date.now(), Date.now());

    // Normal user still gets 403 on GET /api/users
    const forbiddenRes = await app.request('/api/users', { headers: { Cookie: mayaCookie } });
    expect(forbiddenRes.status).toBe(403);

    // Admin GET /api/users returns registered emails ordered with default first
    const listRes = await app.request('/api/users', { headers: { Cookie: adminCookie } });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      users: Array<{
        id: number;
        username: string;
        emails: Array<{
          id: number;
          email: string;
          label: string | null;
          isDefault: boolean;
          receiveAdminAlerts: boolean;
          createdAt: number;
        }>;
      }>;
    };

    const adminUser = listBody.users.find((u) => u.username === 'admin')!;
    expect(adminUser.emails).toHaveLength(1);
    expect(adminUser.emails[0]).toMatchObject({
      email: 'admin@example.com',
      label: 'Ops',
      isDefault: true,
      receiveAdminAlerts: true,
    });
    expect(typeof adminUser.emails[0]!.createdAt).toBe('number');

    const mayaUser = listBody.users.find((u) => u.username === 'maya')!;
    expect(mayaUser.emails).toHaveLength(2);
    expect(mayaUser.emails.map((e) => e.email)).toEqual([
      'maya.primary@example.com',
      'maya.secondary@example.com',
    ]);
    expect(mayaUser.emails[0]).toMatchObject({
      email: 'maya.primary@example.com',
      label: 'Work',
      isDefault: true,
      receiveAdminAlerts: false,
    });
    expect(mayaUser.emails[1]).toMatchObject({
      email: 'maya.secondary@example.com',
      label: 'Personal',
      isDefault: false,
      receiveAdminAlerts: false,
    });

    // PATCH /api/users/:id preserves the user's emails in its response
    const patchRes = await app.request(`/api/users/${mayaId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ role: 'admin' }),
    });
    expect(patchRes.status).toBe(200);
    const patchBody = (await patchRes.json()) as {
      user: { emails: Array<{ email: string }> };
    };
    expect(patchBody.user.emails.map((e) => e.email)).toEqual([
      'maya.primary@example.com',
      'maya.secondary@example.com',
    ]);
  });
});
