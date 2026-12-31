import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SESSION_COOKIE_NAME } from '../src/auth';
import { loadConfig } from '../src/config';
import type { EventJobRow, NotificationDeliveryRow } from '../src/db';
import { createAppRuntime, type AppRuntime } from '../src/index';
import type {
  AddDownloadTaskInput,
  DownloadTaskStatus,
  DownloaderAdapter,
  GlobalDownloaderOptions,
} from '../src/services/aria2';
import {
  buildDigestDedupeKey,
  NOTIFICATION_DIGEST_EVENT,
} from '../src/services/notification-digest';
import type {
  DeliveryContext,
  DigestDeliveryItem,
  EmailMessage,
  IEmailProvider,
  INotifier,
} from '../src/services/notifiers/types';
import { getNextDailyOccurrenceMs } from '../src/services/timezone';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

class MockDownloaderAdapter implements DownloaderAdapter {
  public tasks = new Map<string, DownloadTaskStatus>();
  private nextId = 1;

  async addUri(input: AddDownloadTaskInput): Promise<string> {
    const gid = `gid-${this.nextId++}`;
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
  async pause(): Promise<void> {}
  async unpause(): Promise<void> {}
  async forceRemove(gid: string): Promise<void> {
    this.tasks.delete(gid);
  }
  async changeGlobalOption(_options: GlobalDownloaderOptions): Promise<void> {}
  async ping(): Promise<{ ok: boolean; detail?: string }> {
    return { ok: true };
  }
}

function extractCookie(res: Response): string {
  const header = res.headers.get('set-cookie') ?? '';
  const match = header.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`));
  if (!match?.[1]) throw new Error('Missing session cookie');
  return `${SESSION_COOKIE_NAME}=${match[1]}`;
}

describe('T04: NotificationDigestService, DST scheduling, suppression, captured-ID commits, and multi-channel dispatch', () => {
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

  async function setupDigestEnv(options?: {
    initialNow?: number;
    onSendEmail?: (message: EmailMessage) => Promise<void> | void;
  }) {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'bro-watch-digest-')));
    tempDirs.push(root);
    const configDir = path.join(root, 'config');
    const mediaRoot = path.join(root, 'media');
    mkdirSync(configDir, { recursive: true });
    mkdirSync(mediaRoot, { recursive: true });

    let clock = options?.initialNow ?? Date.UTC(2026, 5, 15, 12, 0, 0);
    const sentEmails: EmailMessage[] = [];
    const adapter = new MockDownloaderAdapter();

    const fakeProvider: IEmailProvider = {
      providerId: 'resend',
      send: async (message) => {
        if (options?.onSendEmail) {
          await options.onSendEmail(message);
        }
        sentEmails.push(message);
      },
    };

    const runtime = createAppRuntime({
      config: loadConfig({
        CONFIG_DIR: configDir,
        MEDIA_ROOTS: mediaRoot,
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
      }),
      dbPath: ':memory:',
      downloaderAdapter: adapter,
      emailProviderFactory: () => fakeProvider,
      digestNow: () => clock,
    });
    runtimes.push(runtime);
    const { app, db } = runtime;

    const adminCookie = extractCookie(
      await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'AdminPassword123!' }),
      }),
    );
    const adminId = db
      .query<{ id: number }, []>("SELECT id FROM users WHERE username = 'admin'")
      .get()!.id;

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

    const createAlice = await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'alice', password: 'AlicePassword123!', role: 'user' }),
    });
    const aliceId = ((await createAlice.json()) as { user: { id: number } }).user.id;
    const aliceCookie = extractCookie(
      await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'alice', password: 'AlicePassword123!' }),
      }),
    );

    return {
      runtime,
      app,
      db,
      adapter,
      mediaRoot,
      sentEmails,
      adminId,
      admin2Id,
      aliceId,
      adminCookie,
      admin2Cookie,
      aliceCookie,
      getNow: () => clock,
      setNow: (next: number) => {
        clock = next;
      },
      advanceBy: (ms: number) => {
        clock += ms;
      },
    };
  }

  test('trailing debounce coalesces 5 requests into one job and enforces maxWaitMinutes by preserving firstEnqueuedAt', async () => {
    const env = await setupDigestEnv({ initialNow: 1_700_000_000_000 });
    const { app, db, runtime, adminCookie, aliceCookie, sentEmails } = env;

    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        emailEnabled: true,
        emailFromAddress: 'alerts@example.com',
        resendApiKey: 're_digest_secret_001',
        adminDigest: { mode: 'debounce', debounceMinutes: 5, maxWaitMinutes: 10 },
      }),
    });

    await app.request('/api/me/notification-targets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        channel: 'email',
        target: 'admin@example.com',
        receiveAdminAlerts: true,
      }),
    });

    const t0 = env.getNow();
    for (let i = 0; i < 5; i++) {
      env.setNow(t0 + i * 2 * MINUTE);
      const res = await app.request('/api/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
        body: JSON.stringify({
          mediaType: 'movie',
          imdbId: `tt100000${i}`,
          title: `Movie ${i + 1}`,
        }),
      });
      expect(res.status).toBe(201);
    }

    const expectedDedupeKey = buildDigestDedupeKey('email', `admin:${env.adminId}:requests`);
    const jobs = db
      .query<EventJobRow, [string]>('SELECT * FROM event_jobs WHERE dedupe_key = ?')
      .all(expectedDedupeKey);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.next_run_at).toBe(t0 + 10 * MINUTE);
    expect(JSON.parse(jobs[0]!.payload_json).firstEnqueuedAt).toBe(t0);

    env.setNow(t0 + 9 * MINUTE);
    expect(await runtime.outboxWorker.drain()).toBe(0);
    expect(sentEmails).toHaveLength(0);

    env.setNow(t0 + 10 * MINUTE);
    expect(await runtime.outboxWorker.drain()).toBe(1);
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]!.to).toBe('admin@example.com');
    expect(sentEmails[0]!.subject).toContain('5 new media requests');
    expect(sentEmails[0]!.text).toContain('Movie 1');
    expect(sentEmails[0]!.text).toContain('Movie 5');

    const deliveryRows = db
      .query<NotificationDeliveryRow, []>('SELECT * FROM notification_deliveries')
      .all();
    expect(deliveryRows).toHaveLength(5);
    expect(deliveryRows.every((r) => r.status === 'sent' && r.sent_at === t0 + 10 * MINUTE)).toBe(
      true,
    );
  });

  test('interval and DST-safe daily scheduling handle America/New_York spring-forward and fall-back cleanly', async () => {
    const beforeSpringGap = Date.UTC(2026, 2, 8, 6, 30, 0);
    const springNext = getNextDailyOccurrenceMs(beforeSpringGap, 'America/New_York', '02:30');
    expect(springNext).toBe(Date.UTC(2026, 2, 8, 7, 0, 0));

    const afterSpringGap = getNextDailyOccurrenceMs(springNext, 'America/New_York', '02:30');
    expect(afterSpringGap).toBe(Date.UTC(2026, 2, 9, 6, 30, 0));

    const fallFirstPassBefore = Date.UTC(2026, 10, 1, 5, 15, 0);
    const fallFirstTarget = getNextDailyOccurrenceMs(
      fallFirstPassBefore,
      'America/New_York',
      '01:30',
    );
    expect(fallFirstTarget).toBe(Date.UTC(2026, 10, 1, 5, 30, 0));

    const fallSecondPassBefore = Date.UTC(2026, 10, 1, 6, 15, 0);
    const fallAfterAlreadyFired = getNextDailyOccurrenceMs(
      fallSecondPassBefore,
      'America/New_York',
      '01:30',
    );
    expect(fallAfterAlreadyFired).toBe(Date.UTC(2026, 10, 2, 6, 30, 0));

    const t0 = Date.UTC(2026, 5, 15, 12, 0, 0);
    const env = await setupDigestEnv({ initialNow: t0 });
    const { app, db, runtime, adminCookie } = env;

    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        emailEnabled: true,
        emailFromAddress: 'alerts@example.com',
        resendApiKey: 're_interval_secret_001',
        serverTimezone: 'UTC',
        adminDigest: { mode: 'interval', intervalHours: 4 },
        userDigest: { mode: 'daily', dailyTime: '15:00' },
      }),
    });

    const job1 = runtime.notificationDigestService.scheduleBucket(
      'email',
      'admin:1:requests',
      'admin',
      t0,
    );
    expect(job1.next_run_at).toBe(t0 + 4 * HOUR);

    const job1Second = runtime.notificationDigestService.scheduleBucket(
      'email',
      'admin:1:requests',
      'admin',
      t0 + 1 * HOUR,
    );
    expect(job1Second.id).toBe(job1.id);
    expect(job1Second.next_run_at).toBe(t0 + 4 * HOUR);

    const userJob = runtime.notificationDigestService.scheduleBucket('email', 'user:3', 'user', t0);
    expect(userJob.next_run_at).toBe(Date.UTC(2026, 5, 15, 15, 0, 0));

    env.setNow(t0 + 1 * HOUR);
    const updateAdminRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        adminDigest: { intervalHours: 2 },
      }),
    });
    expect(updateAdminRes.status).toBe(200);

    const updatedAdminJob = db
      .query<EventJobRow, [number]>('SELECT * FROM event_jobs WHERE id = ?')
      .get(job1.id)!;
    const unchangedUserJob = db
      .query<EventJobRow, [number]>('SELECT * FROM event_jobs WHERE id = ?')
      .get(userJob.id)!;
    expect(updatedAdminJob.next_run_at).toBe(t0 + 2 * HOUR);
    expect(unchangedUserJob.next_run_at).toBe(Date.UTC(2026, 5, 15, 15, 0, 0));

    const updateTzRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ serverTimezone: 'America/New_York' }),
    });
    expect(updateTzRes.status).toBe(200);

    const recalculatedUserJob = db
      .query<EventJobRow, [number]>('SELECT * FROM event_jobs WHERE id = ?')
      .get(userJob.id)!;
    expect(recalculatedUserJob.next_run_at).toBe(Date.UTC(2026, 5, 15, 19, 0, 0));
  });

  test('suppresses deliveries when read in-app (including static admin fallback), when request is cancelled/acted/deleted, and when download recovers', async () => {
    const t0 = Date.UTC(2026, 5, 15, 12, 0, 0);
    const env = await setupDigestEnv({ initialNow: t0 });
    const { app, db, runtime, adminCookie, admin2Cookie, aliceCookie, sentEmails } = env;

    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        emailEnabled: true,
        emailFromAddress: 'alerts@example.com',
        resendApiKey: 're_suppress_secret_001',
        adminEmailRecipients: ['static-ops@example.com'],
        adminDigest: { mode: 'debounce', debounceMinutes: 5, maxWaitMinutes: 10 },
        userDigest: { mode: 'debounce', debounceMinutes: 5, maxWaitMinutes: 10 },
        suppressEmailIfReadInApp: true,
        notifyAdminOnDownloadFailed: true,
      }),
    });

    await app.request('/api/me/notification-targets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        channel: 'email',
        target: 'admin1@example.com',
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
    await app.request('/api/me/notification-targets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({
        channel: 'email',
        target: 'alice@example.com',
        isDefault: true,
      }),
    });

    const req1Res = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt2000001',
        title: 'Read Suppression Movie',
        notifyTargets: [{ channel: 'email', target: 'alice@example.com' }],
      }),
    });
    expect(req1Res.status).toBe(201);
    const req1Id = ((await req1Res.json()) as { request: { id: number } }).request.id;

    const req2Res = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt2000002',
        title: 'Cancelled Movie',
      }),
    });
    expect(req2Res.status).toBe(201);
    const req2Id = ((await req2Res.json()) as { request: { id: number } }).request.id;

    const req3Res = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt2000003',
        title: 'Declined Movie',
        notifyTargets: [{ channel: 'email', target: 'alice@example.com' }],
      }),
    });
    expect(req3Res.status).toBe(201);
    const req3Id = ((await req3Res.json()) as { request: { id: number } }).request.id;

    const req4Res = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt2000004',
        title: 'Deleted Movie',
      }),
    });
    expect(req4Res.status).toBe(201);
    const req4Id = ((await req4Res.json()) as { request: { id: number } }).request.id;

    db.query('DELETE FROM requests WHERE id = ?').run(req4Id);

    env.setNow(t0 + 2 * MINUTE);
    const admin1NotifsRes = await app.request('/api/notifications', {
      headers: { Cookie: adminCookie },
    });
    const admin1Notifs = (
      (await admin1NotifsRes.json()) as {
        notifications: Array<{ id: number; requestId: number | null }>;
      }
    ).notifications;
    const req1Notif = admin1Notifs.find((n) => n.requestId === req1Id)!;
    const readReq1Res = await app.request(`/api/notifications/${req1Notif.id}/read`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    expect(readReq1Res.status).toBe(200);

    const cancelReq2Res = await app.request(`/api/requests/${req2Id}`, {
      method: 'DELETE',
      headers: { Cookie: aliceCookie },
    });
    expect(cancelReq2Res.status).toBe(200);

    const req3Detail = (
      (await (
        await app.request(`/api/requests/${req3Id}`, { headers: { Cookie: adminCookie } })
      ).json()) as { request: { version: number; items: Array<{ id: number }> } }
    ).request;
    const declineRes = await app.request(`/api/requests/${req3Id}/fulfill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        expectedVersion: req3Detail.version,
        dispositions: [
          { requestItemId: req3Detail.items[0]!.id, action: 'decline', reason: 'Not available' },
        ],
      }),
    });
    expect(declineRes.status).toBe(200);

    const readAllAliceRes = await app.request('/api/notifications/read-all', {
      method: 'POST',
      headers: { Cookie: aliceCookie },
    });
    expect(readAllAliceRes.status).toBe(200);

    const dlInsert = db
      .query(
        `INSERT INTO downloads (
           request_id, request_item_id, media_type, imdb_id, title, season_key, episode_key,
           status, destination_root, destination_path, staging_dir, created_at, updated_at
         ) VALUES (NULL, NULL, 'movie', 'tt3000001', 'Flaky Download', -1, -1,
           'failed', ?, ?, ?, ?, ?)`,
      )
      .run(
        env.mediaRoot,
        path.join(env.mediaRoot, 'Flaky.mkv'),
        path.join(env.mediaRoot, '.staging'),
        env.getNow(),
        env.getNow(),
      );
    const failedDlId = Number(dlInsert.lastInsertRowid);
    runtime.eventBus.emit('download.failed', {
      downloadId: failedDlId,
      error: 'Transient network timeout',
    });

    db.query("UPDATE downloads SET status = 'queued' WHERE id = ?").run(failedDlId);

    env.setNow(t0 + 15 * MINUTE);
    await runtime.outboxWorker.drain();

    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]!.to).toBe('admin2@example.com');
    expect(sentEmails[0]!.text).toContain('Read Suppression Movie');
    expect(sentEmails[0]!.text).not.toContain('Cancelled Movie');
    expect(sentEmails[0]!.text).not.toContain('Declined Movie');
    expect(sentEmails[0]!.text).not.toContain('Deleted Movie');
    expect(sentEmails[0]!.text).not.toContain('Flaky Download');

    const deliveries = db
      .query<NotificationDeliveryRow, []>('SELECT * FROM notification_deliveries ORDER BY id ASC')
      .all();

    const staticReq1 = deliveries.find(
      (d) => d.bucket_key === 'admin:static:requests' && d.request_id === req1Id,
    )!;
    expect(staticReq1.status).toBe('suppressed');
    expect(staticReq1.suppression_reason).toBe('read_in_app');

    const admin1Req1 = deliveries.find(
      (d) => d.bucket_key === `admin:${env.adminId}:requests` && d.request_id === req1Id,
    )!;
    expect(admin1Req1.status).toBe('suppressed');
    expect(admin1Req1.suppression_reason).toBe('read_in_app');

    const req2Admin = deliveries.find(
      (d) => d.bucket_key === `admin:${env.admin2Id}:requests` && d.request_id === req2Id,
    )!;
    expect(req2Admin.status).toBe('suppressed');
    expect(req2Admin.suppression_reason).toBe('request_cancelled');

    const req3Admin = deliveries.find(
      (d) => d.bucket_key === `admin:${env.admin2Id}:requests` && d.request_id === req3Id,
    )!;
    expect(req3Admin.status).toBe('suppressed');
    expect(req3Admin.suppression_reason).toBe('request_acted');

    const aliceReq3 = deliveries.find(
      (d) => d.bucket_key === `user:${env.aliceId}` && d.request_id === req3Id,
    )!;
    expect(aliceReq3.status).toBe('suppressed');
    expect(aliceReq3.suppression_reason).toBe('read_in_app');

    const deletedDeliveries = deliveries.filter(
      (d) => d.event_type === 'request_created' && d.request_id === null,
    );
    expect(deletedDeliveries.length).toBeGreaterThan(0);
    expect(
      deletedDeliveries.every(
        (d) => d.status === 'suppressed' && d.suppression_reason === 'request_cancelled',
      ),
    ).toBe(true);

    const dlDeliveries = deliveries.filter((d) => d.event_type === 'download_failed');
    expect(dlDeliveries.length).toBeGreaterThan(0);
    expect(
      dlDeliveries.every(
        (d) => d.status === 'suppressed' && d.suppression_reason === 'download_recovered',
      ),
    ).toBe(true);
  });

  test('commits sent rows strictly by captured IDs per target, preserves concurrent inserts, and retries only failed targets', async () => {
    const t0 = Date.UTC(2026, 5, 15, 12, 0, 0);
    const secretKey = 're_outbox_leak_guard_secret_555';
    let failTarget2 = true;
    let injectedConcurrent = false;
    let target2Attempt1IdempotencyKey: string | undefined;
    let target2Attempt2IdempotencyKey: string | undefined;
    const callLog: Array<{ to: string; idempotencyKey?: string }> = [];

    let dbRef: AppRuntime['db'] | null = null;
    let aliceIdRef = 0;

    const env = await setupDigestEnv({
      initialNow: t0,
      onSendEmail: async (message) => {
        callLog.push({ to: message.to, idempotencyKey: message.idempotencyKey });
        if (message.to === 'first@example.com' && !injectedConcurrent && dbRef) {
          injectedConcurrent = true;
          dbRef
            .query(
              `INSERT INTO notification_deliveries (
                 bucket_key, channel, recipient_user_id, target, notification_id, request_id,
                 event_type, payload_json, status, suppression_reason, created_at, sent_at
               ) VALUES (?, 'email', ?, 'first@example.com', NULL, NULL, 'request_resolved', ?, 'pending', NULL, ?, NULL)`,
            )
            .run(
              `user:${aliceIdRef}`,
              aliceIdRef,
              JSON.stringify({ title: 'Concurrent Movie', status: 'available' }),
              t0 + 1000,
            );
        }
        if (message.to === 'second@example.com') {
          if (failTarget2) {
            target2Attempt1IdempotencyKey = message.idempotencyKey;
            throw new Error(`SMTP hiccup exposing ${secretKey}`);
          }
          target2Attempt2IdempotencyKey = message.idempotencyKey;
        }
      },
    });
    dbRef = env.db;
    aliceIdRef = env.aliceId;

    const { app, db, runtime, adminCookie, aliceCookie } = env;

    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        emailEnabled: true,
        emailFromAddress: 'alerts@example.com',
        resendApiKey: secretKey,
        userDigest: { mode: 'debounce', debounceMinutes: 0, maxWaitMinutes: 0 },
      }),
    });

    await app.request('/api/me/notification-targets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({ channel: 'email', target: 'first@example.com' }),
    });
    await app.request('/api/me/notification-targets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({ channel: 'email', target: 'second@example.com' }),
    });

    const reqRes = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt4000001',
        title: 'Multi Target Movie',
        notifyTargets: [
          { channel: 'email', target: 'first@example.com' },
          { channel: 'email', target: 'second@example.com' },
        ],
      }),
    });
    const reqId = ((await reqRes.json()) as { request: { id: number } }).request.id;
    const reqDetail = (
      (await (
        await app.request(`/api/requests/${reqId}`, { headers: { Cookie: adminCookie } })
      ).json()) as { request: { version: number; items: Array<{ id: number }> } }
    ).request;

    const fulfillRes = await app.request(`/api/requests/${reqId}/fulfill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        expectedVersion: reqDetail.version,
        dispositions: [{ requestItemId: reqDetail.items[0]!.id, action: 'external' }],
      }),
    });
    expect(fulfillRes.status).toBe(200);

    expect(await runtime.outboxWorker.processNext()).toBe(true);

    const rowsAfterAttempt1 = db
      .query<NotificationDeliveryRow, [string]>(
        'SELECT * FROM notification_deliveries WHERE bucket_key = ? ORDER BY id ASC',
      )
      .all(`user:${env.aliceId}`);
    expect(rowsAfterAttempt1).toHaveLength(3);
    expect(rowsAfterAttempt1[0]!.target).toBe('first@example.com');
    expect(rowsAfterAttempt1[0]!.status).toBe('sent');
    expect(rowsAfterAttempt1[1]!.target).toBe('second@example.com');
    expect(rowsAfterAttempt1[1]!.status).toBe('pending');
    expect(rowsAfterAttempt1[2]!.target).toBe('first@example.com');
    expect(rowsAfterAttempt1[2]!.status).toBe('pending');

    const failedJob = db
      .query<EventJobRow, [string]>('SELECT * FROM event_jobs WHERE event_type = ?')
      .get(NOTIFICATION_DIGEST_EVENT)!;
    expect(failedJob.status).toBe('failed');
    expect(failedJob.last_error).not.toContain(secretKey);
    expect(failedJob.last_error).toContain('[REDACTED]');

    const concurrentRowId = rowsAfterAttempt1[2]!.id;
    db.query('DELETE FROM notification_deliveries WHERE id = ?').run(concurrentRowId);

    failTarget2 = false;
    env.setNow(failedJob.next_run_at);
    expect(await runtime.outboxWorker.processNext()).toBe(true);

    const target1Calls = callLog.filter((c) => c.to === 'first@example.com');
    const target2Calls = callLog.filter((c) => c.to === 'second@example.com');
    expect(target1Calls).toHaveLength(1);
    expect(target2Calls).toHaveLength(2);
    expect(target2Attempt1IdempotencyKey).toBeDefined();
    expect(target2Attempt2IdempotencyKey).toBe(target2Attempt1IdempotencyKey);

    const rowsAfterAttempt2 = db
      .query<NotificationDeliveryRow, [string]>(
        'SELECT * FROM notification_deliveries WHERE bucket_key = ? ORDER BY id ASC',
      )
      .all(`user:${env.aliceId}`);
    expect(rowsAfterAttempt2.every((r) => r.status === 'sent')).toBe(true);
  });

  test('NotifierRegistry dispatches a second mock channel alongside EmailNotifier with isolated dedupe_key buckets and independent failure retries', async () => {
    const t0 = Date.UTC(2026, 5, 15, 12, 0, 0);
    let failEmail = true;
    const webhookDeliveries: Array<{
      target: string;
      items: readonly DigestDeliveryItem[];
      ctx: DeliveryContext;
    }> = [];

    const env = await setupDigestEnv({
      initialNow: t0,
      onSendEmail: async () => {
        if (failEmail) {
          throw new Error('Simulated email transport outage');
        }
      },
    });
    const { app, db, runtime, adminCookie, sentEmails } = env;

    const mockWebhookNotifier: INotifier = {
      channel: 'webhook',
      isEnabled: () => true,
      sendDigest: async (target, items, ctx) => {
        webhookDeliveries.push({ target, items, ctx });
      },
      sendTest: async () => {},
    };
    runtime.notifierRegistry.register(mockWebhookNotifier);

    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        emailEnabled: true,
        emailFromAddress: 'alerts@example.com',
        resendApiKey: 're_multi_channel_secret_001',
        userDigest: { mode: 'debounce', debounceMinutes: 0, maxWaitMinutes: 0 },
      }),
    });

    const bucketKey = `user:${env.aliceId}`;
    const payloadJson = JSON.stringify({ title: 'Multi-Channel Movie', status: 'available' });

    db.query(
      `INSERT INTO notification_deliveries (
         bucket_key, channel, recipient_user_id, target, notification_id, request_id,
         event_type, payload_json, status, suppression_reason, created_at, sent_at
       ) VALUES (?, 'email', ?, 'alice@example.com', NULL, NULL, 'request_resolved', ?, 'pending', NULL, ?, NULL)`,
    ).run(bucketKey, env.aliceId, payloadJson, t0);

    db.query(
      `INSERT INTO notification_deliveries (
         bucket_key, channel, recipient_user_id, target, notification_id, request_id,
         event_type, payload_json, status, suppression_reason, created_at, sent_at
       ) VALUES (?, 'webhook', ?, 'https://hooks.example.test/alice', NULL, NULL, 'request_resolved', ?, 'pending', NULL, ?, NULL)`,
    ).run(bucketKey, env.aliceId, payloadJson, t0);

    const emailJob = runtime.notificationDigestService.scheduleBucket(
      'email',
      bucketKey,
      'user',
      t0,
    );
    const webhookJob = runtime.notificationDigestService.scheduleBucket(
      'webhook',
      bucketKey,
      'user',
      t0,
    );

    expect(emailJob.dedupe_key).toBe(`notif:digest:email:${bucketKey}`);
    expect(webhookJob.dedupe_key).toBe(`notif:digest:webhook:${bucketKey}`);
    expect(emailJob.id).not.toBe(webhookJob.id);

    await runtime.outboxWorker.drain();
    expect(sentEmails).toHaveLength(0);
    expect(webhookDeliveries).toHaveLength(1);
    expect(webhookDeliveries[0]!.target).toBe('https://hooks.example.test/alice');
    expect(webhookDeliveries[0]!.items).toHaveLength(1);

    const emailJobAfter = db
      .query<EventJobRow, [number]>('SELECT * FROM event_jobs WHERE id = ?')
      .get(emailJob.id)!;
    const webhookJobAfter = db
      .query<EventJobRow, [number]>('SELECT * FROM event_jobs WHERE id = ?')
      .get(webhookJob.id)!;
    expect(emailJobAfter.status).toBe('failed');
    expect(webhookJobAfter.status).toBe('completed');

    failEmail = false;
    env.setNow(emailJobAfter.next_run_at);
    await runtime.outboxWorker.drain();
    expect(sentEmails).toHaveLength(1);
    expect(webhookDeliveries).toHaveLength(1);
  });

  test('notifyAdminOnDownloadFailed defaults to off and delivers failed download alerts when enabled and still failed', async () => {
    const t0 = Date.UTC(2026, 5, 15, 12, 0, 0);
    const env = await setupDigestEnv({ initialNow: t0 });
    const { app, db, runtime, adminCookie, sentEmails } = env;

    const settingsRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        emailEnabled: true,
        emailFromAddress: 'alerts@example.com',
        resendApiKey: 're_dl_failed_secret_001',
        adminDigest: { mode: 'debounce', debounceMinutes: 0, maxWaitMinutes: 0 },
      }),
    });
    expect(settingsRes.status).toBe(200);

    const targetRes = await app.request('/api/me/notification-targets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        channel: 'email',
        target: 'ops@example.com',
        receiveAdminAlerts: true,
      }),
    });
    expect(targetRes.status).toBe(201);

    const insertDl = (imdbId: string, title: string) =>
      Number(
        db
          .query(
            `INSERT INTO downloads (
               request_id, request_item_id, media_type, imdb_id, title, season_key, episode_key,
               status, destination_root, destination_path, staging_dir, created_at, updated_at
             ) VALUES (NULL, NULL, 'movie', ?, ?, -1, -1, 'failed', ?, ?, ?, ?, ?)`,
          )
          .run(
            imdbId,
            title,
            env.mediaRoot,
            path.join(env.mediaRoot, `${title}.mkv`),
            path.join(env.mediaRoot, '.staging'),
            env.getNow(),
            env.getNow(),
          ).lastInsertRowid,
      );

    const dl1Id = insertDl('tt5000001', 'Ignored Failure');
    runtime.eventBus.emit('download.failed', {
      downloadId: dl1Id,
      error: 'Connection reset',
    });
    await runtime.outboxWorker.drain();
    expect(sentEmails).toHaveLength(0);
    expect(
      db
        .query<{ c: number }, []>(
          "SELECT COUNT(*) AS c FROM notifications WHERE category = 'download_failed'",
        )
        .get()!.c,
    ).toBe(0);

    const enableRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ notifyAdminOnDownloadFailed: true }),
    });
    expect(enableRes.status).toBe(200);

    const dl2Id = insertDl('tt5000002', 'Real Failure');
    runtime.eventBus.emit('download.failed', {
      downloadId: dl2Id,
      error: 'Error using re_dl_failed_secret_001 on remote host',
    });
    await runtime.outboxWorker.drain();

    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]!.to).toBe('ops@example.com');
    expect(sentEmails[0]!.text).toContain('Real Failure');
    expect(sentEmails[0]!.text).not.toContain('re_dl_failed_secret_001');
    expect(sentEmails[0]!.text).toContain('[REDACTED]');
  });
});
