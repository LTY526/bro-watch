import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SESSION_COOKIE_NAME } from '../src/auth';
import { loadConfig } from '../src/config';
import type { NotificationDeliveryRow } from '../src/db';
import { createAppRuntime, type AppRuntime } from '../src/index';
import type {
  AddDownloadTaskInput,
  DownloadTaskStatus,
  DownloaderAdapter,
  GlobalDownloaderOptions,
} from '../src/services/aria2';
import type {
  NotificationAudience,
  NotificationDTO,
} from '../src/services/notifications';
import type { RequestDTO } from '../src/services/requests';

function makeMkvBuffer(size: number): Buffer {
  const buf = Buffer.alloc(size, 0x22);
  buf[0] = 0x1a;
  buf[1] = 0x45;
  buf[2] = 0xdf;
  buf[3] = 0xa3;
  return buf;
}

function extractCookie(res: Response): string {
  const header = res.headers.get('set-cookie') ?? '';
  const match = header.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`));
  if (!match?.[1]) throw new Error('Missing cookie');
  return `${SESSION_COOKIE_NAME}=${match[1]}`;
}

class MockDownloaderAdapter implements DownloaderAdapter {
  public tasks = new Map<string, DownloadTaskStatus>();
  public addedInputs: Array<{ gid: string; input: AddDownloadTaskInput }> = [];
  public failAddUri = false;
  private nextId = 1;

  async addUri(input: AddDownloadTaskInput): Promise<string> {
    if (this.failAddUri) {
      throw new Error('Upstream aria2 dispatch rejected');
    }
    const gid = `gid-${this.nextId++}`;
    this.addedInputs.push({ gid, input });
    this.tasks.set(gid, {
      gid,
      status: 'active',
      totalLength: 4096,
      completedLength: 512,
      downloadSpeed: 256,
      files: [
        {
          path: path.join(input.dir, input.out ?? 'media.mkv'),
          length: 4096,
          completedLength: 512,
          selected: true,
        },
      ],
    });
    return gid;
  }

  async tellStatus(gid: string): Promise<DownloadTaskStatus | null> {
    return this.tasks.get(gid) ?? null;
  }

  async pause(gid: string): Promise<void> {
    const task = this.tasks.get(gid);
    if (task) task.status = 'paused';
  }

  async unpause(gid: string): Promise<void> {
    const task = this.tasks.get(gid);
    if (task) task.status = 'active';
  }

  async forceRemove(gid: string): Promise<void> {
    this.tasks.delete(gid);
  }

  async changeGlobalOption(_options: GlobalDownloaderOptions): Promise<void> {}

  async ping(): Promise<{ ok: boolean; detail?: string }> {
    return { ok: true };
  }
}

describe('T03: NotificationsService, /api/notifications, saved notifyTargets, and terminal triggers', () => {
  const runtimes: AppRuntime[] = [];
  const tempDirs: string[] = [];

  afterEach(() => {
    while (runtimes.length > 0) {
      runtimes.pop()?.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  async function setupEnv(options?: {
    enabledChannels?: Set<string>;
    staticAdminTargets?: Record<string, string[]>;
  }) {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'bro-watch-notif-')));
    tempDirs.push(root);
    const configDir = path.join(root, 'config');
    const mediaRoot = path.join(root, 'media');
    mkdirSync(configDir, { recursive: true });
    mkdirSync(mediaRoot, { recursive: true });

    const adapter = new MockDownloaderAdapter();
    const enabledChannels = options?.enabledChannels ?? new Set<string>();
    const queuedCalls: Array<{
      channel: string;
      bucketKey: string;
      audience: NotificationAudience;
    }> = [];

    const runtime = createAppRuntime({
      config: loadConfig({
        CONFIG_DIR: configDir,
        MEDIA_ROOTS: mediaRoot,
      }),
      dbPath: ':memory:',
      downloaderAdapter: adapter,
      minMediaBytes: 128,
      isNotificationChannelEnabled: (channel) => enabledChannels.has(channel),
      getStaticAdminNotificationTargets: options?.staticAdminTargets
        ? (channel) => options.staticAdminTargets?.[channel] ?? []
        : undefined,
      onNotificationDeliveriesQueued: (channel, bucketKey, audience) => {
        queuedCalls.push({ channel, bucketKey, audience });
      },
    });
    runtimes.push(runtime);
    const { app } = runtime;

    const adminCookie = extractCookie(
      await app.request('/api/auth/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'AdminPassword123!' }),
      }),
    );
    const adminId = (
      runtime.db.query<{ id: number }, []>("SELECT id FROM users WHERE username = 'admin'").get()!
    ).id;

    const createAdmin2 = await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'admin2', password: 'Admin2Password123!', role: 'admin' }),
    });
    const admin2Id = ((await createAdmin2.json()) as { user: { id: number } }).user.id;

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

    const admin2Cookie = extractCookie(
      await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin2', password: 'Admin2Password123!' }),
      }),
    );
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

    return {
      runtime,
      app,
      adapter,
      mediaRoot,
      enabledChannels,
      queuedCalls,
      adminId,
      admin2Id,
      aliceId,
      bobId,
      adminCookie,
      admin2Cookie,
      aliceCookie,
      bobCookie,
    };
  }

  test('POST /api/requests validates notifyTargets strictly against caller saved targets and stores deduplicated targets atomically', async () => {
    const { runtime, app, aliceCookie, bobCookie, adminCookie } = await setupEnv();

    const enableEmailRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        emailEnabled: true,
        emailFromAddress: 'alerts@example.com',
      }),
    });
    expect(enableEmailRes.status).toBe(200);

    await app.request('/api/me/notification-targets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({ channel: 'email', target: 'alice.one@example.com', isDefault: true }),
    });
    await app.request('/api/me/notification-targets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({ channel: 'email', target: 'alice.two@example.com' }),
    });
    await app.request('/api/me/notification-targets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: bobCookie },
      body: JSON.stringify({ channel: 'email', target: 'bob.only@example.com' }),
    });

    const badRes = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt1375666',
        title: 'Inception',
        notifyTargets: [{ channel: 'email', target: 'unsaved@example.com' }],
      }),
    });
    expect(badRes.status).toBe(400);
    expect(((await badRes.json()) as { code: string }).code).toBe('INVALID_NOTIFICATION_TARGET');
    expect(
      runtime.db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM requests').get()?.count,
    ).toBe(0);

    const otherUserTargetRes = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt1375666',
        title: 'Inception',
        notifyTargets: [{ channel: 'email', target: 'bob.only@example.com' }],
      }),
    });
    expect(otherUserTargetRes.status).toBe(400);
    expect(((await otherUserTargetRes.json()) as { code: string }).code).toBe(
      'INVALID_NOTIFICATION_TARGET',
    );

    const okRes = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt1375666',
        title: 'Inception',
        notifyTargets: [
          { channel: 'email', target: 'ALICE.ONE@EXAMPLE.COM' },
          { channel: 'email', target: 'alice.one@example.com' },
          { channel: 'email', target: 'alice.two@example.com' },
        ],
      }),
    });
    expect(okRes.status).toBe(201);
    const createdBody = (await okRes.json()) as { request: RequestDTO };
    expect(createdBody.request.notifyTargets).toEqual([
      { channel: 'email', target: 'alice.one@example.com' },
      { channel: 'email', target: 'alice.two@example.com' },
    ]);

    const ownerGet = (await (
      await app.request(`/api/requests/${createdBody.request.id}`, {
        headers: { Cookie: aliceCookie },
      })
    ).json()) as { request: RequestDTO };
    expect(ownerGet.request.notifyTargets).toEqual([
      { channel: 'email', target: 'alice.one@example.com' },
      { channel: 'email', target: 'alice.two@example.com' },
    ]);

    const adminList = (await (
      await app.request('/api/requests', { headers: { Cookie: adminCookie } })
    ).json()) as { requests: RequestDTO[] };
    expect(adminList.requests[0]!.notifyTargets).toEqual([
      { channel: 'email', target: 'alice.one@example.com' },
      { channel: 'email', target: 'alice.two@example.com' },
    ]);

    const dupWithBadTarget = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt1375666',
        title: 'Inception',
        notifyTargets: [{ channel: 'email', target: 'nope@example.com' }],
      }),
    });
    expect(dupWithBadTarget.status).toBe(400);
    expect(((await dupWithBadTarget.json()) as { code: string }).code).toBe(
      'INVALID_NOTIFICATION_TARGET',
    );
  });

  test('request.created notifies admins (excluding self-requester), deduplicates targets with user_notification_targets precedence, and queues deliveries only when channel enabled', async () => {
    const enabledChannels = new Set<string>();
    const {
      runtime,
      app,
      queuedCalls,
      adminId,
      admin2Id,
      adminCookie,
      admin2Cookie,
      aliceCookie,
    } = await setupEnv({
      enabledChannels,
      staticAdminTargets: {
        email: ['OPS@EXAMPLE.COM', 'fallback@example.com'],
      },
    });

    await app.request('/api/me/notification-targets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        channel: 'email',
        target: 'ops@example.com',
        receiveAdminAlerts: true,
      }),
    });
    await app.request('/api/me/notification-targets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin2Cookie },
      body: JSON.stringify({
        channel: 'email',
        target: 'admin2@example.com',
        receiveAdminAlerts: true,
      }),
    });

    const req1 = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt0133093',
        title: 'The Matrix',
      }),
    });
    expect(req1.status).toBe(201);

    const deliveriesDisabled = runtime.db
      .query<NotificationDeliveryRow, []>('SELECT * FROM notification_deliveries')
      .all();
    expect(deliveriesDisabled).toHaveLength(0);
    expect(queuedCalls).toHaveLength(0);

    const admin1Notifs = (await (
      await app.request('/api/notifications', { headers: { Cookie: adminCookie } })
    ).json()) as { notifications: NotificationDTO[]; unreadCount: number };
    const admin2Notifs = (await (
      await app.request('/api/notifications', { headers: { Cookie: admin2Cookie } })
    ).json()) as { notifications: NotificationDTO[]; unreadCount: number };
    expect(admin1Notifs.unreadCount).toBe(1);
    expect(admin2Notifs.unreadCount).toBe(1);
    expect(admin1Notifs.notifications[0]!.category).toBe('request_created');

    enabledChannels.add('email');
    const req2 = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt0816692',
        title: 'Interstellar',
      }),
    });
    expect(req2.status).toBe(201);

    const deliveries = runtime.db
      .query<NotificationDeliveryRow, []>('SELECT * FROM notification_deliveries ORDER BY id ASC')
      .all();
    expect(deliveries).toHaveLength(3);
    expect(
      deliveries.map((d) => ({
        bucketKey: d.bucket_key,
        channel: d.channel,
        recipientUserId: d.recipient_user_id,
        target: d.target,
        hasNotifId: d.notification_id !== null,
      })),
    ).toEqual([
      {
        bucketKey: `admin:${adminId}:requests`,
        channel: 'email',
        recipientUserId: adminId,
        target: 'ops@example.com',
        hasNotifId: true,
      },
      {
        bucketKey: `admin:${admin2Id}:requests`,
        channel: 'email',
        recipientUserId: admin2Id,
        target: 'admin2@example.com',
        hasNotifId: true,
      },
      {
        bucketKey: 'admin:static:requests',
        channel: 'email',
        recipientUserId: null,
        target: 'fallback@example.com',
        hasNotifId: false,
      },
    ]);
    expect(queuedCalls).toEqual([
      { channel: 'email', bucketKey: `admin:${adminId}:requests`, audience: 'admin' },
      { channel: 'email', bucketKey: `admin:${admin2Id}:requests`, audience: 'admin' },
      { channel: 'email', bucketKey: 'admin:static:requests', audience: 'admin' },
    ]);

    queuedCalls.length = 0;
    const adminSelfReq = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt0468569',
        title: 'The Dark Knight',
      }),
    });
    expect(adminSelfReq.status).toBe(201);

    const admin1AfterSelf = (await (
      await app.request('/api/notifications', { headers: { Cookie: adminCookie } })
    ).json()) as { unreadCount: number };
    const admin2AfterSelf = (await (
      await app.request('/api/notifications', { headers: { Cookie: admin2Cookie } })
    ).json()) as { unreadCount: number };
    expect(admin1AfterSelf.unreadCount).toBe(2);
    expect(admin2AfterSelf.unreadCount).toBe(3);

    await app.request(`/api/users/${admin2Id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ role: 'user' }),
    });
    const reqAfterDemote = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt1160419',
        title: 'Dune',
      }),
    });
    expect(reqAfterDemote.status).toBe(201);

    const demotedAdminDeliveries = runtime.db
      .query<NotificationDeliveryRow, [number]>(
        'SELECT * FROM notification_deliveries WHERE recipient_user_id = ?',
      )
      .all(admin2Id);
    expect(demotedAdminDeliveries).toHaveLength(2);
  });

  test('3-episode series emits 0 user notifications while pending/downloading and exactly 1 consolidated notification on terminal settlement', async () => {
    const enabledChannels = new Set<string>(['email']);
    const {
      runtime,
      app,
      adapter,
      mediaRoot,
      queuedCalls,
      aliceId,
      adminCookie,
      aliceCookie,
    } = await setupEnv({ enabledChannels });

    const enableEmailRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        emailEnabled: true,
        emailFromAddress: 'alerts@example.com',
      }),
    });
    expect(enableEmailRes.status).toBe(200);

    await app.request('/api/me/notification-targets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({ channel: 'email', target: 'alice@example.com', isDefault: true }),
    });

    const createRes = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({
        mediaType: 'series',
        imdbId: 'tt11280740',
        title: 'Severance',
        year: '2022',
        episodes: [
          { season: 1, episode: 1, episodeTitle: 'Good News About Hell' },
          { season: 1, episode: 2, episodeTitle: 'Half Loop' },
          { season: 1, episode: 3, episodeTitle: 'In Perpetuity' },
        ],
        notifyTargets: [{ channel: 'email', target: 'alice@example.com' }],
      }),
    });
    expect(createRes.status).toBe(201);
    const req = ((await createRes.json()) as { request: RequestDTO }).request;
    queuedCalls.length = 0;

    const fulfillRes = await app.request(`/api/requests/${req.id}/fulfill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        expectedVersion: req.version,
        dispositions: req.items.map((item, idx) => ({
          requestItemId: item.id,
          action: 'download',
          stream: {
            url: `https://cdn.example.invalid/sev-e0${idx + 1}.mkv`,
            originalFilename: `sev-e0${idx + 1}.mkv`,
          },
          destination: { dir: mediaRoot, useJellyfinNaming: true },
        })),
      }),
    });
    expect(fulfillRes.status).toBe(200);

    const getAliceNotifs = async () =>
      (await (
        await app.request('/api/notifications', { headers: { Cookie: aliceCookie } })
      ).json()) as { notifications: NotificationDTO[]; unreadCount: number };

    expect((await getAliceNotifs()).notifications).toHaveLength(0);

    for (const idx of [0, 1]) {
      const entry = adapter.addedInputs[idx]!;
      writeFileSync(
        path.join(entry.input.dir, entry.input.out ?? `ep${idx + 1}.mkv`),
        makeMkvBuffer(512),
      );
      adapter.tasks.get(entry.gid)!.status = 'complete';
    }
    await runtime.downloadManager.pollOnce();
    expect((await getAliceNotifs()).notifications).toHaveLength(0);

    const ep3Entry = adapter.addedInputs[2]!;
    adapter.tasks.get(ep3Entry.gid)!.status = 'error';
    adapter.tasks.get(ep3Entry.gid)!.errorMessage = 'The response status is not successful. status=404';
    await runtime.downloadManager.pollOnce();

    const afterSettle = await getAliceNotifs();
    expect(afterSettle.notifications).toHaveLength(1);
    expect(afterSettle.unreadCount).toBe(1);
    expect(afterSettle.notifications[0]!.category).toBe('request_resolved');
    expect(afterSettle.notifications[0]!.title).toContain('Severance');
    expect(afterSettle.notifications[0]!.body).toContain('2 available');
    expect(afterSettle.notifications[0]!.body).toContain('1 failed');
    expect(afterSettle.notifications[0]!.metadata.status).toBe('partial');

    const userDeliveries = runtime.db
      .query<NotificationDeliveryRow, [number]>(
        "SELECT * FROM notification_deliveries WHERE recipient_user_id = ? AND event_type = 'request_resolved'",
      )
      .all(aliceId);
    expect(userDeliveries).toHaveLength(1);
    expect(userDeliveries[0]!.bucket_key).toBe(`user:${aliceId}`);
    expect(userDeliveries[0]!.notification_id).toBe(afterSettle.notifications[0]!.id);
    expect(queuedCalls).toContainEqual({
      channel: 'email',
      bucketKey: `user:${aliceId}`,
      audience: 'user',
    });

    const ep3ItemId = req.items[2]!.id;
    const extRes = await app.request(`/api/requests/${req.id}/fulfill-external`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ requestItemIds: [ep3ItemId], note: 'Added manually' }),
    });
    expect(extRes.status).toBe(200);

    const afterAvailable = await getAliceNotifs();
    expect(afterAvailable.notifications).toHaveLength(2);
    expect(afterAvailable.notifications[0]!.metadata.status).toBe('available');
    expect(afterAvailable.notifications[0]!.body).toContain('Added manually');
  });

  test('handles partial pending->settled, failed->declined, declined->available, admin cancel vs self-cancel, and post-dispatch failure without double-emit', async () => {
    const { runtime, app, adapter, mediaRoot, adminCookie, aliceCookie } = await setupEnv();

    const resolvedEvents: Array<{ requestId: number; status: string; creditRefunded: boolean }> = [];
    runtime.eventBus.on('request.resolved', (evt) => {
      resolvedEvents.push({
        requestId: evt.requestId,
        status: evt.status,
        creditRefunded: evt.creditRefunded,
      });
    });

    const req1 = (
      (await (
        await app.request('/api/requests', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
          body: JSON.stringify({
            mediaType: 'movie',
            imdbId: 'tt0111161',
            title: 'The Shawshank Redemption',
          }),
        })
      ).json()) as { request: RequestDTO }
    ).request;

    adapter.failAddUri = true;
    const dispatchFailRes = await app.request(`/api/requests/${req1.id}/fulfill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        expectedVersion: req1.version,
        dispositions: [
          {
            requestItemId: req1.items[0]!.id,
            action: 'download',
            stream: { url: 'https://cdn.example.invalid/shawshank.mkv' },
            destination: { dir: mediaRoot },
          },
        ],
      }),
    });
    expect(dispatchFailRes.status).toBe(200);
    adapter.failAddUri = false;

    expect(resolvedEvents).toEqual([
      { requestId: req1.id, status: 'failed', creditRefunded: false },
    ]);

    const declineRes = await app.request(`/api/requests/${req1.id}/decline`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ reason: 'No healthy sources' }),
    });
    expect(declineRes.status).toBe(200);

    expect(resolvedEvents).toEqual([
      { requestId: req1.id, status: 'failed', creditRefunded: false },
      { requestId: req1.id, status: 'declined', creditRefunded: true },
    ]);

    const aliceNotifsAfterDecline = (await (
      await app.request('/api/notifications', { headers: { Cookie: aliceCookie } })
    ).json()) as { notifications: NotificationDTO[] };
    expect(aliceNotifsAfterDecline.notifications[0]!.body).toContain('No healthy sources');
    expect(aliceNotifsAfterDecline.notifications[0]!.body).toContain('1 credit was refunded.');

    const reopenExtRes = await app.request(`/api/requests/${req1.id}/fulfill-external`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ note: 'Found remux' }),
    });
    expect(reopenExtRes.status).toBe(200);
    expect(resolvedEvents).toHaveLength(3);
    expect(resolvedEvents[2]).toEqual({
      requestId: req1.id,
      status: 'available',
      creditRefunded: false,
    });

    const req2 = (
      (await (
        await app.request('/api/requests', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
          body: JSON.stringify({
            mediaType: 'movie',
            imdbId: 'tt0068646',
            title: 'The Godfather',
          }),
        })
      ).json()) as { request: RequestDTO }
    ).request;
    const selfCancelRes = await app.request(`/api/requests/${req2.id}`, {
      method: 'DELETE',
      headers: { Cookie: aliceCookie },
    });
    expect(selfCancelRes.status).toBe(200);
    expect(resolvedEvents).toHaveLength(3);

    const req3 = (
      (await (
        await app.request('/api/requests', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
          body: JSON.stringify({
            mediaType: 'movie',
            imdbId: 'tt0071562',
            title: 'The Godfather Part II',
          }),
        })
      ).json()) as { request: RequestDTO }
    ).request;
    const adminCancelRes = await app.request(`/api/requests/${req3.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    expect(adminCancelRes.status).toBe(200);
    expect(resolvedEvents).toHaveLength(4);
    expect(resolvedEvents[3]).toEqual({
      requestId: req3.id,
      status: 'cancelled',
      creditRefunded: true,
    });

    const req4 = (
      (await (
        await app.request('/api/requests', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
          body: JSON.stringify({
            mediaType: 'series',
            imdbId: 'tt0944947',
            title: 'Game of Thrones',
            episodes: [
              { season: 1, episode: 1 },
              { season: 1, episode: 2 },
            ],
          }),
        })
      ).json()) as { request: RequestDTO }
    ).request;

    const partialRes1 = await app.request(`/api/requests/${req4.id}/fulfill-external`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ requestItemIds: [req4.items[0]!.id] }),
    });
    expect(partialRes1.status).toBe(200);
    expect(resolvedEvents).toHaveLength(4);

    const partialRes2 = await app.request(`/api/requests/${req4.id}/decline`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ requestItemIds: [req4.items[1]!.id], reason: 'Episode missing' }),
    });
    expect(partialRes2.status).toBe(200);
    expect(resolvedEvents).toHaveLength(5);
    expect(resolvedEvents[4]).toEqual({
      requestId: req4.id,
      status: 'partial',
      creditRefunded: false,
    });
  });

  test('/api/notifications enforces strict owner isolation, pagination, read, and read-all', async () => {
    const { app, adminCookie, aliceCookie, bobCookie } = await setupEnv();

    expect((await app.request('/api/notifications')).status).toBe(401);

    const aliceReq1 = (
      (await (
        await app.request('/api/requests', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
          body: JSON.stringify({ mediaType: 'movie', imdbId: 'tt0109830', title: 'Forrest Gump' }),
        })
      ).json()) as { request: RequestDTO }
    ).request;
    const aliceReq2 = (
      (await (
        await app.request('/api/requests', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
          body: JSON.stringify({ mediaType: 'movie', imdbId: 'tt0120737', title: 'LOTR' }),
        })
      ).json()) as { request: RequestDTO }
    ).request;
    const bobReq = (
      (await (
        await app.request('/api/requests', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: bobCookie },
          body: JSON.stringify({ mediaType: 'movie', imdbId: 'tt0167260', title: 'Return of the King' }),
        })
      ).json()) as { request: RequestDTO }
    ).request;

    await app.request(`/api/requests/${aliceReq1.id}/fulfill-external`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({}),
    });
    await app.request(`/api/requests/${aliceReq2.id}/fulfill-external`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({}),
    });
    await app.request(`/api/requests/${bobReq.id}/fulfill-external`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({}),
    });

    const page1 = (await (
      await app.request('/api/notifications?page=1&pageSize=1', {
        headers: { Cookie: aliceCookie },
      })
    ).json()) as {
      notifications: NotificationDTO[];
      unreadCount: number;
      pagination: { page: number; pageSize: number; total: number; totalPages: number };
    };
    expect(page1.notifications).toHaveLength(1);
    expect(page1.unreadCount).toBe(2);
    expect(page1.pagination).toEqual({ page: 1, pageSize: 1, total: 2, totalPages: 2 });

    const aliceNotifId = page1.notifications[0]!.id;

    expect(
      (
        await app.request(`/api/notifications/${aliceNotifId}/read`, {
          method: 'POST',
          headers: { Cookie: bobCookie },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request(`/api/notifications/${aliceNotifId}/read`, {
          method: 'POST',
          headers: { Cookie: adminCookie },
        })
      ).status,
    ).toBe(403);

    const readRes = await app.request(`/api/notifications/${aliceNotifId}/read`, {
      method: 'POST',
      headers: { Cookie: aliceCookie },
    });
    expect(readRes.status).toBe(200);
    const readBody = (await readRes.json()) as {
      notification: NotificationDTO;
      unreadCount: number;
    };
    expect(readBody.notification.readAt).toBeGreaterThan(0);
    expect(readBody.unreadCount).toBe(1);

    const unreadList = (await (
      await app.request('/api/notifications?unreadOnly=true', {
        headers: { Cookie: aliceCookie },
      })
    ).json()) as { notifications: NotificationDTO[]; unreadCount: number };
    expect(unreadList.notifications).toHaveLength(1);
    expect(unreadList.unreadCount).toBe(1);

    const readAllRes = await app.request('/api/notifications/read-all', {
      method: 'POST',
      headers: { Cookie: aliceCookie },
    });
    expect(readAllRes.status).toBe(200);
    const readAllBody = (await readAllRes.json()) as { markedCount: number; unreadCount: number };
    expect(readAllBody.markedCount).toBe(1);
    expect(readAllBody.unreadCount).toBe(0);

    const bobList = (await (
      await app.request('/api/notifications', { headers: { Cookie: bobCookie } })
    ).json()) as { notifications: NotificationDTO[]; unreadCount: number };
    expect(bobList.unreadCount).toBe(1);
  });

  test('T21: suppresses request.created and request.resolved notifications for origin=direct requests including multi-admin cancellation', async () => {
    const { runtime, app, mediaRoot, adminId, adminCookie, admin2Cookie } = await setupEnv({
      enabledChannels: new Set(['email']),
      staticAdminTargets: { email: ['ops@example.com'] },
    });
    const { db, eventBus } = runtime;
    const resolvedEvents: unknown[] = [];
    eventBus.on('request.resolved', (evt) => {
      resolvedEvents.push(evt);
    });

    // Create a direct download as admin1
    const dlRes = await app.request('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt6000001',
        title: 'Direct Quiet Film',
        year: '2025',
        sourceUrl: 'https://cdn.example.invalid/quiet.mkv',
        destinationBaseDir: mediaRoot,
        originalFilename: 'quiet.mkv',
      }),
    });
    expect(dlRes.status).toBe(201);
    const { request: directReq } = (await dlRes.json()) as {
      request?: { id: number; origin?: string };
    };
    expect(directReq).toBeDefined();
    expect(directReq!.origin).toBe('direct');

    // Admin 2 cancels Admin 1's direct request -> MUST suppress request.resolved notification!
    const cancelRes = await app.request(`/api/requests/${directReq!.id}`, {
      method: 'DELETE',
      headers: { Cookie: admin2Cookie },
    });
    expect(cancelRes.status).toBe(200);
    expect(resolvedEvents).toHaveLength(0);

    const admin1Notifs = db
      .query<{ id: number }, [number]>('SELECT id FROM notifications WHERE user_id = ?')
      .all(adminId);
    expect(admin1Notifs).toHaveLength(0);
    const deliveries = db
      .query<{ id: number }, []>('SELECT id FROM notification_deliveries')
      .all();
    expect(deliveries).toHaveLength(0);
  });
});
