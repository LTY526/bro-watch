import { afterEach, describe, expect, test } from 'bun:test';
import { SESSION_COOKIE_NAME } from '../src/auth';
import { loadConfig } from '../src/config';
import { createAppRuntime, type AppRuntime } from '../src/index';
import type { NotificationTargetDTO } from '../src/services/notifications';

function extractCookie(res: Response): string {
  const header = res.headers.get('set-cookie') ?? '';
  const match = header.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`));
  if (!match?.[1]) throw new Error('Missing cookie');
  return `${SESSION_COOKIE_NAME}=${match[1]}`;
}

describe('T03: /api/me/notification-targets CRUD, 5-per-channel cap, and RBAC', () => {
  const runtimes: AppRuntime[] = [];

  afterEach(() => {
    while (runtimes.length > 0) {
      runtimes.pop()?.close();
    }
  });

  async function setupRuntime() {
    const runtime = createAppRuntime({
      config: loadConfig({}),
      dbPath: ':memory:',
    });
    runtimes.push(runtime);
    const { app } = runtime;

    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'AdminPassword123!' }),
    });
    const adminCookie = extractCookie(setupRes);

    await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'alice', password: 'AlicePassword123!', role: 'user' }),
    });
    await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'bob', password: 'BobPassword123!', role: 'user' }),
    });

    const aliceCookie = extractCookie(
      await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'alice', password: 'AlicePassword123!' }),
      }),
    );
    const bobCookie = extractCookie(
      await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'bob', password: 'BobPassword123!' }),
      }),
    );

    return { runtime, app, adminCookie, aliceCookie, bobCookie };
  }

  test('enforces auth, validates input, supports CRUD, enforces 5-per-channel cap and case-insensitive uniqueness', async () => {
    const { app, aliceCookie, bobCookie } = await setupRuntime();

    expect((await app.request('/api/me/notification-targets')).status).toBe(401);
    expect(
      (
        await app.request('/api/me/notification-targets', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ channel: 'email', target: 'anon@example.com' }),
        })
      ).status,
    ).toBe(401);

    expect(
      (
        await app.request('/api/me/notification-targets?channel=sms', {
          headers: { Cookie: aliceCookie },
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await app.request('/api/me/notification-targets', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
          body: JSON.stringify({ channel: 'email', target: 'not-an-email' }),
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await app.request('/api/me/notification-targets', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
          body: JSON.stringify({ channel: 'telegram', target: '12345' }),
        })
      ).status,
    ).toBe(400);

    const created: NotificationTargetDTO[] = [];
    for (let i = 1; i <= 5; i += 1) {
      const res = await app.request('/api/me/notification-targets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
        body: JSON.stringify({
          channel: 'email',
          target: i === 1 ? 'Alice1@Example.com' : `alice${i}@example.com`,
          label: `Inbox ${i}`,
          isDefault: i === 2,
        }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as { target: NotificationTargetDTO };
      expect(body.target.channel).toBe('email');
      expect(body.target.target).toBe(`alice${i}@example.com`);
      expect(body.target.receiveAdminAlerts).toBe(false);
      created.push(body.target);
    }

    const dupRes = await app.request('/api/me/notification-targets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({ channel: 'email', target: 'ALICE1@EXAMPLE.COM' }),
    });
    expect(dupRes.status).toBe(409);
    const dupBody = (await dupRes.json()) as { code: string };
    expect(dupBody.code).toBe('DUPLICATE_NOTIFICATION_TARGET');

    const sixthRes = await app.request('/api/me/notification-targets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({ channel: 'email', target: 'alice6@example.com' }),
    });
    expect(sixthRes.status).toBe(409);
    const sixthBody = (await sixthRes.json()) as { code: string };
    expect(sixthBody.code).toBe('NOTIFICATION_TARGET_LIMIT_REACHED');

    const listRes = await app.request('/api/me/notification-targets?channel=email', {
      headers: { Cookie: aliceCookie },
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      targets: NotificationTargetDTO[];
      maxPerChannel: number;
      emailEnabled: boolean;
    };
    expect(listBody.maxPerChannel).toBe(5);
    expect(listBody.emailEnabled).toBe(false);
    expect(listBody.targets).toHaveLength(5);
    expect(listBody.targets[0]!.target).toBe('alice2@example.com');
    expect(listBody.targets[0]!.isDefault).toBe(true);

    const patchRes = await app.request(`/api/me/notification-targets/${created[0]!.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({ label: 'Primary', isDefault: true }),
    });
    expect(patchRes.status).toBe(200);
    const patched = ((await patchRes.json()) as { target: NotificationTargetDTO }).target;
    expect(patched.label).toBe('Primary');
    expect(patched.isDefault).toBe(true);

    expect(
      (
        await app.request(`/api/me/notification-targets/${created[0]!.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: bobCookie },
          body: JSON.stringify({ label: 'Hijacked' }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request(`/api/me/notification-targets/${created[0]!.id}`, {
          method: 'DELETE',
          headers: { Cookie: bobCookie },
        })
      ).status,
    ).toBe(403);

    const bobAddRes = await app.request('/api/me/notification-targets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: bobCookie },
      body: JSON.stringify({ channel: 'email', target: 'alice1@example.com' }),
    });
    expect(bobAddRes.status).toBe(201);

    const delRes = await app.request(`/api/me/notification-targets/${created[4]!.id}`, {
      method: 'DELETE',
      headers: { Cookie: aliceCookie },
    });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ deleted: true, id: created[4]!.id });

    const sixthAfterDelete = await app.request('/api/me/notification-targets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({ channel: 'email', target: 'alice6@example.com' }),
    });
    expect(sixthAfterDelete.status).toBe(201);
  });

  test('enforces admin-only receiveAdminAlerts on POST and PATCH', async () => {
    const { app, adminCookie, aliceCookie } = await setupRuntime();

    expect(
      (
        await app.request('/api/me/notification-targets', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
          body: JSON.stringify({
            channel: 'email',
            target: 'alice@example.com',
            receiveAdminAlerts: true,
          }),
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await app.request('/api/me/notification-targets', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
          body: JSON.stringify({
            channel: 'email',
            target: 'alice@example.com',
            receiveAdminAlerts: false,
          }),
        })
      ).status,
    ).toBe(403);

    const aliceCreated = (await (
      await app.request('/api/me/notification-targets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
        body: JSON.stringify({ channel: 'email', target: 'alice@example.com' }),
      })
    ).json()) as { target: NotificationTargetDTO };

    expect(
      (
        await app.request(`/api/me/notification-targets/${aliceCreated.target.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
          body: JSON.stringify({ receiveAdminAlerts: true }),
        })
      ).status,
    ).toBe(403);

    const adminPostRes = await app.request('/api/me/notification-targets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        channel: 'email',
        target: 'admin@example.com',
        receiveAdminAlerts: true,
      }),
    });
    expect(adminPostRes.status).toBe(201);
    const adminTarget = ((await adminPostRes.json()) as { target: NotificationTargetDTO }).target;
    expect(adminTarget.receiveAdminAlerts).toBe(true);

    const adminPatchRes = await app.request(`/api/me/notification-targets/${adminTarget.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ receiveAdminAlerts: false }),
    });
    expect(adminPatchRes.status).toBe(200);
    expect(((await adminPatchRes.json()) as { target: NotificationTargetDTO }).target.receiveAdminAlerts).toBe(
      false,
    );
  });

  test('propagates emailEnabled on GET /api/me/notification-targets while keeping CRUD routes valid when disabled', async () => {
    const { app, adminCookie, aliceCookie } = await setupRuntime();

    const beforeRes = await app.request('/api/me/notification-targets', {
      headers: { Cookie: aliceCookie },
    });
    expect(beforeRes.status).toBe(200);
    expect(((await beforeRes.json()) as { emailEnabled: boolean }).emailEnabled).toBe(false);

    const addWhileDisabled = await app.request('/api/me/notification-targets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        channel: 'email',
        target: 'preconfigured@example.com',
        receiveAdminAlerts: true,
      }),
    });
    expect(addWhileDisabled.status).toBe(201);

    const enableRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        emailEnabled: true,
        emailFromAddress: 'alerts@example.com',
      }),
    });
    expect(enableRes.status).toBe(200);

    const afterEnable = await app.request('/api/me/notification-targets', {
      headers: { Cookie: aliceCookie },
    });
    expect(afterEnable.status).toBe(200);
    expect(((await afterEnable.json()) as { emailEnabled: boolean }).emailEnabled).toBe(true);

    const disableRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ emailEnabled: false }),
    });
    expect(disableRes.status).toBe(200);

    const afterDisable = await app.request('/api/me/notification-targets', {
      headers: { Cookie: aliceCookie },
    });
    expect(afterDisable.status).toBe(200);
    expect(((await afterDisable.json()) as { emailEnabled: boolean }).emailEnabled).toBe(false);
  });
});
